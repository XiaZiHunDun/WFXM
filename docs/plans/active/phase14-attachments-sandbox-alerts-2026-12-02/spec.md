# Phase 14 收尾：沙箱、卡住告警、浏览器审批、附件一期

- 日期：2026-12-02
- 状态：待批准
- 目标：把「功能尚未开发完」的收尾项一次做完，完成后进入测试验证；本轮不提交。

## 1. 结论：六项怎么处理

| 项目 | 决策 | 理由 |
| --- | --- | --- |
| 沙箱能力（任务层 bash 接入 bubblewrap） | **本轮做** | 当前任务层 bash 直接 `spawn("bash")`，只有路径校验，可越权读写；已有 bwrap runner 可复用，属于真实安全缺口 |
| 卡住告警 | **本轮做** | 已有 heartbeat 框架，只缺 running 任务年龄信号；改动小、收益直接 |
| 浏览器逐动作审批（风险动作） | **本轮做** | 已有审批管线，浏览器工具完全绕过审批；会点按钮/提交表单，属于真实风险 |
| 图片和文件上传、解析理解、存储 | **本轮做（一期）** | 当前只保存路径，owner 端无 multipart；先做统一存储 + 文本类解析，图片仅元数据 |
| bubblewrap 共享浏览器 session | **本轮不做** | 浏览器目前是 MCP 子进程会话，bwrap 共享 session 需要重构会话生命周期；与「逐动作审批」不是同一层，先做审批 |
| OTLP 外送 | **本轮不做** | 现有本地 trace + DB sink 已闭环；OTLP 属于外部可观测性接入，需部署侧配套，不影响功能完整性 |
| 文档 OCR / 视觉理解 | **本轮不做** | 需要 OCR 引擎或视觉模型，成本与失败面大；一期先把图片作为附件存好并标记 `metadata_only` |

## 2. 总体设计

四个工件相互独立，按 A → B → C → D 顺序实现；每个工件单独跑测试，最后全量。

- A 沙箱：`@butler/runtime` 不依赖 `@butler/adapters`，因此采用**注入式** bash wrapper，由 `apps/api` 装配时注入。
- B 告警：沿用 `collectDiagnostics` 单一数据源，只加字段与信号。
- C 审批：沿用 `PiApprovalPolicy`，只扩展默认策略。
- D 附件：domain 纯类型与限制 → adapters 解析器 → persistence 表 → apps/api 服务与路由 → 频道入站接入。

---

## 3. 工件 A：任务层 bash 接入 bubblewrap

### 3.1 行为

- 当 `BUTLER_V5_SANDBOX=bubblewrap` 时，任务层 `bash` 工具的命令在 bwrap 内执行：
  - workspace 可写（`--bind`）；
  - `/usr`、`/bin`、`/lib`、`/lib64`、`/etc/alternatives`、`/etc/ssl` 只读；
  - `/tmp` tmpfs；
  - 默认 `--unshare-net`（网络拒绝）；
  - 沿用 `--chdir <cwd>`。
- 当 `BUTLER_V5_SANDBOX` 不是 `bubblewrap` 时，保持现状（宿主直接执行），不改变现有测试与默认部署。
- bwrap 不可用或参数构建失败：**fail-closed**，返回 `isError` 工具结果，不回落宿主 bash。
- `read/write/edit/grep/find/ls` 的现有工作区校验不变。

### 3.2 代码改动

1. `packages/runtime/src/execution/pi-native-tools.ts`
   - `PiNativeToolOptions` 新增：
     ```ts
     readonly bashSandbox?: (input: {
       readonly command: string
       readonly cwd: string
       readonly env: NodeJS.ProcessEnv
       readonly timeoutMs: number
     }) => { readonly command: string; readonly args: readonly string[] } | { readonly error: string }
     ```
   - `createPiNativeTools` 把 `options.bashSandbox` 传给 `makeBashTool`。
   - `makeBashTool` 新增可选参数 `sandbox`；在 `spawn` 前调用：
     - 返回 `{ error }` → `textResult("[error] " + error, { tool: "bash", sandbox: "failed" }, true)`；
     - 返回 `{ command, args }` → `spawn(command, [...args], { cwd, env: safeEnv(env), stdio: [...] })`；
     - 未注入 → 现状 `spawn("bash", ["-lc", command])`。
   - details 增加 `sandboxed: boolean`，便于诊断。
