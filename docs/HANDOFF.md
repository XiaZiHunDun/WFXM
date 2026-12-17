# 会话交接（新对话先读本文）

> 更新：**2026-12-17** | 适用：WFXM / Butler v5 主线
> 用途：新对话没有历史聊天记录时，用本文在 5 分钟内恢复上下文。
> 配套：[`PROGRESS.md`](PROGRESS.md)（阶段台账）、[`FEATURES.md`](FEATURES.md)（能力清单）、
> [`ENV.md`](ENV.md)（环境变量）。

## 0. 一句话现状

`main` 干净（最新合并见 `git log --oneline -1`，含 PR #49–#59）。Phase 1–7 已完成；Phase 18–20 依次落地了任务/管家层的收口项。
**Phase 20（管家输入覆盖）**：P0 六个个人事务插件 + P1 提醒增强（`weekdays` / `monthly` / `yearly`）+ P1 本地记账/预算/订阅 +
P1 本地生日档案与库存过期记录 + P1 本地健康档案（`health_log` / `health_summary`，手工记录 + 本地汇总，不接外部运动设备）+ P1 条件触发本地子集（预算超支提醒 `alertOnOverspend`、固定间隔提醒 `repeat=interval` 与本地日历忙时顺延 `delayIfBusyMinutes`）+ P1 外部能力（Git 平台读取、天气/AQI MCP；网页检索 `web_search` 走内置无 key 浏览器检索；
邮件 `email_search` / `email_read` / `email_download` / `email_draft` / `email_send` 走内置 163/IMAP/SMTP 适配器，发送需用户显式回复「确认发送」）已落地，
语料基线 **supported=128 / planned=22**（场景 23 锚定）。
P1 剩余外部数据类中，地图/POI/交通按产品决策暂缓。
条件触发仅剩依赖天气/邮件/位置事件流的用例（30/34/36/68）在暂缓清单。

**Phase 21（任务层输入覆盖与边界收口，P21-A/B/C 已落地）**：P12 设计 vs 实现的 4 项差距已全部收敛——`lastTrace`（≤40 条，`task_log` 优先 trace）、`tests` 报告字段（完成通知带测试摘要）、子代理每父任务 ≤3（超额抛「已达上限」）、`cancel` 对齐 P12 D2（`runner.cancel()` 回 `idle`、保留转录、`lastTurn=cancelled`、`outcome=dropped`、可 `/continue`/`/retry`；`close` 仍为管理性删除）。任务层输入覆盖基线：语料 `tests/eval/corpus/task-layer-cases.ts` 44 条（5 组 / 5 触发 / 8 工具）+ 契约测试场景 24（`planned=0`）。2026-12-17 一次性真实链路冒烟：修复任务层 `pi-model.ts` baseUrl 缺 `/v1`（404）与 `scripts/chat.ts --real` 工作区注入时机后，`pnpm verify:butler:real` 3 场景 / 9 轮通过，`pnpm test:e2e:real` 2/2 通过（测试已适配任务层委派 + 轮询审批/完成；非门禁）。真实 LLM 开发任务基准已记入 `docs/TODO_DEFERRED.md` §5.2 延后。2026-12-17 单仓库功能验证（不接 agent-rag 外部共享记忆）：`verify:static`、`verify:integration`、`verify:butler`、eval、`verify:package`、`test:deploy:contract`、本地 `ci-smoke-regression.sh` 及真实链路均通过；全量 `verify:unit` 在本机高并发下有超时 flake，失败文件逐文件复跑全绿；修复 `deploy-ops.test.ts` 宿主配置泄漏（`HOME/XDG_CONFIG_HOME` 隔离）。2026-12-17 任务层追加收口（审批软暂停提示、`approve` 并发准入核对与测试、gateway `/api/v1` 路径测试）已提交至分支 `fix/task-layer-verification-hardening`（PR #69，待 CI 6/6 后 squash 合并）。Owner 2026-12-17 决策：P20 剩余 22 条 planned、P2 其余外部副作用、Phase 8 共享记忆生产对接、Phase 15 三项均先不做（见 `docs/TODO_DEFERRED.md` §5.3）。

## 1. 新对话先读顺序

1. 本文；
2. [`PROGRESS.md`](PROGRESS.md) 的 Phase 20 小节；
3. [`plans/active/phase20-butler-input-coverage-2026-12-16/spec.md`](plans/active/phase20-butler-input-coverage-2026-12-16/spec.md)
   （第 9–12 节是已落地项、产品决策与已知边界）；
4. 需要改代码时再读 [`../AGENTS.md`](../AGENTS.md) 与对应 spec。

## 2. 运行态（本机开发，2026-12-16 核对）

