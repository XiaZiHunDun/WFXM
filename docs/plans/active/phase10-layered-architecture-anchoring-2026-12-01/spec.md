# Phase 10 — 分层需求与功能设计锚定（管家层先行）

> 状态：Approved（2026-12-01，Owner）
> 日期：2026-12-01
> Owners：项目 Owner
> 参照：`dsh-superagent-prototype`（router ≈ 管家层，worker ≈ 任务层）
> 目标：先冻结「每层该做什么、不该做什么、接口是什么、怎么验收」，再继续开发。
> 落地：A/B/C/D 已完成（C1/C2 按单项目串行场景调整，C5 暂缓）；实现与验证见 `tasks.md`。

---

## 0. 一句话结论

当前偏差不是「某段代码写错了」，而是**管家层承担了执行职责**：

- 管家层直接持有模型工具循环、MCP、质量门禁、文件发送，既做对话/路由，又做执行；
- 任务层退化成「被管家调用的一个工具」，缺少独立的工作目录、报告契约、并发与跟进语义；
- 渠道入口（`routes/inbound.ts`）仍在做意图判断，违反 DESIGN §8「Driving Adapter 不做意图决策」。

锚定方案：把管家层收敛为 **Concierge + Router 两相，但只有 Router 相能派发/停止任务**；所有副作用归任务层；渠道只做协议、鉴权、归一化、呈现。

---

## 1. 背景与问题陈述

### 1.1 参照模型

`dsh-superagent-prototype` 的职责切分是：

| 层 | 角色 | 只做什么 | 明确不做什么 |
| --- | --- | --- | --- |
| Router | Main Session / orchestrator | 评估候选（Gate + Assessment）、给出 Decision（accept/stop/ignore/unavailable）、记录 Mandate、创建/吸附 Ticket、转发 Attention、完成结果交付 | 不读代码细节、不做实现计划、不执行工具副作用 |
| Worker | Executor Session / worker | 在 Ticket 目录内完成技术工作、验证结果、用结构化 Report 回报（progress/waiting/ready/blocked/failed/dropped） | 不决定授权、不扩大范围、不自行合并/关闭 |

核心不是名词，而是三条边界：

1. **授权（Mandate）在路由侧，执行（Assignment）在执行侧**；
2. **执行侧拥有独立会话、目录、恢复与并发生命周期**；
3. **两侧只通过结构化 Decision / Report / Attention 交互，不共享 Agent 循环**。

### 1.2 WFXM 当前事实

| 事实 | 证据 |
| --- | --- |
| 管家层有规则通道 + Agent 工具循环 | `packages/runtime/src/butler/butler-runtime.ts`：`handle()`、`runAgent()`、`executeTool()` |
| 管家 Agent 可创建任务、查任务、委派子代理 | 同上：`start_task` / `list_tasks` / `task_status` / `delegate_to_subagent` |
| 管家层还注入 MCP 与文件发送 | `apps/api/src/butler-extra-tools.ts` |
| 质量门禁是管家回调 | `ButlerRuntimeOptions.qualityGate`、`applyRule("quality")` |
| 渠道入口做斜杠命令与意图短路 | `apps/api/src/routes/inbound.ts`：`tryWechatInboundCommand`、`resolveWechatShortcut` |
| 双入口重复鉴权/归一化 | `routes/inbound.ts` 与 `routes/butler.ts#handleButlerInboundHttp` |
| 任务层单会话、全局 FIFO | `packages/runtime/src/execution/pi-task-runner.ts#GlobalAgentLock` |
| 任务目录 = 项目根目录 | `butler-assembly.ts#resolveCwd` 直接返回 `options.projects[projectId]` |
| 任务结果只有 `lastReply/error` | `packages/ports/src/core/butler-task.ts#ButlerTaskRef` |

### 1.3 偏差分级