2. `packages/runtime/src/execution/pi-task-runner.ts`
   - `PiTaskRunnerOptions` 新增 `bashSandbox?: PiNativeToolOptions["bashSandbox"]`。
   - 构造 `createPiNativeTools({...})` 时透传。
3. `apps/api/src/butler-assembly.ts`
   - 新增导出函数：
     ```ts
     export function resolveTaskBashSandbox(env: NodeJS.ProcessEnv): PiNativeToolOptions["bashSandbox"] | undefined
     ```
   - `env.BUTLER_V5_SANDBOX !== "bubblewrap"` → `undefined`。
   - 否则返回 wrapper：用 `resolveSandboxProfile({ workspaceRoot: cwd, profileName: "workspace-write-network-deny" })` 与 `buildBubblewrapArgs(profile, ["bash", "-lc", command], {})` 生成参数，返回 `{ command: "bwrap", args }`。
   - `new PiTaskRunner({ ..., bashSandbox: resolveTaskBashSandbox(env) })`（`undefined` 时不传）。
   - 从 `@butler/adapters/sandbox/bubblewrap-runner.js` 导入；`@butler/adapters` 已导出该子路径（`workspace-tools.ts` 已在用）。

### 3.3 测试

- `packages/runtime/src/execution/pi-native-tools.sandbox.test.ts`（新增）：
  - 注入 wrapper 返回 `{ command: "bash", args: ["-lc", "echo hi"] }`，断言调用成功、`details.sandboxed === true`；
  - 注入 wrapper 返回 `{ error: "no bwrap" }`，断言 `isError === true` 且文本包含原因；
  - 未注入时保持原行为（可选真实 `echo`）。
- `apps/api/src/butler-assembly.test.ts`（若存在则追加）或新增 `butler-assembly.sandbox.test.ts`：
  - `BUTLER_V5_SANDBOX` 未设置 → `undefined`；
  - 设为 `bubblewrap` → wrapper 返回的 `command === "bwrap"`，`args` 含 `--unshare-net`、`--bind`、`--chdir`、`bash -lc`。
- 不跑真实 bwrap 作为必过项；真实 bwrap 可用性由现有 `bubblewrap-runner.test.ts` / `workspace-tools.bubblewrap.test.ts` 覆盖。

---

## 4. 工件 B：卡住任务告警

### 4.1 诊断字段

`apps/api/src/diagnostics.ts`：

- `DiagnosticsChecks.runs` 扩展为：
  ```ts
  {
    readonly last_succeeded_at: string | null
    readonly oldest_running_age_ms: number | null
    readonly oldest_running_run_id: string | null
  }
  ```
- `emptyChecks()` 相应补 `null`。
- DB 查询：`runs.status = "running"` 按 `updatedAt asc` 取 1 条，`age = max(0, nowMs - updatedAt)`。
- 用 `updatedAt` 而不是 `createdAt`：长任务只要仍在推进就不误报。

### 4.2 告警信号

`apps/api/src/observability-heartbeat.ts`：

- `AlertConfig` 新增 `runStuckMs`：
  - ENV `BUTLER_V5_ALERT_RUN_STUCK_MS`，默认 `30 * 60_000`。
- `evaluateAlertSignals(report, failureThreshold, runStuckMs = 30 * 60_000)`：
  - 当 `oldest_running_age_ms !== null && oldest_running_age_ms >= runStuckMs && oldest_running_run_id` 时推入：
    ```ts
    { key: `run_stuck:${runId}`, text: `任务 ${runId.slice(0, 8)} 已 ${Math.round(age/60000)} 分钟无进展（阈值 ${...}）` }
    ```
  - key 含 runId：同一 run 只告警一次；不同 run 互不抑制；仍受现有 `silenceMs` 静默窗口约束。
- 调用处传入 `config.runStuckMs`。

### 4.3 测试

