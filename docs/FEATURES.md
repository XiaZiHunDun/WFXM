# Butler v5 — Feature Inventory

> **生成日期**: 2026-09-22 | **状态**: post-D79 (127 ship 累計) | **读者**: Owner / Contributor / 用户
> **关系**:
> - 目标架构（SSOT）→ [`DESIGN.md`](../DESIGN.md)
> - 当前实现事实 → [`docs/architecture/v5-production-architecture-2026-08.md`](architecture/v5-production-architecture-2026-08.md)
> - D-series 累計 → [`docs/ROADMAP.md`](ROADMAP.md)
> - Owner FAQ → [`docs/FAQ.md`](FAQ.md)
> - 文档分层手册 → [`docs/DOCUMENTATION.md`](DOCUMENTATION.md)
> - 端口清单 → [`../packages/ports/port-catalog.md`](../packages/ports/port-catalog.md)
> - Agent 入口 → [`../AGENTS.md`](../AGENTS.md)

---

## 图例

- ✅ **已 ship**（生产可用；入口文档 + 守门齐全）
- 🟡 **已 ship 子集**（核心可生产，外延未完）
- 📅 **延后**（DESIGN §18 trigger 条件未达；D53c reeval 0 新 evidence）
- ❌ **明确 decline**（D51 — 实证不可行；保留记录但不启）

## §1 入站与触发（Triggers）

> DESIGN §8 — 所有入口归一化为 `RunTrigger`；`source` ∈ `channel | cli | api | webhook | schedule | parent_run`。
>
> **入口说明（2026-11-23，2026-12-01 更新）**：本表默认描述旧 RunEngine 入口（`/v1/wechat/inbound`、Slack、Telegram、generic channel）。另有并行的 Butler Runtime 入口 `/v1/wechat/butler/inbound`，命令面为 `/help` `/status` `/tasks` `/new` `/continue` `/retry` `/diagnose` `/undo` `/验` `/project` `/remember` 与确认/拒绝；管家层只路由，工程执行交给任务层。Slack / Telegram / generic channel 可用 `BUTLER_V5_<CHANNEL>_ENGINE`（或共享 `BUTLER_V5_CHANNEL_ENGINE`）按渠道灰度切到管家管线，**默认 legacy**；回退只需清空开关。边界见 [`plans/active/phase3c-channel-product-2026-11-23.md`](plans/active/phase3c-channel-product-2026-11-23.md) §6。

