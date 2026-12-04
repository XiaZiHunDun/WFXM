# 手机端异常定位与反馈设计

日期：2026-12-04
状态：设计稿（待评审，未实现）
关联：微信管家、butler runtime、observability、audit_events

## 1. 背景与目标

用户在手机微信里使用管家时，无法查看服务器日志、堆栈或控制台。出现异常后，
用户能提供的通常只有一句“失败了”或一张截图，运营侧难以定位。

目标：

1. 任何用户可见的失败都带一个**可抄写、可转发的问题编号**。
2. 服务端在失败发生时就**同步留下结构化记录**，不依赖用户描述。
3. 用户可用自然语言找回最近一次失败，并可一键反馈。
4. 运营可按编号反查完整上下文（已脱敏）。
5. 不向用户暴露堆栈、内部路径、原始异常文本或密钥。

非目标：

- 不建设完整 APM/OTEL 平台，不替代现有 trace。
- 不在数据库中保存用户完整消息原文。
- 不做自动修复或自动重试编排。

## 2. 现状可复用能力

| 能力 | 位置 | 现状 |
|---|---|---|
| 错误码注册表 | `packages/domain/src/observability/error-codes.ts` | 已有 `TraceErrorCode`、`resolveErrorCode`、`turnIdShort` |
| 失败信封 | 同上 `formatFailureEnvelope` | 仅 LLM 失败路径使用 |
| Turn 追踪 | `packages/domain/src/observability/local-trace.ts`、`local-tracer.ts` | `turnId/conversationId/runId/stepId/subject/durationMs` |
| 审计事件 | `packages/persistence/src/schema.ts` `audit_events` | 有 `correlationId`、`actor`、`conversationId`、`runId`、`detail` |
| 只读诊断 | `apps/api/src/wechat/observability-commands.ts` | `/诊断`、`/日志`，owner-only |
| 任务失败通知 | `apps/api/src/wechat/run-notify.ts` | 有失败通知，但无问题编号 |
| 媒体发送失败 | `apps/api/src/wechat/send-wechat-file.ts` | 返回可读原因，无问题编号 |

## 3. 核心概念

### 3.1 问题编号（incidentId）

- 面向用户的主键，格式 `IN-XXXXXX`。
- 字符集：Crockford Base32（去掉 `I/L/O/U`），6 位，约 10 亿组合。
- 由服务端在失败时生成；`turnId` 继续作为内部 trace 关联键。
- 用户回复、失败通知、日志、数据库记录都使用同一个编号。
- 编号不含用户信息、时间和项目名，避免泄露。

### 3.2 失败信封 v2

统一格式：

```
抱歉，这一步没成功。问题编号：IN-7K3F9Q（E-TOOL-01）
发「上次怎么了」查看，或把这条信息发给客服。
```

规则：

- 保留稳定错误码，去掉面向用户的 `turn-xxx` 片段（内部保留）。
- 已有 `formatFailureEnvelope` 升级为接受 `incidentId`。
- 不展示原始异常、路径、堆栈、模型响应。
- 已委派/已有工具调用时，保留现有“不要原样重发”的提示语义。

### 3.3 Incident 记录

新增表 `incidents`（推荐），字段：

| 字段 | 说明 |
|---|---|
| `incident_id` | `IN-XXXXXX`，主键 |
| `created_at` / `last_seen_at` | 首次/最近发生时间 |
| `occurrence_count` | 同一轮重复失败计数 |
| `status` | `open` / `reported` / `resolved` |
| `stage` | `inbound` / `llm` / `tool` / `task` / `media` / `notification` / `request` / `startup` |
| `error_code` | `TraceErrorCode` |
| `turn_id` / `message_id` | 入站关联 |
| `conversation_id` / `subject` | 会话与 owner |
| `project_id` / `task_id` / `run_id` / `step_id` | 任务链路 |
| `tool_name` | 工具类失败 |
| `summary` | 脱敏后的一句话原因 |
| `detail` | 脱敏后的结构化上下文（jsonb） |
| `app_version` | 部署版本 |

