# Phase 13 — 全层需求与功能设计总纲

> 状态：Draft（2026-12-01，待 Owner 审阅）
> 日期：2026-12-01
> 定位：在 Phase 10（管家层）、Phase 12（任务层）之后，补齐其余各层的需求与功能设计，形成一份可执行的全景基线。
> 前置：
> - [`../phase10-layered-architecture-anchoring-2026-12-01/spec.md`](../phase10-layered-architecture-anchoring-2026-12-01/spec.md)
> - [`../phase11-task-concurrency-detached-2026-12-01/spec.md`](../phase11-task-concurrency-detached-2026-12-01/spec.md)
> - [`../phase12-task-layer-design-2026-12-01/spec.md`](../phase12-task-layer-design-2026-12-01/spec.md)
> - [`../../../../DESIGN.md`](../../../../DESIGN.md)
>
> 本文只写需求与设计，不改代码、不新增依赖、不调整运行行为。

---

## 0. 一句话结论

Butler v5 不是「管家 + 任务」两层，而是 **15 个职责层**：

**渠道/入口 → 管家 → 任务** 是业务主线；
**呈现、治理、记忆、控制面** 是四条横切支撑；
**端口、运行时、持久化、适配器** 是四条工程支撑；
**自动化/调度、观测/审计、评测/门禁、配置/部署** 是四条运行保障。

Phase 10/12 已经冻结了管家层与任务层；本 spec 把其余 13 层的职责、需求、接口、主流程、失败语义和验收一次性补齐，并给出层间调用矩阵，防止后续开发再次把职责写回管家层。

---

## 1. 文档定位与阅读方式

### 1.1 与既有文档的关系

| 文档 | 负责内容 | 本文关系 |
| --- | --- | --- |
| `DESIGN.md` | 目标架构 SSOT：六边形、端口、治理、数据模型、不变量 | 上层约束；本文不重复定义，只落到「层」的可执行需求 |
| Phase 10 spec | 管家层（L1）职责、工具面、决策模型 | 沿用；本文只补跨层验收 |
| Phase 11 spec | 任务并发、detached、完成通知 | 沿用；本文只列为跨层约束 |
| Phase 12 spec | 任务层（L2）需求与功能设计 | 沿用；本文只列为跨层约束 |
| 本文 | L0、L3–L6、C1–C4、A1、O1、E1、D1 的需求与设计 | 新增 |

### 1.2 本文的写法

每一层固定回答六个问题：

1. **定位**：这层只做什么；
2. **非职责**：这层明确不做什么；
3. **需求**：可验收的功能需求编号；
4. **接口与主流程**：对外契约与一次典型调用；
5. **失败语义**：出错时用户看到什么、系统保留什么；
6. **验收标准**：测试落在哪、怎么判定完成。

### 1.3 不在本文范围

- 具体实现代码、迁移脚本、测试代码；
- 新框架、新进程、新数据库模型；
- 已有 Phase 10/11/12 的重复论证；
- 已明确延后项（每任务 worktree、附件交付、通用事件总线等）。

---

## 2. 全层盘点

### 2.1 十五层清单

| 编号 | 层 | 代码落点（当前事实） | 一句话职责 | 详细章节 |
| --- | --- | --- | --- | --- |
| L0 | 渠道/入口 | `apps/api/src/routes/*`、`ilink-poller.ts`、`channel-inbound.ts`、`cli/` | 协议认证、归一化、幂等键、回复寻址 | §3 |
| L1 | 管家 | `packages/runtime/src/butler/*`、`apps/api/src/butler-*.ts` | 对话、项目绑定、意图路由、派发与结果交付 | §4 |
| L2 | 任务 | `packages/runtime/src/execution/pi-*`、`butler/pi-task-adapter.ts` | 独立会话、工作目录、工具执行、审批、恢复、报告 | §5 |
| L3 | 呈现 | `packages/runtime/src/butler/presentation*.ts`、`apps/api/src/presentation-*.ts` | 唯一出口、渠道 profile、分条、脱敏、压缩 | §6 |
| L4 | 治理 | `policy-gate.ts`、`approval-*.ts`、`scoped-grant-service.ts`、`sandbox/*` | Policy、Approval、Grant、Sandbox、Audit | §7 |
| L5 | 记忆 | `durable-memory-*`、`project-knowledge-*`、`memory-runtime.ts`、`butler-memory-*` | 对话记忆、任务记忆、长期记忆、项目知识严格分离 | §8 |
| L6 | 控制面 | `owner-routes/*`、`owner-auth.ts`、`diagnostics.ts`、`cli/` | Owner API、CLI、诊断、审计查询、用量 | §9 |
| C1 | 契约/端口 | `packages/ports/src/core/*` | 依赖向内的接口，隔离模型/库/渠道/沙箱 | §10 |
| C2 | 运行时/执行 | `packages/runtime/src/*`、`execution/*` | 编排、模型循环、工具调用、预算与取消 | §11 |
| C3 | 持久化 | `packages/persistence/src/*`、`schema.ts` | 单一 schema、当前状态、不可变记录、Outbox | §12 |
| C4 | 适配器 | `packages/adapters/src/*` | 模型、沙箱、MCP、渠道、凭证、embedding | §13 |
| A1 | 自动化/调度 | `schedule-worker.ts`、`reminder-worker.ts`、`*-sweeper.ts`、`weekly-digest-*` | 定时触发、提醒、巡检、后台任务 | §14 |
| O1 | 观测/审计 | `trace-store.ts`、`audit-service.ts`、`local-tracer.ts`、`observability-heartbeat.ts` | trace、audit、指标、告警 | §15 |
| E1 | 评测/质量门禁 | `tests/*`、`scripts/eval/*`、`scripts/chat*`、`vitest.config.ts` | 分层测试、架构守卫、fixture、评测与回流 | §16 |
| D1 | 配置/部署 | `docs/ENV.md`、`.env.example`、`Dockerfile`、`docker-compose.yml` | 环境变量、启动顺序、单机部署、优雅关闭 | §17 |

### 2.2 全景依赖图

```text
                         ┌──────────────────────────────────────────┐
                         │ L6 控制面（Owner API / CLI / 诊断 / 评测） │
                         └───────────────┬──────────────────────────┘
                                         │ 只读查询 / 受控变更
L0 渠道/入口 ──归一化──▶ L1 管家 ──ButlerTaskPort──▶ L2 任务
   │                     │                              │
   │                     └──────────┬───────────────────┘
   │                                ▼
   │                         L3 呈现（唯一出口）
   │                                │
   ▼                                ▼
L4 治理（Policy/Approval/Grant/Sandbox/Audit）   L5 记忆（Butler / Task / Durable / Knowledge）
   │                                │
   └──────────────┬─────────────────┘
                  ▼
        C1 端口（依赖向内）
                  ▼
        C2 运行时 / C3 持久化 / C4 适配器
                  ▼
        A1 自动化 · O1 观测 · E1 评测 · D1 配置部署
```

读图规则：

- 实线是**业务主链**：L0 → L1 → L2；
- 横向支撑不能反向调用上游 Agent 循环：L2 不回调 L1，L3 不做业务判断，L4 不生成对话；
- C1 是唯一允许被 Core 依赖的抽象；C2/C3/C4 只能通过 C1 或组合根接入；
- A1/O1/E1/D1 是运行保障层，不拥有第二套业务状态机。

### 2.3 被折叠进横切层的模块

以下模块在代码里是独立目录，但不单独立层，避免把「实现模块」误当「职责层」：

