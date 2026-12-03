# Spec：统一产物管理 ArtifactService（P0）

日期：2026-12-03  
状态：待确认  
范围：P0（统一落盘 + DB 索引 + 发送 + 清理）

## 1. 目标

把当前分散的产物流统一到一个可索引、可清理的抽象：

- 统一根目录：`.butler/artifacts/`，按来源分 `upload/`、`generated/`、`cache/`。
- 新增 `artifacts` 表：来源、主体、会话/任务/项目、mime、大小、sha256、存储路径、创建/过期时间。
- 接入三类产物：
  1. 用户/频道附件（`AttachmentService.ingest`）；
  2. Agent 生成图片（`image_generate`）；
  3. 微信入站媒体缓存（临时目录 → 入库后删除临时文件）。
- `send_wechat_file` 支持 `artifactId`，与 `path` 二选一。
- 定时清理：cache 短 TTL、generated 可配、upload 可配（`<=0` 关闭）。

## 2. 非目标

- 不替换既有 `attachments` 表，不迁移历史附件文件；保持读写兼容。
- 不改任务层直接写项目 workspace 的行为；workspace 内文件仍由项目自己管理。
- 不新增 Owner HTTP 列表/下载接口（P0 只保证工具与清理由服务内部使用）。
- 不做去重（sha256 仅记录，不做秒传）。
- 不把 `documents` 表的文本产物迁入 artifacts。

## 3. 依赖方向与约束

- 领域类型放 `packages/domain`；DB schema/store 放 `packages/persistence`；文件 IO 与 env 解析放 `apps/api`。
- `apps/api` 组合根负责 wiring，不直连上游 HTTP。
- 中文注释；不做无关重构。
- 遵守 `tests/architecture/apps-layer-boundaries.test.ts`。
- 提交若触发 AI Guard，commit message 末尾附 `[MANUAL-OVERRIDE]`。

## 4. 数据模型

### 4.1 新增迁移 `packages/persistence/src/migrations/0023_artifacts.sql`

```sql
CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id uuid PRIMARY KEY NOT NULL,
  source text NOT NULL,
  subject text NOT NULL DEFAULT '',
  conversation_id text,
  run_id text,
  project_id text,
  filename text NOT NULL,
  mime_type text NOT NULL,
  byte_size integer NOT NULL,
  sha256 text NOT NULL,
  storage_path text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL,
  expires_at timestamptz
);

CREATE INDEX IF NOT EXISTS artifacts_source_created_idx
  ON artifacts (source, created_at DESC);
CREATE INDEX IF NOT EXISTS artifacts_subject_created_idx
  ON artifacts (subject, created_at DESC);
CREATE INDEX IF NOT EXISTS artifacts_expires_idx
  ON artifacts (expires_at);
```

同时在 `run-migrations.ts` 的 `MIGRATION_FILES` 追加 `0023_artifacts.sql`。

### 4.2 `packages/domain/src/knowledge/artifact.ts`（新增）

```ts
export type ArtifactSource = "upload" | "generated" | "cache"

export interface ArtifactRecord {
  readonly id: string
  readonly source: ArtifactSource
  readonly subject: string
  readonly conversationId: string | null
  readonly runId: string | null
  readonly projectId: string | null
  readonly filename: string
  readonly mimeType: string
  readonly byteSize: number
  readonly sha256: string
  /** 相对 artifacts root 的路径：`<source>/<artifactId>/<filename>`。 */
  readonly storagePath: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly createdAt: number
  readonly expiresAt: number | null
}
```

`packages/domain/package.json` 追加 `"./knowledge/artifact.js": "./src/knowledge/artifact.ts"`。
`packages/domain/src/index.ts` 追加类型导出。

### 4.3 `packages/persistence/src/schema.ts`（修改）

新增 `artifacts` pgTable，字段与迁移一致；`expiresAt` 可空。
`packages/persistence/src/artifact-store.ts`（新增）导出：

```ts
export interface ArtifactStore {
  create(record: ArtifactRecord): Promise<ArtifactRecord>
  get(artifactId: string): Promise<ArtifactRecord | null>
  list(input: {
    subject?: string
    source?: ArtifactSource
    limit?: number
    offset?: number
  }): Promise<readonly ArtifactRecord[]>
  delete(artifactId: string): Promise<boolean>
  listExpired(now: number, limit?: number): Promise<readonly ArtifactRecord[]>
}
export function createArtifactStore(db: ButlerDb): ArtifactStore
```

