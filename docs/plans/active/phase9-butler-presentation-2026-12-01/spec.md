# Phase 9 — 管家呈现层（Butler Presentation Layer）Spec

> 目标：把发给用户的「最后一米」从「清洗 + 截断」升级为可测试的呈现管线——固定消息类型、按类型渲染、超长压缩、按渠道输出，保证手机端读到的是人话。
> 范围：只改出站呈现与发送编排；不改管家 LLM 提示词、不改任务层执行逻辑、不新增存储正本。
> 状态：设计稿，待评审。本文不含实现。

## 1. 现状

出站有两条路径，只在最后一步共用清洗：

| 路径 | 是否经管家 LLM | 文案来源 | 发送前处理 |
|------|----------------|----------|------------|
| 用户对话回复 | 是 | 管家循环的 `result.reply` | `deliver` → `finalizeReply` → `splitForWechat` → `ChannelPort`（`apps/api/src/butler-inbound.ts:143-160`） |
| 子代理/长任务完成 | 否 | 固定模板，`reply.slice(0, 400)`（`apps/api/src/wechat-run-notify.ts:20-58`） | `sendWechatText` → `finalizeReply` → port/iLink/mock（`wechat-run-notify.ts:114-143`） |
| Demo 控制台 | 是 | 管家回复 | `finalizeReply` 后直接返回 JSON（`apps/api/src/routes/inbound.ts:108,215`） |

已有能力（`packages/runtime/src/butler/presentation.ts`）：

- `sanitizeForWechat`：Markdown、控制字符、内部术语、工具 id、绝对路径脱敏；
- `finalizeReply`：空回复兜底 + 8000 字截断；
- `splitForWechat`：1800 字切分，优先换行、emoji 安全；
- 契约测试：`tests/contracts/messages/outbound-render.contract.test.ts`。

问题：

1. 没有消息类型：完成、失败、确认、提醒、对话一视同仁。
2. 主动通知是拼字符串：标题/任务名/回复各自截断，`400` 字直接丢尾部。
3. 只有硬截断，没有压缩：被截掉的往往是结论、测试结果或报错尾部。
4. 渠道无 profile：微信与 demo 共用一套纯文本规则。
5. 无呈现观测、无投递幂等：无法知道发了多长、是否降级、是否重复。

## 2. 目标与非目标

目标：

- G1 固定 6 类消息，按类型使用固定版式；
- G2 每类有字数预算，超预算先压缩再截断；
- G3 结构化信息优先于自由文本，摘要不得丢关键结论；
- G4 呈现层永不抛错，失败可降级、可诊断；
- G5 微信与 demo 共用消息模型、不同渲染 profile。

非目标（本阶段不做）：

- 不改管家如何生成回复；
- 不做富卡片、图片、按钮等富媒体；
- 不做用户个性化文风/多语言；
- 不新增 `presentation_*` 存储表。

## 3. 消息模型

新增于 `packages/runtime/src/butler/presentation/`：

```ts
export type MessageKind =
  | "chat"      // 用户对话回复
  | "progress"  // 任务开始/阶段推进
  | "result"    // 任务或子代理完成
  | "failure"   // 失败/需人工
  | "confirm"   // 审批/澄清
  | "reminder"  // 定时提醒/巡检

export interface OutboundFacts {
  readonly taskTitle?: string
  readonly changedFiles?: readonly string[]
  readonly tests?: { readonly passed: number; readonly failed: number }
  readonly durationMs?: number
  readonly errorCode?: string
  readonly nextAction?: string
}

export interface RawOutbound {
  readonly kind: MessageKind
  readonly body: string                  // 原始文本（管家回复 / 子代理产物）
  readonly title?: string
  readonly facts?: OutboundFacts
  readonly actions?: readonly { readonly label: string; readonly hint: string }[]
  readonly correlationId: string         // runId / taskId，用于详情与幂等
  readonly severity?: "info" | "warn" | "error"
}

export interface PresentedMessage {
  readonly kind: MessageKind
  readonly title?: string
  readonly parts: readonly string[]      // 已按渠道上限切分
  readonly deliveryKey: string           // `${correlationId}:${kind}:${revision}`
  readonly degraded: "none" | "truncated" | "fallback"
  readonly meta: { readonly inputChars: number; readonly outputChars: number }
}
```