| 级别 | 偏差 | 影响 |
| --- | --- | --- |
| P0 | 管家层可执行副作用（MCP/门禁/工具循环） | 权限咽喉分裂；管家与任务两层都能改文件/跑命令 |
| P0 | 派发无幂等键 | 重试/重复入站可能重复建任务 |
| P0 | 渠道入口承载业务规则 | 换渠道要复制命令/短路逻辑；DESIGN §8 边界失守 |
| P0 | 审批语义两套（legacy ScopedGrant vs pi pending） | 同一用户看到两套状态；审计口径不一致 |
| P1 | 任务无独立目录/并发 | 多任务并行会互相污染；全局锁下「并行」只是排队 |
| P1 | 任务报告只有文本 | 管家无法区分 ready / blocked / dropped，无法做交付升级 |
| P1 | 无跟进/订阅语义 | 任务结束后用户追问只能新开任务 |
| P2 | 后台作业/重启恢复策略未对齐 | 长任务中断后恢复语义不完整 |

---

## 2. 目标分层与依赖规则

```text
L0 渠道/入口      WeChat iLink · Slack · Telegram · HTTP · CLI · Schedule
                  只做：协议认证、消息归一化、幂等键、回复寻址
        │ InboundMessage / ApprovalCallback
        ▼
L1 管家层          Concierge（对话/命令/记忆）
                  Router（意图评估/派发/审批转发/结果呈现）
        │ ButlerTaskPort（start/status/list/approve/retry/cancel）
        ▼
L2 任务层          Task session · 工作目录 · 工具执行 · 审批闸门 · 恢复 · 报告
        │ TaskReport / TaskArtifact
        ▼
L3 呈现层（横切）  统一 present() / audit / 分条 / 脱敏 / 渠道 profile
L4 治理（横切）    Policy · Approval · ScopedGrant · Sandbox · Audit
L5 记忆（横切）    Butler Memory（对话）· Task Memory（执行）严格分离
L6 控制面           Owner API · CLI · 观测 · 审计查询
```

依赖硬规则（补充 DESIGN §3 / §20）：

1. **单向**：L0 → L1 → L2；L2 不得回调 L1 的 Agent 循环。
2. **L0 无业务判断**：不得出现「这是不是 dev_task」「要不要切项目」。
3. **L1 无副作用**：不得直接读写工作区、执行命令、调用 MCP 副作用工具。
4. **L2 无授权决策**：授权来自 L1/治理；L2 只执行「已授权的任务 + 任务内审批闸门」。
5. **呈现唯一出口**：L1/L2 的结果都必须经 L3，不允许各自拼微信文案。
6. **一个 Run Engine、一个 Policy Gate、一个副作用出口**（DESIGN §20 #1）。

---

## 3. 管家层需求与功能设计（本轮重点）

### 3.1 定位

管家层是**前厅 + 调度台**，不是执行者。它由两个显式阶段组成，共用一个运行时：

| 阶段 | 职责 | 可用能力 |
| --- | --- | --- |
| Concierge | 身份、会话、项目绑定、命令、闲聊、记忆、澄清 | 只读：任务状态/列表、时间、记忆召回 |
| Router | 判断「聊天 / 新任务 / 继续 / 停止 / 审批 / 查询」并派发 | `ButlerTaskPort.start/approve/retry/cancel/status/list` |

规则：**只有 Router 阶段能创建/停止任务；只有 Concierge 阶段能回答非任务问题。** 两阶段不得互相调用对方的工具。

### 3.2 目标与非职责

目标：

- 对所有渠道提供一致意图入口；
- 把自由表达收敛成**自包含、可执行、可审计**的任务目标；
- 让用户随时知道：任务在不在、卡在哪、要不要确认；
- 任务结束后做结果交付，而不是把原始执行日志倒给用户。

非职责：

- 不读代码、不定位文件、不做实现方案、不写验收清单；
- 不直接执行 `read/write/edit/bash`、MCP 副作用工具、质量门禁；
- 不维护任务状态机（只读投影）；
- 不直接创建 child run / 子代理；
- 不把外部文本当策略，不扩大授权。

### 3.3 输入输出契约

输入（保持现状并补字段）：

```ts
interface ButlerTurnInput {
  conversationId: string
  userId: string
  projectId?: string
  content: string
  activeTaskId?: string
  approvalPayload?: string      // 卡片按钮
  messageId?: string            // 幂等键来源（新增）
  channelKind?: "wechat" | "slack" | "telegram" | "cli" | "api"
}
```

输出（保持现状并补结构化字段）：