建议索引：

- `(subject, created_at desc)`
- `(conversation_id, created_at desc)`
- `(turn_id)`
- `(status, created_at desc)`

去重键：`(turn_id, stage, error_code)`。同一轮重复失败累加 `occurrence_count`，
不新增行；`turn_id` 为空的通知类失败使用 `(message_id, stage, error_code)`。

备选（Phase 0 应急）：先写 `audit_events`（`action="incident.record"`，
`correlationId=messageId`），不建表；但查询与状态管理会受限，建议正式实现时建表。

## 4. 采集点

| 阶段 | 代码位置 | 采集内容 |
|---|---|---|
| 入站兜底 | `apps/api/src/wechat/inbound-butler.ts` catch 分支 | turnId、messageId、会话、错误码 |
| LLM 失败 | `withLlmFailureEnvelope` | 模型名、耗时、是否已委派 |
| 工具失败 | `packages/runtime/src/butler/butler-runtime.ts` `executeTool` 失败分支 | 工具名、参数键名（不含值）、耗时 |
| 任务失败 | `apps/api/src/wechat/run-notify.ts` 失败通知 | taskId、runId、最后错误摘要 |
| 媒体外发失败 | `apps/api/src/wechat/send-wechat-file.ts` | 文件名、大小、mime、上传/发送阶段 |
| 请求级异常 | Fastify error handler / HTTP 入口 | 路由、状态码、correlationId |
| 启动/配置错误 | 启动日志 | 配置键名、缺失项（不带值） |

运行时（packages）不直接依赖数据库：通过 `ButlerRuntimeOptions.onIncident`
回调把失败事件交给 API 层，由 `apps/api/src/observability/incident-service.ts`
统一落库与生成编号。

### 4.1 Incident Service

新增 `apps/api/src/observability/incident-service.ts`：

- `recordIncident(input): Promise<{ incidentId: string }>`
  - 生成/复用编号；写库；写一条 JSON 日志（含 `incidentId/turnId/code/stage`）。
  - 写库失败时仍返回编号，并记录 `[incident] persist-failed` 日志，保证用户可报编号。
- `findLastIncident(subject, withinMs)`：供「上次怎么了」。
- `findIncident(incidentId, subject?)`：供 `/诊断 <编号>` 与运营接口。
- `createFeedback({ incidentId, subject, note })`：供「反馈问题」。
- 统一脱敏：`redactIncidentDetail()`，只保留 allowlist 字段。

## 5. 用户侧入口

### 5.1 上次怎么了

自然语言识别（放在微信 preTurn/命令层，优先于模型）：

- 触发词：`上次怎么了`、`刚才怎么了`、`上次报错`、`刚才失败`、`出什么问题了`
- 行为：查询该 owner 最近 24 小时最近一条 `open` incident。
- 回复示例：

```
最近一次问题是 IN-7K3F9Q（E-TOOL-01，工具执行失败），发生在 14:02。
我已经记录，发「反馈问题」可以提交给管理员。
```

- 无记录：`最近 24 小时没有记录到失败。`

### 5.2 反馈问题

- 触发词：`反馈问题`、`我要反馈`、`反馈：<补充说明>`
- 行为：取最近一条 incident（或用户在句子里带的编号），创建 `support_tickets`：
  - `ticket_id`、`incident_id`、`subject`、`note`（用户主动提供，脱敏）、`status=open`
- 回复：`已提交，反馈编号 FB-XXXX。管理员会按问题编号 IN-7K3F9Q 定位。`
- 同一 incident 重复反馈：复用未关闭 ticket，避免刷单。
- 反馈默认不附带最近消息内容；只保存用户主动输入的补充说明（脱敏后）。

### 5.3 失败主动带编号