| 模块 | 代码落点 | 归属层 | 说明 |
| --- | --- | --- | --- |
| MCP | `packages/adapters/src/mcp/*`、`apps/api/src/mcp-*.ts`、`runtime/src/mcp-*.ts` | L4 + C4 | MCP 是注册远程副作用的适配器；consent/grant/lifecycle 属治理，传输属适配器 |
| 文档与知识 ingest | `domain/src/knowledge/document-ingest.ts`、`apps/api/src/project-knowledge-*` | L5 | 知识层输入，不是独立业务层 |
| 提醒/周报/巡检 | `apps/api/src/reminder-*`、`weekly-digest-*`、`*-sweeper.ts` | A1 | 只产生 Trigger 或做维护 |
| 用量/定价 | `apps/api/src/llm-pricing.ts`、`owner-routes/usage.ts` | O1 | 观测与计量，不是业务状态 |
| Demo 控制台 | `scripts/demo-server.ts`、`apps/api/src/acceptance-app.ts` | L6 + E1 | 本地控制面与测试夹具 |
| 项目质量门禁 | `apps/api/src/dev-quality-gate.ts`、`wechat-quality-gate.ts` | L2 + L1 | 管家只派发，实际执行在任务层 |

---

## 3. L0 渠道/入口层

### 3.1 定位

所有外部输入的**唯一入口**：验证来源、解析协议、归一化消息、生成幂等键、记录回复寻址，然后把 `InboundMessage` / `RunTrigger` 交给管家层。渠道层不判断用户意图。

### 3.2 非职责

- 不判断「这是不是任务」「要不要切项目」「要不要审批」；
- 不执行斜杠命令的业务逻辑（命令命中后交给管家 `matchButlerRule`）；
- 不直接调用任务层或工具；
- 不拼接用户可见文案（交给 L3）。

### 3.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| CH1 | 入站认证：`/v1/wechat/inbound`、`/v1/channel/inbound`、`/v1/ws/subscribe` 校验 `x-inbound-secret`；生产缺失即 fail-closed | P0 |
| CH2 | 渠道信任边界：Slack 校验签名 + user allowlist；Telegram 校验 secret + user allowlist；WeChat 按 owner 配置 | P0 |
| CH3 | 归一化：把各渠道 payload 转成统一 `InboundMessage`（conversationId、userId、projectId、content、messageId、channelKind、media） | P0 |
| CH4 | 幂等键：同一渠道同一消息只产生一次 turn；重复入站返回同一结果，不重复派发 | P0 |
| CH5 | 回复寻址：记录 `conversationId → channelKind + address(+threadTs)`，供同步回复与 detached 通知使用 | P0 |
| CH6 | 媒体入站：图片/语音等按渠道能力下载、解密、限大小；失败不阻塞文本 | P1 |
| CH7 | 乱序防护：同一会话按消息序号与时间窗判定，过期消息不抢占当前 turn | P1 |
| CH8 | 渠道可用性：单渠道故障不影响其他渠道；健康检查可区分进程存活与渠道就绪 | P1 |

### 3.4 接口与主流程

输入契约（归一化后）：

```ts
interface InboundMessage {
  conversationId: string
  userId: string
  projectId?: string
  content: string
  messageId?: string
  channelKind: "wechat" | "slack" | "telegram" | "cli" | "api"
  media?: readonly { kind: "image" | "audio" | "file"; ref: string }[]
}
```

主流程：

```text
HTTP/Webhook/long-poll
  → 校验 secret / 签名 / allowlist
  → 解析 payload
  → 归一化 InboundMessage + idempotencyKey
  → 去重（channel + messageId / seen-ids）
  → 交给管家 handle()
  → 同步回复或 detached 通知经 L3 呈现后由 ChannelPort 发送
```

### 3.5 失败语义

| 场景 | 行为 |
| --- | --- |
| secret/签名缺失或不匹配 | 401/403，不进入管家，不写记忆 |
| 消息格式非法 | 400 + 稳定错误码；不创建会话 |
| 重复消息 | 返回同一 turn 的结果或 202，不重复建任务 |
| 渠道下游超时 | 记录错误并返回可读失败；进程不崩溃 |
| 媒体下载失败 | 文本照常处理，媒体标记为缺失 |

### 3.6 验收标准

- 未带 secret 的请求被拒绝，且不产生任何任务/记忆副作用；
- 同一 `messageId` 重放两次只产生一次 turn；
- 渠道入口静态扫描不出现 `start_task`、任务状态机、审批决策；
- Slack/Telegram 未配置 secret 时对应 webhook 不注册或 fail-closed；
- 渠道错误日志包含渠道种类、会话、消息 id，不包含正文与 secret。

---

## 4. L1 管家层

### 4.1 定位

管家层是**前厅 + 调度台**，由 Concierge（对话/命令/记忆）与 Router（意图评估/派发/审批转发/结果交付）两个阶段组成。Phase 10 已冻结其职责与工具面，本文不再重复，只补跨层验收。

### 4.2 沿用需求（Phase 10 B1–B12）

| ID | 需求 | 本文补充 |
| --- | --- | --- |
| B1 | 身份与信任 | 非 owner 不进入模型、不建任务 |
| B2 | 会话与项目绑定 | 项目绑定持久化；重启不丢 |
| B3 | 确定性命令 | `/help` `/status` `/tasks` `/new` `/continue` `/retry` `/diagnose` `/undo` `/project` `/remember` `/门禁` |
| B4 | 意图评估 | 含糊需求先澄清，不直接建任务 |
| B5 | 任务派发 | `start_task` 必带 `projectId` + `idempotencyKey`；重复消息只建一个任务 |
| B6 | 审批转发 | 按会话/项目/任务校验归属；返回 approved/denied/expired/duplicate |
| B7 | 任务查询 | 只读投影；跨项目不可见 |
| B8 | 结果呈现 | 统一模板、`/详情`、长文分条、无绝对路径 |
| B9 | 记忆 | 会话摘要与用户记忆按 userId 隔离 |
| B10 | 失败语义 | 规则/端口/存储异常都转可读回复 |
| B11 | 可观测 | 每轮 traces + 派发/审批 audit |
| B12 | 会话状态 | 不复制任务状态机，不新增影子状态表 |

### 4.3 本文补充的验收

- 管家层静态扫描不得 import `pi-native-tools`、沙箱执行器、文件写入工具、副作用 MCP；
- `start_task` 准入失败（`project-busy` / `global-limit`）必须转成明确中文提示，不落通用 `rule:error`；
- detached 任务完成/失败通知必须经 L3 呈现后再由 ChannelPort 发送；
- 管家层不得直接读 `task_sessions` 表；任务状态只经 `ButlerTaskPort` 查询。

---

## 5. L2 任务层

### 5.1 定位

任务层是**唯一执行者**：一个任务 = 一个会话 + 一个工作目录 + 一条可恢复转录 + 一条审批闸门 + 一份结构化报告。完整需求与设计见 Phase 12。

### 5.2 沿用需求（Phase 12 TR1–TR12 摘要）

