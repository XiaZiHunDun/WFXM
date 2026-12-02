# Phase 13 — P13-A ~ P13-H 实施任务清单

> 依据：[`spec.md`](./spec.md) §21
> 状态：Done（2026-12-01）
> 说明：P13-A~H 统一按「工作项 + 验收点」粒度拆分；P13-C 已压缩到 12 条，与其他批次同量级。
> 执行方式：每批独立可验收；F/H 是跨批守卫与收尾，不单独追求一次性交付。
> 验证：`pnpm typecheck`、改动文件 eslint（`--max-warnings 0`）、`pnpm test` 全绿。

---

## 0. 批次总览

| 批次 | 主题 | 任务数 | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| P13-A | 渠道/入口层收敛 | 8 | 无 | Done |
| P13-B | 呈现层收口 | 8 | A | Done |
| P13-C | 治理层审批口径统一 | 12 | B | Done |
| P13-D | 记忆层 | 9 | C | Done |
| P13-E | 控制面 | 8 | C/D | Done |
| P13-F | 端口/运行时/持久化边界守卫 | 8 | A–E 完成后收尾 | Done |
| P13-G | 适配器与调度 | 10 | C | Done |
| P13-H | 观测/评测/配置 | 10 | 全批收尾 | Done |

建议顺序：**A → B → C → D → E → G → F/H**。F/H 的任务可在每批完成时同步勾选，不阻塞业务批次。

---

## A. 渠道/入口层收敛（8）

> 状态：Done（2026-12-01）。已补 WeChat/Slack/通用渠道的 messageId 重放去重；认证、归一化、寻址、乱序、媒体、健康均核实已有实现并补关键测试。

目标：入口只做认证、归一化、幂等、寻址；不出现意图判断或业务状态机。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | A1 | 入站认证矩阵：WeChat/Channel/WS 校验 secret，生产缺失 fail-closed | `apps/api/src/routes/inbound.ts`、`routes/ws-subscribe.ts` | 未带 secret 全部拒绝且不产生任务/记忆副作用 |
| [x] | A2 | 渠道信任边界：Slack 签名 + user allowlist，Telegram secret + allowlist | `routes/slack-events.ts`、`routes/telegram-webhook.ts` | 非法签名/非 allowlist 用户被拒绝；日志不含正文 |
| [x] | A3 | 归一化契约：统一 `InboundMessage`，保留 projectId/messageId/channelKind/media | `apps/api/src/channel-inbound.ts`、`packages/runtime/src/intake/normalize-inbound.ts` | 各渠道 payload 都能落成同一结构；缺字段有明确默认 |
| [x] | A4 | 幂等键：优先 messageId，无 ID 时用内容指纹 + 60s 窗口 | `apps/api/src/lib/channel-seen-ids.ts`、`channel-inbound.ts` | 同消息重放只产生一次 turn；窗口外重复可执行 |
| [x] | A5 | 回复寻址：记录 `conversationId → channelKind + address(+threadTs)` | `apps/api/src/butler-runtime-provider.ts`、`channel-outbound.ts` | detached 完成/审批通知能回到正确会话 |
| [x] | A6 | 乱序防护：按序号 + 时间窗判定 | `apps/api/src/inbound-ordering.ts` | 过期/乱序消息不抢占当前 turn |
| [x] | A7 | 媒体入站：下载、解密、大小上限、失败不阻塞文本 | `packages/adapters/src/wechat/ilink-media*`、`apps/api/src/channel-media.ts`、`routes/telegram-webhook.ts` | 超限/解密失败有可读结果；文本照常处理 |
| [x] | A8 | 健康与就绪：区分 liveness 与 readiness | `apps/api/src/routes/health.ts` | `/health` 返回 db 状态与 uptime；`/health/live` 不依赖外部 |

---

## B. 呈现层收口（8）

> 状态：Done（2026-12-01）。`sendWechatText` 已改为经 `present()` 出口，提醒/周报/心跳不再有旁路；补 facts、分条、脱敏、摘要回退、deliveryKey、observer 测试。

