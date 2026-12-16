# Phase 19 — 管家层输入场景、业务逻辑与 Preset 设计

> 状态：设计完成，已定收敛方向（2026-12-16：双轨收敛，`ButlerRuntime` 为唯一执行骨架）
> 日期：2026-12-16
> 范围：`packages/runtime/src/butler/*`、`apps/api/src/butler/*`、`apps/api/src/wechat/*`、`packages/ports` 管家契约
> 方法：静态阅读现有实现 + 既有测试比对；只写有代码证据的结论，不确定项标「待验证」
> 说明：本文只写需求与设计；实现另开 `tasks.md`

---

## 0. 一句话结论

管家层不缺功能，缺的是**一张输入登记表**和**一个 preset 组装器**：

- 命令判定分散在 `preTurn`、`rule-router`、13 个 `try*Command`、`intake` 正则四处，优先级靠调用顺序隐式表达；
- 系统提示词两套（`ButlerRuntime` 走 `DEFAULT_BUTLER_SYSTEM_PROMPT` + 分节拼接，legacy 走 `buildWechatInboundMessages`），工具面也两套；
- loop、记忆、hook 都已有可用的骨架，butler-runtime.ts 已 1912 行（>1200 门禁的 legacy 基线），**新逻辑不能再往里加**。

所以本期的目标不是加命令，而是把“场景 → 判定 → 处理 → 出站”固化成可枚举、可测试、可配置的 preset。

**已定方向（2026-12-16）**：双轨收敛。`ButlerRuntime` 成为唯一执行骨架，`runButlerLoop` + RunEngine 降级为迁移期兼容壳，能力按 §1.3 的映射表逐项收编后下线；不做“两套后端长期并存”。

---

## 1. 现状：一层两轨

### 1.1 入口矩阵

| 入口 | 位置 | 走哪条轨 | 备注 |
|---|---|---|---|
| 企微 iLink 入站 | `apps/api/src/http/routes/inbound.ts` | 默认 legacy，可切 butler | 归一化在 `packages/adapters/src/wechat/ilink-inbound.ts` |
| HTTP 管家入口 | `apps/api/src/http/routes/butler.ts`（`POST /v1/wechat/butler/inbound`） | butler | 带 receipt 去重与 lease |
| 通用渠道（Slack/TG/generic） | `apps/api/src/wechat/channel-inbound.ts` | 按 `engine` 开关 | `engine === "butler"` 时走 `handleButlerInbound` |
| Telegram Webhook / Slack Events | `apps/api/src/http/routes/telegram-webhook.ts`、`slack-events.ts` | 同上 | |
| Owner HTTP 控制面 | `apps/api/src/http/owner-routes/*` | 不进 agent loop | 任务、记忆、审批、产物、MCP 等 |
| CLI | `apps/api/src/bootstrap/cli-run.ts` | legacy | 直接 `runButlerLoop` |
| 定时/后台 | `reminder-worker.ts`、`schedule-worker.ts`、`weekly-digest-worker.ts`、`knowledge-watch-worker.ts` | 不进 agent loop | 到点只做出站 |
| 内部事件 | `onTaskSettled` / `onApprovalSettled` / `onProcedureSettled` | 不进 agent loop | `createTaskSettledNotifier` |

渠道引擎默认是 legacy，只有显式配置 `BUTLER_V5_CHANNEL_ENGINE=butler`（或按渠道 `BUTLER_V5_SLACK_ENGINE` / `BUTLER_V5_TELEGRAM_ENGINE`）才切 butler，见 `apps/api/src/wechat/channel-config.ts`。

### 1.2 两轨对比