| ID | 需求 |
| --- | --- |
| TR1 | 任务身份与作用域：`taskId + projectId + cwd + conversationId(+constraints)` |
| TR2 | 生命周期：`idle/running/paused/failed/closed`，取消 = 中止当前轮次 |
| TR3 | 准入：同项目串行 + 全局上限；取消/结束释放槽位 |
| TR4 | 会话持久化：快照跨进程恢复，版本不兼容即失败 |
| TR5 | 工作区：项目根目录；文件不逃逸；bash 可沙箱化 |
| TR6 | 工具面：7 个原生工具；子任务按能力收窄 |
| TR7 | 审批：写/改/危险命令必审；批准恰好一次 |
| TR8 | 资源限制：工具调用、轮次、单命令、读写/输出有界 |
| TR9 | 结构化报告：`outcome + changedFiles + tests + lastReply/error` |
| TR10 | 跟进/重试/取消：暂停先审批；重试不重复副作用 |
| TR11 | 子代理：一层、同工作区、能力不放大、数量有界（3） |
| TR12 | 恢复/记忆/观测：启动结算、记忆投影、任务级 trace |

### 5.3 本文补充的跨层验收

- 任务层 import 图不得包含 `butler-runtime`、`rule-router`、渠道入口、`owner-routes`；
- 任务层完成/失败只通过 `onSettled` 通知，不直接调用 ChannelPort；
- 任务层写记忆只经 `TaskMemoryPort`，不直接 import 记忆 store；
- 任务 `bash` 沙箱开关跟随宿主 `BUTLER_V5_SANDBOX`，不新增任务级开关。

---

## 6. L3 呈现层

### 6.1 定位

所有 owner 可见文本的**唯一出口**。输入结构化 `RawOutbound`，输出可逐条发送的 `PresentedMessage`；负责渠道 profile、脱敏、分条、通知压缩、降级与指标，不做业务判断。

### 6.2 非职责

- 不决定消息该不该发（由管家/任务/调度决定）；
- 不读写任务状态、不执行工具；
- 不生成业务结论；
- 不直接调用模型（可选摘要器是注入的适配器，失败即回退）。

### 6.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| PR1 | 单一出口：`chat/progress/result/failure/confirm/reminder` 六类消息都经 `present()` | P0 |
| PR2 | 渠道 profile：WeChat 纯文本、单条 1800 字；Demo 允许 Markdown、单条 8000 字 | P0 |
| PR3 | 结构化事实优先：`changedFiles/tests/duration/errorCode/nextAction` 存在时用事实行渲染，避免正文被截断 | P0 |
| PR4 | 分条与截断：超上限按语义切分；无法切分时截断并追加提示，不静默丢尾 | P0 |
| PR5 | 脱敏：secret、token、绝对路径、内部工具名不进入用户可见文本 | P0 |
| PR6 | 通知压缩：`result/reminder` 可经可选摘要器压缩，2 秒硬超时，失败回退确定性压缩 | P1 |
| PR7 | 降级标记：输出带 `degraded: none/truncated/fallback`，发送方据此决定是否重试 | P1 |
| PR8 | 幂等键：`deliveryKey = correlationId + kind + revision`，发送方用它去重 | P1 |
| PR9 | 指标：`PresentationObserver` 记录 kind、渠道、输入/输出字符数、是否压缩、降级、耗时；观测失败不影响发送 | P1 |
| PR10 | 空回复兜底：清洗后为空返回固定兜底文案，绝不发送空消息 | P0 |

### 6.4 接口与主流程

```ts
interface RawOutbound {
  kind: "chat" | "progress" | "result" | "failure" | "confirm" | "reminder"
  body: string
  title?: string
  detailRef?: string
  facts?: {
    taskTitle?: string
    changedFiles?: readonly string[]
    tests?: { passed: number; failed: number }
    durationMs?: number
    errorCode?: string
    nextAction?: string
  }
  correlationId: string
  revision?: number
  severity?: "info" | "warn" | "error"
}

interface PresentedMessage {
  kind: MessageKind
  title?: string
  parts: readonly string[]
  deliveryKey: string
  degraded: "none" | "truncated" | "fallback"
  meta: { inputChars: number; outputChars: number }
}
```

主流程：

```text
业务层产出 RawOutbound
  → present(raw, { profile, observer })
      → 选模板（chat / 通知）
      → 渲染事实行
      → 脱敏
      → 渠道上限分条 / 截断
  → 发送方按 deliveryKey 去重
  → ChannelPort.sendText(part)
```

`presentAsync()` 仅对 `result/reminder` 尝试摘要，超时或抛错时回退 `present()`。

### 6.5 失败语义

| 场景 | 行为 |
| --- | --- |
| 正文为空 | 返回 `FALLBACK_REPLY`，`degraded=fallback` |
| 超长且无法切分 | 截断 + `TRUNCATION_NOTICE`，`degraded=truncated` |
| 摘要器超时/抛错 | 回退确定性压缩，不阻塞发送 |
| observer 抛错 | 吞掉，发送照常 |
| 渠道发送失败 | 由发送方返回 `{ok:false, reason}`，呈现层不重试 |

### 6.6 验收标准

- 所有用户可见文本都能追溯到一次 `RawOutbound`；
- WeChat 消息单条不超过 1800 字，且未静默丢尾；
- 含 secret/绝对路径的输入被脱敏；
- `degraded` 与 `deliveryKey` 在测试中可断言；
- 摘要器不可用时输出与纯 `present()` 一致。

---

## 7. L4 治理层

### 7.1 定位

所有副作用的**统一咽喉**：Policy 判断「业务上是否允许」，Approval 承接「需要人确认」，ScopedGrant 表达「有限范围/期限/次数的授权」，Sandbox 决定「技术上最多能做什么」，Audit 记录「发生了什么」。

### 7.2 非职责

- 不生成对话、不拼接渠道文案；
- 不依赖具体 Channel/Provider SDK；
- 不替代任务层审批闸门（任务内审批是 L4 的任务侧投影）；
- 不把模型调用纳入副作用链（模型走独立 Model Port）。

### 7.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| GV1 | 单一 Policy Gate：所有入口与子任务共用同一套确定性规则 | P0 |
| GV2 | 决策三态：`Allow / Deny(reason) / RequireApproval(approver)`，模型不得自行判定风险 | P0 |
| GV3 | 审批恰好一次：认领 `decidedAt` 后再执行；重复/过期/跨会话可区分 | P0 |
| GV4 | 审批 TTL：默认 30 分钟，可通过 `BUTLER_V5_APPROVAL_TTL_MS` 配置；`<=0` 关闭过期判定 | P0 |
| GV5 | Grant 最小化：`subject/capability/scope/expiresAt/remainingUses/delegable`；Always-confirm 每次 `remainingUses=1` | P0 |
| GV6 | 子任务权限不放大：Child 能力 ⊆ Parent；禁止递归与跨项目 | P0 |
| GV7 | 沙箱 fail-closed：配置 `bubblewrap` 但缺 bwrap 时拒绝执行，不静默降级 | P0 |
| GV8 | 高风险审计：不可逆动作、凭证、越界尝试、Always-confirm 执行必须落 `audit_events` | P0 |
| GV9 | 脱敏：审批记录、trace、日志不包含 secret 与完整敏感参数 | P0 |
| GV10 | 网络边界：Grant 可携带 `networkAllowlist`；未列出的 host 不可出站 | P1 |

### 7.4 接口与主流程

```text
ActionRequest
  → Policy.decide(subject, capability, resource, context)
      ├─ Allow → 直接执行（低风险不物化 Grant）
      ├─ Deny  → 返回可读原因
      └─ RequireApproval → 写 waiting_approval / pendingStep
              → 用户批准 → 签发 ScopedGrant → 执行
              → 拒绝/过期 → 结束该 Step，不执行
  → Provider Execution Boundary（沙箱/超时/输出上限）
  → Audit（按风险类）
```

