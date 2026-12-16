# ADR-0002: 管家层与任务层收敛（路径 C）

- Status: Accepted
- Date: 2026-12-01
- Deciders: 项目 Owner
- 相关：Phase 9 呈现层（`docs/plans/active/phase9-butler-presentation-2026-12-01/spec.md`）

## Context

目标架构是「微信通道 → 管家层 → 任务层」，两层不共享 Agent 循环：
管家层负责对话、规则、任务分配与审批转发；任务层用 pi 原生内核独立执行、独立恢复
（[wfxm-agent-runtime.html](../architecture/wfxm-agent-runtime.html#L654-L664)、[L777-L815](../architecture/wfxm-agent-runtime.html#L777-L815)）。

当前实现有三条并行路径：

| 路径 | 入口 | 执行机制 | 状态 |
| --- | --- | --- | --- |
| A | `/v1/wechat/inbound`（M5 前） | `runButlerLoop` + `conversation-loop` + `delegate_to_subagent` → child run/outbox | 微信入口已下线；仅 cli/channel/schedule 与 legacy 测试路由 |
| B | `/任务` 命令 / 定时 | `TaskRecord` → `runTaskGoal` → **任务端口**（定时仍走 `runButlerLoop`，M2b） | 生产默认 |
| C | `/v1/wechat/inbound` | `ButlerRuntime`（规则 × Agent）→ `ButlerTaskPort` → `PiTaskRunner` | ✅ 生产微信入口（M5） |

偏离点：

1. **两个管家运行时并存**：路径 A 与 C 各有一套规则、记忆、审批接线。
2. **子代理放在管家层**：`delegate_to_subagent` 直接拉起 child run，绕过任务层。
3. **任务层反向依赖管家循环**：`runTaskGoal → runButlerLoop`，与「任务层独立运行」相反。
4. **任务工具只存在于未 cutover 的 C**：主入口 LLM 看不到 `start_task`，用户只能走 `/任务`。

证据：[API_ENDPOINTS.md](../API_ENDPOINTS.md#L51)（C 为「并行入口，未 cutover」）、
[phase3c-channel-product](../plans/active/phase3c-channel-product-2026-11-23.md#L20)（生产网关仍指向旧入口）、
[task-run.ts](../../apps/api/src/task/run.ts#L48-L58)（任务复用管家循环）。

Phase 9 的呈现/审计/通知链目前接在路径 A 的出口与 subagent 通知上，若继续双轨，cutover 时需再实现一遍。

## Decision

以**路径 C** 为唯一目标形态收敛：

```
微信通道
  → ButlerRuntime（规则优先 + Agent 兜底）
      只负责：对话、意图、TaskBrief、审批转发、结果呈现
  → ButlerTaskPort.start/status/list/approve/retry
  → PiTaskRunner（任务层，独立循环 / 恢复 / 审批 TTL）
      子代理、MCP、工具执行都归任务层内部
```

约束：

- 管家层不得直接创建 child run；`delegate_to_subagent` 保留为兼容工具名，语义改为「创建任务」。
- 任务层不得回调管家循环；`runTaskGoal → runButlerLoop` 仅作为迁移期回滚开关保留。
- 呈现层保持渠道无关：两条路径共用同一个 `present()` / audit 出口，避免 cutover 后重接。
- 不新增长期双轨能力；迁移期新增功能只落在 C。

## Migration Plan

### M1 — 统一出站呈现（低风险）

- 把 `present()`、呈现 audit、`/详情` 引用抽成渠道无关 adapter，`ButlerRuntime` 回复与 `PiTaskRunner` 任务通知接入同一出口。
- 状态：✅ 已落地（2026-12-01，`apps/api/src/butler/presentation-outbound.ts`）。
- 验收：同一 fixture 经 A/C 产出一致的 profile 快照；audit 在 C 路径可查；现有 Phase 9 测试全绿。

### M2 — 任务执行回归任务层

- `/任务` 命令与 owner `/tasks/:id/run` 改走 `ButlerTaskPort.start()`；`task-run-background` 继续负责通知与去重。
- `runTaskGoal → runButlerLoop` 保留在 `BUTLER_V5_TASK_LEGACY_LOOP=1` 下，仅用于回滚。
- 状态：✅ 已落地（2026-12-01）。
  - pi task id 直接复用 `TaskRecord.id`（端口 `start({ taskId })`），无需 schema 变更。
  - `PiTaskRunner` 会话落 `DrizzlePiTaskSessionStore`，重启后 `/确认` 仍可找回。
  - `/确认`、`拒绝` 经 `tryPiTaskApproval` 转发 `ports.approve()`；legacy waiting step 优先，避免两套审批互抢。
  - 暂停任务的通知使用 `confirm` 模板，永不压缩。
- 边界：cron `schedule-run` 不基于 `TaskRecord`，且需要工具白名单/`quietSuccess`，暂留 legacy 循环，列为 M2b。
- 验收：`/任务` 创建/执行/审批/拒绝 E2E 走任务端口；任务路径不再调用 `runButlerLoop`；任务测试全绿。

### M3 — 子代理归属任务层

- `delegate_to_subagent` 改为 `ButlerTaskPort.start({ goal })`；child run 只在任务层内部创建。
- 验收：管家层不再产生 `ChildRunCreated`；子代理完成通知仍经统一呈现出口。
- 状态：✅ 已落地（2026-12-01）。
  - `PiTaskRunner` 内建 `delegate_to_subagent`：根任务可见，子任务不可见（禁止递归）。
  - 子任务带 `parentTaskId` / `capabilities`，落在 `PiTaskSessionSnapshot`（无 schema 迁移）。
  - 能力白名单映射到 pi 工具子集（`read_file → read/grep/find/ls` 等），非法能力拒绝且不建子任务。
  - 子任务继承父任务 `conversationId`，经 `onSettled` → 统一呈现出口通知。
  - C 管家 `delegate_to_subagent` 优先 `tasks.start()`；provider 默认不再注入旧 subagent port。

### M4 — 影子对比 + 入口切换

- 影子：同一入站消息同时送 A/C，只对比决策/回复，不产生副作用；差异记结构化日志。
- 灰度：切换 `V5_INBOUND_URL` 到 `/v1/wechat/butler/inbound`，按用户/比例放量。
- 回滚：改回 URL 即回滚，不改代码。
- 验收：影子差异率与 P0 告警达标；回滚演练通过；观察期结束。
- 状态：✅ 已落地（2026-12-01），后由 M5 收敛为单一入口。
  - 影子期实现 `BUTLER_V5_SHADOW=1`（A 回复后异步 C `dryRun`，5s 超时，不落库/建任务/投递）。
  - 差异分类 `match/reply-diff/route-diff/task-diff`，日志不含正文。
  - Owner 决策（M5）不再等待观察期阈值，直接收敛；影子代码随 M5 删除。

### M5 — 清理旧路径

- 删除 `runTaskGoal` 兼容 shim、A 的微信主入口分支、子代理旧链；测试迁移到 C。
- 验收：无死代码；`pnpm typecheck` + 全量测试 + 文档更新。
- 状态：✅ 已落地（2026-12-01，Owner 决策「最终形态是 C，立即执行」）。
  - `/v1/wechat/inbound` 现在是 C 入口：鉴权 → 斜杠命令 → 规范化/`ConversationStarted` → 意图短路 → `butler.handle` → digest/snapshot → present/audit；响应保留 `{conversationId,turnId,reply,meta}`。
  - 保留用户能力：斜杠命令（`/任务` 等）、`dev_session`/`switch_project`/`task_digest` 短路、session-open digest、session snapshot、呈现 profile、MCP 工具与 `send_wechat_file`（经 `ButlerRuntime.extraTools` 注入）。
  - 媒体 intake 不在该入口（`/v1/channel/inbound` 保留，未改动）。
  - `runButlerLoop` 仍服务 `cli-run`、`channel-inbound`（Slack/Telegram/generic）与 `schedule-run`（M2b）。
  - 子代理旧链（worker/outbox/delegate-runtime/WS）删除；`ChildRunCreated` 不再由管家层产生。
  - 测试夹具例外：`BUTLER_V5_LEGACY_INBOUND=1` 时注册 `/v1/wechat/legacy/inbound`（仅 acceptance/回归用，生产默认不存在）。
    > M2b（2026-12-16）已补齐 per-run 工具白名单并删除 legacy 骨架，该测试夹具路由与 `BUTLER_V5_LEGACY_INBOUND` 一并移除；acceptance 改跑 C 入口。
  - 影子代码（`shadow-compare`/`shadow-metrics`）与 `BUTLER_V5_SHADOW` 删除。
  - `BUTLER_V5_TASK_LEGACY_LOOP` 删除；`task-run` 只走任务端口。

## Consequences

正向：

- 单一管家运行时，规则/记忆/审批只维护一套。
- 任务层恢复独立循环与恢复能力，子代理、MCP 边界清晰。
- Phase 9 呈现层一次接入、两条路径复用。

代价与风险：

- 迁移期仍需同时运行两套，测试和运维成本短期上升。
- A/C 的行为差异（规则、记忆、审批语义）可能在影子期暴露，需要逐条对齐。
- 切换窗口内若有未迁移的 `/任务` 依赖，需保留回滚开关。

## Open Questions

1. 子代理是否长期保留为任务层内的独立 child run，还是最终被「任务步骤」完全吸收？
2. `/任务` 斜杠命令在 C 下是否保留同样文案与状态机（当前 TaskRecord 与 ButlerTaskRef 字段不完全一致）。
3. 影子对比的差异阈值、观察期长度与责任人。
