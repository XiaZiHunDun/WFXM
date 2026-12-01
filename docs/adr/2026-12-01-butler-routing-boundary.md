# ADR-0003: 管家层路由边界（只路由不执行）

- Status: Accepted
- Date: 2026-12-01
- Deciders: 项目 Owner
- 相关：[Phase 10 spec](../plans/active/phase10-layered-architecture-anchoring-2026-12-01/spec.md) · [DESIGN §1.2](../../DESIGN.md)

## Context

管家层（`ButlerRuntime`）同时承担对话、路由与执行：持有 Agent 工具循环、MCP、质量门禁和文件发送，
任务层退化为「被管家调用的工具」；渠道入口（`routes/inbound.ts`）仍在做斜杠命令与意图短路。
结果是授权咽喉分裂、派发不可幂等、审批出现两套语义、任务结果只有文本。
Phase 10 spec 已批准分层锚定：管家层 = Concierge + Router，只路由；任务层 = 唯一执行者；渠道只做协议。

## Decision

采纳 spec 的 D1–D7：

1. **D1 管家只读工具面**：允许只读任务/记忆/时间与呈现动作；禁止 `read/write/edit/bash`、质量门禁、副作用 MCP、`delegate_to_subagent`。
2. **D2 ButlerDecision**：模型工具调用只映射为 `reply` / `clarify` / `start_task` / `task_status` / `stop_task` / `approve`；`start_task` 必须带 `projectId` 与 `idempotencyKey`。
3. **D3 渠道瘦身**：斜杠命令与意图短路迁入管家层；`routes/inbound.ts` 只做协议、认证、归一化与寻址。
4. **D4 任务目录**：每任务独立目录与有界并发列入 P1；当前项目根目录记为已知限制。
5. **D5 不引入 Ticket/Subscription**：用 Task + Conversation 跟进表达。
6. **D6 一会话多任务**：允许；裸「确认」必须唯一命中，否则列出候选。
7. **D7 审批单一契约**：管家只转发 `ButlerTaskPort.approve`，用 `approvalOutcome` 区分结果；legacy ScopedGrant 仅保留旧路径，不再扩展。

任务报告最小集为 `progress / waiting / ready / blocked / failed / dropped`；P0 至少区分 `ready / failed / blocked`。

## Consequences

正向：

- 副作用只有一个出口，管家层不再能改文件/跑命令，权限模型可解释。
- 派发幂等、审批归属校验与统一呈现，使重试和跨会话操作可审计。
- 任务层拥有会话、目录、审批与恢复，多任务并行不被全局锁掩盖。

代价与风险：

- 管家层能力收窄，现有依赖 `read_file` / `run_command` / `send_wechat_file` 的对话行为需改为派发任务或呈现动作。
- 迁移期存在 legacy ScopedGrant 与 pi pending 两套审批，需按 D7 收敛。
- 渠道命令迁移期间，两条入口的命令行为需临时保持一致。

## Migration notes

- P0：工具面冻结、`ButlerDecision` 与幂等派发、渠道瘦身、审批单一契约、任务报告三态。
- P1：~~每任务目录、有界并发~~（按单项目串行场景取消）；任务跟进/续聊、scope/constraints 透传（已完成）；附件化结果（暂缓）。
- P2：后台作业生命周期、重启恢复的 queued/attention 语义、多任务公平调度。
- 每个 P0 点做「改坏即红」反向验证（重复消息、跨会话审批、副作用工具回注）。

## P1 场景调整（2026-12-01）

Owner 明确：同一时间只处理一个项目、用户有技术底子、不需要多项目/多任务并发。因此：

- 不引入每任务 worktree：任务继续在项目根目录执行，用户能直接看到改动；
- 不做有界并行：管家在 `start` 前检查同一会话是否已有 `running` 任务，有则拒绝并提示；
- 保留任务跟进：`/continue [补充要求]` 与 `continue_task` 复用最近任务，暂停任务必须先审批；
- constraints 存入任务快照并追加到每轮提示，跟进时合并新旧约束；
- 结果附件暂缓：当前场景用户可自行取文件，主动推送附件待真实需求。

## Open Questions

1. 只读 MCP 白名单的边界与评审责任人。
2. legacy ScopedGrant 的最终下线时点与数据清理方式。
3. 一会话多任务下，「确认」候选列表的交互上限。
4. 任务跟进与 `Subscription` 的边界如何在 Task 模型内表达。