约束：

- `kind` **由调用方显式传入**（来源决定），不允许 LLM 分类；
- `correlationId` 必须有，用于 `/详情 <id>` 与去重；
- 呈现层只产出 `parts`，不执行网络发送。

## 4. 管线

```
RawOutbound
  → normalize   复用 sanitizeForWechat（术语、路径、Markdown）
  → condense    预算 + 结构化优先 + 可选摘要
  → render      按 kind 模板 + 渠道 profile
  → split       复用 splitForWechat
  → PresentedMessage
```

不变量（每条都要有测试）：

1. 输出非空；空输入走固定兜底。
2. 每段长度 ≤ 渠道单条上限；拼接切分结果与输入一致（现有 emoji 约束）。
3. `confirm` 的选项完整，不参与摘要；`failure` 保留错误尾部。
4. 呈现层不抛错：模板或摘要失败必须降级，不允许阻断发送。
5. 呈现层无 I/O：详情从既有 run/task 记录按 `correlationId` 取，不在热路径查询。

## 5. 类型、预算与版式

| kind | 触发 | 版式 | 预算（微信，字符） |
|------|------|------|--------------------|
| `chat` | 用户对话 | 现有管家回复 | 800（硬上限 1800） |
| `progress` | 任务开始/阶段 | 一行：在做什么、到哪一步 | 120 |
| `result` | 子代理/任务完成 | 标题 + 3–5 条要点（做了什么/改了哪些模块/测试结果）+ 详情入口 | 600 |
| `failure` | 失败/需人工 | 标题 + 原因（人类语言）+ 已尝试 + 建议动作 + 详情入口；保留错误尾部 | 500 |
| `confirm` | 审批/澄清 | 问题 + 选项（1/2 或 `/approve`） | 400 |
| `reminder` | 定时/巡检 | 时间 + 事项 + 操作 | 300 |

渲染示例（`result`）：

```
✅ 已完成：修复登录跳转
· 改了 3 个文件（login.ts、router.ts、auth.spec.ts）
· 测试 18 通过 / 0 失败
· 用时 2 分 10 秒
回复 /详情 r-8f3a 查看完整过程
```

## 6. 压缩与摘要策略

顺序固定，前一步成功就不进下一步：

1. **结构化优先**：有 `facts` 时直接用事实渲染，`body` 只取一两句引言；不把整段文本交给模型。
2. **确定性压缩**：无 facts 且超预算时，保留首段 + 前 5 条要点 + 末段，追加「回复 `/详情 <id>` 查看全文」，标记 `truncated`。
3. **LLM 摘要（可选，默认关闭）**：仅 `result` / `reminder`；超时 2s、限 token；提示词要求保留数字、文件名、测试结果、风险与结论；失败或超时立即回退第 2 步。
4. **永不摘要**：`failure` 的错误信息、`confirm` 的选项、审批提示。

摘要器做成组合根端口（与记忆链同一模式）：

```ts
export interface OutboundSummarizer {
  readonly id: "deterministic" | "llm"
  summarize(input: { kind: MessageKind; text: string; maxChars: number }): Promise<string | null>
}
```

`null` 表示放弃，管线回退确定性压缩；端口内部吞错并记录原因。

## 7. 渠道 profile

```ts
export interface ChannelProfile {
  readonly id: "wechat" | "demo"
  readonly maxChars: number        // wechat 1800；demo 8000
  readonly markdown: boolean      // wechat false；demo true
}
```

- 微信：纯文本、1800 字、无 Markdown；
- demo：允许 Markdown、可展示更长内容；
- 未来卡片/链接只新增 profile，不改业务调用。

