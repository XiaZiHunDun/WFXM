# P18-1 Tasks：产物治理 P1

对应规格：`spec.md`。

## T1 Store 扩展

- [x] `ArtifactListInput` 增加 `sha256`。
- [x] `ArtifactStore.list` 支持 sha256 过滤。
- [x] 新增 `ArtifactStore.stats()`：按 source 聚合数量与字节数。
- [x] 补 `artifact-store.test.ts`。

## T2 Service 扩展

- [x] `ArtifactService.list`、`stats`。
- [x] `save` 读取 `BUTLER_V5_ARTIFACT_MAX_TOTAL_BYTES` / `..._MAX_FILES`，超限拒绝。
- [x] 补 `artifact-service.test.ts`。

## T3 Owner API

- [x] 新增 `apps/api/src/http/owner-routes/artifacts.ts`：list/stats/get/content/delete。
- [x] 在 `owner-routes.ts` 注册。
- [x] 补路由测试（鉴权、404、下载、删除、quota 错误）。

## T4 验证与提交

- [x] `pnpm typecheck`
- [x] `pnpm lint`
- [x] 定向测试
- [x] `pnpm vitest run tests/architecture`
- [x] `pnpm test`
- [x] 提交（必要时 `[MANUAL-OVERRIDE]`）。