任务层审批是同一语义的任务侧实现：`write/edit` 必审、危险 `bash` 必审、批准后恰好执行一次；管家只转发 `ButlerTaskPort.approve`，不维护第二套审批状态机。

### 7.5 失败语义

| 场景 | 行为 |
| --- | --- |
| Policy 抛错 | fail-closed：拒绝执行并返回「策略不可用，已拒绝」 |
| 审批过期 | 明确「审批已过期，本步未执行」，不自动批准 |
| 审批重复 | 返回 duplicate，不重复执行 |
| 跨会话审批 | 拒绝并记录 audit，不泄露任务内容 |
| 沙箱不可用 | 拒绝执行；不降级到进程内 |
| Grant 不足 | 拒绝；提示需要重新审批或扩大授权 |

### 7.6 验收标准

- 拒绝审批后文件不变；
- 同一审批并发通过两次只执行一次；
- `bubblewrap` 缺失时任务 `bash` 返回错误而非执行；
- 子任务无法获得父任务没有的能力；
- 高风险动作在 `audit_events` 可按 run/task/conversation 查询。

---

## 8. L5 记忆层

### 8.1 定位

记忆分四类，**严格分离、互不冒充**：

1. **Transcript**：原始消息，存在 `messages` / 会话快照，不可变；
2. **Butler Memory**：用户级偏好/事实/承诺，经 agent-rag（HTTP 或本地）存取；
3. **Task Memory**：任务结果的派生摘要，只含 goal/summary/status/changedFiles/tests；
4. **Project Knowledge**：项目文档与结构化资料，按 project 维度注入。

### 8.2 非职责

- 不把执行期摘要升级为 Durable Memory；
- 不跨用户召回；
- 不让记忆故障阻塞对话或任务；
- 不做自动全盘索引、Dream 巩固、ContextGraph。

### 8.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| MM1 | 三类独立：Transcript / Durable Memory / Project Knowledge 不互相写入 | P0 |
| MM2 | 用户隔离：Butler Memory 召回必须带 `userId`；两个 owner 同 query 不串 | P0 |
| MM3 | 任务记忆只传派生摘要，不传原始转录 | P0 |
| MM4 | 记忆写入失败不影响回复/任务完成，只记日志 | P0 |
| MM5 | 候选治理：新记忆默认 `candidate`；支持确认、拒绝、去重、过期、自动提升与回滚 | P1 |
| MM6 | 可追溯：Durable Memory 必须能追溯到 Message/Document/Owner 输入 | P1 |
| MM7 | 注入预算：召回内容有字符/条数上限，不挤占工作集 | P1 |
| MM8 | 模式可配：`auto/http/local/off`；`auto` 在共享不可用时回落本地 | P1 |
| MM9 | 项目知识：文档变更可同步为知识项；任务上下文按 project 注入 | P1 |
| MM10 | 删除与保留：删除原始数据时同步处理派生内容；trace/记忆有保留策略 | P2 |

### 8.4 接口与主流程

| 场景 | 端口 | 主流程 |
| --- | --- | --- |
| 管家会话摘要 | `ButlerMemoryPort.recordSessionSummary` | 每 N 条消息或会话结束 → 生成摘要 → 写入用户记忆 |
| 管家召回 | `ButlerMemoryPort.recallUserMemory` | 每轮按 query + userId 召回 → 注入工作集（有上限） |
| 显式记忆 | `rememberUserMemory` | `/remember` 或工具 → 去重 → 写 candidate/confirmed |
| 任务结果 | `TaskMemoryPort.recordTaskOutcome` | 轮次结束 → 摘要 + changedFiles + tests → 写任务记忆 |
| 项目知识 | 项目知识 store | 文档 ingest → 知识项 → 任务提示注入 |

### 8.5 失败语义

| 场景 | 行为 |
| --- | --- |
| agent-rag 不可用 | `auto` 回落本地；`http` 模式跳过记忆，对话继续 |
| 召回超时 | 本轮不注入记忆，不阻塞回复 |
| 写入失败 | 记日志，任务/对话照常完成 |
| 跨用户查询 | 返回空，不泄露他人记忆 |
| 去重命中 | 返回冲突信息或合并，不重复写入 |

### 8.6 验收标准

- 两个不同 `userId` 的相同 query 不互相召回；
- 任务记忆事件中不出现原始转录；
- 记忆服务关闭时管家仍能正常回复；
- 候选记忆的确认/拒绝/过期/自动提升都有测试覆盖；
- Project Knowledge 与 Durable Memory 表/字段不混用。

---

## 9. L6 控制面

### 9.1 定位

Owner 的**只读观察台 + 受控操作台**：查会话、任务、审批、trace、审计、用量、记忆、文档、项目知识与定时任务；也提供少量显式变更（确认记忆、审批、创建提醒、运行任务）。

### 9.2 非职责

- 不绕过管家/任务层直接执行副作用；
- 不提供第二套 Run Engine 或 Policy Gate；
- 不暴露跨 owner 数据；
- 不作为渠道替代品（不承担微信协议）。

### 9.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| CP1 | 鉴权：`/v1/owner/*` 统一 owner token/secret；生产缺失即拒绝 | P0 |
| CP2 | 限流：按 owner + 时间窗限流，超限 429，不排队 | P1 |
| CP3 | 只读投影：会话、任务、审批、trace、审计、用量、记忆、文档、知识可查 | P0 |
| CP4 | 受控变更：审批、记忆确认/拒绝/回滚、提醒创建/取消、任务重试/运行走既有端口 | P0 |
| CP5 | 分页与上限：列表必须支持 limit/offset，默认有上限 | P1 |
| CP6 | 诊断：`/v1/owner/traces`、诊断信号、失败聚类、评测基线年龄可查 | P1 |
| CP7 | 审计：控制面变更写 audit；查询不产生副作用 | P1 |
| CP8 | CLI：本地 `cli/` 复用同一端口与鉴权，不直连数据库 | P1 |

### 9.4 接口与主流程

```text
Owner HTTP/CLI
  → 鉴权（owner token / secret）
  → 限流
  → 路由到 owner-routes/*
      ├─ 只读：调用 store/端口查询，返回结构化 JSON
      └─ 变更：调用 ButlerTaskPort / 记忆端口 / 提醒 store
  → 写 audit（变更类）
  → 返回结果（不拼渠道文案）
```

### 9.5 失败语义

| 场景 | 行为 |
| --- | --- |
| 未鉴权 | 401，不泄露资源是否存在 |
| 超限 | 429 + Retry-After 语义（可配置） |
| 资源不存在 | 404 + 可读提示 |
| 变更端口返回 null | 409/404 语义明确，不假装成功 |
| 查询异常 | 500 + 稳定错误码，不返回堆栈 |

### 9.6 验收标准

- 未鉴权请求全部拒绝；
- 只读接口不产生 `audit_events` 之外的写入；
- 变更接口都有对应端口与 audit；
- 列表接口都有分页上限；
- 跨 owner 查询返回空/404。

---

## 10. C1 契约/端口层

### 10.1 定位

Core 对外的**唯一抽象依赖**：把模型、持久化、渠道、时钟、凭证、任务、记忆等不可信或可替换边界隔离在接口之后。组合根负责注入实现。

### 10.2 非职责

- 不包含实现、不 import 具体适配器、不做 I/O；
- 不为「架构完整」创建休眠接口；
- 不承载业务规则（规则在 Domain）。

### 10.3 端口清单