- LLM 失败信封、任务失败通知、媒体发送失败、请求级兜底都带 `问题编号`。
- 通知文案保持简短，编号放在第一行，方便用户直接转发。

## 6. 运营侧定位

- 微信 owner 命令：`/诊断 <编号>` 返回脱敏详情（阶段、错误码、时间、任务、最近 trace）。
- HTTP（Phase 2 优先）：
  - `GET /v1/owner/incidents/:id`
  - `GET /v1/owner/incidents?subject=&stage=&status=&since=`
- CLI（Phase 2 之后补）：
  - `pnpm --filter @butler/api incident:show --id IN-7K3F9Q`
  - `pnpm --filter @butler/api incident:list --subject <id> --since 24h`
- 现有 `/诊断` 聚合增加：近 24 小时 incident 数、按 stage 分布。

## 7. 脱敏与保留

- `summary` 使用 `safeOwnerError` 生成的 owner-safe 文案。
- `detail` 只保存 allowlist：阶段、错误码、工具名、耗时、模型名、文件大小/mime、
  重试次数、是否已委派、trace 引用。
- 不保存：用户消息原文、模型完整响应、文件内容、环境变量值、密钥、token。
- 用户消息只保存 `sha256` 与长度，用于关联，不用于阅读。
- 堆栈只进服务端日志，与 `incidentId` 同行，数据库不存堆栈。
- 保留 30 天；每日清理任务删除过期 `incidents` 与已关闭 `support_tickets`。
- 查询必须校验 owner/运营权限；编号不可枚举（6 位 Base32 + 速率限制）。

## 8. 失败时的降级

- 数据库不可用：仍生成编号并写 JSON 日志；回复用户编号。
- 日志系统不可用：不阻塞回复；编号仍在内存/响应中。
- 编号生成冲突：最多重试 3 次；仍冲突则使用 `IN-` + turnId 前 6 位。

## 9. 分阶段落地

### Phase 1（P0，最小闭环）

1. 新增 `incidents` 表与迁移。
2. `incident-service` + 脱敏。
3. 统一失败信封 v2，接入 LLM/入站/工具/任务/媒体失败。
4. 「上次怎么了」查询。
5. 失败通知主动带编号。

验收：模拟 LLM/任务/媒体失败，用户回复含 `IN-` 编号；数据库有对应记录；
`上次怎么了` 能返回该编号。

### Phase 2（P1）

1. 「反馈问题」与 `support_tickets`。
2. `/诊断 <编号>` 与 HTTP 查询（CLI 放到后续）。
3. 运营列表与按 stage 过滤。

### Phase 3（P2）

1. 同类错误聚合、按错误码计数、告警。
2. 与现有 trace/日志查询打通，支持一键跳转。
3. 版本/环境维度对比。
4. CLI `incident:show` / `incident:list`。

## 10. 测试计划

单元：

- 编号格式、字符集、冲突重试。
- 信封 v2 不包含堆栈/路径/UUID。
- 脱敏 allowlist：token、密钥、文件内容不会进入 `detail`。
- 去重：同一 `(turn_id, stage, code)` 只累加计数。

集成：

- 模拟 LLM 失败、工具失败、任务失败、媒体 5xx 各一次，断言：
  - 用户回复含 `IN-` 编号与错误码；
  - `incidents` 行字段完整；
  - `上次怎么了` 返回同一编号。
- 模拟 DB 写失败，断言仍返回编号且日志有 `persist-failed`。
- 越权：其他 owner 查询编号返回拒绝。

## 11. 已确认决策（2026-12-04）

| 项 | 决策 |
|---|---|
| 保留期 | incident 与已关闭反馈记录保留 30 天，每日清理 |
| 反馈附带消息 | 不附带；只保存用户主动输入的补充说明（脱敏后） |
| 编号前缀 | 不加环境/部署前缀，统一 `IN-XXXXXX` |
| 运营查询入口 | HTTP 优先（`/v1/owner/incidents`），CLI 后续补 |
