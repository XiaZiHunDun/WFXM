# Phase 10 — 分层锚定任务清单

> 依据：[`spec.md`](./spec.md)（2026-12-01 已批准）
> 状态：A / B / C / D / E 完成（C5 暂缓，E5 不做）
> 验证：`pnpm typecheck`、`pnpm exec eslint packages/ apps/ tests/ --ext .ts --max-warnings 0`、`pnpm test` 全绿。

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

## C. P1 能力补全（已完成；C5 暂缓）

> 场景调整（2026-12-01）：Owner 明确「同一时间只处理一个项目、不需要多项目/多任务并发」，因此 C1/C2 不做 worktree 与并行调度，改为「项目根目录 + 单会话单活跃任务」；C3/C4 落地；C5 暂缓。

| 完成 | ID | 任务 | 场景调整 | 主要文件 |
| --- | --- | --- | --- | --- |
| [x] | C1 | 工作目录 | 不做每任务 worktree：技术型单项目用户需要直接看到项目根目录改动；由「单活跃任务」避免互相污染 | `butler-assembly.ts`（保持 project root） |
| [x] | C2 | 并发 | 不做有界并行：`start` 前检查同一会话是否已有 `running` 任务，有则拒绝并提示 | `butler-runtime.ts` |
| [x] | C3 | 任务跟进 | `/continue [补充要求]` 与 `continue_task` 工具复用最近任务；暂停任务必须先审批 | `butler-task.ts`、`pi-task-adapter.ts`、`butler-runtime.ts`、`rule-router.ts` |
| [x] | C4 | constraints 透传 | 约束存入任务快照并追加到每轮提示；跟进时合并新旧约束 | `pi-task-session.ts`、`pi-task-runner.ts`、`pi-task-adapter.ts` |
| [ ] | C5 | 结果附件 | 暂缓：当前用户直接工作在项目目录，可自行取文件；任务结果主动推送附件还涉及渠道文件投递与安全校验，等真实需求再开 | `butler-task.ts`、`presentation-outbound.ts` |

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

## E. P2 收尾（按单项目串行场景调整）

| 完成 | ID | 任务 | 主要文件 | 说明 |
| --- | --- | --- | --- | --- |
| [x] | F1 | 无 messageId 的稳定幂等键 | `apps/api/src/channel-inbound.ts` | 通用渠道 butler 路径透传归一化 `idempotencyKey`：传输层无消息 ID 时用「内容指纹 + 60s 窗口」，重投不新建任务，窗口外重复仍可执行 |
| [x] | F2 | 任务轮次 30 分钟上限 | `apps/api/src/butler-assembly.ts`、`docs/ENV.md` | 默认 `BUTLER_V5_TASK_TIMEOUT_MS=1800000`，与审批窗对齐；超时中止并回报失败；`<=0` 关闭 |
| [x] | F3 | 重启恢复：审批 attention | `packages/runtime/src/execution/pi-task-runner.ts`、`apps/api/src/butler-assembly.ts` | 装配时扫描 `paused` 任务：已认领（`decidedAt`）的步骤不重跑，过期审批结算为「审批已过期，本步未执行」；仍有效的审批保持等待 |
| [x] | F4 | `queued` 语义 | — | 明确不做持久化：`queued` 是进程内全局锁等待标志，重启即消失；单项目串行下不存在跨进程排队，恢复只需快照 + 审批 TTL |
| [ ] | F5 | 多任务优先级/公平调度 | — | 不做：同一时间只有一个项目、一个活跃任务；引入调度器没有真实收益 |

---

## F. 完成定义（DoD）

- [x] Owner 已批准 spec §10 的 D1–D7。
- [x] 管家层不再持有任何执行类能力。
- [x] 一条消息最多创建一个任务；重复入站幂等。
- [x] 审批六种结果可区分，且不误报。
- [x] 渠道入口无业务意图判断。
- [x] 任务报告可区分 ready/blocked/failed/dropped。
- [x] 架构测试锁住边界。
- [x] 文档索引、ADR、当前事实同步完成。
- [x] 单会话同时最多一个 running 任务。
- [x] `/continue` 可复用最近任务；暂停任务不被跟进绕过。
- [x] constraints 随任务持久化并进入每轮提示。