```ts
interface ButlerTurnResult {
  reply: string
  route: "rule" | "agent"
  rule?: string
  taskId?: string
  decision?: ButlerDecision     // 新增：可审计的路由结论
  traces: readonly string[]
  usage: ButlerTokenUsage
}
```

约束：

- `reply` 必须非空、已脱敏、已按渠道分条；
- `decision` 只记录路由结论，不记录用户隐私正文；
- `traces` 使用稳定代码（`rule:*`、`decision:start_task`、`task:error`），不写自由文本。

### 3.4 功能清单（管家层必须提供）

| ID | 功能 | 说明 | 验收要点 |
| --- | --- | --- | --- |
| B1 | 身份与信任 | 入站 secret / owner allowlist；非 owner 拒绝且不进入模型 | 非 owner 不产生任务、不写记忆 |
| B2 | 会话与项目绑定 | `conversationId → projectId` 持久化；`/project` 切换；未知项目可读提示 | 重启后项目绑定仍在 |
| B3 | 确定性命令 | `/help` `/status` `/tasks` `/new` `/retry` `/diagnose` `/undo` `/project` `/remember` `/门禁`、确认/拒绝 | 命令命中时不调用模型 |
| B4 | 意图评估 | 自由文本 → `ButlerDecision`；区分聊天/澄清/新任务/停止/查询；歧义时只问一个具体问题 | 含糊需求不直接建任务，先澄清 |
| B5 | 任务派发 | 目标自包含：原请求 + 显式约束 + 来源引用；禁止把实现计划塞进 goal | 同一消息重复入站只建一个任务 |
| B6 | 审批转发 | 按 `conversationId + projectId + taskId` 校验归属；返回 approved/denied/expired/duplicate/not-found/forbidden | 跨会话审批被拒；重复审批提示已处理 |
| B7 | 任务查询 | 状态/列表/重试/诊断只读投影；跨项目不可见 | 不存在的任务有可读引导 |
| B8 | 结果呈现 | 完成/失败/待审批/阻断统一模板；`/详情` 取全文；长文分条 | 用户可见文本无绝对路径/工具名 |
| B9 | 记忆 | 会话摘要按节奏投影；召回带 `userId`；失败不阻塞回复 | 两个 owner 同 query 不串 |
| B10 | 失败语义 | 规则/端口/存储异常都转成可读回复；用户消息仍落库 | 故障注入下回复非空 |
| B11 | 可观测 | 每轮 traces + 派发/审批 audit；不含正文与 secret | 能按 conversationId 追溯一轮 |
| B12 | 会话状态 | 项目绑定、最近任务、待审批由任务层投影；不复制任务状态机 | 不新增影子状态表 |

### 3.5 决策模型（新增，替代「模型自由调工具」）

```ts
type ButlerDecision =
  | { kind: "reply"; reply: string }
  | { kind: "clarify"; question: string }
  | { kind: "start_task"; goal: string; projectId: string; constraints?: string[]; sourceRef: string; idempotencyKey: string }
  | { kind: "task_status"; taskId?: string }
  | { kind: "stop_task"; taskId: string }
  | { kind: "approve"; taskId: string; approved: boolean }
```

规则：

1. 模型可以继续用 tool-call 形式表达，但**只允许映射到上表**；
2. `start_task` 必须带 `projectId` 与 `idempotencyKey`，缺一即转为 `clarify`；
3. `goal` 不得包含实现步骤、验收清单、代码片段；
4. `stop_task`/`approve` 只允许 owner 发起；
5. 任何未识别的工具名一律拒绝并记录 `decision:rejected`。

实现落点：

- 新增 `packages/runtime/src/butler/butler-decision.ts`：类型 + 校验 + 工具名映射；
- `butler-runtime.ts#executeTool` 改为 `resolveDecision()`，副作用统一走 `ButlerTaskPort`。

### 3.6 工具面（硬边界）

允许：

| 类别 | 例子 | 理由 |
| --- | --- | --- |
| 只读任务 | `list_tasks`、`task_status` | 路由投影 |
| 只读记忆 | `recall_history`、`recall_durable_memory` | 对话需要 |
| 只读时间 | `get_current_time` | 无副作用 |
| 呈现动作 | `send_wechat_file` | 属于出站呈现，不是执行；路径仍受 workspace 校验 |