| 端口 | 文件 | 用途 |
| --- | --- | --- |
| ButlerTaskPort | `butler-task.ts` | 管家 → 任务派发/查询/审批/重试 |
| ButlerSessionStore | `butler-session.ts` | 管家会话读写 |
| ButlerMemoryPort | `butler-memory.ts` | 管家用户记忆写入/召回 |
| TaskMemoryPort | `task-memory.ts` | 任务结果记忆投影 |
| PiTaskSessionStore | `pi-task-session.ts` | 任务会话快照持久化 |
| ChannelPort | `channel.ts` | 出站文本发送 |
| ModelPort | `model-port.ts` | 模型角色解析 |
| RepositoryPort | `repository.ts` | 业务状态读写 |
| ClockPort | `clock.ts` | 可注入时钟 |
| CredentialProvider | `credential-provider.ts` | 凭证解析，fail-closed |
| EventStorePort | `event-store.ts` | 不可变事件 |
| OutboxPort | `outbox.ts` | 事务后异步外发 |
| SnapshotPort | `snapshot.ts` | 运行快照 |
| ProjectionPort | `projection.ts` | 读模型投影 |

### 10.4 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| PT1 | interface-only：端口包 0 class 实现、0 fetch、0 DB 驱动、0 `node:fs` | P0 |
| PT2 | 依赖向内：端口只依赖 domain 类型，不 import adapters/persistence/runtime/apps | P0 |
| PT3 | 组合根注入：具体实现只在 `apps/api/src/*assembly*` / `bootstrap-wiring.ts` 组装 | P0 |
| PT4 | 稳定优先：新增端口必须有第二实现或真实替换/隔离需求 | P1 |
| PT5 | 错误结构化：端口返回 `{ok:false, reason}` 或抛出带 code 的错误，不返回半成品 | P0 |
| PT6 | 版本兼容：快照/记忆事件等持久化契约带版本字段，旧版本明确失败或迁移 | P0 |
| PT7 | 可选能力显式化：如 `continue?/approve?/retry?`，调用方必须处理缺失 | P1 |
| PT8 | 夹具可替换：端口必须有内存/fixture 实现用于测试 | P1 |

### 10.5 验收标准

- `packages/ports/src/**` 静态扫描无实现依赖；
- Core（`runtime + domain`）不 import `@butler/adapters` / `@butler/persistence`；
- 每个端口至少一个内存/fixture 实现或测试替身；
- 新增端口同步更新本表与 `docs/` 端口目录。

---

## 11. C2 运行时/执行层

### 11.1 定位

`packages/runtime` 是**编排层**：管家运行时、任务执行引擎、工作集、会话循环、工具边界、审批运行时、沙箱上下文、观测 tracer。它不直接持有具体数据库/模型/渠道实现。

### 11.2 非职责

- 不定义渠道协议（L0/adapter）；
- 不定义 schema（C3）；
- 不直接调用 LLM SDK（C4）；
- 不生成用户文案（L3）；
- 不复制治理规则（L4）。

### 11.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| RT1 | 一个管家循环：`ButlerRuntime.handle()` 是管家唯一轮次入口 | P0 |
| RT2 | 一个任务循环：`PiTaskRunner` 是任务唯一执行入口；legacy `RunEngine` 不再扩展 | P0 |
| RT3 | 工作集有预算：字符/消息上限，超限压缩或截断，不删 Transcript | P0 |
| RT4 | 工具硬上限：每轮工具调用次数与轮次上限可配；用尽后不再暴露工具 | P0 |
| RT5 | 最后一轮收敛：达到最大迭代后强制无工具回复，避免空转 | P0 |
| RT6 | 解码失败可恢复：注入 `decision-decode-fail` 提示并有限重试，最终给可读回复 | P1 |
| RT7 | 超时/取消：模型调用、任务轮次、单命令都有超时；取消释放槽位 | P0 |
| RT8 | Transcript 合法：首条 system、toolCall/toolResult 配对、单 system | P0 |
| RT9 | 快照恢复：跨进程恢复任务；损坏快照明确失败，不静默重置 | P0 |
| RT10 | 分层 import：runtime 不 import adapters/persistence 具体实现 | P0 |

### 11.4 主流程

```text
入站 → ButlerRuntime.handle()
  → 规则命中？→ 直接回复/派发/查询
  → Agent 轮次：工作集 → 模型 → 决策 → 工具/派发 → 持久化
  → 回复

派发 → PiTaskPortAdapter.start()
  → 准入 → runner.open() → 轮次循环
  → 工具调用（审批闸门）→ 验证 → 报告
  → onSettled 通知
```

### 11.5 失败语义

| 场景 | 行为 |
| --- | --- |
| 模型超时 | 返回可读超时回复；不丢会话 |
| 解码失败 | 有限重试后返回模型原文或合成说明 |
| 工具抛错 | 作为 toolResult 回给模型；不直接失败整轮 |
| 任务轮次超时 | 中止并回报 failed；保留已产生改动 |
| 快照损坏 | 任务 failed + 明确错误；不重跑副作用 |

### 11.6 验收标准

- 管家与任务各自只有一个执行入口；
- 工具预算耗尽后不再执行工具；
- 任务取消后槽位释放、转录保留；
- 快照损坏测试返回明确错误；
- runtime 包静态扫描无 adapters/persistence import。

---

## 12. C3 持久化层

### 12.1 定位

单一 schema 的**状态与记录仓库**：生产 Postgres、Demo PGlite；保存当前状态、不可变消息/审计、Outbox、快照、投影、会话、记忆、文档、知识与提醒。

### 12.2 非职责

- 不定义业务规则；
- 不直接向用户发送消息；
- 不拥有第二套 schema；
- 不让 Core 直接访问 Drizzle 表对象。

### 12.3 数据清单

| 类别 | 表 | 说明 |
| --- | --- | --- |
| 运行状态 | `conversations`、`messages`、`runs`、`steps` | 当前状态 + 不可变消息 |
| 治理 | `scoped_grants`、`audit_events` | 授权与审计 |
| 异步 | `outbox`、`snapshots`、`projections` | 事务后外发、快照、读模型 |
| 会话 | `butler_sessions`、`task_sessions` | 管家/任务快照 |
| 记忆 | `durable_memories`、`documents`、`project_knowledge_items` | 长期记忆与项目知识 |
| 产品面 | `tasks`、`procedures`、`reminders` | Owner 待办、流程、提醒 |
| 观测 | `trace_events`、`event_store` | trace 与事件 |

### 12.4 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| DB1 | 单一 schema：所有表定义在 `packages/persistence/src/schema.ts` | P0 |
| DB2 | 迁移可重复：启动时迁移幂等；版本不匹配拒绝启动 | P0 |
| DB3 | 当前状态直读：普通查询不依赖事件重放 | P0 |
| DB4 | 不可变记录：`messages` 只追加；`audit_events` 不可变 | P0 |
| DB5 | 幂等约束：消息/任务/派发有唯一键，重复写入被拒绝或合并 | P0 |
| DB6 | Outbox 事务性：状态提交与外发入队同事务 | P0 |
| DB7 | 快照版本：`task_sessions.snapshot` 带 version；不兼容明确失败 | P0 |
| DB8 | 保留策略：trace/审计/记忆按配置清理；清理不破坏当前状态 | P1 |
| DB9 | Demo 等价：PGlite 与 Postgres 在业务表语义上一致 | P1 |
| DB10 | 备份与恢复：生产可用 `pg_dump`；恢复后会话/任务可读 | P1 |

### 12.5 失败语义