- `apps/api/src/diagnostics.test.ts`：补 running 行，断言 `oldest_running_age_ms` / `oldest_running_run_id`；无 running 时为 `null`。
- `apps/api/src/observability-heartbeat.test.ts`：构造 age 大于阈值 → 出现 `run_stuck:<id>`；age 小于阈值 → 无该信号；同 key 在静默窗口内第二次 tick 不重复发送。
- 既有 mock 报告需补新字段。

---

## 5. 工件 C：浏览器风险动作逐动作审批

### 5.1 规则

`packages/runtime/src/execution/pi-task-runner.ts` 的 `createDefaultApprovalPolicy`：

- 新 ENV `BUTLER_V5_BROWSER_APPROVAL`：
  - `off`：不审批浏览器动作；
  - `risky`（默认）：仅风险动作审批；
  - `always`：所有 `browser_*` 工具审批。
- 风险动作集合：
  ```ts
  const RISKY_BROWSER_TOOLS = new Set([
    "browser_click",
    "browser_type",
    "browser_press_key",
    "browser_select_option",
    "browser_handle_dialog",
  ])
  ```
- 只读/低风险不审批：`browser_navigate`、`browser_navigate_back`、`browser_snapshot`、`browser_find`、`browser_hover`、`browser_scroll`、`browser_wait_for`、`browser_tabs`、`browser_close`。
- 审批原因：`浏览器动作可能提交表单或改变页面状态，需要你确认。`
- 现有 `BUTLER_V5_PI_APPROVAL=always/never` 优先级更高（先判断）。

### 5.2 测试

- `packages/runtime/src/execution/pi-task-runner.test.ts`（已有则追加）：
  - 默认 → `browser_click` 需要审批，`browser_snapshot` 不需要；
  - `BUTLER_V5_BROWSER_APPROVAL=off` → 不需要；
  - `always` → `browser_navigate` 也需要；
  - `BUTLER_V5_PI_APPROVAL=never` → 全部不需要。

---

## 6. 工件 D：附件上传 / 解析 / 存储一期

### 6.1 范围与非目标

做：

- owner HTTP multipart 上传；
- 频道（微信）入站媒体落库；
- 统一本地文件存储 + DB 元数据；
- 文本类解析：`txt/md/csv/json/html`、`pdf`、`docx`、`xlsx`、`pptx`；
- 图片：存储 + 元数据（宽高可选）+ `metadata_only`，**不 OCR、不做视觉理解**；
- 解析文本上限、注入摘要上限；
- 删除时同时删文件。

不做：

- OCR / 图像描述 / 视频理解；
- 附件进入文档 RAG 召回；
- 外链下载、病毒扫描、去重。

### 6.2 依赖

在 `packages/adapters/package.json` 增加（用镜像安装）：

- `pdf-parse`：PDF 文本层提取；
- `mammoth`：DOCX → 纯文本；
- `exceljs`：XLSX → 单元格文本；
- `jszip`：PPTX 解包读取 `ppt/slides/slide*.xml` 文本。

全部通过 `await import(...)` 动态加载，避免影响未使用附件的启动路径；加载失败时 `parseStatus="unsupported"` 并记录原因，不阻塞入库。

### 6.3 domain：纯类型与限制

新增 `packages/domain/src/knowledge/attachment.ts`：

```ts
export type AttachmentKind = "image" | "document" | "audio" | "video" | "other"
export type AttachmentParseStatus = "parsed" | "metadata_only" | "unsupported" | "failed"

export interface AttachmentProvenance {
  readonly conversationId?: string
  readonly messageId?: string
  readonly channel?: string
  readonly sourceUrl?: string
  readonly note?: string
}

export interface AttachmentRecord {
  readonly id: string
  readonly subject: string
  readonly filename: string
  readonly mimeType: string
  readonly byteSize: number
  readonly kind: AttachmentKind
  readonly storagePath: string      // 相对 attachments root
  readonly extractedText: string
  readonly parseStatus: AttachmentParseStatus
  readonly parseError: string | null
  readonly provenance: AttachmentProvenance
  readonly createdAt: number
  readonly updatedAt: number
}
```

函数：