| 维度 | ButlerRuntime（`engine: "butler"`） | legacy `runButlerLoop` |
|---|---|---|
| 入口 | `butler.handle()` | `runButlerLoop()` |
| 编排 | 自研 rule + 小型 agent loop（`maxIterations=5`、`maxToolCalls=8`） | RunEngine + `runConversationLoop`（可配迭代、委派上限、stuck-loop 阈值） |
| 系统提示词 | `DEFAULT_BUTLER_SYSTEM_PROMPT` + 时间/项目/记忆/摘要拼接；支持项目 `.butler/prompts/butler.md` 覆盖 | `buildWechatInboundMessages` + durable memory / project knowledge 前缀 |
| 工具面 | `session_search` + 4 个任务路由工具 + `extraTools`（skill、capability_manage、send_wechat_file、提醒、媒体、MCP 只读） | `makeWeibutlerTools`：召回 4 件套、时间、`read_file/list_dir/write_file/edit_file/run_command`、发送、提醒、MCP 全量 |
| 审批 | rule 解析裸词 + `handleApprovalCallback` + 卡片 payload | inline approval + `RunPauseForApproval` + 疲劳 checklist |
| 记忆 | `summarizeIfDue` 投影 + recall（带改写/缓存） | agent-rag recall + durable memory prefix + task memory 回报 |
| 会话存储 | `ButlerSessionStore`（butler_sessions） | 事件溯源 + relational working set |

**结论**：两条轨在“管家能不能改工作区”这一点上是矛盾的——butler 轨刻意不给 `write_file/run_command`，legacy 轨给。**已决策：以 butler 轨为准**，legacy 的写工具属于越界，收敛时从管家层移除、全部下沉任务层。

### 1.3 收敛方向与能力映射

目标形态：一条入站消息只有一条执行路径。

```
渠道 → 归一化/去重 → ButlerRuntime（preTurn → rule → approval-word → agent loop）→ presentation → 出站
                          ├─ ButlerTaskPort（任务层：改代码、跑命令、审批、子代理）
                          └─ ButlerMemoryPort（记忆）
```

RunEngine 保留的是**语义**而不是代码：它的并发冲突、终态重放、审批暂停这些保障必须抽成 butler loop 的 guard / hook，避免收敛过程丢可靠性。

| legacy 能力 | 收敛后归宿 | 处理方式 |
|---|---|---|
| RunEngine 运行态（`ActiveMainRunConflict`、`CompletedMainRunReplay`） | butler loop 的 run guard | 抽成语义，保留“并发拒绝 / 重复投递重放”行为 |
| `RunPauseForApproval` / `approval-resume` / inline approval | `ButlerTaskPort` 审批 + `approval-notice` | 审批属于任务层，管家不再自己暂停 |
| `write_file` / `edit_file` / `run_command` | 任务层工具 | 从管家层移除，符合不变式 1 |
| `delegate_to_subagent` | `start_task` / `continue_task` | 子代理只存在于任务层 |
| 召回四件套、`get_current_time`、`summarize_today`、`read_file`、`list_dir` | butler 内置工具或 `extraTools` | 只读工具迁入；是否保留 `read_file/list_dir` 见 §8-Q4 |
| 审批疲劳 checklist | `beforeTool` hook | 从硬编码 chokepoint 改为通用拦截 |
| 垃圾检测 | `beforeTurn` hook | 短路返回固定话术 |
| `compactConversationHistoryWithLlm` 历史压缩 | butler 上下文模块 | 与滚动摘要合并为单一实现，避免两套压缩 |
| 事件溯源 / working set / `backfillConversation` | 只读历史来源 | 主存仍是 `butler_sessions`，需要读适配层 |
| CLI 入口 | `butler.handle()` | `cli-run.ts` 改为薄包装 |

**迁移期的硬要求**：影子对比。同一批语料（现有微信验收语料 + 命令全集）分别跑两条轨，diff 回复、路由、任务副作用；差异必须逐条解释或修复，不能以“新轨更好”带过。

---

## 2. 输入命令场景与种类

### 2.1 九类输入（按判定优先级从上到下，命中即返回）