## 8. 失败、幂等与观测

- **降级链**：类型化模板 → 确定性压缩/截断 → 清洗后的原文头尾 → 固定兜底文案；每级记录原因。
- **幂等**：`deliveryKey` 交给发送方去重（复用现有 audit/outbox 记录），重试不重复推送。
- **观测**：每次呈现发一条结构化日志/事件：`kind`、`channel`、`inputChars`、`outputChars`、`summarized`、`degraded`、`latencyMs`、`correlationId`；不记录正文。
- **安全**：沿用路径/术语脱敏；新增 token、密钥形态的兜底替换。

## 9. 落点与分期

| 阶段 | 内容 | 验收 |
|------|------|------|
| P1 | 统一出口：`butler-inbound.deliver`、`wechat-run-notify`、demo 响应都走 `present()`；落 `chat/result/failure` 三类模板，输出与现状等价 | golden 快照；现有 outbound 契约测试全绿 |
| P2 | 预算 + 确定性压缩 + `/详情 <id>`（从 run/task 记录取全文）+ 呈现指标 | 超长 fixture 不超上限、关键信息保留；降级可观测 |
| P3 | 可选 LLM 摘要端口（env 开关）、demo Markdown profile、`progress/reminder/confirm` 模板 | 摘要超时/异常回退；微信/demo 快照分离 |
| P4 | 投递幂等（`presentation.sent` 账本）、呈现事件落 audit、token/密钥形态脱敏 | 同一 `deliveryKey` 10 分钟内只投递一次；audit 可查且不含正文；密钥快照不回显原值 |

P2 落地决策（2026-12-01 评审）：`chat` **不做预算压缩**，保持 P1 的截断/分条行为。原因：`chat` 出口同时承载 `/待办`、`/详情` 等确定性命令输出，压缩会误伤这些内容；对话回复也没有像 `taskId`/`runId` 那样稳定的短 id 可供回查。压缩只作用于通知类（`result`/`failure`/`progress`/`reminder`），`confirm` 永不压缩；`/详情 <id>` 支持任务短 id 与 run id（含子代理 run 回退父 run 会话）。

P3 落地决策（2026-12-01 评审）：

- **LLM 摘要默认关闭**：`BUTLER_V5_OUTBOUND_SUMMARY=1` 才创建摘要端口（`apps/api/src/outbound-summarizer.ts`，角色 `intake`）；仅 `result` / `reminder` 可摘要。`presentAsync()` 内部硬超时 2s，返回 `null`、抛错或超时都回退 P2 确定性压缩，并标记 `degraded=truncated`。
- **demo profile 显式开启**：只有入站请求头 `x-presentation-profile: demo` 才使用 `DEMO_PROFILE`；其余一律微信纯文本。demo 保留 Markdown、跳过通知预算压缩、单条上限 8000，但仍执行路径/内部术语/工具 id 脱敏。微信与 demo 各自快照，互不污染。
- **模板接线**：`progress` 单行「在做什么 · 到哪一步」，预算 120；`reminder` 保持历史文案「【提醒】事项」，预算 300，已接入 `reminder-worker`；`confirm` 标题 + 完整选项，永不压缩。
- 摘要失败不会阻断发送：通知发送链（`task-run-background`、`notifySubagentCompletion`、`reminder-worker`）在异步路径使用 `presentAsync`，同步 formatter 保持原行为。

P4 落地决策（2026-12-01 评审）：