| 场景 | 行为 |
| --- | --- |
| DB 不可用 | 写操作 fail-closed；不返回「已保存」 |
| 迁移冲突 | 拒绝启动并给出可读错误 |
| 唯一键冲突 | 视为重复入站/重复派发，返回已有结果 |
| 快照损坏 | 任务 failed；保留原记录供诊断 |
| Outbox 入队失败 | 事务回滚，状态不前进 |

### 12.6 验收标准

- 所有业务表都能在单一 schema 中找到；
- 迁移在空库与旧库都可重复执行；
- 重复消息不会产生两条 `messages`；
- 快照版本不兼容测试明确失败；
- Postgres/PGlite 关键查询测试一致。

---

## 13. C4 适配器层

### 13.1 定位

把外部世界（模型、沙箱、MCP、渠道、凭证、embedding）包装成端口实现；只做协议适配、超时、重试、错误映射，不做业务决策。

### 13.2 非职责

- 不签发/延长 Grant；
- 不绕过 Policy Gate；
- 不决定是否派发任务；
- 不拼装用户可见文案；
- 不直接写业务表。

### 13.3 适配器清单与需求

| ID | 适配器 | 需求 | 优先级 |
| --- | --- | --- | --- |
| AD1 | LLM（Anthropic/OpenAI-compatible/DeepSeek） | 统一消息/工具协议；超时；可重试错误有限重试；用量回传 | P0 |
| AD2 | Model Router | 按角色（plan/exec/intake/task）解析模型；缺配置 fail-closed | P0 |
| AD3 | MCP Client | stdio/SSE/HTTP 传输；超时；工具清单缓存；只读白名单由上层决定 | P0 |
| AD4 | Sandbox（bubblewrap） | 工作区/路径/网络/资源隔离；缺 bwrap 时报告不可用 | P0 |
| AD5 | Egress Proxy / Slirp | allowlist 出站；未列 host 拒绝 | P1 |
| AD6 | Channel（WeChat/Slack/Telegram） | `sendText` 不抛错；返回 `{ok,reason}`；按渠道分条 | P0 |
| AD7 | Credentials | 只读宿主凭证；缺失 fail-closed；不写日志 | P0 |
| AD8 | Embedding（DashScope） | 可选；缺失时不影响主链 | P2 |
| AD9 | LLM Fixture | 测试/演示可脚本化；生产不启用 | P1 |
| AD10 | 通用约束 | 适配器不 import Core 业务规则；错误映射为稳定 code | P0 |

### 13.4 失败语义

| 场景 | 行为 |
| --- | --- |
| 模型 5xx/超时 | 有限重试后返回结构化错误；不伪造回复 |
| MCP 连接失败 | 工具标记不可用；管家不崩溃 |
| bwrap 缺失 | 沙箱能力不可用；调用方 fail-closed |
| 渠道 4xx/5xx | 返回 `{ok:false, reason}`；由发送方决定是否提示 |
| 凭证缺失 | 对应能力不可用；不尝试匿名执行 |

### 13.5 验收标准

- 适配器不 import `packages/runtime` 业务模块；
- 模型/渠道/MCP 超时测试通过；
- 沙箱探测能区分「可用/不可用/配置错误」；
- 渠道发送失败不抛异常；
- 凭证缺失不产生副作用。

---

## 14. A1 自动化/调度层

### 14.1 定位

按时间或周期**产生 Trigger / 执行巡检**：定时任务、提醒、周报、候选记忆清理/提升、项目知识监听、观测心跳、后台任务执行。它只产生触发或做维护，不拥有第二套 Workflow/Policy/引擎。

### 14.2 非职责

- 不实现新的 Agent 循环；
- 不直接执行用户任务（只派发/触发）；
- 不绕过治理；
- 不承担渠道协议。

### 14.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| AU1 | 定时任务：按 `config/schedule-jobs.json` / env 产生 Trigger，复用同一管家/任务路径 | P0 |
| AU2 | 提醒：`create/list/cancel_reminder` 写 `reminders`；worker 到点发送，发送失败可重试 | P1 |
| AU3 | 周报：按 owner/星期/时间推送完成/待办/失败/审批统计；缺接收人则不启动 | P1 |
| AU4 | 记忆巡检：候选过期、自动提升与回滚按配置执行；批量有上限 | P1 |
| AU5 | 项目知识监听：文档变更同步为知识项；失败不阻塞主链 | P2 |
| AU6 | 心跳：周期检查诊断信号，按告警规则推送；有静默窗防刷屏 | P1 |
| AU7 | 幂等与错过：同一窗口只执行一次；进程重启后不补跑历史风暴 | P0 |
| AU8 | 时区：用户可见调度按 `Asia/Shanghai`；存储用 UTC epoch | P1 |
| AU9 | 忙碌策略：可配置「忙则推迟」；默认不抢占正在执行的任务 | P1 |
| AU10 | 后台任务：`BUTLER_V5_TASK_RUN_ASYNC` 等开关控制；失败写审计/日志 | P2 |

### 14.4 主流程

```text
worker tick
  → 读取配置/到期记录
  → 幂等判定（窗口/记录状态）
  → 构造 Trigger 或调用维护函数
  → 派发管家/任务 / 执行清理
  → 记录结果与下次执行时间
```

### 14.5 失败语义

| 场景 | 行为 |
| --- | --- |
| 单次 tick 失败 | 记日志，下一 tick 重试；不退出进程 |
| 重复 tick | 幂等键/状态位阻止重复执行 |
| 配置缺失 | worker 不启动并 warn；不影响主服务 |
| 长时间停机 | 重启后只执行当前窗口，不补跑全部历史 |
| 推送失败 | 记录失败原因；不阻塞其他 tick |

### 14.6 验收标准

- 定时/提醒任务只产生一次 Run；
- 提醒发送失败可观测且不丢记录；
- 周报缺接收人时不启动；
- sweeper 批量有上限、可重复执行；
- 调度层不 import 第二套 Agent 循环。

---

## 15. O1 观测/审计层

### 15.1 定位

回答「发生了什么、为什么失败、花了多少」：trace 记录单轮执行事件，audit 记录安全与变更事实，指标记录呈现/心跳/用量，诊断提供可读结论。

### 15.2 非职责

- 不阻塞业务（观测失败必须吞掉）；
- 不记录正文/secret/完整敏感参数；
- 不做第二套业务状态；
- 不作为唯一事实源重建状态。

### 15.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| OB1 | Trace 字段：conversationId/runId/stepId/parentRunId/subject/triggerSource/capability/policyDecision/grantId/waitingStepId/latency/token/cost/终止原因 | P0 |
| OB2 | Trace 保留：按天数清理；`/日志`、`/诊断`、`/v1/owner/traces` 可查 | P1 |
| OB3 | Audit：高风险动作、审批、控制面变更、越界尝试落 `audit_events` | P0 |
| OB4 | 脱敏：trace/audit/日志不含 secret、凭证、完整文件内容 | P0 |
| OB5 | 呈现观测：kind/渠道/输入输出字符/压缩/降级/耗时 | P1 |
| OB6 | 用量：token、costUsd、模型、角色可聚合；缺定价为 null | P1 |
| OB7 | 心跳/告警：失败数、审批积压、基线过期等信号可推送；有静默窗 | P1 |
| OB8 | 关联：同一 conversation/run/task 的 trace、audit、日志可串联 | P1 |

### 15.4 失败语义