| # | 类别 | 典型输入 | 当前归宿 | 处理方式 |
|---|---|---|---|---|
| 0 | 传输/安全前置 | 重复投递、乱序、超长、全 emoji、渠道未授权 | `channel-inbound.ts`、inbound receipt、`butler/spam-detectors.ts` | 静默丢弃 / 固定话术，不调模型 |
| 1 | 控制面元命令 | `/help`、`/config`、`/set model …`、`/诊断`、`/日志`、`/复盘`、`/转用例`、`/周报`、`/确认记忆`、`/反馈` | `runtime-provider.ts` 的 `preTurn` → `wechat/inbound-commands.ts` | 确定性执行，零模型调用 |
| 2 | 项目上下文 | `项目`、`切到 WFXM`、`/切换 X`、`/project X` | `rule-router.ts` 的 `project` 分支 + `intake.ts` 的 `switch_project` | 改会话 `projectId`，回复确认 |
| 3 | 任务生命周期 | `新建任务：…`、`继续`、`重试`、`状态`、`任务列表`、`/详情`、`/验`、`撤销` | `rule-router` → `ButlerTaskPort`；`/详情` 走 `detail-command.ts` | 规则直连任务层；一条消息最多一个任务 |
| 4 | 审批 | `确认`、`拒绝`、`确认 2`、卡片按钮 `approve:<taskId>` | `resolveApprovalRule` + `approval-notice` + `inline-approval` | 先按会话归属筛候选；多候选给编号列表 |
| 5 | 能力/会话 | `skill X`、`capability_manage`、dev session 短语 | `preTurn` → `tryCapabilityCommand` / `dev-session-grant` | 命令式变更；安装类只创建请求 |
| 6 | 内容型业务 | 问答、生成/发送图片语音视频、提醒、文档、产物 | agent loop + `extraTools` | 模型决策，工具执行 |
| 7 | 记忆 | `记住：…`、`/纠错`、`记忆候选`、`/确认记忆` | **强制绕过 rule**，走 `memory-commands.ts` | 写候选 → 人审确认 |
| 8 | 主动/非用户事件 | 任务完成/失败、审批过期、提醒到点、周报定时、健康检查 | `onTaskSettled`、`reminder-worker`、`schedule-worker`、`weekly-digest-worker` | 只出站，不进 loop |
| 9 | 异常输入 | 未知工具、未知项目、任务层未接入、预算耗尽、模型超时 | `executeTool` catch + `formatFailureEnvelope` | 脱敏错误码 + 问题编号，不透原始异常 |

### 2.2 输入形态维度

设计 preset 时要同时考虑，不只是文本命令：

| 维度 | 取值 | 影响 |
|---|---|---|
| 内容形态 | 纯文本 / 图片 / 语音 / 文件 / 卡片回调 | 多模态 `contentParts` 只在当轮内存态，落库前剥离 |
| 确定性 | 精确命令 / 自然语言 / 指代多轮 | 命令走 rule，指代需要 `rewriteQuery` 补检索词 |
| 触发者 | 用户 / 定时器 / 内部事件 / 运维 HTTP | 只有用户输入进 agent loop |
| 粒度 | 单轮 / 多轮会话 / 长任务 | 长任务必须交给任务层，异步回执 |
| 输出约束 | 渠道 profile（长度、媒体能力、分段） | 由 presentation pipeline 统一收口 |

### 2.3 已知冲突与例外（新增命令最容易踩）

1. 记忆命令必须抢在 rule 前面，否则 `/记住` 会写进另一套长期记忆（`runtime-provider.ts` 的 `CHANNEL_MEMORY_COMMAND` 例外就是证据）。
2. `/验` 已从 legacy 迁到 rule，legacy handler 必须让位，否则同一条命令两个实现。
3. 本地路径类问题要屏蔽 MCP 工具（`inbound-butler.ts` 对 `mcp_` 前缀的过滤），否则模型会跑去读 GitHub 或 firecrawl。
4. 同一项目只允许一个 running 任务；跨项目可并行到全局上限。
5. 项目归属以渠道为准，覆盖会话里残留的旧项目（conversationId 会随项目重建）。

---

## 3. 业务逻辑

### 3.1 管线