目标：所有 owner 可见文本经 `present()`，渠道分条/脱敏/降级一致。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | B1 | 出口盘点：所有用户可见文本构造 `RawOutbound` | `packages/runtime/src/butler/presentation-pipeline.ts`、`apps/api/src/presentation-outbound.ts` | 静态扫描无旁路拼接；新增出口必须经 `present()` |
| [x] | B2 | 事实渲染：`changedFiles/tests/duration/errorCode/nextAction` 优先于自由文本 | `presentation-condense.ts` | 事实存在时不被正文截断吞掉 |
| [x] | B3 | 分条与截断：WeChat 1800 / Demo 8000；不静默丢尾 | `presentation.ts`、`presentation-pipeline.ts` | 超长消息分条；无法切分时带截断提示 |
| [x] | B4 | 脱敏：secret、绝对路径、内部工具名不进入用户可见文本 | `presentation.ts`、`secret-redact.ts` | 含 secret/路径输入在输出中被替换 |
| [x] | B5 | 通知压缩：`result/reminder` 可选摘要，2s 超时回退确定性压缩 | `apps/api/src/outbound-summarizer.ts`、`presentation-pipeline.ts` | 摘要超时/抛错不影响发送 |
| [x] | B6 | 幂等键：`deliveryKey = correlationId + kind + revision` | `presentation-pipeline.ts` | 发送方可按 key 去重；重发 revision 可区分 |
| [x] | B7 | 指标：`PresentationObserver` 记录 kind/渠道/字符数/压缩/降级/耗时 | `apps/api/src/presentation-observer.ts`、`presentation-audit.ts` | observer 抛错被吞掉；指标可查询 |
| [x] | B8 | 测试：分条、截断、事实渲染、脱敏、降级、deliveryKey | `presentation-pipeline.test.ts`、`presentation.test.ts`、`presentation-outbound.test.ts` | 全部断言可重复；无网络依赖 |

---

## C. 治理层审批口径统一（12）

> 状态：Done（2026-12-01）。TTL 统一 30 分钟、认领原语与启动恢复、卡片/文字单一转发、审批预览与测试已完成。

目标：任务审批与 legacy 审批共用一套 TTL、结果语义、恰好一次和通知口径；管家只做转发。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | C1 | 统一审批结果与转发：定义 `approved/denied/expired/duplicate/not-found/forbidden` 六态，抽出 `forwardTaskApproval()`，卡片回调与文字「确认/拒绝」共用；缺失/越权/非 paused 分别归 not-found/forbidden/duplicate | 新增 `packages/runtime/src/butler/approval-result.ts`、`butler-runtime.ts` | 两条路径同输入同输出；六态可区分；删除重复分支 |
| [x] | C2 | 管家任务审批单一出口守卫 | 新增 `tests/architecture/approval-single-contract.test.ts` | `butler-runtime.ts` / `butler-inbound.ts` 不 import `approval-runtime` / `scoped-grant-service` 处理任务审批 |
| [x] | C3 | TTL 领域默认与 `PolicyGate` 注入：默认 30 分钟，`<=0` 生成 `Number.MAX_SAFE_INTEGER` | `packages/domain/src/governance/types.ts`、`packages/runtime/src/policy-gate.ts` | 纯函数；现有调用不传时兼容；单测覆盖默认/自定义/关闭 |
| [x] | C4 | TTL 共享解析与两条链路接线：`resolveApprovalTtlMs(env)`，legacy 与任务同值 | 新增 `apps/api/src/approval-config.ts`、`tool-boundary.ts`、`butler-assembly.ts` | 同一 env/默认；非法值 warn 回退；任务与 legacy 的 `expiresAtMs` 一致 |
| [x] | C5 | 过期语义对齐 | `approval-runtime.ts`、`pi-task-runner.ts` | 两条链路过期都「不执行 + 明确文案」；`<=0` 都不过期 |
| [x] | C6 | 审批认领原语 `claimApprovalStep()`：仅当 `kind=approval && status=waiting && output.claimedAt` 为空时写入 | `packages/domain/src/runtime/store-contract.ts`、`packages/persistence/src/runtime-store.ts`、`packages/persistence/src/memory/runtime-store.ts` | Postgres 单条条件 UPDATE；内存原子判断；并发只有一个成功；不新增列/表 |
| [x] | C7 | `approveWaitingStep` / `denyWaitingStep` 先认领再执行 | `packages/runtime/src/approval-runtime.ts` | 只签一次 Grant、只写一次终态与 audit；未认领到返回 `alreadyProcessed`；并发 approve/deny 只有一个成功 |
| [x] | C8 | 启动恢复已认领但未完成的 legacy 审批 | `approval-runtime.ts`、`apps/api/src/bootstrap-wiring.ts`（或等价装配点） | 重启后结算为 failed + `approval.recovered`，不重复执行 |
| [x] | C9 | 任务审批通知与预览 | `packages/ports/src/core/butler-task.ts`、`pi-task-adapter.ts`、`approval-notice.ts`、`approval-preview.ts` | `pending.preview` 可选；bash 命令、write/edit 文件与行数可预览；相对路径、长度有界、无 secret；开关关闭时不生成 |
| [x] | C10 | 统一审批 trace 代码 | `pi-task-runner.ts`、`butler-runtime.ts` | `approval:required` / `approval:pending-cleared` / `approval:duplicate` / `approval:expired` 稳定可查 |
| [x] | C11 | 测试补齐与全量门禁 | `governance/types.test.ts`、`policy-gate.test.ts`、`approval-runtime.test.ts`、`pi-task-adapter.test.ts`、`butler-runtime.test.ts`、`approval-notice.test.ts`、`approval-preview.test.ts`、`tests/architecture/approval-single-contract.test.ts` | 六态、TTL、并发恰好一次、卡片/文字一致、预览脱敏均有断言；typecheck + eslint + 全量测试全绿 |
| [x] | C12 | 文档同步 | `docs/ENV.md` §11、Phase 12 spec §4.7、`spec.md` §21、`docs/plans/README.md` | 明确 TTL 同时作用于 legacy 与任务审批；索引可检索任务清单 |