- `resolveAttachmentKind(mimeType, filename): AttachmentKind`
  - `image/*` → image；`audio/*` → audio；`video/*` → video；
  - `text/*`、`application/pdf`、`application/json`、docx/xlsx/pptx mime、常见压缩/未知 → document/other。
- `resolveAttachmentLimits(env)`：
  - `BUTLER_V5_ATTACHMENT_MAX_BYTES` 默认 `25 * 1024 * 1024`；
  - `BUTLER_V5_ATTACHMENT_MAX_CHARS` 默认 `200_000`；
  - `BUTLER_V5_ATTACHMENT_INLINE_CHARS` 默认 `2000`。
- `isAllowedAttachmentMime(mimeType): boolean`
  - 图片：png/jpeg/webp/gif；
  - 文本：text/plain、text/markdown、text/csv、text/html、application/json、application/pdf、docx/xlsx/pptx；
  - 音频/视频：仅频道入站允许，owner 上传拒绝（返回原因）。
  - 明确拒绝：`application/x-msdownload`、`application/x-sh`、`text/x-shellscript`、`application/x-executable`、`application/vnd.microsoft.portable-executable`。
- `sanitizeAttachmentFilename(raw): string`
  - 去路径、只留 basename、非法字符替换、长度上限 120、空则 `attachment`。

### 6.4 adapters：解析器

新增 `packages/adapters/src/attachments/attachment-parser.ts`：

```ts
export interface ParseAttachmentInput {
  readonly filename: string
  readonly mimeType: string
  readonly bytes: Uint8Array
  readonly maxChars: number
}
export type ParseAttachmentResult =
  | { readonly ok: true; readonly text: string; readonly status: "parsed" | "metadata_only" }
  | { readonly ok: false; readonly status: "unsupported" | "failed"; readonly reason: string }

export async function parseAttachment(input: ParseAttachmentInput): Promise<ParseAttachmentResult>
```

规则：

- `image/*` → `{ ok: true, text: "", status: "metadata_only" }`（不做 OCR）。
- `text/*`、json → UTF-8 解码，`\u0000` 视为二进制 → `failed`。
- `application/pdf` → `pdf-parse`；无文本层 → `unsupported`（提示无文本层/需 OCR）。
- docx → `mammoth.extractRawText`。
- xlsx → `exceljs` 逐 sheet 逐行拼接 `单元格\t…`。
- pptx → `jszip` 读 `ppt/slides/slideN.xml`，正则取 `<a:t>` 文本，按页拼接。
- 结果统一截断到 `maxChars`，末尾追加 `\n…[truncated]`。
- 任何解析异常 → `{ ok:false, status:"failed", reason }`；依赖未安装 → `unsupported`。

在 `packages/adapters/src/index.ts` 导出。

### 6.5 persistence

1. `packages/persistence/src/schema.ts` 新增 `attachments` 表：
   - `attachment_id uuid pk`
   - `subject text not null`
   - `filename text not null`
   - `mime_type text not null`
   - `byte_size integer not null`
   - `kind text not null`
   - `storage_path text not null`
   - `extracted_text text not null default ''`
   - `parse_status text not null`
   - `parse_error text`
   - `provenance jsonb not null`
   - `created_at timestamptz not null`
   - `updated_at timestamptz not null`
   - 索引：`(subject, created_at)`
2. 新增迁移 `packages/persistence/src/migrations/0020_attachments.sql`（PG + SQLite 兼容写法沿用 `0005_documents.sql`）。
3. 在 `packages/persistence/src/migrations/run-migrations.ts` 的迁移清单登记 `0020_attachments.sql`；同步 `migrations-registry.test.ts` 的期望。
4. 新增 `packages/persistence/src/attachment-store.ts`：
   ```ts
   export interface AttachmentStore {
     create(record: AttachmentRecord): Promise<AttachmentRecord>
     get(id: string): Promise<AttachmentRecord | null>
     listBySubject(input: { subject: string; limit?: number; offset?: number }): Promise<readonly AttachmentRecord[]>
     delete(id: string): Promise<boolean>
   }
   export function createAttachmentStore(db: ButlerDb): AttachmentStore
   ```