```
渠道（企微 / TG / Slack / HTTP / CLI）
  └─ 归一化 + 去重 + 乱序防护 + 垃圾检测
       └─ 管家层
            ├─ preTurn            控制面命令 / 快捷语
            ├─ rule-router        确定性业务命令
            ├─ approval-word      裸确认 / 拒绝
            └─ agent loop
                  ├─ 上下文组装（prompt sections + recall + summary + 窗口）
                  ├─ 模型 ⇄ 工具（≤5 轮 / ≤8 次，末轮禁工具）
                  └─ finalizeReply → presentation → 出站
       ├─ 任务层 ButlerTaskPort（改代码 / 跑命令 / 审批）
       └─ 记忆 ButlerMemoryPort（外部注入，管家不直连存储）
```

### 3.2 不变式（改动时不得破坏）

1. 管家 agent 不碰工作区：`toolSpecs` 不暴露 `write_file/edit_file/run_command`。
2. 任务层绝不发消息；出站只经 `ChannelPort` 与 presentation pipeline。
3. 审批不能由模型执行：`executeTool` 对 `approve` / `stop_task` 直接返回失败。
4. 一条入站消息 ≤ 1 个任务；幂等键 = `conversationId + messageId`。
5. 项目归属以渠道为准（`projectAuthoritative`）。
6. 记忆只经 `ButlerMemoryPort`；`dryRun` 下不写、不建任务、不通知。
7. 所有回复统一过 `finalizeReply`（非空 + 截断 + 清洗）。

### 3.3 分流规则（现状）

| 条件 | 处理 |
|---|---|
| `preTurn` 返回非空 | 直接出站，落库 user + assistant 两条 |
| `matchButlerRule` 命中 | 确定性规则，`route: "rule"`，用量记 0 |
| 裸审批词 + 有候选任务 | 走审批路径，不调模型 |
| 其余 | agent loop；模型没有工具调用即收口 |
| 模型调用失败 | 错误码信封 + 问题编号，不抛给用户 |
| 工具失败 | `[error]` 前缀 → 标记 `failed`；外发类失败覆盖模型的“已发送” |

### 3.4 缺口

1. 无统一命令注册表：优先级靠调用顺序隐式表达。
2. 无取消/停止任务命令（提醒有 `cancel_reminder`，任务侧没有）。
3. 两套 prompt、两套工具面，同一条消息行为不同。
4. hook 只有 7 个固定回调，没有 `beforeTool/afterTool` 通用拦截（审批疲劳在 legacy 里是硬编码 chokepoint）。
5. 摘要自身超预算时没有降级策略，只有“折叠旧轮次”一条路。
6. 记忆写入无节流、无候选化（candidate 只在 legacy 路由侧）。

---

## 4. Preset 设计

### 4.1 系统提示词：分节组装

现状是字符串拼接：`basePrompt + 时间行 + 项目行 + 记忆块 + 摘要块`。建议改为 6 个 section，每节有 id、预算、覆盖权限：

| Section | 内容 | 预算（字符） | 可变性 | 可被项目覆盖 |
|---|---|---|---|---|
| S0 身份与边界 | 管家职责；管家 vs 任务层 vs 媒体直通；审批不由你执行 | ~1200 | 稳定（利于 prompt cache） | 是 |
| S1 运行时上下文 | 当前时间（Asia/Shanghai）、当前项目、渠道 profile | ~300 | 每轮变 | 否 |
| S2 能力目录 | 可用 Skill 列表、工具类别摘要、待审批任务摘要 | ~1200 | 每轮变 | 否 |
| S3 记忆块 | recall 结果（≤4 条） | ~800 | 每轮变 | 否 |
| S4 会话摘要 | rolling summary | ≤2000 | 低频变 | 否 |
| S5 行为契约 | 何时 start_task / 追问 / 直答；不编造状态；失败要暴露；不输出内部字段 | ~800 | 稳定 | 是 |

组装顺序固定为 `S0 → S5 → S1 → S2 → S3 → S4`（稳定段在前、变动段在后），以提升 provider 侧 prompt cache 命中率；trace 里已有 `cache:read/write` 可直接观测。

覆盖优先级：`项目 .butler/prompts/butler.md` → 注入的 `systemPrompt` → 内置默认。只允许覆盖 S0/S5，避免项目改掉运行时事实。

S0 草案（可直接落为常量）：