| 组件 | 状态 | 检查方式 |
|------|------|----------|
| 仓库 | `/home/ailearn/projects/WFXM`，最新提交见 `git log --oneline -3` | `git log --oneline -3` |
| Demo 控制台 | 按需启动（`pnpm demo:real`），端口默认 4521/4522 | `curl -s http://127.0.0.1:4522/demo/api/status` |
| 微信网关 | 本阶段未操作；使用前需重新核对 | `systemctl --user status butler-v5-gateway.service` |
| CI | GitHub Actions 6 个 job（static/unit/integration/package/smoke/deploy） | `gh pr checks <n> --watch` |

## 3. 关键提交（主仓库，近三代）

| 提交 | 内容 |
|------|------|
| `36bc8218` | P20 P1：本地健康档案（`health_log` / `health_summary` 手工记录与本地汇总）（PR #59） |
| `ad013506` | P20 配置：邮箱配置向导（`wfxm mail setup/show`）（PR #58） |
| `cf5c3a41` | P20 P2：邮件确认发送（email_send 预览 + 确认）（PR #57） |
| `d7e4dbd9` | P20 P1：邮件附件下载落盘（email_download）（PR #56） |
| `553a9efe` | P20 清理：移除已落地 `inventory` / `birthday_store` 计划项并同步交接文档（PR #55） |
| `4b9954af` | P20 P1：邮件只读与草稿（163/IMAP）（PR #54） |
| `6262a8bd` | P20 P1：本地生日档案与库存过期记录（PR #53） |
| `c47455dd` | P20 P1：网页检索改为无 key 浏览器检索（PR #52） |
| `95651c17` | P20 P1：天气/AQI 走 Open-Meteo MCP（PR #50） |
| `838dd51e` | P20 P1：Git 平台读取走 MCP（PR #49） |
| `329f32b3` | P20 P1：本地记账 / 预算 / 订阅（PR #46） |
| `8e5eeee2` | P20 P1：提醒支持工作日与每月重复（PR #45） |
| `0260f34d` | P20 P0：管家个人事务插件与能力缺口信封（PR #44） |

## 4. 能力开关（默认开启，`=0` 关闭）

| 能力 | 变量 | 默认 |
|------|------|------|
| 自然语言提醒 | `BUTLER_V5_REMINDERS_ENABLED` | 开启（`0` 关闭） |
| 审批前预览 | `BUTLER_V5_APPROVAL_PREVIEW` | `0` |
| 每周周报 | `BUTLER_V5_WEEKLY_DIGEST_ENABLED` | `0` |
| 周报接收人 | `BUTLER_V5_WEEKLY_DIGEST_TO` | 空 |
| MCP 只读外部能力 | `BUTLER_V5_MCP_ENABLED=1` + `BUTLER_V5_MCP_MANIFEST_PATH=config/mcp-manifest.json` + `BUTLER_V5_MCP_READONLY_TOOLS` | 关闭（需显式配置 manifest、只读工具与渠道 allowlist） |

关闭时对应工具 / worker / 命令不注册，已有数据保留。

## 5. 重要文件地图（Phase 20）