| 功能名 | Owner 能干什么 | 依赖 | Source 指针 | 状态 |
|--------|--------------|------|------------|------|
| **WeChat iLink 入站** | 通过微信发消息（文本/附件/命令）触发 Run | `wechat-gateway`, `BUTLER_V5_INBOUND_SHARED_SECRET`, iLink | [`apps/api/src/wechat/intake.ts`](../apps/api/src/wechat/intake.ts), [`ilink-poller.ts`](../apps/api/src/wechat/ilink-poller.ts), DESIGN §8 | ✅ |
| **WeChat 会话状态 / digest** | 跨重启恢复 waiting Run；session-open 时把上次离开时摘要前置 | durable memory, session-state | [`apps/api/src/wechat/session-state.ts`](../apps/api/src/wechat/session-state.ts), [`wechat-session-digest.ts`](../apps/api/src/wechat/session-digest.ts) | ✅ (B-session-digest `076a0b45`) |
| **WeChat 内联命令** | `/最近` `/记忆` `/待办` `/撤销` `/重试` `/诊断` `/确认记忆` `/记住` `/记忆候选` `/audit` | wechat-intake-llm, command registry | [`apps/api/src/wechat/inbound-commands.ts`](../apps/api/src/wechat/inbound-commands.ts), [`wechat-memory-commands.ts`](../apps/api/src/wechat/memory-commands.ts) | ✅ |
| **WeChat inline approval** | 回复 `y` / `👌` / `✅` / `👍` / `❌` / `👎` 真实恢复 Run | approval-runtime | [`apps/api/src/wechat/inline-approval.ts`](../apps/api/src/wechat/inline-approval.ts), [`wechat-approval-trigger.ts`](../apps/api/src/http/owner-approval-trigger.ts) | ✅ (D44 P0 `69dc924c`) |
| **WeChat 多 tool chain 撤销** | 单条 `/撤销` 撤回整链 tool 调用 | workspace-tools-undo | [`apps/api/src/project/workspace-tools-undo.ts`](../apps/api/src/project/workspace-tools-undo.ts) | ✅ (D49 `45bb28f7`) |
| **WeChat task digest (1h throttle)** | sweeper 自动 push 待处理 task 摘要 | sweeper-notify | [`apps/api/src/wechat/sweeper-notify.ts`](../apps/api/src/wechat/sweeper-notify.ts) | ✅ (P3 `71e0b44c`) |
| **Slack 事件入站** | 通过 Slack 触发 Run（events API） | slack SDK + webhook | [`apps/api/src/http/routes/slack-events.ts`](../apps/api/src/http/routes/slack-events.ts), [`packages/adapters/src/slack/`](../packages/adapters/src/slack/) (5 文件) | ✅ (D63 T4 signature FAIL-CLOSED + D71 T3 per-user allowlist + D74 T4 replay dedup + Secret unwrap) |
| **Telegram Webhook 入站** | 通过 Telegram 触发 Run | telegram webhook | [`apps/api/src/http/routes/telegram-webhook.ts`](../apps/api/src/http/routes/telegram-webhook.ts), parser+deliverer 在 `apps/api/src/{channel-inbound,channel-outbound,channel-media}.ts` | ✅ (D62 T4 secret_token FAIL-CLOSED + D71 T3 per-user allowlist + D74 T4 replay dedup + Secret unwrap) |
| **owner-direct CLI** | 本地命令行触发 Run / 调试 | cli + node:test | [`cli/src/index.ts`](../cli/src/index.ts), [`wechat-login.ts`](../cli/src/wechat-login.ts) | ✅ |
| **HTTP `POST /v1/wechat/inbound`** | 内部 POST 触发（demo / 集成 / 测试） | `x-inbound-secret` | [`apps/api/src/http/routes/inbound.ts`](../apps/api/src/http/routes/inbound.ts) | ✅ |
| **Butler Runtime 入口（并行）** | `/v1/wechat/butler/inbound`：`/help` `/status` `/tasks` `/new` `/continue` `/retry` `/diagnose` `/undo` `/验` `/project` `/remember`、确认/拒绝；管家层只路由（`start_task`/`continue_task`/`task_status`/`reply`/`clarify`），执行与子代理由任务层负责 | butler assembly + `BUTLER_V5_*` + `BUTLER_V5_*_ENGINE` | [`apps/api/src/http/routes/butler.ts`](../apps/api/src/http/routes/butler.ts), [`apps/api/src/butler/runtime-provider.ts`](../apps/api/src/butler/runtime-provider.ts), [`packages/runtime/src/butler/`](../packages/runtime/src/butler/) | 🟡 可选入口 + per-channel 灰度（默认 legacy） |
| **Owner HTTP API `/v1/owner/*`** | CRUD memories / tasks / procedures / projects / approvals / audit / usage | owner-routes | [`apps/api/src/http/owner-routes.ts`](../apps/api/src/http/owner-routes.ts) | ✅ |
| **WebSocket 订阅** | 长连接订阅 Run/Step 状态变更 | ws-subscribe | [`apps/api/src/http/routes/ws-subscribe.ts`](../apps/api/src/http/routes/ws-subscribe.ts) | ✅ |
| **Schedule / Cron 定时触发** | 周期或单次定时启动 Run | schedule-run + schedule-worker | [`apps/api/src/butler/schedule-run.ts`](../apps/api/src/butler/schedule-run.ts), [`schedule-worker.ts`](../apps/api/src/butler/schedule-worker.ts) | ✅ |
| **自然语言提醒** | 微信里一句话创建一次性 / 每天 / 每周 / 仅工作日 / 每月固定日 / 每年固定月日提醒，到点主动推送纯文本；可查看、取消；重启不丢 | reminder-store + reminder-worker | [`apps/api/src/butler/reminder-tools.ts`](../apps/api/src/butler/reminder-tools.ts), [`reminder-time.ts`](../apps/api/src/butler/reminder-time.ts), [`reminder-worker.ts`](../apps/api/src/butler/reminder-worker.ts) | ✅ 默认开启（`BUTLER_V5_REMINDERS_ENABLED=0` 关闭） |
| **个人待办 / 本地日程** | `todo_*` 清单分组、优先级、截止、长期未完成筛选；`calendar_*` 本地日程增删改、冲突检测、整体顺延 | todo-store / calendar-store | [`todo-tools.ts`](../apps/api/src/butler/todo-tools.ts), [`calendar-tools.ts`](../apps/api/src/butler/calendar-tools.ts) | ✅ |
| **本地记账 / 预算 / 订阅** | `ledger_*` 记一笔、区间与类别汇总、月度报告（周分布 + 环比）；`budget_*` 每月预算与超支回告；`subscription_*` 订阅清单（折算每月）与停用 | ledger-store | [`ledger-tools.ts`](../apps/api/src/butler/ledger-tools.ts), [`ledger-store.ts`](../packages/persistence/src/ledger-store.ts) | ✅ 纯本地，无外部凭证 |
| **本地生日档案 / 库存过期** | `birthday_add/list/delete` 记亲友生日并创建年度提醒（默认提前 3 天，可 0-30）；`inventory_add/list/update/delete` 记库存/冰箱物品与过期时间，列表按过期排序并标出已过期/今天到期/还剩 N 天 | birthday-store / inventory-store | [`birthday-tools.ts`](../apps/api/src/butler/birthday-tools.ts), [`inventory-tools.ts`](../apps/api/src/butler/inventory-tools.ts), [`birthday-store.ts`](../packages/persistence/src/birthday-store.ts), [`inventory-store.ts`](../packages/persistence/src/inventory-store.ts) | ✅ 纯本地，无外部凭证 |
| **条件触发本地子集** | `budget_set` 支持 `alertOnOverspend`（当月首次超支创建一次性提醒并推送）；`create_reminder` 支持 `repeat=interval` + `intervalMinutes`（固定间隔提醒，如每 2 小时起身活动）与 `delayIfBusyMinutes`（触发时若本地日历冲突则顺延并写审计）；不接外部事件源 | reminder-store / ledger-store / calendar-store | [`reminder-tools.ts`](../apps/api/src/butler/reminder-tools.ts), [`reminder-worker.ts`](../apps/api/src/butler/reminder-worker.ts), [`ledger-tools.ts`](../apps/api/src/butler/ledger-tools.ts) | ✅ 纯本地，无外部凭证 |
| **本地健康档案（手工记录）** | `health_log` 手工记录饮水/体重/血压/睡眠/运动（按 owner 主体隔离，纯本地存储，不接外部运动设备）；`health_summary` 按周/月与类型汇总（合计/平均/最新值，明确标注仅来自本地手工录入） | health-store | [`health-tools.ts`](../apps/api/src/butler/health-tools.ts), [`health-store.ts`](../packages/persistence/src/health-store.ts) | ✅ 纯本地，无外部凭证 |
| **外部能力 MCP 只读桥** | 管家稳定工具名映射到已挂载 MCP：`git_list_*`/`git_ci_status`（GitHub）、`weather_forecast`/`weather_air_quality`（Open-Meteo）；未挂载不注册，未授权或失败返回 `[暂不可用]` | `BUTLER_V5_MCP_ENABLED`, `BUTLER_V5_MCP_READONLY_TOOLS`, manifest + 渠道 allowlist | [`mcp-capability-tools.ts`](../apps/api/src/butler/mcp-capability-tools.ts), [`capability-gap.ts`](../packages/runtime/src/butler/capability-gap.ts) | 🟡 需配置 MCP manifest + 只读白名单 |
| **网页检索（无 key）** | `web_search` 检索公开网页，返回标题/链接/摘要；复用 `@playwright/mcp` + Chromium，不依赖搜索 API key；Bing 普通搜索页无结果时回退 Bing RSS / DuckDuckGo / Marginalia | 联网 + Chromium（`BUTLER_V5_WEB` 可关闭） | [`web-search.ts`](../packages/runtime/src/web/web-search.ts), [`web-tools.ts`](../packages/runtime/src/web/web-tools.ts), [`web-search-tools.ts`](../apps/api/src/butler/web-search-tools.ts) | 🟡 部署需安装 Chromium |
| **邮件只读 + 草稿 + 附件下载 + 确认发送（163 / IMAP/SMTP）** | `email_search` 检索收件箱（关键词/发件人/主题/日期/未读，非 ASCII 本地过滤最近 200 封）、`email_read` 读正文与附件清单（不标记已读，附件带序号）、`email_download` 按 uid + 序号/名称下载单个附件到本地下载目录（可选 `folder` 整理子目录，单附件上限 10MB，重名自动加后缀）、`email_draft` 写草稿并回显参数、`email_send` 只暂存草稿预览，用户回复「确认发送」后由确定性 hook 经 SMTP 发出（10 分钟有效，回复「取消发送」取消，确认后写审计），模型不能自行确认；邮件内容标注为不可信信息 | IMAP/SMTP 账号（终端运行 `wfxm mail setup` 交互配置并隐藏输入授权码，支持 163/126/QQ/Gmail/Outlook/iCloud 预设与自定义；SMTP 默认由 IMAP host 派生或 `BUTLER_V5_MAIL_SMTP_*` 覆盖）+ `python3`（Python 标准库，无第三方依赖）；`BUTLER_V5_MAIL_ENABLED=0` 可关闭 | [`mail-query.py`](../apps/api/src/butler/mail/mail-query.py), [`mail-tools.ts`](../apps/api/src/butler/mail-tools.ts), [`mail-send.ts`](../apps/api/src/butler/mail-send.ts), [`mail-config.ts`](../apps/api/src/butler/mail-config.ts), [`mail-query.ts`](../apps/api/src/butler/mail-query.ts), [`cli/src/mail-setup.ts`](../cli/src/mail-setup.ts) | 🟡 需配置邮箱 |
| **每周周报** | 每周固定时间主动推送完成 / 待办 / 失败 / 审批四项数字；也可 `/周报` 手动查看；空周不打扰 | weekly-digest + tracer + audit | [`apps/api/src/butler/weekly-digest.ts`](../apps/api/src/butler/weekly-digest.ts), [`weekly-digest-worker.ts`](../apps/api/src/butler/weekly-digest-worker.ts) | 🟡 默认关闭 |
| **parent_run (Subagent)** | 子 Run 由 `delegate-runtime` 直接触发，不反向 Intake | delegate-runtime | [`packages/runtime/src/delegate-runtime.ts`](../packages/runtime/src/delegate-runtime.ts), DESIGN §8 | ✅ |

