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

## T6 真实开发轮次（LingWen AX/AY）
- [x] AX：卷级统计（LingWen 230 tests、typecheck、clean build、1440/390 UI）
- [x] AY：EPUB 卷嵌套目录（解包校验 nav 两级、未分卷置后、转义）
- [x] 修复 intake 路径不接记忆：`runButlerLoop` 召回 + 任务上报，全链路透传
- [x] 修复 owner 映射：HTTP 端口统一用 `BUTLER_V5_OWNER_ID`（单测锁定）
- [x] Demo harness/`demo-server` 支持 memory 并打印启动信息
- [x] 复验：project scope 可召回；4522 能复述 LingWen 交付约定
- [ ] 残留：子代理 20 轮上限导致「完成但提示未完成」（既有问题，未改预算）