| 主题 | 文件 |
|------|------|
| 管家工具描述符（权限/副作用/预算/超时） | `packages/runtime/src/butler/tool-descriptor.ts` |
| 能力缺口信封与未接入目录 | `packages/runtime/src/butler/capability-gap.ts` |
| MCP 只读能力桥（Git / 天气） | `apps/api/src/butler/mcp-capability-tools.ts`、`config/mcp-manifest.example.json`、`config/wechat-tool-allowlist.example.json` |
| 无 key 网页检索（`web_search`） | `packages/runtime/src/web/web-search.ts`、`web-tools.ts`、`apps/api/src/butler/web-search-tools.ts`、`extra-tools.ts` |
| 个人待办 | `migrations/0027_todos.sql`、`packages/persistence/src/todo-store.ts`、`apps/api/src/butler/todo-tools.ts` |
| 本地日程 | `migrations/0028_calendar_events.sql`、`calendar-store.ts`、`butler/calendar-tools.ts` |
| 提醒（含 weekdays/monthly/yearly/interval） | `migrations/0029_reminder_day_of_month.sql`、`0031_reminder_yearly.sql`、`reminder-store.ts`、`butler/reminder-tools.ts`、`reminder-time.ts`、`reminder-worker.ts` |
| 记账 / 预算 / 订阅（含超支提醒） | `migrations/0030_ledger.sql`、`0035_budget_alert.sql`、`ledger-store.ts`、`butler/ledger-tools.ts` |
| 生日档案 / 库存过期 | `migrations/0032_birthday_inventory.sql`、`birthday-store.ts`、`inventory-store.ts`、`butler/birthday-tools.ts`、`butler/inventory-tools.ts` |
| 健康档案（手工记录 + 本地汇总） | `migrations/0033_health.sql`、`health-store.ts`、`butler/health-tools.ts`（`health_log` / `health_summary`，不接外部运动设备） |
| 邮件（163 / IMAP/SMTP，只读 + 草稿 + 附件下载 + 确认发送） | `apps/api/src/butler/mail/mail-query.py`、`mail-config.ts`、`mail-query.ts`、`mail-tools.ts`、`mail-send.ts`、`packages/runtime/src/butler/tool-descriptor-mail.ts`；配置 `config.yaml` `mail`（含可选 `smtpHost/smtpPort/smtpSecure`）+ `credentials.yaml` `mail.password`，推荐终端运行 `wfxm mail setup`（`cli/src/mail-setup.ts`，授权码不回显输入；`wfxm mail show` 脱敏查看；`/config` 显示配置状态）；附件默认落在 `<attachments>/mail`（可用 `BUTLER_V5_MAIL_DOWNLOAD_DIR` 覆盖）；发送由 `email_send` 暂存预览，用户回复「确认发送」后 hook 调 SMTP |
| 工具注入 | `apps/api/src/butler/extra-tools.ts`（`wiring.*Store` 判空 → `descriptors.get` → `stringifyOutput`） |
| Store 接线 | `apps/api/src/bootstrap/wiring.ts`、`bootstrap-wiring.ts` |
| 输入语料与覆盖基线 | `tests/eval/corpus/butler-input-cases.ts`、`tests/eval/scenarios/23-input-coverage.test.ts` |
| 任务层输入语料与覆盖基线 | `tests/eval/corpus/task-layer-cases.ts`、`tests/eval/scenarios/24-task-layer-coverage.test.ts` |
| 任务层会话/适配器/取消/子代理 | `packages/runtime/src/execution/pi-task-runner.ts`、`packages/runtime/src/butler/pi-task-adapter.ts`、`packages/ports/src/core/{pi-task-session.ts,butler-task.ts}` |
| 冻结文件 | `packages/runtime/src/butler/butler-runtime.ts`（基线 1912 行，非必要不改） |

## 6. 未完成 / 下一步

> **Owner 决策（2026-12-17）**：以下方向都先不做，不主动排期；仅在 owner 明确解冻（Phase 15 需单独批准）后另开批次。当前无待办项。
> 详细清单见 [`TODO_DEFERRED.md`](TODO_DEFERRED.md) §5.3。

1. **P1 剩余外部能力（先不做）**：地图/POI/交通暂缓（不引入需 key 配置）；邮件只读 + 草稿 + 附件下载 + 确认发送已落地（163 / IMAP/SMTP：`email_search` / `email_read` / `email_download` / `email_draft` / `email_send`，发送需用户显式回复「确认发送」，需 `python3` 与 163 授权码）。
   已落地：Git 平台读取、天气/AQI（Open-Meteo MCP）、网页检索（`web_search` 内置 Playwright/Chromium 无 key 浏览器检索，不依赖搜索 API key；旧 Tavily key 与 Firecrawl `web_search` 映射已移除）、邮件只读 + 草稿 + 附件下载 + 确认发送。
   下一步（**先不做**）：P2 其余外部副作用（`im_send` / `booking` / `payments` / `smart_home` 等），解冻后一律沿用「草稿 + 参数回显 + 显式确认」。
2. **暂缓 / 先不做**：条件触发仅剩依赖天气/邮件/位置事件流的用例（「下雨改室内」「邮件提到合同」「到家前开空调」等，30/34/36/68）；本地可判定的预算超支提醒、固定间隔提醒与会议中顺延提醒已落地。健康档案为本地手工记录 + 本地汇总，不接外部运动设备。
3. **P2 外部副作用（先不做）**：发信 / 发消息 / 预订 / 支付 / 智能家居，解冻后一律「草稿 + 参数回显 + 显式确认」；部分超出当前授权范围。
4. **Phase 8 共享记忆生产对接（先不做/后置）**：单仓库验证已完成，agent-rag 生产对接（`http → durable → off` 降级链）等 owner 明确启动。
5. **Phase 15 三项（先不做）**：代码插件执行 / 策略编辑 UI / 远程 registry，需 owner 单独批准并完成安全评审（见 `TODO_DEFERRED.md` §5.1）。
6. 每个插件落地后（若未来解冻）：从 `PLUGIN_GAPS` 与 `PLANNED_CAPABILITIES` 移除对应项，摘掉语料 `gaps`，
   补运行时测试，并更新场景 23 的 supported/planned 锚点。