```
你是 WFXM 的微信管家，负责理解意图、补全必要信息、把实施类工作交给任务层。
- 能直接回答的，直接回答，不要建任务。
- 要改代码、跑命令、动工作区，必须交给任务层；你不能自己改文件。
- 生成或发送图片、语音、视频、文件，直接调用当前可用的媒体/发送工具；任务层不会把媒体发回微信。
- 不要编造任务状态；需要时先查。
- 不要输出内部字段名、JSON、工具名、绝对路径。
- 拿不准就追问一句，不要猜。
```

### 4.2 Tool：六类，按副作用划边界

| 类别 | 工具 | 副作用 | 审批 |
|---|---|---|---|
| 只读检索 | `session_search`、`recall_history`、`recall_durable_memory`、`recall_document`、`recall_project_knowledge`、`list_tasks`、`task_status`、`get_current_time`、`summarize_today`、`read_file`（受护栏）、`list_dir`（受护栏） | none / read | 否 |
| 任务路由 | `start_task`、`continue_task` | 建任务（异步） | 任务层内部审批 |
| 外发 | `send_wechat_file`、`speech_synthesize`、`image_generate`、`video_generate` | external | 可选 confirm |
| 记忆 | `remember_*`（当前仅 rule 的 remember） | write | 建议改候选 |
| 能力管理 | `skill`、`capability_manage`、`cache_clean` | write（元数据） | 安装类需请求 |
| 扩展 | MCP（默认只读白名单）、`create_reminder` / `list_reminders` / `cancel_reminder` | 视声明 | 视声明 |

权限边界（保持）：

- 管家层不暴露写工作区 / 执行 shell 的工具；
- MCP 非只读不进管家层，只读子集需显式配置 `BUTLER_V5_MCP_READONLY_TOOLS`；
- 能力中心按 `layer: "butler" | "task"` 裁剪，butler 侧有独立上限 `maxButlerTools`；
- `approve` / `stop_task` 属于主人动作，模型不可执行。

### 4.3 上下文管理

现状可用：`windowTurns=12` 原始轮次、滚动摘要、`enforcePromptBudget`（默认 24k 字符硬顶）、recall 缓存（5 分钟 / 100 条）、会话检索片段预算 1500 字符。

需要补的：

1. **预算分配表**：给 S0–S5 各定硬上限，总预算按渠道 profile 调整（微信比 HTTP 更紧）。
2. **降级顺序**：`S3 记忆条数` → `S4 摘要截尾` → `折叠最旧轮次` → `截断工具输出`。现状只有第三档。
3. **工具输出预算**：单次工具结果上限（建议 4k 字符），超限走“头 + 尾 + 省略中段”，避免一次 `read_file` 吃掉整窗。
4. **缓存友好**：稳定段（S0/S5）不要插入每轮变化的内容。

### 4.4 记忆管理

三条路径分工要写死：

| 路径 | 触发 | 写入目标 | 现状 |
|---|---|---|---|
| 显式记忆 | `记住：…` | 用户级 fact | rule 直写 `rememberUserMemory`；**已决：改为候选化**（写 candidate + 回执编号，`/确认记忆` 或 sweeper 提升） |
| 会话投影 | 每 20 条消息 `summarizeIfDue` | 用户画像 + 长期 facts | JSON 白名单 `preference/relationship/commitment/convention/note`，解析失败回退确定性摘要 |
| 召回 | 每轮 agent 前 | 只读注入 | 短查询 / 含指代才改写；改写仍空则退回最近有效记忆 |

需要补的：

- 写入节流（同一会话 N 分钟内不重复投影）；
- 候选化 + 去重（复用已有 `memory-dedup` 语义）；
- 按项目隔离召回（`session_search` 已带 projectId，recall 还没有）；
- 时效衰减 / 过期标记（「待验证」：以 agent-rag 能力为准）。

### 4.5 Loop 编排

现状：`maxIterations=5`、`maxToolCalls=8`、末轮注入 `FINAL_ITERATION_NUDGE` 禁止再调工具、迭代耗尽按“是否已成功外发”给不同收尾文案、外发失败覆盖模型的“已发送”。

建议显式化为四档路径的状态机：