| 场景 | 行为 |
| --- | --- |
| trace 写入失败 | 吞掉并 warn；业务继续 |
| audit 写入失败 | 高风险动作按 fail-closed 处理或明确降级（按动作等级） |
| 观测字段缺失 | 记 null/unknown，不伪造 |
| 告警推送失败 | 记日志；不重复刷屏 |

### 15.5 验收标准

- 每轮管家/任务都有 trace 可查；
- 高风险动作有 audit；
- 日志中搜不到 secret；
- `/诊断` 能给出可读结论；
- 观测故障不影响回复。

---

## 16. E1 评测/质量门禁

### 16.1 定位

保证「改坏即红」：分层测试、架构守卫、fixture 确定性、真实 LLM 可选回归、trace 回流场景、类型/lint/格式门禁。

### 16.2 非职责

- 不把真实 LLM 作为默认测试依赖；
- 不用测试替代人工验收；
- 不引入第二套运行时；
- 不为覆盖率而写无断言测试。

### 16.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| EV1 | 分层测试：单元、契约、集成、acceptance、e2e、eval、架构 | P0 |
| EV2 | 架构守卫：分层依赖、端口纯度、管家无副作用、任务不回调管家 | P0 |
| EV3 | 确定性：默认用 fixture/脚本化模型；真实 LLM 需显式开关 | P0 |
| EV4 | 契约测试：端口、消息、状态、工具契约 | P0 |
| EV5 | 验收场景：真实对话/任务路径可回放；失败样本可转场景草稿 | P1 |
| EV6 | 基线：真实 LLM 录制/对比；基线过期可诊断 | P1 |
| EV7 | 门禁：`typecheck`、`eslint --max-warnings 0`、`prettier`、全量 `test` | P0 |
| EV8 | 测试卫生：无自指测试、无空断言、无泄漏真实密钥 | P1 |

### 16.4 验收标准

- 新增分层边界有对应架构测试；
- 默认 `pnpm test` 不依赖网络与真实模型；
- 关键路径有 acceptance 覆盖；
- 门禁命令在 CI 可重复通过；
- 失败 turn 可导出为场景草稿。

---

## 17. D1 配置/部署层

### 17.1 定位

让单 Owner、自托管、低并发的模块化单体**可启动、可配置、可观测、可回滚**。

### 17.2 非职责

- 不引入 Kubernetes/微服务/独立消息集群作为默认；
- 不隐藏开关；
- 不让不同部署形态产生两套业务逻辑。

### 17.3 需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| CF1 | 配置文档：所有 `BUTLER_V5_*` 在 `docs/ENV.md` 有类型、默认、用途、状态 | P0 |
| CF2 | 安全默认：生产必需 secret 缺失 fail-closed；Demo 默认值仅限本地 | P0 |
| CF3 | 开关语义：bool 统一 `1/true/yes/on` 与 `0/false/no/off`；非法值回退默认并 warn | P0 |
| CF4 | 启动顺序：打开数据库并执行迁移 → 组装 wiring → 注册路由 → 启动 worker；任一失败不进入半启动 | P0 |
| CF5 | 健康检查：区分进程存活、DB 就绪、渠道就绪；不泄露配置 | P1 |
| CF6 | 优雅关闭：停止接新 Trigger，等待/取消活跃轮次，释放资源 | P1 |
| CF7 | 部署形态：单进程默认；沙箱/资源密集可拆子进程，但不改变端口与权限边界 | P1 |
| CF8 | 数据目录：PGlite/文件路径可配；生产强制 Postgres | P1 |

### 17.4 失败语义

| 场景 | 行为 |
| --- | --- |
| 必需 secret 缺失 | 启动失败或对应能力 fail-closed |
| 迁移失败 | 拒绝启动 |
| DB 不可用 | 健康检查失败；写操作拒绝 |
| 渠道配置非法 | 该渠道不注册并 warn，其他渠道可用 |
| 关闭超时 | 强制结束并记录未完成轮次 |

### 17.5 验收标准

- `docs/ENV.md` 与实际读取的变量一致；
- 生产缺 secret 时启动失败或能力拒绝；
- 健康检查不返回 secret；
- 关闭时活跃任务有明确结算；
- 单机 docker compose 可启动 demo。

---

## 18. 跨层非功能需求

### 18.1 安全

- 默认 fail-closed：认证、凭证、沙箱、Policy、路径校验；
- 最小权限：任务能力 ⊆ 授权；子任务 ⊆ 父任务；渠道只做协议；
- 脱敏：用户可见文本、trace、audit、日志都不含 secret；
- 路径安全：文件工具不得逃逸工作区；符号链接/悬空链接拒绝；
- 网络边界：未授权 host 不出站。

### 18.2 幂等

| 对象 | 幂等键 | 行为 |
| --- | --- | --- |
| 入站消息 | `channel + messageId` / `idempotencyKey` | 重复只处理一次 |
| 任务派发 | 管家生成的 `idempotencyKey` | 重复只建一个任务 |
| 审批 | `taskId + pendingStep` + `decidedAt` | 批准恰好一次 |
| 定时任务 | 窗口键/记录状态 | 同一窗口只触发一次 |
| Outbox | 事件 id | 外发不重复 |

### 18.3 恢复

- 会话快照跨进程可读；
- 已认领/过期审批启动时结算；
- `running` 历史记录视为中断，转 `failed` 并要求重试；
- 中断的 tool batch 补齐「未执行」结果，保证 transcript 合法；
- 不持久化排队状态。

### 18.4 可观测

- 每轮有 trace；高风险有 audit；呈现有指标；
- 失败原因可定位到任务/轮次/工具；
- 观测故障不影响业务。

### 18.5 可测试

- 默认无真实 LLM；
- 端口有 fixture/内存实现；
- 架构边界有静态测试；
- 关键路径有 acceptance。

---

## 19. 层间调用矩阵

| 从 \ 到 | L0 | L1 | L2 | L3 | L4 | L5 | L6 | C1 | C2 | C3 | C4 | A1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| L0 渠道 | — | ✅ 归一化 | ❌ | ✅ 呈现后发送 | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ✅ Channel | ❌ |
| L1 管家 | ❌ | — | ✅ 端口 | ✅ | ✅ 只读/审批 | ✅ 端口 | ❌ | ✅ | ✅ | ❌ | ❌ | ❌ |
| L2 任务 | ❌ | ❌ 不回调 | — | ❌ 经通知 | ✅ 审批闸门 | ✅ TaskMemoryPort | ❌ | ✅ | ✅ | ❌ | ✅ 沙箱/模型 | ❌ |
| L3 呈现 | ✅ 返回 parts | ✅ | ✅ | — | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ |
| L4 治理 | ❌ | ❌ | ✅ 任务审批 | ❌ | — | ❌ | ❌ | ✅ | ✅ | ✅ audit | ✅ 沙箱 | ❌ |
| L5 记忆 | ❌ | ✅ 端口 | ✅ 端口 | ❌ | ❌ | — | ❌ | ✅ | ❌ | ✅ store | ✅ HTTP | ❌ |
| L6 控制面 | ❌ | ✅ 只读/受控 | ✅ 只读/受控 | ❌ | ✅ 审批查询 | ✅ 查询 | — | ✅ | ❌ | ✅ 查询 | ❌ | ✅ 触发 |
| A1 调度 | ✅ 产生 Trigger | ✅ 派发 | ✅ 派发 | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ worker | ✅ | ❌ | — |
| C2 运行时 | ❌ | ✅ 被调用 | ✅ 被调用 | ✅ 返回 Raw | ✅ | ✅ | ❌ | ✅ 依赖端口 | — | ✅ 端口 | ❌ | ❌ |
| C3 持久化 | ❌ | ✅ 被调用 | ✅ 被调用 | ❌ | ✅ audit | ✅ 表 | ❌ | ✅ 实现 | ❌ | — | ❌ | ❌ |
| C4 适配器 | ✅ 渠道 | ❌ | ✅ 被调用 | ❌ | ✅ 沙箱 | ✅ HTTP | ❌ | ✅ 实现 | ❌ | ❌ | — | ❌ |