## §2 对话 / Run / 审批（Conversation / Run / Approval）

> DESIGN §4 (5 聚合) + §6 (Application 单例 RunEngine) + §10 (Governance) + §13 (风险三分类)。

| 功能名 | Owner 能干什么 | 依赖 | Source 指针 | 状态 |
|--------|--------------|------|------------|------|
| **Conversation 聚合** | 长期交互容器；跨 Run 持续；channel 映射 | RuntimeStore | [`packages/domain/src/conversation/`](../packages/domain/src/conversation/) | ✅ |
| **Run 状态机** | `queued → running → waiting_approval/waiting_external → succeeded/failed/cancelled/expired` | RunEngine | [`packages/domain/src/runtime/types.ts`](../packages/domain/src/runtime/types.ts), DESIGN §4.2 | ✅ |
| **Step 记录** | Run 内每次模型/能力/审批/结果（immutable tracer） | runtimeStore.createStep | [`packages/runtime/src/run-engine.ts`](../packages/runtime/src/run-engine.ts) | ✅ |
| **ScopedGrant (12 字段)** | 副作用授权票据：`subject/capability/scope/expiresAt/remainingUses/delegable/sandboxProfile/networkAllowlist` + DB `id/runId/createdAtMs` | governance | [`packages/domain/src/governance/types.ts`](../packages/domain/src/governance/types.ts), DESIGN §10.3 | ✅ |
| **RunEngine (单例)** | 唯一工作单元执行器；7 职责 = trigger/Model Port/Decision/ActionRequest/Policy Gate/Step persist/预算 | runtime | [`packages/runtime/src/run-engine.ts`](../packages/runtime/src/run-engine.ts), DESIGN §6 | ✅ |
| **5-tag ModelDecision ADT** | `Respond / CallCapability / StartChildRun / WaitForApproval / Finish` | decoder | [`packages/domain/src/runtime/decision.ts`](../packages/domain/src/runtime/decision.ts), DESIGN §6.2 | ✅ |
| **Decoder 失败 retry** | decode 失败注入 system msg + max retries；超限后 Respond 含 raw | conversation-loop | DESIGN §6.2 line 269 | ✅ |
| **waiting_approval Step** | 高风险动作等待 owner 确认；持久化动作摘要+过期+响应主体 | policy-gate | [`packages/runtime/src/approval-runtime.ts`](../packages/runtime/src/approval-runtime.ts), DESIGN §10.2 | ✅ |
| **approval-resume** | 重启 / 审批后安全恢复（lock + concurrency） | approval-runtime | [`apps/api/src/task/approval-resume.ts`](../apps/api/src/task/approval-resume.ts) | ✅ |
| **审批前预览** | 审批消息直接展示 `write_file` 相对路径 + 增删行摘要、`run_command` 命令全文；owner 接口返回 `preview` | approval-preview | [`packages/runtime/src/approval-preview.ts`](../packages/runtime/src/approval-preview.ts), [`apps/api/src/task/approval-preview.ts`](../apps/api/src/task/approval-preview.ts) | 🟡 默认关闭 |
| **审批 TTL 与到期语义** | 审批等待可配置超时（`BUTLER_V5_APPROVAL_TTL_MS`，默认 30 分钟）；到期清空 pending 并明确回「审批已过期，本步未执行。」，不误报已执行 | pi-task-runner / butler-runtime | [`packages/runtime/src/execution/pi-task-runner.ts`](../packages/runtime/src/execution/pi-task-runner.ts), [`apps/api/src/butler/assembly.ts`](../apps/api/src/butler/assembly.ts) | ✅ |
| **入站乱序防护** | 同一会话旧序号或超窗消息不追加事件、不执行、不发送；Slack `ts`、Telegram `message_id`、iLink 时间戳；窗口 `BUTLER_V5_INBOUND_ORDER_WINDOW_MS`（默认 120s，0 关闭） | inbound-ordering | [`apps/api/src/wechat/inbound-ordering.ts`](../apps/api/src/wechat/inbound-ordering.ts), [`apps/api/src/wechat/channel-inbound.ts`](../apps/api/src/wechat/channel-inbound.ts) | ✅ |
| **Subagent 委派** | 把子任务委派给配置化角色（child run + 收窄 grants） | delegate-runtime | [`packages/runtime/src/delegate-runtime.ts`](../packages/runtime/src/delegate-runtime.ts) | ✅ |
| **delegation-grants** | 子 Run 权限不宽于父（per-capability narrowing） | governance | [`apps/api/src/task/delegation-grants.ts`](../apps/api/src/task/delegation-grants.ts), DESIGN §4.2 | ✅ |
| **delegate-capabilities** | 子 Run 可用 capability 子集解析 | runtime | [`apps/api/src/delegate-capabilities.ts`](../apps/api/src/delegate-capabilities.ts) | ✅ |
| **subagent-worker** | 长跑 subagent 的 process / payload / rejection handling | runtime | [`apps/api/src/subagent-worker*.ts`](../apps/api/src/subagent-worker.ts) | ✅ |