```
classify(0 model)
  ├─ 直答           0 tool
  ├─ 单任务路由     1 tool（start_task / continue_task）
  ├─ 多步           2–3 tool（查状态 → 发文件 → 总结）
  └─ 长任务         交给任务层，本轮只回执
```

每步 guard：

- 重复工具调用检测（同名同参第 2 次直接拒绝）；
- 参数 schema 校验失败不重试，回灌错误说明；
- 单轮预算（迭代数 + 工具数 + 输出字符）；
- 单调用超时（模型调用已有 30s 默认）；
- 并发 run 冲突（legacy 的 `ActiveMainRunConflict` 语义要搬过来）；
- 用户打断 / 取消。

观测口径：`agent:iteration-limit` 与 `agent:final-iteration` 的触发率直接反映“多步任务被误留在管家层”。

### 4.6 Hook 扩展

把现有 7 个固定回调（`preTurn`、`extraTools`、`resolveSystemPrompt`、`onIncident`、`onTaskSettled`、`onApprovalSettled`、`onProcedureSettled`）收敛为一个接口，现有选项实现为内置 hook，保持向后兼容：

```ts
export interface ButlerHook {
  readonly name: string
  beforeTurn?(ctx: TurnCtx): Promise<TurnCtx | null>        // null = 短路
  afterRoute?(ctx: TurnCtx, route: RouteOutcome): Promise<RouteOutcome>
  beforeModel?(ctx: TurnCtx, req: ModelRequest): Promise<ModelRequest>
  beforeTool?(ctx: TurnCtx, call: ToolCall): Promise<ToolCall | ToolVeto>
  afterTool?(ctx: TurnCtx, call: ToolCall, res: ToolResult): Promise<ToolResult>
  afterTurn?(ctx: TurnCtx, result: ButlerTurnResult): Promise<ButlerTurnResult>
  onError?(ctx: TurnCtx, err: ButlerError): Promise<void>
  readonly failPolicy?: "open" | "closed"
  readonly timeoutMs?: number
}
```

hook 允许改三样东西，正好对应 preset：**prompt section**（beforeModel）、**tool 列表**（beforeTool 过滤 + 规格裁剪）、**出站文本**（afterTurn 脱敏 / 缩写）。

**失败策略（已决 2026-12-16）**：按副作用分级。默认 `open`（不阻断）；门禁类——`beforeTool` 对 `sideEffect: "write" | "external"` 与审批相关校验——默认 `closed`，失败即拒绝并给出可读原因。每个 hook 可单独覆盖，生效结果写 trace。

现有硬编码逻辑的迁移建议：

| 现有逻辑 | 迁移为 |
|---|---|
| 垃圾检测 | `beforeTurn`，返回固定话术短路 |
| 记忆召回注入 | `beforeModel`，往 S3 追加 |
| 审批疲劳 / checklist | `beforeTool`，返回 veto + 提示 |
| 本地路径屏蔽 MCP | `beforeModel`，裁剪工具列表 |
| 任务完成推送 | `afterTurn` + 内部事件 hook |

---

## 5. Tool 与扩展清单

### 5.1 已有

管家层实际可用：`session_search`、`start_task`、`continue_task`、`list_tasks`、`task_status`、`skill`、`capability_manage`、`send_wechat_file`、`create_reminder` / `list_reminders` / `cancel_reminder`、`image_understand` / `image_generate`、`speech_synthesize` / `speech_transcribe`、`video_generate`、`cache_clean`、MCP 只读子集。

legacy 额外还有：`recall_history`、`recall_durable_memory`、`recall_document`、`recall_project_knowledge`、`get_current_time`、`greet_with_time`、`summarize_today`、`read_file`、`list_dir`、`write_file`、`edit_file`、`run_command`。

按 §1.3 收敛：只读类（召回、时间、摘要、`read_file`/`list_dir`）迁入管家层；写类（`write_file`/`edit_file`/`run_command`）不下沉到管家，直接归任务层；`greet_with_time` 属于体验糖，收敛时合并进 `get_current_time` 或直接删除。