---

## D. 记忆层（9）

> 状态：Done（2026-12-01）。三层隔离、用户隔离、任务摘要、候选治理与项目知识同步均已核实存在；补召回字符预算、注入失败降级、任务记忆字段守卫与删除级联测试。

目标：Transcript / Butler Memory / Task Memory / Project Knowledge 严格分离；记忆故障不阻塞主链。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | D1 | 三层隔离守卫：三张表/模块不互相写入 | `tests/architecture/three-memory-separation.test.ts` | 跨层 import/写入 = 0 |
| [x] | D2 | 用户隔离：Butler Memory 召回必须带 `userId` | `apps/api/src/butler-memory-http.ts`、`local-memory.ts`、`memory-runtime.ts` | 两个 owner 同 query 不串 |
| [x] | D3 | 任务记忆只传派生摘要 | `packages/ports/src/core/task-memory.ts`、`pi-task-adapter.ts` | 事件中无原始转录 |
| [x] | D4 | 记忆注入预算：召回条数/字符上限 | `durable-memory-inject.ts`、`project-knowledge-inject.ts` | 超限截断；不挤占工作集 |
| [x] | D5 | 召回/写入失败降级 | `memory-runtime.ts`、`butler-memory-bootstrap.ts` | `auto` 回落本地；`http` 跳过；对话照常 |
| [x] | D6 | 候选治理：去重、过期、自动提升、回滚 | `dedup-config.ts`、`candidate-expires-sweeper.ts`、`auto-promote-sweeper.ts`、`owner-routes/memories*.ts` | 每条路径有测试；批量有上限 |
| [x] | D7 | 项目知识同步：文档变更 → 知识项 | `project-knowledge-sync.ts`、`project-knowledge-watch-worker.ts` | 变更可同步；失败不阻塞主链 |
| [x] | D8 | 删除与保留：原始数据删除时同步派生内容 | `durable-memory-*`、`project-knowledge-*`、`trace-store.ts` | 删除路径有测试；保留策略可配 |
| [x] | D9 | 记忆测试补齐 | `butler-memory-*`、`memory-runtime.test.ts`、`owner-memory-routes.test.ts`、`project-knowledge-*` | 覆盖隔离、降级、候选治理 |

---

## E. 控制面（8）

> 状态：Done（2026-12-01）。统一鉴权/限流、列表分页、只读零写入守卫、变更审计与 CLI 架构守卫已完成。

目标：Owner 可查、可受控变更；不绕过管家/任务层执行副作用。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | E1 | Owner 鉴权统一 | `apps/api/src/owner-auth.ts`、`owner-routes.ts` | `/v1/owner/*` 未鉴权全部拒绝；不泄露资源存在性 |
| [x] | E2 | 限流：owner + 时间窗 | `apps/api/src/lib/owner-rate-limit.ts` | 超限 429；不同 owner 互不影响 |
| [x] | E3 | 列表分页与默认上限 | `apps/api/src/owner-routes/*` | 所有列表支持 limit/offset；默认有上限 |
| [x] | E4 | 只读接口无业务写入 | `owner-routes/traces-procedures-tasks.ts`、`usage.ts`、`audit-fatigue.ts` | 查询不写业务表 |
| [x] | E5 | 变更接口走既有端口 | `approvals-runs.ts`、`memories.ts`、`reminders.ts`、`tasks-run.ts` | 审批/记忆/提醒/任务均经端口，不直连 store |
| [x] | E6 | 变更审计 | `audit-service.ts`、`owner-routes/*` | 变更写 audit；查询不写 |
| [x] | E7 | 诊断与失败聚类 | `diagnostics.ts`、`failure-clusters.ts`、`owner-routes/traces-procedures-tasks.ts` | 可按 conversation/run/task 查看 |
| [x] | E8 | CLI 复用端口与鉴权 | `cli/`、`apps/api/src/cli-run.ts` | 不直连数据库；与 HTTP 行为一致 |