## §3 知识与记忆（Knowledge / Memory）

> DESIGN §12 — 3 层：Transcript / Durable Memory / Project Knowledge；§18 row 3 G1-G5 治理链路已闭环。

| 功能名 | Owner 能干什么 | 依赖 | Source 指针 | 状态 |
|--------|--------------|------|------------|------|
| **Conversation Message (Transcript)** | 不可变原始消息；保留策略约束 | RuntimeStore | [`packages/domain/src/conversation/`](../packages/domain/src/conversation/) | ✅ |
| **Durable Memory 候选 / 确认 / 拒绝 / 回滚** | 模型产出 owner 偏好候选；可 confirm/reject/rollback | `durable_memories` 表 | [`packages/domain/src/knowledge/durable-memory.ts`](../packages/domain/src/knowledge/durable-memory.ts) | ✅ |
| **G3 批量 UI** | 微信 `/记忆候选` + `POST /v1/owner/memories/confirm-batch\|reject-batch` | owner-routes | [`apps/api/src/http/owner-routes/memories.ts`](../apps/api/src/http/owner-routes/memories.ts) | ✅ (D39 `47b97352`) |
| **G1 7d 过期清理** | stale candidate 自动 expire（opt-in sweeper） | sweeper | [`apps/api/src/memory/candidate-expires-sweeper.ts`](../apps/api/src/memory/candidate-expires-sweeper.ts) | ✅ (D40 `a217b8fe`) |
| **G2 重复检测 (trigram Jaccard)** | ≥0.85 返回 409 + existingMemoryId；`force=true` bypass | recall | [`apps/api/src/http/owner-routes/memory-dedup.ts`](../apps/api/src/http/owner-routes/memory-dedup.ts) | ✅ (D41 `7a3c6c7b`) |
| **G4 3d 自动 promote + 7d 撤销** | candidate 3d 自动 confirmed；owner 7d rollback window + audit | sweeper | [`apps/api/src/memory/auto-promote-sweeper.ts`](../apps/api/src/memory/auto-promote-sweeper.ts), [`auto-promote-config.ts`](../apps/api/src/memory/auto-promote-config.ts) | ✅ (D42 `55e4f46a`) |
| **G5 跨 project recall** | `recall_project_knowledge` 可指定 `projectId` 或 `*`；结果带 `[projectId]` 标签 | recall | [`apps/api/src/http/owner-routes/project-knowledge.ts`](../apps/api/src/http/owner-routes/project-knowledge.ts) | ✅ (D43 `53f0835a`) |
| **Project Knowledge** | 项目文档源（glob / watch / sync） | `project_knowledge_items` | [`packages/domain/src/knowledge/project-knowledge.ts`](../packages/domain/src/knowledge/project-knowledge.ts) | ✅ |
| **Document ingest** | 文档解析入项目知识库 | knowledge-sources-config | [`apps/api/src/project/knowledge-sources-config.ts`](../apps/api/src/project/knowledge-sources-config.ts) | ✅ |
| **Working Set (有预算上下文)** | 模型输入 = recent + rolling summary + uncompressed steps + selected memory | runtime | [`packages/runtime/src/working-set.ts`](../packages/runtime/src/working-set.ts), DESIGN §6.1 | ✅ |
| **Context Compaction** | 滚动摘要 / 截断（不删 Transcript） | working-set | [`packages/runtime/src/working-set.ts`](../packages/runtime/src/working-set.ts), DESIGN §6.1 | ✅ |
| **durable-memory-inject** | 模型 working-set 注入候选记忆 | runtime | [`apps/api/src/memory/durable-memory-inject.ts`](../apps/api/src/memory/durable-memory-inject.ts) | ✅ |

## §4 工作区工具（Workspace Tools）

> DESIGN §9 — 所有副作用通过 Capability Provider 注册 + §10 Policy Gate；workspace-tools 是 default registered set。

