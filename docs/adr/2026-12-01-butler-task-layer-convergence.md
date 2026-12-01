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
| A | `/v1/wechat/inbound` | `runButlerLoop` + `conversation-loop` + `delegate_to_subagent` → child run/outbox | 生产默认 |
| B | `/任务` 命令 / 定时 | `TaskRecord` → `runTaskGoal` → **重新进入 `runButlerLoop`** | 生产默认 |
| C | `/v1/wechat/butler/inbound` | `ButlerRuntime`（规则 × Agent）→ `ButlerTaskPort` → `PiTaskRunner` | 已实现，未 cutover |

偏离点：

1. **两个管家运行时并存**：路径 A 与 C 各有一套规则、记忆、审批接线。
2. **子代理放在管家层**：`delegate_to_subagent` 直接拉起 child run，绕过任务层。
3. **任务层反向依赖管家循环**：`runTaskGoal → runButlerLoop`，与「任务层独立运行」相反。
4. **任务工具只存在于未 cutover 的 C**：主入口 LLM 看不到 `start_task`，用户只能走 `/任务`。

证据：[API_ENDPOINTS.md](../API_ENDPOINTS.md#L51)（C 为「并行入口，未 cutover」）、
[phase3c-channel-product](../plans/active/phase3c-channel-product-2026-11-23.md#L20)（生产网关仍指向旧入口）、
[task-run.ts](../../apps/api/src/task-run.ts#L48-L58)（任务复用管家循环）。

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
- 状态：✅ 已落地（2026-12-01，`apps/api/src/presentation-outbound.ts`）。
- 验收：同一 fixture 经 A/C 产出一致的 profile 快照；audit 在 C 路径可查；现有 Phase 9 测试全绿。

### M2 — 任务执行回归任务层

- `/任务` 命令与定时触发改走 `ButlerTaskPort.start()`；`task-run-background` 改为任务端口适配器。
- `runTaskGoal → runButlerLoop` 保留在 `BUTLER_V5_TASK_LEGACY_LOOP=1` 下，仅用于回滚。
- 验收：任务创建/执行/审批/重试 E2E 走任务端口；任务路径不再调用 `runButlerLoop`；任务测试全绿。

### M3 — 子代理归属任务层

- `delegate_to_subagent` 改为 `ButlerTaskPort.start({ goal })`；child run 只在任务层内部创建。
- 验收：管家层不再产生 `ChildRunCreated`；子代理完成通知仍经统一呈现出口。

### M4 — 影子对比 + 入口切换

- 影子：同一入站消息同时送 A/C，只对比决策/回复，不产生副作用；差异记结构化日志。
- 灰度：切换 `V5_INBOUND_URL` 到 `/v1/wechat/butler/inbound`，按用户/比例放量。
- 回滚：改回 URL 即回滚，不改代码。
- 验收：影子差异率与 P0 告警达标；回滚演练通过；观察期结束。

### M5 — 清理旧路径

- 删除 `runButlerLoop` 入口分支、`runTaskGoal` 兼容 shim、A 专属通知适配；迁移测试到 C。
- 验收：无死代码；`pnpm typecheck` + 全量测试 + 文档更新。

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
