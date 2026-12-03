# P18-6 记忆多项目路由与历史导入：任务清单

状态：已完成  
日期：2026-12-03

## 任务

- [x] T1 任务结果按 `projectId` 路由：`BUTLER_V5_PROJECT_ROOTS` 中的每个项目解析为独立 agent-rag scope。
- [x] T2 `task` 项目固定映射到 `BUTLER_V5_WORKSPACE_ROOT`，与 runtime-provider 项目表一致。
- [x] T3 未知 `projectId` 回落默认项目（`BUTLER_V5_MEMORY_PROJECT_PATH` / workspace）并打日志。
- [x] T4 项目解析结果按 locator 缓存，失败按 `BUTLER_V5_MEMORY_PROJECT_RETRY_MS` 节流重试。
- [x] T5 新增 `scripts/import-memory.ts` 与 `pnpm memory:import`：读取本地 JSON 记忆，user scope 走 remember，project scope 走 reportTask。
- [x] T6 导入支持 `--dry-run`、`--project`、`--project-path`、`--limit`；坏记录跳过并计数。
- [x] T7 导入幂等：`<源文件>.imported.json` 记录哈希，重复执行跳过；dry-run 不写状态。
- [x] T8 单测：两个项目互不串写、未知项目回落默认；脚本 dry-run 手工验证。
- [x] T9 `pnpm typecheck`、`pnpm lint`、定向测试、`tests/architecture`、全量 `pnpm test`。

## 说明

- 本地 JSON 记录没有 projectId，导入时把 `scope:"project"` 记录统一写入 `--project` / 默认项目。
- 非目标保持：不迁移向量索引、不做双向同步。