| 功能名 | Owner 能干什么 | 依赖 | Source 指针 | 状态 |
|--------|--------------|------|------------|------|
| **read_file** | 读工作区文件（path 校验 + 内容返回） | capability-boundary | [`apps/api/src/project/workspace-tools.ts`](../apps/api/src/project/workspace-tools.ts) | ✅ |
| **write_file** | 写工作区文件（low/medium risk；workspace-relative path 限制） | policy-gate | [`apps/api/src/project/workspace-tools.ts`](../apps/api/src/project/workspace-tools.ts) | ✅ (D79 T1 lesson #2) |
| **run_command (allowlist)** | 跑允许列表内命令（`ls/cat/grep/find/...`） | `ALLOWED_RUN_COMMANDS` | [`apps/api/src/project/workspace-tools.ts`](../apps/api/src/project/workspace-tools.ts) | ✅ |
| **single-file undo** | 写文件可单步 undo | undo-stack | [`apps/api/src/project/workspace-tools-undo.ts`](../apps/api/src/project/workspace-tools-undo.ts) | ✅ |
| **multi-tool chain undo** | `/撤销` 撤回整链 | undo-stack | [`apps/api/src/project/workspace-tools-undo.ts`](../apps/api/src/project/workspace-tools-undo.ts) | ✅ (D49) |
| **Bubblewrap sandbox** | 高风险 sandbox profile 走 bubblewrap 隔离 | sandbox profiles | [`packages/adapters/src/sandbox/`](../packages/adapters/src/sandbox/), R16 | ✅ (3 profiles + slirp network-allowlist + R16 readOnly + file quota + preflight + write stdin dispatch) |
| **Host credentials** | `run_command` 注入凭证；fail-closed | credential-provider | [`packages/adapters/src/credentials/host-credentials.ts`](../packages/adapters/src/credentials/host-credentials.ts) | ✅ (R10 P2) |
| **MCP provider bootstrap** | 远程副作用能力接入 | mcp-bootstrap | [`apps/api/src/mcp/bootstrap.ts`](../apps/api/src/mcp/bootstrap.ts) | ✅ |
| **MCP readonly 政策** | MCP 工具分级 read-only | mcp-readonly-policy | [`apps/api/src/mcp/readonly-policy.ts`](../apps/api/src/mcp/readonly-policy.ts) | ✅ |
| **MCP manifest** | 工具 manifest 描述 + 信任 | mcp-manifest | [`apps/api/src/mcp/manifest.ts`](../apps/api/src/mcp/manifest.ts) | ✅ |
| **MCP tools dispatch** | 已注册 MCP 工具路由 | mcp-tools | [`apps/api/src/mcp/tools.ts`](../apps/api/src/mcp/tools.ts) | ✅ |
| **Browser capability** | Playwright MCP 浏览器工具（navigate/snapshot/click/type 等，a11y+ref，按 task 复用会话，默认关闭） | `BUTLER_V5_BROWSER`, `BUTLER_V5_BROWSER_APPROVAL`, `@playwright/mcp`, Chromium | [`browser-tools.ts`](../packages/runtime/src/web/browser-tools.ts), [`browser-mcp.ts`](../packages/runtime/src/web/browser-mcp.ts), [`pi-task-runner.ts`](../packages/runtime/src/execution/pi-task-runner.ts), P14-D | 🟡 工具可用 + 逐动作审批（默认 `risky`；bubblewrap 共享 session 未做；默认关闭 + 可选域名白名单） |
| **Task bash sandbox** | 任务层 `bash` 支持注入 bubblewrap（workspace 可写、网络拒绝、缺 bwrap 时 fail-closed） | `BUTLER_V5_SANDBOX=bubblewrap` | [`pi-native-tools.ts`](../packages/runtime/src/execution/pi-native-tools.ts), [`butler-assembly.ts`](../apps/api/src/butler/assembly.ts) | ✅ |
| **Attachments** | owner 上传 + 微信入站文件/图片统一存储与文本解析（txt/md/csv/json/html/pdf/docx/xlsx/pptx）；图片仅元数据，不 OCR | `BUTLER_V5_ATTACHMENTS_DIR` | [`attachment-service.ts`](../apps/api/src/wechat/attachment-service.ts), [`attachment-parser.ts`](../packages/adapters/src/attachments/attachment-parser.ts), P14 | ✅ 一期 |
| **Network allowlist (P2b)** | `ScopedGrant.networkAllowlist` 限制 workspace write 类跨网络出口 | governance | DESIGN §10.3 line 459 | ✅ (validateNetworkAllowlist + IDN/private-IP reject + ScopedGrant.networkAllowlist + 3 sandbox profiles wiring + approval-runtime elevateNetwork 互斥) |
| **能力中心（安装 / 启停 / 卸载）** | 对话 `/能力 安装|启用|停用|卸载` 与 Owner 控制台；所有写操作走请求 + 确认 | capability-manager | [`manager.ts`](../packages/runtime/src/capabilities/manager.ts), [`capability-routes.ts`](../apps/api/src/http/capability-routes.ts), P15 | ✅ |
| **能力升级 / 回滚** | 同 id 重装保留上一版快照；`/能力 升级`、`/能力 回滚` 或控制台 API，仍需确认 | capability-manager + 迁移 0022 | [`manager.ts`](../packages/runtime/src/capabilities/manager.ts), [`0022_capability_versions.sql`](../packages/persistence/src/migrations/0022_capability_versions.sql) | ✅ (P0) |
| **能力详情与分页** | `GET /v1/owner/capabilities/:id` 返回记录、曝光影响、待确认请求、MCP 状态与 grants；列表支持 `limit/offset/total`（≤100） | owner api | [`capability-routes.ts`](../apps/api/src/http/capability-routes.ts) | ✅ (P0) |
| **MCP 运行期健康与重连** | 控制台展示动态 server 连接状态 / 工具数 / 最近错误；`POST /v1/owner/capabilities/mcp/:id/reconnect` 手动重连 | mcp-supervisor | [`mcp-supervisor.ts`](../apps/api/src/mcp/supervisor.ts), [`capability-console.ts`](../apps/api/src/project/capability-console.ts) | ✅ (P0) |
| **能力策略（文件 + ENV）** | `.butler/capabilities.json` / `BUTLER_V5_CAPABILITY_*` 控制类型、来源、上限、stdio、插件执行 | capability policy | [`policy.ts`](../packages/runtime/src/capabilities/policy.ts), [`ENV.md`](ENV.md) §7.1 | ✅ |
| **通用 MCP 配置（`/mcp` 对话命令）** | `/mcp 添加/导入/列表/详情/重连/启用/停用/删除`；导入兼容 `{"mcpServers": ...}` 配置；支持 headers/env（仅 `${ENV}` 引用，连接期解析）与 stdio `cwd`（限制在项目工作区内）；写操作仍需 `/确认能力` | capability-manager + mcp-supervisor | [`mcp-commands.ts`](../apps/api/src/project/mcp-commands.ts), [`mcp-servers.ts`](../packages/domain/src/capability/mcp-servers.ts), [`supervisor.ts`](../apps/api/src/mcp/supervisor.ts) | ✅ |

## §5 权限与治理（Policy / Governance）

> DESIGN §10 — ActionRequest → Policy → waiting_approval → ScopedGrant → Provider；§13 风险三分类；10 GUARD。

| 功能名 | Owner 能干什么 | 依赖 | Source 指针 | 状态 |
|--------|--------------|------|------------|------|
| **Policy Gate (单例)** | `Allow / Deny(reason) / RequireApproval(approver)` | domain.permissions | [`packages/runtime/src/policy-gate.ts`](../packages/runtime/src/policy-gate.ts), DESIGN §10.1 | ✅ |
| **风险三分类** | auto / grant-required / always-confirm | PermissionPolicy | [`packages/domain/src/permissions/types.ts`](../packages/domain/src/permissions/types.ts), DESIGN §13 | ✅ |
| **Capability guard** | 注册表唯一入口；`CapabilityRegistry.register` 同步 | registry | [`apps/api/src/project/capability-guard.ts`](../apps/api/src/project/capability-guard.ts) | ✅ |
| **approval-runtime** | 等待 + 恢复 + 拒绝/过期路径；Always-confirm `remainingUses=1` | runtime | [`packages/runtime/src/approval-runtime.ts`](../packages/runtime/src/approval-runtime.ts) | ✅ |
| **owner-approval-trigger** | owner 触发 approval 流程 | owner | [`apps/api/src/http/owner-approval-trigger.ts`](../apps/api/src/http/owner-approval-trigger.ts) | ✅ |
| **ActionRequest 5 字段** | `subject / kind / risk / digest / payload` | governance | DESIGN §10 audit state | ✅ |
| **G-1 IntentReceipt 证据门控** | run 必有 trigger + 预算 + idempotency | governance | DESIGN §20 invariant list | ✅ |
| **G-2 承重代码保护** | core 不 import 适配器；arch tests 锁定 | architecture tests | [`tests/architecture/section3-dependency-rules.test.ts`](../tests/architecture/section3-dependency-rules.test.ts) | ✅ |
| **G-3 Owner 离线策略** | owner 离线阈值（`GUARDS_OWNER_OFFLINE_THRESHOLD_MS`） | guards | env config | ✅ |
| **G-4 HUMAN 签名验证** | 敏感路径 `commit -m [MANUAL-OVERRIDE]` 强制人工 | handoff | `.cursorrules` + AGENTS.md §4 | ✅ |
| **G-5 多文件链路校验** | 一次写多文件一致性 | workspace-tools | [`apps/api/src/project/workspace-tools.ts`](../apps/api/src/project/workspace-tools.ts) | ✅ |
| **G-6 2 级验证选择** | low/medium (Grant) + always-confirm (per-action) | policy-gate | DESIGN §13 | ✅ |
| **G-7 角色分离** | author / reviewer 分离；M9 owner-jargon / inline-approval 改 reply 字符串必须同 batch 改测试 | handoff | AGENTS.md + D63 T2 lesson | ✅ |
| **G-8 3 层自愈** | 重试 → 回滚 → escalate | run-engine | runtime | ✅ |
| **G-9 反模式归档** | 历史文档不作实现依据 | docs | [`../AGENTS.md`](../AGENTS.md) §3 | ✅ |
| **G-10 混沌演练** | `GUARDS_CHAOS_ENABLED` 开关 | guards | env config | ✅ |

## §6 审计与可观测（Audit / Observability）

> DESIGN §11 (混合数据模型) + §14 (可靠性与可观测) — 14/14 字段捕获 (D21+D23+D24)。

| 功能名 | Owner 能干什么 | 依赖 | Source 指针 | 状态 |
|--------|--------------|------|------------|------|
| **audit_events 表 (append-only)** | 安全拒绝 + 越界 + always-confirm 不可变记录 | persistence | [`packages/persistence/src/event-bridge.ts`](../packages/persistence/src/event-bridge.ts), DESIGN §11.2 | ✅ |
| **exec-audit** | capability 执行审计（含 policy decision + grant id） | runtime | [`apps/api/src/task/exec-audit.ts`](../apps/api/src/task/exec-audit.ts) | ✅ |
| **audit-log (owner query)** | owner 查审计流（带过滤 + 分页） | owner-routes | [`apps/api/src/project/audit-log.ts`](../apps/api/src/project/audit-log.ts) | ✅ |
| **audit-fatigue signal** | owner 视角疲劳信号（4th cycle carry D74 T3） | runtime | [`apps/api/src/http/owner-routes/audit-fatigue.ts`](../apps/api/src/http/owner-routes/audit-fatigue.ts) | ✅ (D74 T3) |
| **audit emit actor** | `currentOwnerActor()` 单一来源（`owner-direct` / `subagent-worker`） | runtime | D73 T4 `cccb6e87` [MANUAL-OVERRIDE] | ✅ |
| **TraceEvent 14 字段** | `conversationId/runId/stepId/parentRunId/subject/triggerSource/capability/policyDecision/grantId/waitingStepId/durationMs/token/costUsd` + retry/终止原因 in `detail` | trace | [`tests/architecture/section14-*.test.ts`](../tests/architecture/), DESIGN §14 | ✅ |
| **LLM pricing (env-driven)** | `BUTLER_V5_PRICING_<MODEL>_*_PER_MTOK` 实时填 costUsd；缺 = null | llm-pricing | [`apps/api/src/observability/llm-pricing.ts`](../apps/api/src/observability/llm-pricing.ts), DESIGN §14 | ✅ |
| **Model Port (5 providers)** | Anthropic / OpenAI / DeepSeek / DashScope / MiniMax；`resolveModelForRole(env, role)` | model-port | [`packages/ports/src/core/model-port.ts`](../packages/ports/src/core/model-port.ts), [`packages/adapters/src/model-router.ts`](../packages/adapters/src/model-router.ts) | ✅ (D44 P5) |
| **LLM fallback + 用量记账** | provider 失败转移 + 计量 | model-router | [`packages/adapters/src/model-router.ts`](../packages/adapters/src/model-router.ts) | ✅ |
| **Outbox (事务后异步)** | 出站 Channel + Child Run 派发 + 事务后通知 | outbox | [`packages/persistence/src/outbox.ts`](../packages/persistence/src/outbox.ts), DESIGN §11.3 | ✅ |
| **runtime-store (postgres)** | Drizzle/postgres 生产 store | persistence | [`packages/persistence/src/runtime-store.ts`](../packages/persistence/src/runtime-store.ts) | ✅ |
| **memory runtime-store (in-memory)** | 第二持久化实现（demo / 测试） | persistence | [`packages/persistence/src/memory/runtime-store.ts`](../packages/persistence/src/memory/runtime-store.ts) | ✅ (D46 触发) |
| **`/诊断` 入口** | owner 视角健康快照 + 阈值 | diagnostic-thresholds | [`apps/api/src/http/owner-routes/`](../apps/api/src/http/owner-routes/) | ✅ |
| **卡住任务告警** | running 任务超过 `BUTLER_V5_ALERT_RUN_STUCK_MS` 无更新时按 runId 告警 | diagnostics + heartbeat | [`diagnostics.ts`](../apps/api/src/http/diagnostics.ts), [`observability-heartbeat.ts`](../apps/api/src/observability/observability-heartbeat.ts) | ✅ |
| **`/health` (liveness + readiness)** | K8s/Docker 健康探针；§20 KNOWN_ENTRY_POINTS non-LLM 2-tier | health route | [`apps/api/src/http/routes/health.ts`](../apps/api/src/http/routes/health.ts) | ✅ (D77 T5 `4d423c11`) |

## §7 运维与部署（Operations / Deployment）

> DESIGN §16 (单机自托管模块化单体) + D77 cycle 23 部署 7 件套 + D79 cycle 25 demo 4 件套 + D76 cycle 22 OSS 5 件套。

| 功能名 | Owner 能干什么 | 依赖 | Source 指针 | 状态 |
|--------|--------------|------|------------|------|
| **Dockerfile (multi-stage + multi-arch)** | 镜像构建（production deps） | docker | [`../Dockerfile`](../Dockerfile), [`../.dockerignore`](../.dockerignore) | ✅ (D77 T1 `aa392db3`) |
| **docker-compose.yml** | 本地 postgres + butler 启动（healthcheck + read_only + resource limits） | compose | [`../docker-compose.yml`](../docker-compose.yml) | ✅ (D77 T4 `29c99d67`) |
| **release.yml (source/tarball)** | tag push → 版本化 tarball（稳定版另含 `wfxm.tgz`）+ SHA256SUMS + install.sh + release-manifest + SBOM；RC1 不发布 GHCR/镜像签名 | github actions | [`.github/workflows/release.yml`](../.github/workflows/release.yml) | ✅ 当前范围（历史 D77 T2 `c4a729f8`） |
| **dependabot (npm/github-actions)** | 周依赖更新；Docker 生态已随 RC1 范围移除 | dependabot | [`.github/dependabot.yml`](../.github/dependabot.yml) | ✅ 当前范围（历史 D77 T3 `4b085b82`） |
| **production-hardening.md** | 7 节 + 13 ❌ anti-patterns（secrets + 容器 + 网络） | — | [`deployment/production-hardening.md`](deployment/production-hardening.md) | ✅ (D77 T6 `cea04051`) |
| **`pnpm demo` (zero-LLM REPL)** | 本地试玩（无需 Docker / API key；脚本化 fixture LLM + 内存 PGlite） | acceptance-harness | [`scripts/demo.ts`](../scripts/demo.ts) | ✅ (D79 T1 `b6a30a6e`) |
| **`pnpm chat`（对话调试入口）** | 驱动 Butler 入口，支持多轮、审批、`--script` 场景断言；无需微信 | acceptance-harness | [`scripts/chat.ts`](../scripts/chat.ts) | ✅ |
| **SELF-HOSTING.md** | §0-§10 自托管完整路径（前置 + docker + demo + 安全 + 升级） | docker + demo | [`deployment/SELF-HOSTING.md`](deployment/SELF-HOSTING.md) | ✅ (D79 T3 `9bd60e49`) |
| **Acceptance harness + 41+ scenarios** | 自动化验收（3 E-demo scenarios 已加） | vitest + harness | [`tests/acceptance/scenarios/`](../tests/acceptance/scenarios/) | ✅ (D52 + D79 T2) |
| **recordings-archive (v1→v7)** | baseline recordings + diff-real-llm 脚本 | harness | [`tests/acceptance/scenarios/recordings-archive/`](../tests/acceptance/scenarios/recordings-archive/) | ✅ |
| **Methodology check (19·19)** | ENGINEERING + PRODUCT 双向校验 | dev-quality-gate | [`apps/api/src/dev/dev-quality-gate.ts`](../apps/api/src/dev/dev-quality-gate.ts) | ✅ |
| **CHANGELOG (Keep-a-Changelog v1.1.0)** | D55→D79 127-ship 回填 | changelog | [`../CHANGELOG.md`](../CHANGELOG.md) | ✅ (D76 T1 `600c2975`) |
| **OSS CoC + SECURITY + Issue + PR 模板** | 社区门面 | github | [`.github/ISSUE_TEMPLATE/`](../.github/ISSUE_TEMPLATE/), [`.github/PULL_REQUEST_TEMPLATE.md`](../.github/PULL_REQUEST_TEMPLATE.md) | ✅ (D76 T2-T4) |
| **Docs 5 件套** | ROADMAP + Mermaid 4 图 + FAQ 10 段 + docs index 13 子目录 + AGENTS.md dedup | — | [`ROADMAP.md`](ROADMAP.md), [`architecture/v5-current-state-diagrams.md`](architecture/v5-current-state-diagrams.md), [`FAQ.md`](FAQ.md), [`README.md`](README.md), [`../AGENTS.md`](../AGENTS.md) | ✅ (D78 `db4c1f67`..`9c5dc438`) |

## §8 待 ship / DESIGN §18 deferral 状态

> **触发条件见** DESIGN §18 + D53c deferral reeval (2026-09-11)。**0 新 evidence, 状态保持**。无新 trigger 不进入路线图（DESIGN §18 line 830 硬规则）。
> **Owner 决策（2026-12-17）**：P20 剩余 22 条 planned（地图/POI/交通、条件触发 30/34/36/68）、P2 其余外部副作用、Phase 8 共享记忆生产对接、Phase 15 三项均先不做；详见 [`TODO_DEFERRED.md`](TODO_DEFERRED.md) §5.3。

| 项 | 触发条件 | 当前状态 | Source 指针 |
|----|----------|----------|-------------|
| **独立 approvals 表** | 当前 `waiting_approval` Step 字段承载够用 | 📅 not trigger | DESIGN §11.4 + §18 |
| **独立 memory_records 表** | Durable Memory 走 §12 `durable_memories` 足够 | 📅 not trigger | DESIGN §18 |
| **全量 Projection / 独立读库** | owner 实测查询延迟超预算 | 📅 not trigger (41/41 pass) | DESIGN §11.4 |
| **Snapshot + DeltaChannel** | 运行历史 p95 超预算；当前 D53a snapshot 是 test artifact 非 prod API | 📅 not trigger | DESIGN §11.4 |
| **Command Bus / Query Bus** | owner 实测同步耦合严重 | 📅 not trigger | DESIGN §11.4 |
| **通用 Event Bus** | DESIGN §7 line 60 explicit 默认直调 | 📅 not trigger | DESIGN §11.4 |
| **Kafka / Redis Stream / 独立 Broker** | 单进程故障隔离实测不足 | 📅 not trigger | DESIGN §11.4 |
| **Telegram Channel 完整化** | wechat + slack + telegram 已承载；无新触发 | ✅ not relevant (已 ship; D62/D71/D74 hardening) | DESIGN §18 |
| **浏览器 UI (第二 Loop)** | DESIGN §7.1 条件准入；P14-D 已提供浏览器工具，但不做第二套 Loop/UI | 📅 not trigger（browser tools 已实现；UI 仍无立项） | DESIGN §7.1 |
| **外部 OTEL exporter** | 本地 trace 无法定位生产问题 | 📅 not trigger | DESIGN §18 |
| **独立 worker 进程** | 同进程 Outbox worker 资源隔离不足 | 📅 not trigger | DESIGN §18 |
| **LLM 输出质量量化** | temperature model 单 round 不可靠；multi-round methodology 待 owner 撞真问题 | ❌ declined | D51 + D53c |
| **Approval trust mode** | 35 场景 9 次非 read-only approval 够表达；扩 fixture 成本 > 价值 | ❌ declined | D51 + D53c |
| **v8 Real-LLM candidates A/B/C** | 3/3 实证 revert；候选 D 等 owner hand-trial 1 周踩真问题 | ❌ resource exhausted | [`plans/active/v5-real-llm-v8-iteration-2026-09.md`](plans/active/v5-real-llm-v8-iteration-2026-09.md) |

---

## §9 跨文件指针

| 需求 | 读这里 |
|------|--------|
| 目标架构（DESIGN SSOT） | [`DESIGN.md`](../DESIGN.md) |
| 当前生产实现事实 | [`architecture/v5-production-architecture-2026-08.md`](architecture/v5-production-architecture-2026-08.md) |
| 端口契约清单 | [`../packages/ports/port-catalog.md`](../packages/ports/port-catalog.md) |
| D-series 累計 + 维度候选 | [`ROADMAP.md`](ROADMAP.md) |
| Owner FAQ（D-series / audit-driven / 节奏判据） | [`FAQ.md`](FAQ.md) |
| 视觉架构图（Mermaid 4 张） | [`architecture/v5-current-state-diagrams.md`](architecture/v5-current-state-diagrams.md) |
| 文档分层手册 | [`DOCUMENTATION.md`](DOCUMENTATION.md) |
| 文档索引卡片（"我要…"） | [`README.md`](README.md) |
| Agent 入口 | [`../AGENTS.md`](../AGENTS.md) |
| 自托管指南 | [`deployment/SELF-HOSTING.md`](deployment/SELF-HOSTING.md) |
| 生产加固指南 | [`deployment/production-hardening.md`](deployment/production-hardening.md) |

---

**End of FEATURES.md** | D80 cycle 26 inventory batch | **7 类别 / 60+ 功能**（§1-§7）/ 14 deferral 项（§8）| 全部 ✅ 或 🟡；§8 仅留 DESIGN §18 trigger-条件未达 / declined 记录