---

## F. 端口/运行时/持久化边界守卫（8）

> 状态：Done（2026-12-01）。新增 ports 纯度与任务层不回调管家守卫；依赖方向、快照版本、outbox 事务与单入口沿用既有测试。

目标：把分层与依赖规则变成「改坏即红」的测试，作为 A–E 的收尾门禁。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | F1 | 端口纯度：无实现、无 IO、无具体依赖 | `packages/ports/src/**`、`tests/architecture/section7-ports-main.test.ts` | interface-only；0 class/fetch/DB/fs |
| [x] | F2 | Core 依赖向内 | `packages/runtime/src/**`、`packages/domain/src/**`、`dependency-direction.test.ts` | 不 import adapters/persistence |
| [x] | F3 | 管家无执行能力 | `butler-routing-boundary.test.ts` | 无 pi-native-tools/沙箱/写文件 |
| [x] | F4 | 任务不回调管家 | 新增任务层 import 守卫 | 任务层不 import `butler-runtime`/渠道入口 |
| [x] | F5 | 单一 schema 与迁移幂等 | `packages/persistence/src/schema.ts`、`migrations/*` | 空库/旧库重复执行；版本不匹配拒绝启动 |
| [x] | F6 | 快照版本 | `task-session-store.ts`、`pi-task-session.ts` | `version !== 1` 明确失败；损坏不静默重置 |
| [x] | F7 | Outbox 事务性 | `outbox-post-transactional.test.ts` | 状态提交与外发入队同事务 |
| [x] | F8 | 运行时单入口 | `butler-runtime.ts`、`pi-task-runner.ts`、`run-engine.ts` | 管家/任务各一个入口；legacy 不扩展 |

---

## G. 适配器与调度（10）

> 状态：Done（2026-12-01）。适配器补 LLM 超时/有限重试与结构化错误、MCP 工具清单缓存；调度幂等、重启只跑当前窗口、沙箱 fail-closed、渠道不抛错均有守卫测试。

目标：外部世界失败可解释、可降级；调度只产生 Trigger，不拥有第二套引擎。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | G1 | 模型超时与错误映射 | `packages/adapters/src/llm/*`、`model-router.ts` | 5xx/超时有限重试；返回结构化错误 |
| [x] | G2 | 模型用量与定价 | `apps/api/src/llm-pricing.ts`、`adapters/llm/*` | token/costUsd 透传；缺定价为 null |
| [x] | G3 | MCP 超时、工具缓存、只读白名单 | `packages/adapters/src/mcp/*`、`apps/api/src/mcp-*.ts` | 连接失败工具不可用；只读白名单由上层控制 |
| [x] | G4 | 沙箱探测与 fail-closed | `sandbox-probe.ts`、`bubblewrap-runner.ts`、`p3-seam-guard.test.ts` | 缺 bwrap 拒绝执行，不静默降级 |
| [x] | G5 | 渠道发送不抛错 | `wechat/index.ts`、`slack/index.ts` | 返回 `{ok,reason}`；超时可控 |
| [x] | G6 | 凭证 fail-closed | `adapters/credentials/host-credentials.ts` | 缺失即不可用；日志无 secret |
| [x] | G7 | 调度幂等与错过语义 | `schedule-worker.ts`、`schedule-run.ts` | 同窗口只触发一次；重启不补跑历史 |
| [x] | G8 | 提醒与周报 | `reminder-worker.ts`、`weekly-digest-worker.ts` | 缺接收人不启动；失败不丢记录 |
| [x] | G9 | 巡检 worker | `candidate-expires-sweeper.ts`、`auto-promote-sweeper.ts`、`project-knowledge-watch-worker.ts` | 批量上限；重复 tick 幂等 |
| [x] | G10 | 适配器/调度测试 | `packages/adapters/**/*.test.ts`、`schedule-*`、`reminder-*`、`weekly-digest*` | 超时、错误、幂等、错过均有断言 |