**只读工具准入（已决 2026-12-16）**：`read_file` / `list_dir` 放开给管家层，但必须先补齐三条护栏——敏感文件拒绝清单（`.env*`、密钥/证书、`.butler` 凭据等）、单文件大小上限、输出字符预算；写工具与 `run_command` 永不下放。现状 `read_file` 只有 workspace 逃逸防护，没有拒绝清单，直接放开会把 `.env` 内容回显到渠道。

### 5.2 建议新增（按批次）

| 批次 | 工具 | 为什么需要 |
|---|---|---|
| P0 | `cancel_task` / `stop_task` | 任务侧唯一缺失的生命周期动作，目前只能等 |
| P0 | `project_status` | `诊断` 是规则实现，agent 侧没有等价只读工具 |
| P0 | `task_log`（尾部 N 行 / 失败摘要） | `/详情` 只给完整回复，排障需要日志切片 |
| P1 | `diff_summary`（改动文件 + 行数 + 关键 diff） | 任务完成后“汇报”质量的核心 |
| P1 | `memory_candidates` / `confirm_memory` | 把 rule 直写改成候选 + 人审 |
| P1 | `list_pending_approvals` | 多任务场景“确认 2”需要可枚举 |
| P1 | `tool_help`（工具 / 能力自省） | 模型不知道自己有什么，容易空转 |
| P2 | `browser_*`、`web_fetch/search` | 任务层已有，管家层按需只读暴露 |
| P2 | MCP 写操作（带审批） | 现在只能全禁，粒度太粗 |

### 5.3 描述符与网关（预留）

不要继续直接加 `ButlerExtraTool`，先加描述符 + 网关，否则权限、预算、审计会继续散落。

```ts
export interface ButlerToolDescriptor extends ButlerToolSpec {
  layer: "butler" | "task" | "both"
  sideEffect: "none" | "read" | "write" | "external"
  requiresApproval?: boolean
  idempotent?: boolean
  maxCallsPerTurn?: number
  timeoutMs?: number
  outputBudgetChars?: number
  scopes: readonly ("turn" | "session" | "project" | "owner")[]
}
```

`ToolGateway` 统一负责五件事：

1. 白名单 / 能力上限裁剪（`layer`、`projectId`、`subagent`）；
2. 参数 schema 校验；
3. 预算与超时（轮次、单轮调用数、单调用超时）；
4. 审计与 incident（失败落问题编号）；
5. 输出截断与脱敏。

落地后“新增工具”= 一条描述符 + 一个 executor，不再需要改 `toolSpecs` 与 `executeTool` 两处 switch。

---

## 6. 落地顺序与验收

收敛是主线，preset 重构是载体；每一步都要求两条轨的可比性可验证。

| 步骤 | 内容 | 关键文件 | 验收 |
|---|---|---|---|
| 1 | 统一命令注册表：preTurn + rule-router + 13 个 `try*Command` 收成一张表（含 legacy handler） | 新增 `butler/command-registry.ts` | 现有 40+ 条命令输出与现状一致；`/help` 与表一致；legacy 入口改为查表 |
| 2 | Prompt 组装器：S0–S5 分节 + 预算 + 覆盖优先级 | 新增 `butler/prompt-builder.ts` | 与现状等价；分节预算生效；cache 读命中不下降 |
| 3 | Loop guard + Hook：把 RunEngine 的并发冲突、终态重放、审批暂停抽成语义 | 新增 `butler/hooks.ts`、`butler/run-guard.ts` | 并发第二条消息被拒文案正确；重复投递重放；hook 超时/失败策略有测试 |
| 4 | 工具面收敛：只读工具迁入 + 写工具从管家移除 + 描述符/网关 | 新增 `butler/tool-descriptor.ts`、`butler/tool-gateway.ts` | 管家层无写工具；MCP/媒体/提醒/skill 全走网关；越权调用被拦 |
| 5 | 记忆与上下文单实现：候选化、去重、降级顺序 | `butler-runtime.ts` 减行 + 新模块 | 同一会话不重复投影；摘要超预算有降级；两套压缩合并为一套 |
| 6 | 入口收敛：`channel-inbound` 去掉 engine 分支、`cli-run` 改薄包装 | `apps/api/src/wechat/channel-inbound.ts`、`bootstrap/cli-run.ts` | 所有渠道只走 `ButlerRuntime`；`BUTLER_V5_*_ENGINE` 退化为兼容开关 |
| 7 | 影子对比与 legacy 下线 | 验收语料 + 测试 | 语料 diff 全部解释/修复；legacy 文件删除或标记 deprecated；补 P0 工具 |