5. `packages/persistence/src/index.ts` 导出。

### 6.6 apps/api：存储服务

新增 `apps/api/src/attachment-service.ts`：

```ts
export interface AttachmentService {
  ingest(input: {
    subject: string
    filename: string
    mimeType: string
    bytes: Uint8Array
    provenance?: AttachmentProvenance
  }): Promise<{ ok: true; record: AttachmentRecord } | { ok: false; reason: string }>
  list(input: { subject: string; limit?: number; offset?: number }): Promise<readonly AttachmentRecord[]>
  get(id: string): Promise<AttachmentRecord | null>
  read(id: string): Promise<{ record: AttachmentRecord; bytes: Buffer } | null>
  delete(id: string): Promise<boolean>
}
export function createAttachmentService(input: {
  store: AttachmentStore
  rootDir: string
  env?: NodeJS.ProcessEnv
  logger?: { warn(message: string, extra?: unknown): void }
}): AttachmentService
```

行为：

- 大小 > `maxBytes` → 拒绝；
- mime 不在允许范围 → 拒绝；
- `id = crypto.randomUUID()`；`storagePath = "<id>/<sanitized filename>"`；
- 磁盘：`mkdir(rootDir/id, { recursive: true, mode: 0o700 })`，`writeFile(path, bytes, { mode: 0o600 })`；
- 解析：调用 `parseAttachment`；成功写 `extractedText` + `parseStatus`；失败仍入库（文件已保存），`parseStatus="failed"/"unsupported"`；
- DB 写入失败 → 尽力删除文件后返回错误；
- `delete`：先删 DB，再删目录（目录删除失败只 warn）。
- 根目录：`BUTLER_V5_ATTACHMENTS_DIR`，默认 `join(process.cwd(), ".butler/attachments")`。

### 6.7 apps/api：owner 路由

新增 `apps/api/src/owner-routes/attachments.ts`，并挂到现有 owner 路由入口：

- `POST /v1/owner/attachments`
  - `ownerAuthorized` 校验；
  - `const body = await c.req.parseBody()`；取 `file`（File/Blob）；
  - `subject` 默认 `owner`；
  - 返回 `{ ok, item: {...record, extractedText: 前 500 字} }`；
  - 审计 `attachment.created`（`actor: "owner-direct"`）。
- `GET /v1/owner/attachments?subject=&limit=&offset=`
- `GET /v1/owner/attachments/:attachmentId`
- `GET /v1/owner/attachments/:attachmentId/content` → 以 `record.mimeType` 返回二进制，`Content-Disposition: attachment; filename="..."`。
- `DELETE /v1/owner/attachments/:attachmentId` → 删除 + 审计 `attachment.deleted`。

`apps/api/src/wiring.ts`：

- `WiringConfig` 新增可选 `attachmentStore?: AttachmentStore`、`attachmentService?: AttachmentService`；
- `Wiring` 对应字段（`| null`）；
- `makeWiring` 填空。

`apps/api/src/bootstrap-wiring.ts`：

- `createAttachmentStore(db)`；
- `createAttachmentService({ store, rootDir: resolveAttachmentRootDir(env), env })`；
- 注入 `makeWiring`。

### 6.8 频道入站接入

`apps/api/src/ilink-poller.ts` 中已有媒体下载分支（`cacheDir` / `maxBytes`，约 L318）：

- 在下载/解密成功后、写缓存的同时，调用：
  ```ts
  await wiring.attachmentService?.ingest({
    subject: "owner",
    filename: media.filename,
    mimeType: media.mimeType,
    bytes,
    provenance: { conversationId, messageId, channel: "wechat" },
  })
  ```
- 入库失败只 `log.warn`，不阻塞消息处理。
- 解析成功且 `extractedText` 非空时，在交给模型的文本后追加：
  ```
  [附件] <filename>
  <extractedText 前 inlineChars 字>
  ```
  `inlineChars = BUTLER_V5_ATTACHMENT_INLINE_CHARS`（默认 2000）。
- 图片：只入库，不追加文本。

> 实现时以 `ilink-poller.ts` 中实际调用 `downloadInboundMedia`（或等价函数）的分支为准，保持现有下载/缓存逻辑不变，只增加入库调用。