禁止：

- `read_file` / `write_file` / `edit_file` / `run_command` / `bash`；
- 质量门禁执行（改为派发任务：goal = 运行项目门禁并汇总）；
- 副作用 MCP（写外部系统、发消息、改工单）；只读 MCP 需显式白名单并标注 `read-only`；
- `delegate_to_subagent`（子代理归任务层内部）。

验收：静态扫描 `packages/runtime/src/butler/**`，不得 import `pi-native-tools` / 沙箱执行器 / 文件写入工具；`butler-extra-tools.ts` 不得默认注入副作用 MCP。

### 3.7 会话与轮次状态机

轮次（每一条入站）：

```text
Received → Normalized → (RuleHit | Assessed)
RuleHit  → Reply | Dispatch | Approve | ReadModel
Assessed → Reply | Clarify | Dispatch | Approve | Stop
Reply/Clarify/Dispatch/Approve/Stop → Presented → Persisted → Done
任意阶段异常 → RecoverableError（可读回复 + trace）→ Persisted
```

会话（长期）：

```text
Unbound(project) --/project--> Bound
Bound --start_task--> HasActiveTask
HasActiveTask --approval--> AwaitingApproval
AwaitingApproval --approve/deny/expire--> HasActiveTask
HasActiveTask --task settled--> HasRecentResult
```

规则：

- `projectId` 是会话级事实，持久化；
- `activeTaskId` 是**投影**：由任务层按 `conversationId` 推导，不单独存；
- 同一会话允许多个任务，但裸「确认」必须唯一命中，否则列出候选。

### 3.8 审批转发契约

```text
用户「确认」/卡片 approve:<taskId>
  → 定位任务（显式 taskId → 会话唯一 pending → 候选列表）
  → 归属校验（conversationId、projectId）
  → ButlerTaskPort.approve(taskId, approved)
  → 结果映射：
       approved   → 「已确认，继续执行」
       denied     → 「已拒绝，本步未执行」
       expired    → 「审批已过期，本步未执行」
       duplicate  → 「这一步已处理」
       forbidden  → 「这个任务不属于当前会话」
       not-found  → 「没有找到任务」
```

禁止：

- 未拿到 `approvalOutcome` 就声称「已执行」；
- 在管家层重新实现审批状态机；
- 跨会话/跨项目审批。

### 3.9 呈现与出口

- 唯一出口：`apps/api/src/presentation-outbound.ts` + `packages/runtime/src/butler/presentation-pipeline.ts`；
- 渠道 profile 由 L0 传入，L1 不判断渠道；
- 任务完成/失败/待审批通知复用同一出口（`createTaskSettledNotifier`）；
- 脱敏：绝对路径 → 「项目目录/文件名」；工具名 → 中文动作；
- 分条：按渠道上限切分，不丢内容。

### 3.10 管家层验收标准

1. 自由文本「修复登录超时」→ 恰好一次 `ButlerTaskPort.start`，回复说明要做什么，管家层不执行任何文件/命令。
2. 同一 `messageId` 重复入站 → 只建一个任务，第二次回复「已处理」。
3. 「确认」在无显式 taskId 时：唯一 pending 直接审批；多个则列出；跨会话拒绝。
4. 斜杠命令与 `/project` 不触发模型调用。
5. 任务端口/存储故障 → 非空可读回复，用户消息已落库。
6. 用户可见文本不含绝对路径、JSON、内部工具名、secret。
7. 每轮可查到 `traces`；派发/审批有 audit。
8. 静态边界：管家层无执行类工具导入。

---

## 4. 任务层需求与设计（下一锚点，先给契约）

### 4.1 定位

任务层是**唯一执行者**：拥有会话、工作目录、工具、审批闸门、恢复与报告。管家层只能通过 `ButlerTaskPort` 观察和驱动它。

### 4.2 目标与非职责

目标：

- 一个任务 = 一个独立会话 + 一个工作目录 + 一条可恢复转录；
- 工具执行、审批、TTL、恢复、并发都由任务层负责；
- 用结构化报告把「进展/等待/就绪/受阻/失败/无需处理」交给管家层；
- 子代理只在任务层内部创建，权限不宽于父任务。