顺序理由：先消除“命令判定散落”，再消除“prompt 拼接散落”，然后才把 RunEngine 的可靠性语义搬进 loop，最后才动渠道入口——否则入口先切会放大不可比范围。

P0 工具（`cancel_task`、`project_status`、`task_log`）放在第 7 步之前插入，避免 legacy 下线后能力回退。

---

## 7. 门禁与风险

**硬门禁**

- `packages/runtime/src/butler/butler-runtime.ts` 已 1912 行（>1200 门禁的 legacy 基线），**只能减不能增**；`packages/runtime/src/execution/pi-task-runner.ts` 同理（1576 行）。
- 新文件每个 <1200 行；butler-runtime 只做编排，实现下沉。
- 每条：`pnpm format:check`、`pnpm lint`、`pnpm typecheck`、`pnpm typecheck:scripts`、`pnpm audit:tests:ci`（内部断言预算 57 不得超）、`pnpm test`。

**风险**

| 风险 | 说明 | 缓解 |
|---|---|---|
| 收敛期行为漂移 | 同一条消息在两条轨行为不同，切换时 owner 会感知 | 命令表统一后逐条影子对比；渠道灰度按 channel 维度放量 |
| 可靠性回退 | RunEngine 的并发/重放/审批语义没搬全就删代码 | 先抽 `run-guard` 并补故障注入测试，再下线 |
| 命令抢词 | 记忆命令、`/验`、切换项目已有先例 | 注册表显式声明 `priority` 与 `bypass` |
| prompt 改坏行为 | 分节后模型收口习惯可能变化 | 先等价重构，再用既有验收语料对比 |
| hook 滥用 | 任意 hook 改 prompt / tool 会造成不可解释行为 | 只允许改声明字段；`failPolicy` 显式；trace 记录每次 hook 生效 |

---

## 8. 决策与待决事项

- **Q1 双轨收敛策略 —— 已决（2026-12-16）**：收敛到 `ButlerRuntime` 单骨架（原方案 B）。legacy `runConversationLoop` + RunEngine 退化为迁移期兼容壳，按 §1.3 映射表逐项收编后下线。约束：
  - RunEngine 的并发冲突、终态重放、审批暂停必须先抽成语义再删代码；
  - 写工具不迁入管家层，直接归任务层；
  - 迁移期必须跑影子对比，差异逐条解释；
  - 删除 legacy 放在最后一步，且单独提交、可回滚。
- **Q2 hook 失败默认策略 —— 已决（2026-12-16）**：按副作用分级。默认 `open`；门禁类（`beforeTool` 对 write/external 与审批校验）默认 `closed`，失败即拒绝。每 hook 可覆盖，生效写 trace。
- **Q3 记忆写入是否全面候选化 —— 已决（2026-12-16）**：全面候选化。`记住：…` 写 candidate + 回执编号，`/确认记忆` 或 sweeper 提升；`rememberUserMemory` 不再作为 rule 的直写路径。与 legacy 单一事实源。
- **Q4 管家是否允许只读工作区工具 —— 已决（2026-12-16）**：允许 `read_file` / `list_dir`，但必须先落敏感文件拒绝清单、单文件大小上限、输出字符预算；写工具与 `run_command` 永不下放。

---

## 9. 非目标

- 不改渠道协议（消息协议 v1 已定稿）。
- 不改部署与发布流程。
- 不在本期实现 §5.2 的 P1/P2 工具，只留描述符与占位。
- 不做 prompt 自动调优 / A-B 实验框架。
- 本期不删除 legacy 代码本体：只做壳化、灰度与影子对比；删除动作放在最后一步单独提交。