`packages/persistence/src/index.ts` 导出 store 与类型。

## 5. ArtifactService（apps/api）

新增 `apps/api/src/artifacts/artifact-service.ts`：

```ts
export interface ArtifactSaveInput {
  readonly source: ArtifactSource
  readonly filename: string
  readonly mimeType: string
  readonly bytes: Uint8Array
  readonly subject?: string
  readonly conversationId?: string | null
  readonly runId?: string | null
  readonly projectId?: string | null
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ArtifactService {
  save(input: ArtifactSaveInput): Promise<
    { readonly ok: true; readonly record: ArtifactRecord } |
    { readonly ok: false; readonly reason: string }
  >
  get(artifactId: string): Promise<ArtifactRecord | null>
  read(artifactId: string): Promise<{ record: ArtifactRecord; bytes: Buffer } | null>
  resolvePath(artifactId: string): Promise<{ record: ArtifactRecord; absPath: string } | null>
  delete(artifactId: string): Promise<boolean>
  pruneExpired(now?: number): Promise<{ deleted: number; failed: number }>
}

export function createArtifactService(options: {
  store: ArtifactStore
  rootDir: string
  env?: NodeJS.ProcessEnv
  logger?: { warn(message: string, extra?: unknown): void }
}): ArtifactService

export function resolveArtifactRootDir(env: NodeJS.ProcessEnv): string
```

行为：

1. 文件名复用 `sanitizeAttachmentFilename`；mime 去参数并小写；空 mime 拒绝。
2. 大小上限复用 `resolveAttachmentLimits(env).maxBytes`（25 MiB 默认）。
3. 路径：`<root>/<source>/<artifactId>/<filename>`；任何解析结果必须仍在 root 内。
4. 写文件 `mode: 0o600`，目录 `0o700`；`sha256` 用 `node:crypto`。
5. TTL（小时，`<=0` 表示永不过期）：
   - `BUTLER_V5_ARTIFACT_CACHE_TTL_HOURS` 默认 `24`
   - `BUTLER_V5_ARTIFACT_GENERATED_TTL_HOURS` 默认 `720`
   - `BUTLER_V5_ARTIFACT_UPLOAD_TTL_HOURS` 默认 `0`
6. DB 写入失败时删除刚写入的目录并返回 `ok:false`。
7. `delete` 先删记录再删目录；文件删除失败只告警。
8. `pruneExpired` 取 `listExpired(now)`，逐个删文件与记录；返回成功/失败计数。

根目录：`BUTLER_V5_ARTIFACTS_DIR`，默认 `<process.cwd()>/.butler/artifacts`。

## 6. 接入点

### 6.1 附件（`apps/api/src/wechat/attachment-service.ts`）

- `AttachmentServiceOptions` 新增 `artifactService?: ArtifactService`。
- 有 artifactService 时：`ingest` 先 `artifactService.save({ source: "upload", subject, filename, mimeType, bytes, metadata: { kind: "attachment" } })`；
  - 失败直接返回 `ok:false`；
  - `record.storagePath` 使用 artifact 的 `storagePath`；
  - `record.provenance` 增加 `artifactId`。
- `read`：若 `provenance.artifactId` 存在，优先走 `artifactService.read`；否则回落到旧 rootDir。
- `delete`：若有 `artifactId`，删除附件记录后调用 `artifactService.delete`；否则维持旧逻辑。
- 无 artifactService 时行为完全不变（历史测试与旧库兼容）。
- `packages/domain/src/knowledge/attachment.ts` 的 `AttachmentProvenance` 增加只读可选字段 `artifactId?: string`。

### 6.2 生成图片（`apps/api/src/media/image-tools.ts`）

- `ImageToolsOptions`/`ToolDeps` 新增 `artifactService?: ArtifactService | null`。
- 保持现有行为：图片仍写入工作区 `outputs/images/`（任务层与页面引用不受影响）。
- 若 artifactService 存在，每张图额外 `save({ source: "generated", filename, mimeType, bytes, metadata: { prompt, workspacePath } })` 存一份到 artifacts。
  - 保存失败只 `logger.warn`，不影响生成结果。
  - 输出行改为 `- <相对路径>（artifactId=<id>）`，保留 `已生成 N 张图片：` 前缀。