## 7. 验证命令（提交前全跑）

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm typecheck:scripts
bash scripts/typecheck-gate.sh
pnpm audit:tests:ci          # internal-only 预算 57
pnpm test                    # 全量单测；高负载时个别文件可能 10s 超时，单跑复验
pnpm vitest run tests/integration
pnpm test:acceptance
pnpm test:e2e:demo
bash scripts/cutover/ci-smoke-regression.sh
```

单文件复跑：

```bash
pnpm exec vitest run apps/api/src/butler/ledger-tools.test.ts
```

改了 `packages/persistence/src/migrations/*` 后 pre-commit 会提示补跑：

```bash
pnpm exec vitest run packages/persistence/src/runtime-schema.test.ts
```

## 8. 约束与已知坑

- 所有文档 / 回复用中文；代码注释沿用中文。
- **不自动提交、不自动推送**；提交需 owner 明确指令。`main` 受保护：分支 → PR → CI 6/6 绿 → squash 合并。
- 受保护文件（见 `AGENTS.md`）修改后提交需在 message 加 `[MANUAL-OVERRIDE]` 并写明理由。
- `pnpm test` 在负载高时，`apps/api/src/project/tool-boundary-helpers.test.ts` 可能超时；先单跑复验再判断回归。
- 全量测试可能生成 `tests/acceptance/scenarios/_analyze.md`，会让 `format:check` 失败，提交前先格式化或删除。
- 金额一律以「分」整数存储（`ledger_*`），工具入参用「元」，避免浮点误差。
- 提醒/日程/待办/账本/生日/库存/健康档案都按 owner 主体隔离；`repeat=interval` 按 `intervalMinutes`（1-1440）固定间隔提醒，错过多次从当前时刻重新计时，不连续补发；预算 `alertOnOverspend=true` 时仅在当月首次突破预算创建一次性提醒；`weekdays` 不识别法定节假日与调休，`monthly` 短月夹到月末，`yearly` 保留锚点月日（2 月 29 日在非闰年夹到 2 月 28 日），`birthday_*` 复用 `yearly` + `advance_days` 创建年度提醒；健康档案只汇总用户手工录入的本地记录，不接外部运动设备/健康平台。
- 网页检索 `web_search` 复用 `@playwright/mcp` + Chromium 打开公开搜索页（Bing 普通页无结果时回退 Bing RSS / DuckDuckGo / Marginalia），不使用任何搜索 API key；部署环境需联网并安装 Chromium。Firecrawl MCP 仍保留 scrape/map/crawl，已移除 `firecrawl_search` 映射。

## 9. 新对话开场白（可直接复制）

> 你在 WFXM / Butler v5 仓库接手后续开发，工作目录 `/home/ailearn/projects/WFXM`。
>
> 第一步：按顺序读 `docs/HANDOFF.md`（本文）→ `docs/PROGRESS.md` 的 Phase 20 小节 →
> `docs/plans/active/phase20-butler-input-coverage-2026-12-16/spec.md` 第 9–13 节 → `AGENTS.md`。
>
> 现状：Phase 20 已完成 P0 与 P1 提醒/记账/本地个人事务，以及外部能力 Git 平台读取、
> 天气/AQI（Open-Meteo MCP）、网页检索（内置无 key 浏览器检索 `web_search`）、邮件只读/草稿/附件下载/确认发送
> 与本地健康档案（手工记录 + 本地汇总）、条件触发本地子集（预算超支提醒 + 固定间隔提醒 + 本地日历忙时顺延），语料基线锚定 `supported=128 / planned=22`（`tests/eval/scenarios/23-input-coverage.test.ts`）。
>
> 下一步：owner 2026-12-17 明确以下均先不做（需 owner 明确解冻）：P20 剩余 22 条 planned（地图/POI/交通、依赖天气/邮件/位置事件流的条件触发）、P2 其余外部副作用（发消息/预订/支付/智能家居等）、Phase 8 共享记忆生产对接、Phase 15 三项（代码插件执行/策略编辑 UI/远程 registry）；真实 LLM 开发任务基准按触发条件延后（见 `TODO_DEFERRED.md` §5.2）。当前无待办项；新批次等 owner 撞点/解冻。
>
> 约定：中文回复与注释；不新建 `*.md`（阶段文档除外）；`butler-runtime.ts` 冻结 1912 行；
> `main` 受保护（分支 → PR → CI 6/6 → squash）；**不要自动提交或推送**，完成一步先汇报，
> 提交/PR 前等我确认。门禁命令见本文 §7，已知坑见 §8。