### 6.9 测试

- `packages/domain/src/knowledge/attachment.test.ts`（新增）：
  - kind 判定、mime 允许/拒绝、文件名清洗、限制解析。
- `packages/adapters/src/attachments/attachment-parser.test.ts`（新增）：
  - txt/md/csv/json 解析；
  - 图片 → metadata_only；
  - 依赖缺失/损坏文件 → unsupported/failed；
  - 截断。
- `packages/persistence/src/attachment-store.test.ts`（新增）：
  - create/get/list/delete。
- `apps/api/src/attachment-service.test.ts`（新增）：
  - 成功入库、文件落盘、解析文本写入；
  - 超限/非法 mime 拒绝；
  - DB 失败清理文件（用假 store）；
  - 删除同时删文件。
- `apps/api/src/owner-routes/attachments.test.ts`（新增或并入现有 owner 路由测试）：
  - multipart 上传、列表、下载、删除、未授权。
- `apps/api/src/ilink-poller.test.ts`（已有则追加）：
  - 媒体消息触发 `attachmentService.ingest`；
  - 解析文本注入且有长度上限。

---

## 7. 配置变更

新增 ENV（更新 `docs/ENV.md` 与 `.env.example`）：

| ENV | 默认 | 说明 |
| --- | --- | --- |
| `BUTLER_V5_BROWSER_APPROVAL` | `risky` | `off/risky/always`，浏览器动作审批 |
| `BUTLER_V5_ALERT_RUN_STUCK_MS` | `1800000` | running 任务无进展告警阈值 |
| `BUTLER_V5_ATTACHMENTS_DIR` | `<cwd>/.butler/attachments` | 附件根目录 |
| `BUTLER_V5_ATTACHMENT_MAX_BYTES` | `26214400` | 单附件上限 |
| `BUTLER_V5_ATTACHMENT_MAX_CHARS` | `200000` | 解析文本存储上限 |
| `BUTLER_V5_ATTACHMENT_INLINE_CHARS` | `2000` | 注入消息的摘要上限 |

已有 `BUTLER_V5_SANDBOX=bubblewrap` 不变，但文档补充：该开关现在同时作用于任务层 bash。

`docs/FEATURES.md` 增加四行能力说明与边界（不做 OCR/OTLP/浏览器 bwrap 共享 session）。

## 8. 验收标准

1. `BUTLER_V5_SANDBOX=bubblewrap` 时任务 bash 在 bwrap 内执行；未设置时行为不变。
2. 诊断返回 running 任务年龄；超过阈值触发 `run_stuck:<runId>`，同一 run 只告警一次。
3. 默认配置下 `browser_click/type/press_key/select_option/handle_dialog` 触发审批；只读工具不触发。
4. owner 可 multipart 上传 txt/md/csv/json/pdf/docx/xlsx/pptx 与 png/jpeg/webp/gif；文本可被解析；图片标记 `metadata_only`；文件可下载/删除。
5. 微信入站文件/图片落库；文本类附件摘要进入模型上下文且不超过上限。
6. 全量 `pnpm typecheck`、改动文件 eslint、相关测试通过；最后 `pnpm test` 全绿。

## 9. 风险与回滚

- 新增解析依赖可能带来安装/体积成本；全部动态加载，失败降级为 `unsupported`。
- bwrap 在部分宿主不可用：保持 `BUTLER_V5_SANDBOX` 默认关闭，生产显式开启；开启后 fail-closed 是有意行为。
- 附件目录需可写；默认 `.butler/attachments`，可通过 ENV 指向持久卷。
- 回滚：四个工件互不依赖；A 只需移除注入或关闭 ENV，B/C 为策略分支，D 可停机删除路由与表（迁移保留不影响旧表）。

## 10. 待批准

请确认：
1. 以上四项按本文档实现，OCR / OTLP / 浏览器 bwrap 共享 session 本轮不做；
2. 附件解析允许新增 `pdf-parse`、`mammoth`、`exceljs`、`jszip` 四个依赖；
3. 附件一期接受「图片只存储、不 OCR」。