### 6.3 微信入站媒体（`apps/api/src/wechat/ilink-poller.ts`）

- `onMediaSaved` 在 `attachmentService.ingest` 成功后，删除 `.butler/ilink-media` 下的临时文件（`unlink`，失败仅告警）。
- 这样媒体最终只保留 artifacts/upload 一份，缓存目录不再累积。

### 6.4 `send_wechat_file`（`apps/api/src/wechat/send-wechat-file.ts`）

- `SendWechatFileContext` 新增 `artifactService?: ArtifactService | null`。
- 参数：`path` 与 `artifactId` 必须且只能提供一个。
- `artifactId` 路径：`resolvePath` → `stat` → 大小上限校验 → 读文件；`fileName` 用 `record.filename`。
- `path` 路径保持现状。
- 两个工具声明（`butler/extra-tools.ts` 的 `SEND_FILE_SPEC`、`project/tools.ts` 的 `WEIBUTLER_LLM_TOOLS` 对应项）补充 `artifactId` 参数，`required` 改为空。

### 6.5 装配

- `apps/api/src/bootstrap/wiring.ts`：`WiringConfig`/`Wiring` 增加 `artifactService`。
- `apps/api/src/bootstrap/bootstrap-wiring.ts`：
  - 创建 `createArtifactStore(db)` 与 `createArtifactService(...)`；
  - 传给 `createAttachmentService({ ..., artifactService })`；
  - 放入 wiring；
  - 启动时执行一次 `pruneExpired`（失败只日志）；
  - 若 `BUTLER_V5_ARTIFACT_PRUNE_INTERVAL_MINUTES`（默认 `60`，`<=0` 关闭）> 0，用 `setInterval(...).unref()` 周期清理；关闭时 `clearInterval`。
- `apps/api/src/project/tools.ts`：`ButlerToolContext` 增加 `artifactService?: ArtifactService | null`，`makeSendWechatFileTool(ctx)` 自动携带。
- `apps/api/src/butler/extra-tools.ts`：构造 `send_wechat_file` 时传 `artifactService: args.wiring.artifactService`。
- `apps/api/src/butler/runtime-provider.ts`：`createImageTools({ ..., artifactService: wiring.artifactService })`。

## 7. 测试

- `packages/persistence/src/artifact-store.test.ts`：create/get/list 过滤/delete/listExpired。
- `apps/api/src/artifacts/artifact-service.test.ts`：
  - 保存后文件存在、sha256 正确、storagePath 正确；
  - read/resolvePath/delete；
  - TTL 过期写入与 `pruneExpired` 删除文件+记录；
  - 非法 source/空 mime/超限拒绝；DB 失败回滚文件。
- `apps/api/src/wechat/attachment-service.test.ts`：注入 artifactService 后 storagePath 指向 `upload/...`，read/delete 走 artifacts；旧模式用例保留。
- `apps/api/src/media/image-tools.test.ts`：注入 fake artifactService，断言 generated 记录与输出含 artifactId。
- `apps/api/src/wechat/send-wechat-file.test.ts`：artifactId 发送、path/artifactId 互斥、越界仍拒绝。
- `packages/persistence/src/migrations/migrations-registry.test.ts`：断言 `0023_artifacts.sql` 与索引。
- 更新 `tests/contracts/tools/workspace-tools.contract.test.ts`（若 `send_wechat_file` schema 断言受影响）。

## 8. 验证与提交

1. `pnpm typecheck`
2. `pnpm vitest run packages/persistence/src/artifact-store.test.ts apps/api/src/artifacts apps/api/src/wechat/attachment-service.test.ts apps/api/src/media/image-tools.test.ts apps/api/src/wechat/send-wechat-file.test.ts`
3. `pnpm lint`
4. `pnpm vitest run tests/architecture`
5. `pnpm test`（全量，等待完成）
6. 检查 diff：无密钥、无越界路径、无无关重构。
7. 提交；若 AI Guard 拦截，commit message 附 `[MANUAL-OVERRIDE]`。

## 9. 回滚

- 删除新增 artifact 文件与迁移，还原四处装配改动即可；历史附件仍按旧路径可读，不需要数据迁移。