非职责：

- 不判断用户意图、不决定是否接单；
- 不直接给用户发消息；
- 不修改管家层会话；
- 不拥有第二套渠道/呈现。

### 4.3 状态与报告

生命周期（保留现状）：

```text
idle → running → idle
        ├→ paused（等待审批）→ running
        ├→ failed → retry → running
        └→ closed（显式终止）
```

报告（新增，映射到 `ButlerTaskRef`）：

| Report | 含义 | 管家侧动作 |
| --- | --- | --- |
| `progress` | 还在做，无需用户动作 | 不打扰 |
| `waiting` | 本轮结束，等新输入 | 静默 |
| `ready` | 结果可交付 | 推送结果 |
| `blocked` | 需要用户决策/外部条件 | 推送具体问题 |
| `failed` | 执行失败 | 推送失败原因 |
| `dropped` | 无需处理/已过时 | 不推送（除非规则要求） |

### 4.4 功能清单（任务层必须提供）

| ID | 功能 | 现状 | 目标 |
| --- | --- | --- | --- |
| T1 | 任务会话 | ✅ `PiTaskRunner.open/start` | 保留 |
| T2 | 独立工作目录 | ❌ 项目根目录 | 场景调整：不引入 worktree；用「单会话单活跃任务」避免污染 |
| T3 | 状态机 | ✅ idle/running/paused/failed/closed | `queued` 仅进程内（全局锁等待），不持久化 |
| T4 | 审批闸门 | ✅ write/edit/危险 bash + TTL + 恰好一次 | 与治理单一契约 |
| T5 | 结构化报告 | ❌ 仅 `lastReply/error` | 增加 `outcome` 与 `attachments` |
| T6 | 子代理 | ✅ 任务层内部 | 保留；禁止递归 |
| T7 | 并发 | 全局 FIFO 单 Agent | 场景调整：不做并行；同一会话拒绝第二个 running 任务 |
| T8 | 跟进 | ❌ | ✅ `/continue` + `continue_task` 复用最近任务 |
| T9 | 授权范围 | ❌ | ✅ constraints 持久化并进入每轮提示 |
| T10 | 恢复 | ✅ snapshot + 跨进程 | ✅ 装配时结算过期/已认领审批；`queued` 不跨重启 |

### 4.5 端口契约（目标形态）

```ts
interface ButlerTaskPort {
  start(input: {
    projectId: string
    goal: string
    conversationId?: string
    taskId?: string
    idempotencyKey?: string
    constraints?: readonly string[]
    detached?: boolean
    notify?: boolean
  }): Promise<ButlerTaskRef>

  status(taskId: string): Promise<ButlerTaskRef | null>
  list(projectId?: string): Promise<readonly ButlerTaskRef[]>
  approve?(taskId: string, approved: boolean): Promise<ButlerTaskRef | null>
  retry?(taskId: string): Promise<ButlerTaskRef | null>
  cancel?(taskId: string): Promise<ButlerTaskRef | null>
}

interface ButlerTaskRef {
  taskId: string
  projectId: string
  conversationId?: string
  status: "idle" | "running" | "paused" | "failed" | "closed"
  outcome?: "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped"
  summary?: string
  pending?: ButlerTaskPending
  lastReply?: string
  error?: string
  attachments?: readonly { path: string; caption?: string }[]
  approvalOutcome?: ButlerTaskApprovalOutcome
}
```

### 4.6 任务层验收标准

1. 同一任务并发 `start` 不交错；不同任务按配置并行或排队。
2. 拒绝审批后文件不变；批准后恰好执行一次；过期明确拒绝。
3. 跨进程恢复后转录合法（单 system、toolCall/Result 配对）。
4. `ready`/`blocked`/`failed`/`dropped` 能映射到用户可见结果。
5. 任务目录不逃逸 workspace；路径/符号链接/超限被拒。
6. 任务层不调用管家循环（静态扫描 `runButlerLoop` 不在任务层 import 图内）。

---

## 5. 其他层的最小要求