- **投递幂等**：`createDeliveryLedger`（[presentation-audit.ts](file:///home/ailearn/projects/WFXM/apps/api/src/presentation-audit.ts)）复用 `audit_events` 的 UUID 主键做原子抢锁：发送前插入 `presentation.claim`，`auditId` 由 `deliveryKey + 分钟桶` 确定性派生，主键冲突即代表另一路已抢到；成功后补 `presentation.sent`，10 分钟内直接判定为已投递。读写账本失败时分别放行/静默，宁可重复也不漏发；失败后的重试最多被推迟一分钟。
- **demo 控制台**：[demo-server.ts](file:///home/ailearn/projects/WFXM/scripts/demo-server.ts) 显式发送 `x-presentation-profile: demo`，气泡改为「先转义、再插入受控标签」的最小 Markdown 渲染（标题、列表、粗体、行内代码、围栏代码），用户消息仍按纯文本显示。
- **呈现事件落 audit**：`createAuditPresentationObserver` 对每次呈现写 `presentation.rendered`（kind/channel/correlationId/字数/summarized/degraded/latency），不含正文；微信入站、提醒、任务/子代理通知均已接入。audit 写失败被吞掉，不影响投递。
- **密钥脱敏**：`sanitizeRedactions` 新增 `sk-`、`Bearer <token>`、`api_key/access_token/secret/password = <value>` 三类形态，只替换值、保留键名；微信与 demo 共用。
- 不新增独立的 trace id：失败/完成通知沿用 `correlationId`（runId / 任务短 id）作为报障 id，深排障走 `/详情`。


文件布局：

```
packages/runtime/src/butler/presentation/
  types.ts       消息模型与渠道 profile
  templates.ts   6 类版式
  condense.ts    预算、结构化优先、摘要端口
  pipeline.ts    present() 编排
  text.ts        现有 sanitize / finalizeReply / splitForWechat（迁移保留导出）
```

## 10. 验收

| # | 项 | 判定 |
|---|----|------|
| A1 | 类型化渲染 | 每类至少 1 个 golden 快照，含失败/确认 |
| A2 | 预算 | 每类超长输入输出 ≤ 预算；微信单段 ≤ 1800 |
| A3 | 信息完整性 | `confirm` 选项不丢；`failure` 保留错误尾部与建议动作 |
| A4 | 压缩 | 结构化事实优先；无 facts 时首段+要点+详情入口 |
| A5 | 降级 | 摘要器抛错/超时/返回 null 时输出仍可发送，标记 `degraded` |
| A6 | 渠道 | 同一输入在 wechat/demo 产出不同 profile，各自快照 |
| A7 | 幂等 | 同一 `deliveryKey` 重复调用发送方只投递一次 |
| A8 | 回归 | `pnpm typecheck` + 全量 `pnpm test` 通过 |

## 11. 风险与边界

- **摘要幻觉**：默认关闭 LLM 摘要，结构化事实优先；摘要只做压缩，不新增事实。
- **截断丢关键信息**：失败保留尾部，确认不摘要，结果保留测试数字。
- **延迟**：LLM 摘要只在主动通知（可异步）启用，且硬超时；对话回复不同步等待摘要。
- **过度设计**：类型固定 6 类、不引入插件式模板注册；新增类型需改 spec。
- **渠道分叉**：快照按 profile 分开，避免 demo 规则污染微信。
- **历史行为兼容**：P1 要求输出与现状等价，降低切换风险。

## 12. 待评审问题

1. 预算数值（600/500/400）是否符合真实子代理产物的长度分布。
   - 结论（P4）：保留现值。`result`/`failure` 预算按确定性压缩后的可读性验收，真实分布不足时再按 observability 数据调整。
2. `/详情 <id>` 是否在 P1 就提供，还是 P2 与压缩一起上。
   - 结论：P2 与压缩一起上（P1 只做等价迁移）。
3. LLM 摘要是否长期默认关闭，只在特定 kind 打开。
   - 结论：长期默认关闭；仅 `BUTLER_V5_OUTBOUND_SUMMARY=1` 时对 `result`/`reminder` 启用，`confirm`/`failure`/`chat` 永不摘要。
4. `failure` 是否附带日志 id / trace id，方便用户报障。
   - 结论（P4）：不新增独立字段，沿用 `correlationId`（runId / 任务短 id）；通知与 audit 都记录同一 id，`/详情` 可回查全文。
