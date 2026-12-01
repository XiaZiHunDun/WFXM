# Phase 10 — 分层锚定任务清单

> 依据：[`spec.md`](./spec.md)（2026-12-01 已批准）
> 状态：A / B / D 完成；C（P1）留待 Phase 11
> 验证：`pnpm typecheck`、`pnpm exec eslint packages/ apps/ tests/ --ext .ts --max-warnings 0`、`pnpm test` 全绿（306 文件 / 2693 用例通过 / 5 跳过）。

---

## A. 文档与决策

| 完成 | ID | 任务 | 文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | A1 | 审阅并批准分层 spec | `docs/plans/active/phase10-layered-architecture-anchoring-2026-12-01/spec.md` | Owner 已批准 §10 的 D1–D7 |
| [x] | A2 | 更新目标架构分层与接口 | `DESIGN.md` §1.2/§4.4/§6.3/§8/§20 #17 | 分层表、硬规则、ButlerDecision、TaskReport、边界均已写入 |
| [x] | A3 | 新增 ADR：管家只路由、不执行 | `docs/adr/2026-12-01-butler-routing-boundary.md` | 含 Context/Decision/Consequences/Open Questions |
| [x] | A4 | 同步当前事实与入口职责 | `docs/architecture/v5-production-architecture-2026-08.md` §3/§9、`docs/API_ENDPOINTS.md` | 两个入口标为管家层入口（C），legacy 仅测试夹具 |
| [x] | A5 | 更新文档索引 | `docs/README.md`、`docs/plans/README.md` | 可检索到 spec 与 ADR |

---

## B. P0 收敛

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | B1 | 冻结管家工具面 | `butler-runtime.ts`、`butler-extra-tools.ts`、`butler-runtime-provider.ts` | 管家层无 `read/write/edit/bash`、无 `qualityGate`、无 `delegate_to_subagent`；MCP 默认不注入，仅 `BUTLER_V5_MCP_READONLY_TOOLS` 白名单 |
| [x] | B2 | 引入 ButlerDecision | 新增 `butler-decision.ts`；改 `butler-runtime.ts` | `start_task/list_tasks/task_status/reply/clarify` 可校验；未知工具拒绝并记 `tool:...:error` |
| [x] | B3 | 幂等派发 | `butler-task.ts`、`pi-task-adapter.ts`、`butler-runtime.ts`、`butler-inbound.ts` | 同 `messageId` 派生稳定 taskId，只执行一次；无 messageId 时不承诺去重 |
| [x] | B4 | 渠道瘦身 | `routes/inbound.ts`、`routes/butler.ts`、`butler-runtime-provider.ts`、`butler-assembly.ts` | 入口只做认证/归一化/寻址；命令与短路经 `preTurn` 进入管家轮次 |
| [x] | B5 | 审批单一契约 | `pi-task-adapter.ts`、`butler-runtime.ts` | approved/denied/expired/duplicate/not-found/forbidden 可区分；跨会话拒绝；不误报已执行 |
| [x] | B6 | 任务报告最小集 | `butler-task.ts`、`pi-task-adapter.ts`、`butler-inbound.ts` | `ready/failed/blocked/dropped` 映射到通知；progress/dropped 不打扰 |
| [x] | B7 | 质量门禁改派发 | `butler-runtime.ts`、`butler-runtime-provider.ts` | `/验` 由管家规则优先，走 `start_task`；legacy 命令不再拦截规则命中 |
| [x] | B8 | 静态边界守卫 | 新增 `tests/architecture/butler-routing-boundary.test.ts` | 管家层无执行工具/第二循环；任务层不引用管家 |

---

## C. P1 能力补全（Phase 11 待启动）

> 评估结论：C1–C5 均依赖「每任务工作目录 + 有界并发」这一组基础改造，超出 Phase 10 的 P0 范围；本轮不动实现，避免在未验证并发/隔离前引入回归。

| 完成 | ID | 任务 | 主要文件 | 进入条件 |
| --- | --- | --- | --- | --- |
| [ ] | C1 | 每任务工作目录 | `pi-task-runner.ts`、`pi-native-tools.ts`、`butler-assembly.ts` | 确定 worktree/目录布局与清理策略 |
| [ ] | C2 | 有界并发 | `pi-task-runner.ts`（`GlobalAgentLock`） | C1 完成；同任务串行、不同任务有界并行 |
| [ ] | C3 | 任务跟进 | `pi-task-runner.ts`、`butler-task.ts`、`pi-task-adapter.ts` | C1 完成；结束任务可续聊 |
| [ ] | C4 | scope/constraints 透传 | `butler-task.ts`、`pi-task-adapter.ts`、`pi-task-runner.ts` | 定义约束如何影响提示与工具白名单 |
| [ ] | C5 | 结果附件 | `butler-task.ts`、`presentation-outbound.ts` | 任务结果可带附件，管家不再读工作区 |

---

## D. 测试与门禁

| 完成 | ID | 任务 | 文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | D1 | 管家决策/幂等/失败测试 | `butler-runtime.test.ts`、新增 `butler-decision.test.ts` | 决策校验、工具拒绝、质量门禁派发、失败兜底 |
| [x] | D2 | 适配器报告/审批测试 | `pi-task-adapter.test.ts` | 幂等 taskId、outcome=ready、重复审批 duplicate |
| [x] | D3 | 入口瘦身测试 | `apps/api/src/routes.test.ts`、`apps/api/src/routes/inbound-c.test.ts` | 入口行为不回退；规则回复仍 `lastRunStatus=none` |
| [x] | D4 | 架构守卫 | `tests/architecture/butler-routing-boundary.test.ts`、`dependency-direction.test.ts` | 边界锁定 |
| [x] | D5 | 全量门禁 | — | typecheck + eslint + 全量测试全绿 |

---

## E. 完成定义（DoD）

- [x] Owner 已批准 spec §10 的 D1–D7。
- [x] 管家层不再持有任何执行类能力。
- [x] 一条消息最多创建一个任务；重复入站幂等。
- [x] 审批六种结果可区分，且不误报。
- [x] 渠道入口无业务意图判断。
- [x] 任务报告可区分 ready/blocked/failed/dropped。
- [x] 架构测试锁住边界。
- [x] 文档索引、ADR、当前事实同步完成。