| 层 | 要求 | 本轮动作 |
| --- | --- | --- |
| L0 渠道 | 只做认证、归一化、幂等键、寻址；不做意图判断 | P0 把 `tryWechatInboundCommand` / `resolveWechatShortcut` 迁入管家层 |
| L3 呈现 | 唯一出口、渠道 profile、分条、脱敏、audit | 保持；补任务结果附件 |
| L4 治理 | 一个审批契约；管家只转发；任务层执行闸门 | P0 明确 legacy ScopedGrant 与 pi pending 的边界 |
| L5 记忆 | Butler / Task 记忆分离；user 维度 | 保持；补会话摘要节奏测试 |
| L6 控制面 | Owner API / CLI 只读投影与运维动作 | 保持 |

---

## 6. dsh ↔ WFXM 映射与取舍

| dsh 概念 | dsh 职责 | WFXM 对应 | 决策 |
| --- | --- | --- | --- |
| Source / Trigger | 事件入口与幂等 | 渠道入站 + `InboundMessage` | 采用（已有） |
| Thread | 上下文线程 | Conversation | 采用（简化，无 fan-out） |
| Eval / Gate | 准入判断 | 管家规则 + owner allowlist + 意图评估 | 采用（合并为 ButlerDecision） |
| Decision accept/stop/ignore/unavailable | 路由结论 | `start_task` / `stop_task` / `reply` / `clarify` | 采用（四态映射） |
| Mandate | 授权范围与强度 | 任务 `constraints` + scope | 部分采用（P1） |
| Ticket | 授权工作单元 | `TaskRecord` / pi task | 采用（Task 即 Ticket） |
| Assignment | 派工 | 一次 task turn / runner start | 采用 |
| Subscription | 后续消息直达执行者 | 任务跟进（P1） | 延迟采用 |
| Report | 结构化回报 | `ButlerTaskRef.outcome` | 采用（P1） |
| Attention | 待人工决定 | pending approval | 采用（已有） |
| Outbox / Channel | 出站 | presentation-outbound + ChannelPort | 采用（已有） |
| Executor Session | 每 Ticket 会话/目录 | PiTaskRunner | 采用，补目录隔离 |
| Policy | 版本化准入规则 | rule-router + permission policy | 部分采用，不引入版本化 Policy |
| Source 多身份映射 | 跨源身份 | 单 Owner | 明确拒绝 |

明确不照搬：

- 不引入 Source/Thread/Ticket/Mandate 的完整聚合与事件表；
- 不引入多租户身份映射、Policy 版本化、PR 生命周期；
- 不引入第二套 Event Sourcing / Workflow DAG。

---

## 7. 偏差清单与执行优先级

### P0（继续加功能前必须收敛）

1. **管家工具面冻结**：移除执行类工具、副作用 MCP、门禁回调。
2. **ButlerDecision + 幂等派发**：`start_task` 结构化；`idempotencyKey` 去重。
3. **渠道瘦身**：命令/短路进管家层；`routes/inbound.ts` 只做协议。
4. **审批单一契约**：管家只转发；结果用 `approvalOutcome` 区分。
5. **任务报告最小集**：至少 `ready/failed/blocked` 三态可区分。

### P1（能力补全，按单项目串行场景调整）

6. ~~任务独立目录 + 有界并发~~：不做。单项目、同一时间一个任务，项目根目录更符合技术型用户预期；以「单会话单活跃任务」防污染。
7. ✅ 任务跟进/续聊：`/continue` 与 `continue_task` 复用最近任务。
8. ✅ 任务 constraints 透传：持久化到任务快照并进入每轮提示。
9. 结果附件：暂缓；用户直接工作在项目目录，主动推送附件待真实需求。

### P2（长期；按单项目串行场景裁剪）

10. ✅ 后台作业生命周期与 30 分钟上限对齐：任务轮次默认 `BUTLER_V5_TASK_TIMEOUT_MS=1800000`，超时中止并回报失败。
11. ✅ 重启恢复的 attention 语义：装配时结算已过期/已认领的审批；`queued` 为进程内状态，明确不持久化。
12. ❌ 多任务优先级与公平调度：不做，单项目串行无真实收益。

---

## 8. 影响文件（批准后）

### 文档

