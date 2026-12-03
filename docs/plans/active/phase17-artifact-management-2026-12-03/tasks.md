# Tasks：统一产物管理 ArtifactService（P0）

对应规格：`spec.md`。按顺序执行；每步完成即更新 Todo。

## T1 领域类型与迁移

- [x] 新增 `packages/domain/src/knowledge/artifact.ts`（`ArtifactSource`、`ArtifactRecord`）。
- [x] `packages/domain/package.json` 增加 `./knowledge/artifact.js` 导出。
- [x] `packages/domain/src/index.ts` 导出类型。
- [x] `packages/domain/src/knowledge/attachment.ts` 的 `AttachmentProvenance` 增加 `artifactId?: string`。
- [x] `packages/persistence/src/schema.ts` 新增 `artifacts` 表。
- [x] 新增 `packages/persistence/src/migrations/0023_artifacts.sql`。
- [x] `packages/persistence/src/migrations/run-migrations.ts` 注册 `0023_artifacts.sql`。
- 验证：`pnpm vitest run packages/persistence/src/migrations/migrations-registry.test.ts`。

## T2 持久化 store

- [x] 新增 `packages/persistence/src/artifact-store.ts`（create/get/list/delete/listExpired）。
- [x] `packages/persistence/src/index.ts` 导出 `createArtifactStore` 与类型。
- [x] 新增 `packages/persistence/src/artifact-store.test.ts`。
- 验证：`pnpm vitest run packages/persistence/src/artifact-store.test.ts`。

## T3 ArtifactService

- [x] 新增 `apps/api/src/artifacts/artifact-service.ts`：
  - `resolveArtifactRootDir`、`createArtifactService`。
  - save（路径安全、sha256、TTL、DB 失败回滚）。
  - read / resolvePath / delete / pruneExpired。
- [x] 新增 `apps/api/src/artifacts/artifact-service.test.ts`。
- 验证：`pnpm vitest run apps/api/src/artifacts`。

## T4 附件接入

- [x] `apps/api/src/wechat/attachment-service.ts` 支持可选 `artifactService`：
  - ingest 写入 `artifacts/upload/...`，storagePath 指向 artifact，provenance 带 artifactId。
  - read/delete 优先走 artifacts，旧路径回落。
- [x] 更新 `attachment-service.test.ts`（新增 artifact 模式用例，保留旧模式）。
- 验证：`pnpm vitest run apps/api/src/wechat/attachment-service.test.ts`。

## T5 生成图片接入

- [x] `apps/api/src/media/image-tools.ts` 支持可选 `artifactService`：工作区落盘后额外存 `generated`，输出附 `artifactId`。
- [x] 更新 `image-tools.test.ts`。
- 验证：`pnpm vitest run apps/api/src/media/image-tools.test.ts`。

## T6 微信缓存与发送

- [x] `apps/api/src/wechat/ilink-poller.ts`： ingest 成功后删除 `.butler/ilink-media` 临时文件。
- [x] `apps/api/src/wechat/send-wechat-file.ts`：支持 `artifactId`，与 `path` 二选一。
- [x] 更新 `send-wechat-file.test.ts` 与工具 schema 声明（`extra-tools.ts`、`project/tools.ts`）。
- 验证：`pnpm vitest run apps/api/src/wechat/send-wechat-file.test.ts`。

## T7 装配与清理定时

- [x] `apps/api/src/bootstrap/wiring.ts` 增加 `artifactService`。
- [x] `apps/api/src/bootstrap/bootstrap-wiring.ts` 创建 store/service、注入 attachment/image/send 工具，启动清理与可选周期清理。
- [x] `apps/api/src/butler/runtime-provider.ts` 注入 imageTools 的 artifactService。
- [x] `apps/api/src/butler/extra-tools.ts` / `project/tools.ts` 传递 artifactService。
- 验证：`pnpm typecheck`。

## T8 全量验证与提交

- [x] `pnpm typecheck`
- [x] `pnpm lint`
- [x] `pnpm vitest run tests/architecture`
- [x] `pnpm test`（后台运行，等待完成）
- [x] 检查 diff：无密钥、无越界路径、无无关重构。
- [x] 提交（如 AI Guard 拦截，commit message 附 `[MANUAL-OVERRIDE]`）。

## 回滚

- 删除新增 artifact 文件与 `0023_artifacts.sql`，还原装配改动即可；历史附件读取保持旧路径兼容。