---

## H. 观测/评测/配置（10）

> 状态：Done（2026-12-01）。trace/audit/脱敏/指标/评测/门禁/ENV/启动顺序均已核实存在；补统一审批 TTL 与预览的 ENV 对齐。

目标：每轮可解释、可追溯；默认测试确定性；配置可启动、可关闭、可回滚。

| 完成 | ID | 任务 | 主要文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | H1 | Trace 字段完整 | `packages/persistence/src/trace-store.ts`、`runtime/observability/local-tracer.ts` | 14 字段可查；缺失记 unknown |
| [x] | H2 | Audit 覆盖高风险与变更 | `audit-service.ts`、`approval-runtime.ts`、`owner-routes/*` | 审批/越界/控制面变更可查 |
| [x] | H3 | 统一脱敏 | `secret-redact.ts`、日志/trace/audit | 搜不到 secret/凭证 |
| [x] | H4 | 呈现与心跳指标 | `presentation-observer.ts`、`observability-heartbeat.ts` | 指标失败不影响业务；告警有静默窗 |
| [x] | H5 | 用量聚合 | `owner-routes/usage.ts`、`llm-pricing.ts` | 按模型/角色聚合；null 语义一致 |
| [x] | H6 | 评测分层与确定性 | `tests/*`、`scripts/eval/*`、`vitest.config.ts` | 默认 fixture；真实 LLM 显式开关 |
| [x] | H7 | 基线与回流 | `eval-baseline.ts`、`scripts/acceptance/*` | 基线过期可诊断；失败 turn 可转场景 |
| [x] | H8 | 门禁命令 | `package.json`、`scripts/typecheck-gate.sh` | typecheck/eslint/prettier/test 可重复通过 |
| [x] | H9 | ENV 对齐 | `docs/ENV.md`、`.env.example` | 所有 `BUTLER_V5_*` 有类型/默认/状态 |
| [x] | H10 | 启动/关闭顺序 | `apps/api/src/index.ts` | 迁移 → wiring → routes → workers；关闭时结算活跃轮次 |

---

## I. 跨批完成定义（DoD）

- [x] A–H 每批至少有一条对应测试；F/H 的守卫在每批完成时同步勾选。
- [x] 管家层仍只路由；任务层仍是唯一执行者；渠道入口无业务判断。
- [x] 审批六态、TTL、恰好一次在 legacy 与任务链路一致。
- [x] 所有用户可见文本经 `present()`；记忆故障不阻塞回复。
- [x] 控制面所有变更走端口 + audit；只读接口不写业务表。
- [x] 调度只产生 Trigger；适配器失败可解释；沙箱缺失 fail-closed。
- [x] `pnpm typecheck`、改动文件 eslint、`pnpm test` 全绿。

---

## J. 明确不做

- 不新增第二套 Run Engine / Policy Gate / 审批状态机。
- 不引入每任务 worktree、同项目并行、附件交付、任务层 MCP。
- 不新增独立 `approvals` 表；认领标记写入现有 `steps.output`。
- 不引入通用 Event Bus、Kafka、Redis Stream、独立 Broker。
- 不为「架构完整」创建休眠端口、空实现或新进程。
- 不做 Web 控制台；控制面维持 HTTP + CLI。
- 不强制真实 LLM 基线；保留可选录制/对比。

---

## K. 风险与回滚

| 风险 | 缓解 |
| --- | --- |
| 批次间交叉改动导致回归 | 每批独立验收；F/H 守卫在每批完成时勾选 |
| TTL 默认从 15 分钟改为 30 分钟改变旧行为 | ENV 文档标注；需要旧行为可显式设 `BUTLER_V5_APPROVAL_TTL_MS=900000` |
| 认领写入后进程崩溃，步骤停在 waiting | 启动扫描 `output.claimedAt` 的 waiting 审批，结算为 failed + `approval.recovered` |
| 呈现层再次成为第二业务出口 | 静态扫描 + `RawOutbound` 单一构造点 |
| 记忆层拖慢主链 | 端口失败即跳过；召回/写入有超时与预算 |
| 调度重复触发 | 窗口幂等键 + 状态位；重启不补跑历史 |
| 观测层泄露隐私 | 统一脱敏；日志/trace/audit 字段白名单 |
| 配置膨胀 | 只保留 `BUTLER_V5_*` 一套口径；新增开关必须文档化并给默认 |