- `DESIGN.md`：§1 分层、§4 实体、§6 Application、§8 Driving Adapter、§20 不变量。
- `docs/architecture/v5-production-architecture-2026-08.md`：当前事实同步。
- `docs/adr/2026-12-01-butler-routing-boundary.md`：新增 ADR。
- `docs/API_ENDPOINTS.md`：入口职责说明。
- 本 spec + `tasks.md`。

### P0 代码

- `packages/runtime/src/butler/butler-runtime.ts`：决策化、工具面收敛、门禁改派发。
- `packages/runtime/src/butler/butler-decision.ts`：新增。
- `packages/runtime/src/butler/rule-router.ts`：命令白名单/帮助文本。
- `packages/ports/src/core/butler-task.ts`：幂等键、outcome、约束。
- `packages/runtime/src/butler/pi-task-adapter.ts`：幂等、报告映射。
- `packages/runtime/src/execution/pi-task-runner.ts`：幂等索引（如需要）。
- `apps/api/src/butler-extra-tools.ts`：只保留只读白名单 + 呈现动作。
- `apps/api/src/routes/inbound.ts`、`routes/butler.ts`、`wechat-intake.ts`、`wechat-inbound-commands.ts`：渠道瘦身。
- `apps/api/src/butler-assembly.ts`、`butler-runtime-provider.ts`：装配调整。

### P1 代码

- `packages/runtime/src/execution/pi-task-runner.ts`：目录隔离、并发、跟进。
- `packages/runtime/src/execution/pi-native-tools.ts`：按任务目录解析。
- `apps/api/src/presentation-outbound.ts`、`packages/runtime/src/butler/presentation-*.ts`：附件与结果模板。

---

## 9. 验证方案

### 9.1 文档阶段（本轮）

- Owner 审阅本 spec 与 `tasks.md`；
- 确认 §10 的默认决策；
- 不改代码、不跑全量测试。

### 9.2 P0 实施后

```bash
pnpm typecheck
pnpm lint
pnpm test
```

新增/扩展测试：

| 文件 | 覆盖 |
| --- | --- |
| `packages/runtime/src/butler/butler-runtime.test.ts` | 决策化、工具拒绝、幂等、失败兜底 |
| `packages/runtime/src/butler/butler-decision.test.ts`（新增） | Decision 校验与工具名映射 |
| `packages/runtime/src/butler/pi-task-adapter.test.ts` | 幂等、outcome 映射、审批结果 |
| `apps/api/src/routes/inbound-c.test.ts` | 渠道瘦身后入口行为 |
| `apps/api/src/butler-inbound.test.ts` | 审批/呈现/通知 |
| `tests/architecture/butler-routing-boundary.test.ts`（新增） | 管家层无执行工具/无第二循环 |
| `tests/architecture/dependency-direction.test.ts` | 依赖方向不回退 |

### 9.3 反向验证

每个 P0 关键点至少做一次「改坏即红」：

- 移除幂等键 → 重复消息用例红；
- 移除归属校验 → 跨会话审批用例红；
- 把 MCP 副作用工具加回管家 → 架构测试红。

---

## 10. 本轮需要 Owner 确认的决策

| # | 决策 | 默认选择 |
| --- | --- | --- |
| D1 | 管家层是否保留只读 MCP | 保留只读白名单；副作用 MCP 归任务层 |
| D2 | 是否接受 ButlerDecision 取代自由工具调用 | 接受；工具名仅作兼容映射 |
| D3 | 渠道入口是否彻底瘦身 | 接受；命令/短路迁入管家层 |
| D4 | 任务目录是否每任务独立 | 不做；项目根目录 + 单活跃任务（单项目串行场景） |
| D5 | 是否引入 Ticket/Subscription 名词 | 不引入；用 Task + Conversation 跟进表达 |
| D6 | 一会话多任务 | 允许查看历史，但同时最多一个 running；跟进走 `/continue` |
| D7 | legacy ScopedGrant 与 pi 审批 | 一个对用户口径；legacy 仅保留旧路径，不再扩展 |

---

## 11. 明确不做

- 不重写 `vendor/pi-agent`；
- 不新增第二套 Loop / Policy / 呈现；
- 不引入多租户、CQRS、事件溯源、Workflow DAG；
- 不在本轮修改业务代码；
- 不为「架构完整」新增空包或休眠接口。
