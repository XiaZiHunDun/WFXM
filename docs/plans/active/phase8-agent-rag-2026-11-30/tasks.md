# Phase 8 — 接入 agent-rag 公共记忆仓库（Tasks）

> 对应 [spec.md](spec.md)。仅在 WFXM 侧新增 HTTP 适配；不修改 agent-rag 协议。

## T1 方案与文档
- [x] spec.md：现状、HTTP 架构、配置、验收、风险、实测记录
- [ ] plans 索引与 PROGRESS 台账（收尾时回填）

## T2 HTTP 记忆端口
- [x] `apps/api/src/butler-memory-http.ts`：butler/task 两端口 + `rememberUserMemory`
- [x] 会话摘要 → `/v1/sessions/report`；任务 → `/v1/tasks/report`（projectId 或 locator）
- [x] 用户召回 + 项目召回合并去重；项目解析失败可降级
- [x] `createButlerMemoryFromEnv` 支持 `BUTLER_V5_MEMORY_URL`（HTTP 优先），保留本地模式
- [x] 启动日志显示 mode/target/owner/project，不回显 token
- [x] 记忆注入文案改为「已知长期记忆（用户与项目）」

## T3 测试
- [x] 单测：映射、合并、降级、token 头、本地模式回归（5 条）
- [x] 联调：本地 `agent-rag serve`（8790/`/tmp`）→ WFXM 端口写入 → 第二客户端召回
- [x] 联调：任务上报后 `stats`/`recall` 能看到项目记录（total=4）

## T4 文档
- [x] `docs/ENV.md` 新变量与优先级
- [x] agent-rag `integrations/wfxm/http-memory.md`（纯新增，避开 dsh-wfxm 正在改的文件）
- [x] 失败模式与生产上线注意事项写入 spec §5/§6

## T5 门禁
- [x] `pnpm typecheck`
- [x] `pnpm test` 全量：303 文件通过 / 1 skipped；2652 passed / 5 skipped
- [x] 变更文件清单与未提交说明（见交付报告）

## T6 真实开发轮次（LingWen AX/AY/AZ/BA/BB/BC/BD）
- [x] AX：卷级统计（LingWen 230 tests、typecheck、clean build、1440/390 UI）
- [x] AY：EPUB 卷嵌套目录（解包校验 nav 两级、未分卷置后、转义）
- [x] AZ：人物卡后端（237 tests、16 项 curl、级联校验）
- [x] BA：人物卡前端（244 tests、20 项 Playwright、别名归一与二次确认）
- [x] BB：人物关系后端（252 tests、21 项 curl、自指/跨书拒绝）
- [x] BC：人物关系前端（259 tests、18 项 Playwright、删人物后关系同步消失）
- [x] BD：时间线后端（268 tests、24 项 curl、删章节置 NULL）
- [x] 修复 intake 路径不接记忆：`runButlerLoop` 召回 + 任务上报，全链路透传
- [x] 修复 owner 映射：HTTP 端口统一用 `BUTLER_V5_OWNER_ID`（单测锁定）
- [x] Demo harness/`demo-server` 支持 memory 并打印启动信息
- [x] 复验：project scope 可召回；4522 能复述 LingWen 交付约定
- [x] 修复子代理「完成却提示未完成」：`isChildRunCapped` 按有效上限判定 + 轮次预算 env 化（BD 复验通过）
- [x] 修复 agent-rag SQLite 原型导致的 WFXM typecheck 断裂：`./json` 子路径导出

## T7 记忆适配器链（spec §9）
- [x] `apps/api/src/local-memory.ts`：`createDurableMemoryAdapter`（session/remember/task 写本地、召回复用 durable 表）
- [x] `apps/api/src/memory-runtime.ts`：`createMemoryChain`（http→durable、800/1500ms 超时、3 次/30s 熔断、永不抛、`state()`）
- [x] `apps/api/src/butler-memory-http.ts`：`onFailure` 上报（端口内部吞错，链仍能降级）
- [x] `apps/api/src/butler-memory-bootstrap.ts`：`BUTLER_V5_MEMORY_MODE=auto|http|local|off`，deps 增加 `durableMemoryStore`，返回 `chain`
- [x] `tests/acceptance/harness.ts`：`memoryFactory`（wiring 建好后注入，`opts.memory` 优先）
- [x] `scripts/demo-server.ts`：用 `memoryFactory` 传 `wiring.durableMemoryStore`，打印 `memory chain=...`
- [x] 测试：`local-memory.test.ts`（6）、`memory-runtime.test.ts`（11）、`butler-memory-bootstrap.test.ts`（8）
- [x] `docs/ENV.md`：补 MODE 与降级语义
- [x] 实跑：停 8791 → 4522 任务写入走 `memory.fallback.durable`；重启 8791 → `breaker.closed`，共享记忆召回恢复
- [x] 门禁：`pnpm typecheck` 全包通过；全量 305 文件 / 2683 passed / 5 skipped
- [x] 修复启动时 agent-rag 未就绪导致项目 scope 永久缺失：召回前懒重试解析（`BUTLER_V5_MEMORY_PROJECT_RETRY_MS`）+ 单测
- [x] 修复 demo 记忆项目定位到验收临时工作区：`createButlerMemoryFromEnv` 支持显式 `project`，demo 传真实工作区 + 单测
- [x] 复验：4522 列出 LingWen 批次与交付约定；只读轮次写入 project scope（stats 9→10）