矩阵中的 ❌ 是硬禁止，由架构测试锁定；✅ 表示允许且必须有明确契约。

---

## 20. 全层验收矩阵

| 层 | 关键验收 | 测试落点 |
| --- | --- | --- |
| L0 渠道 | 认证、去重、归一化、寻址 | `apps/api/src/routes/*.test.ts`、`inbound-ordering.test.ts` |
| L1 管家 | 只路由、命令、派发幂等、审批转发、结果交付 | `butler-runtime.test.ts`、`rule-router.test.ts`、`pi-task-adapter.test.ts` |
| L2 任务 | 工具面、审批、沙箱、报告、取消、子代理、恢复 | `pi-task-runner.test.ts`、`pi-native-tools.test.ts`、`pi-task-adapter.test.ts` |
| L3 呈现 | 分条、脱敏、事实渲染、降级、幂等键 | `presentation-pipeline.test.ts`、`presentation.test.ts` |
| L4 治理 | Policy 三态、审批恰好一次、Grant、沙箱 fail-closed | `policy-gate.test.ts`、`approval-runtime.test.ts`、`sandbox/*.test.ts` |
| L5 记忆 | 用户隔离、任务摘要、候选治理、故障不阻塞 | `butler-memory*.test.ts`、`durable-memory*.test.ts`、`project-knowledge*.test.ts` |
| L6 控制面 | 鉴权、限流、分页、只读不变更、变更走端口 | `owner-routes*.test.ts`、`owner-auth.test.ts`、`owner-rate-limit.test.ts` |
| C1 端口 | 纯接口、依赖向内、版本兼容 | `tests/architecture/section7-*`、`section3-*` |
| C2 运行时 | 单入口、预算、超时、快照、import 边界 | `butler-runtime.test.ts`、`pi-task-runner.test.ts`、`run-engine*.test.ts` |
| C3 持久化 | schema、迁移、幂等约束、Outbox、快照 | `persistence/*.test.ts`、`task-session-store.test.ts` |
| C4 适配器 | 超时、错误映射、沙箱探测、渠道不抛错 | `adapters/**/*.test.ts` |
| A1 调度 | 幂等 tick、错过不风暴、提醒/周报/巡检 | `schedule-worker.test.ts`、`reminder-worker.test.ts`、`*-sweeper.test.ts` |
| O1 观测 | trace 字段、audit、脱敏、观测不阻塞 | `trace-store.test.ts`、`audit-service.test.ts`、`local-tracer.test.ts` |
| E1 评测 | 分层、架构守卫、fixture、门禁 | `tests/architecture/*`、`tests/acceptance/*`、`tests/eval/*` |
| D1 配置 | env 文档、fail-closed、启动/关闭、健康 | `env-util.test.ts`、`butler-assembly.test.ts`、`wiring*.test.ts` |

---

## 21. 实施批次建议（批准后另开 tasks.md）

> 状态：P13-A~H 已于 2026-12-01 实现并验证；任务勾选见 [`tasks.md`](./tasks.md)（均按「工作项 + 验收点」粒度）。

| 批次 | 内容 | 主要落点 |
| --- | --- | --- |
| P13-A | 渠道/入口层收敛：认证、去重、归一化、寻址测试补齐 | `apps/api/src/routes/*`、`inbound-ordering.ts`、`lib/channel-seen-ids.ts` |
| P13-B | 呈现层收口：所有出口经 `present()`，补事实渲染与降级测试 | `packages/runtime/src/butler/presentation*`、`apps/api/src/presentation-*` |
| P13-C | 治理层口径统一：任务审批与 legacy 审批单一契约、TTL、恰好一次 | `approval-runtime.ts`、`pi-task-runner.ts`、`scoped-grant-service.ts` |
| P13-D | 记忆层：用户隔离、任务摘要、候选治理、故障降级测试 | `memory-runtime.ts`、`durable-memory-*`、`project-knowledge-*` |
| P13-E | 控制面：鉴权/限流/分页/只读约束与审计 | `owner-routes/*`、`owner-auth.ts`、`lib/owner-rate-limit.ts` |
| P13-F | 端口/运行时/持久化边界守卫与版本策略 | `packages/ports/*`、`tests/architecture/*`、`schema.ts` |
| P13-G | 适配器与调度：超时/失败映射、幂等 tick、错过语义 | `packages/adapters/*`、`*-worker.ts`、`*-sweeper.ts` |
| P13-H | 观测/评测/配置：字段、脱敏、门禁、ENV 对齐 | `trace-*`、`audit-*`、`docs/ENV.md`、`scripts/eval/*` |

---

## 22. 明确不做

- 每任务 worktree / 每任务独立目录（Phase 10/11/12 已定）；
- 同项目并行（产品约束：同项目一次只做一个任务）；
- 任务层直连 MCP（含只读）；
- 附件交付（用 `changedFiles` + `tests` 代替）；
- 通用 Event Bus / Kafka / Redis Stream / 独立 Broker；
- 全量 Event Sourcing / CQRS 读写分离；
- 多租户、组织权限、计费、插件市场；
- 第二套 Run Engine / Policy Gate / 审批状态机；
- 为「架构完整」创建休眠端口或空实现。

---

## 23. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 层数多导致职责再次漂移 | §19 调用矩阵 + 架构测试锁定；新增能力先归层再实现 |
| 呈现层成为第二个业务出口 | 所有用户可见文本必须构造 `RawOutbound`；静态扫描禁止旁路拼接 |
| 治理层与任务审批出现两套语义 | 统一 `approvalOutcome` 与 TTL；管家只转发，不维护状态 |
| 记忆层拖慢主链 | 端口失败即跳过；召回/写入有超时与预算 |
| 控制面绕过权限 | 所有变更走端口 + audit；只读接口不写业务表 |
| 调度层重复触发 | 窗口幂等键 + 状态位；重启不补跑历史 |
| 观测层泄露隐私 | 统一脱敏函数；日志/trace/audit 字段白名单 |
| 配置膨胀 | 只保留 `BUTLER_V5_*` 一套口径；新增开关必须文档化并给默认 |

---

## 24. 范围决策（Owner 授权自行裁定）

本文按 Owner「自行评估和决定」的授权完成分层与需求设计；以下范围问题一并定稿，不再作为开放项：

| ID | 决策 | 理由 |
| --- | --- | --- |
| S1 | P13 批次按 A → H 顺序推进；每批独立可验收，不跨批混改。 | 先收口渠道/呈现/治理，再补记忆/控制面，最后做边界守卫与调优，风险递增最小。 |
| S2 | 本阶段不补 Web 控制台；控制面维持 HTTP + CLI。 | 单 Owner 场景下 HTTP/CLI 已能覆盖诊断、审批与查询；Web 控制台涉及前端栈与鉴权面，收益不足。 |
| S3 | 本阶段不引入强制真实 LLM 基线；保留 `record:real-llm` / `diff:real-llm` 作为可选回归。 | 真实模型成本与波动会拖慢主测试链；默认 fixture 保证确定性，基线对比按需执行。 |
