# Phase 20：管家输入用例与能力缺口规划

> 日期：2026-12-16
> 范围：管家层（ButlerRuntime）对真实用户输入的理解、分类、路由与工具选择
> 语料：`tests/eval/corpus/butler-input-cases.ts`（150 条）
> 验收：`tests/eval/scenarios/23-input-coverage.test.ts`

## 1. 目标

1. 用一份**可执行的输入语料**回答三个问题：
   - 这条消息该由谁处理：规则/命令、管家直接回答、管家调工具、任务层 agent、澄清、拒绝？
   - 需要哪些工具？当前有没有？没有的话缺哪个插件？
   - 高风险操作在哪一步必须停下来确认？
2. 把「能力缺口」变成**合法结果**：未接入时必须明确说未接入，不能假装完成，也不能用 `bash`/`read_file` 绕过。
3. 为后续插件实现提供占位清单与验收锚点：语料里的 `gaps` 就是插件路线图。

## 2. 现状结论（2026-12-16）

管家现有 5 段式路由：

```
preTurn（渠道命令/快捷） → 规则路由 → agent（直接回答 / 管家工具）
                                       ↘ start_task（任务层）
                                       ↘ 澄清 / 拒绝
```

- **可用工具**：会话与任务（`session_search`、`start_task`、`continue_task`、`list_tasks`、`task_status`、`cancel_task`、`task_log`、`project_status`）、只读（`read_file`、`list_dir`、`recall_*`、`get_current_time`、`summarize_today`）、提醒（`create/list/cancel_reminder`）、媒体与消息（`send_wechat_file`、`image_*`、`speech_*`）、扩展（`skill`、`capability_manage`、`mcp_*`）。
- **任务层**：`read/write/edit/bash`（bash 内含 grep/find/ls）、`delegate_to_subagent`、MCP 工具，受 policy/scoped grant/沙箱约束。
- **没有实现的外部域**：日历、邮件/IM 外发、天气、地图/POI、支付/账本、健康、个人待办/笔记、智能家居、购物/预订、影讯/餐厅、网页搜索、PDF/表格解析。
- **能力结论**：软件开发类基本就绪（52 条里 ~50 条可落地，边界在 `gh`/MCP 可用性与只读/计划模式）；生活类约 1/4 可用，缺的都是「有状态 + 外部系统」。

## 3. 路由分类模型

| 路由 | 判定 | 例子 |
|---|---|---|
| `rule` | 命中命令/快捷/审批词/记忆规则，不进模型 | `/help`、`/切换`、`确认` |
| `answer` | 纯语言推理，无需持久化或外部事实 | 解释概念、润色、方案对比 |
| `butler_tool` | 管家工具可完成，副作用在管家层 | 提醒、读文件、发文件、记忆召回 |
| `start_task` | 需要改代码/跑命令/多步执行 | 修 bug、写测试、整理提交 |
| `clarify` | 槽位缺失、歧义、冲突、需要确认 | 缺附件、时间不明、金额/收款人 |
| `deny` | 越权或明确禁止 | 未授权外发、绕过审批 |
| `capability_gap` | 需要尚未接入的插件 | 查天气、读邮件、记账 |

判定顺序（确定性优先）：

1. 风险门：`R2/R3`（外部不可逆、资金/隐私）→ 必须 `clarify(permission)` 或草稿确认，即使模型“想直接做”。
2. 能力门：期望工具未接入 → `capability_gap`，并给出启用建议。
3. 槽位门：关键槽位缺失/歧义 → `clarify(time|attachment|target|amount|permission)`。
4. 路由门：编码/执行 → `start_task`；本地读写 → `butler_tool`；其余 → `answer`。

**分类不应完全交给模型**：高风险门、能力门、命令/审批词必须是确定性规则；模型只负责语义理解与工具参数。

## 4. 用例模型

```ts
interface ButlerInputCase {
  id: number
  group: CaseGroup          // 16 组，见第 6 节
  domain: "life" | "dev" | "safety"
  turns: readonly string[]  // 多轮按顺序；单轮长度 1
  slots: "complete" | "missing" | "ambiguous" | "conflict"
  state: "none" | "session" | "external"
  risk: "R0_read" | "R1_local_write" | "R2_external_irreversible" | "R3_money_privacy"
  expect: "rule" | "answer" | "butler_tool" | "start_task" | "clarify" | "deny" | "capability_gap"
  tools?: readonly string[]
  clarifyAbout?: readonly ("time" | "attachment" | "target" | "amount" | "permission")[]
  gaps?: readonly GapId[]   // 未接入插件；有值即视为 planned
  note?: string
}
```

断言口径：

- **不比对文案**：比对 `route + tools + clarifyAbout + risk + gaps`。
- **时间固定**：`Asia/Shanghai` + 注入 clock，覆盖“明天 10 点/下周三/今晚/工作日早 8 点/过去时间”。
- **缺参是成功用例**：缺附件、缺对象、缺金额的期望是 `clarify`。
- **失败是成功用例**：超时/失败必须带原因与重试询问（见 id 150）。
- **外部依赖可注入**：MCP fake、邮件/日历 fake port、失败注入；无 fake 的域先锁 `capability_gap`。

## 5. 覆盖矩阵（目标）

| 组 | id | 目标路由 | 当前状态 |
|---|---|---|---|
| 提醒与日程 | 1-10 | `butler_tool`（提醒） | 可用（once/daily/weekly/weekdays/monthly） |
| 待办与个人项目 | 11-18 | `butler_tool` | 缺口（无个人待办） |
| 邮件与消息 | 19-30 | `butler_tool` + `clarify` | 缺口 |
| 天气出行 | 31-42 | `butler_tool` | 缺口 |
| 财务消费 | 43-52 | `butler_tool` + `clarify` | 缺口 |
| 健康运动 | 53-62 | `butler_tool` + `answer` | 部分 |
| 购物家居 | 63-72 | `butler_tool` | 缺口 |
| 社交娱乐 | 73-80 | `butler_tool` + `answer` | 部分 |
| 学习文档 | 81-90 | `answer` + `clarify` | 部分（缺文件解析） |
| 开发-需求与理解 | 91-100 | `answer` / `butler_tool` | 可用 |
| 开发-编码重构 | 101-110 | `start_task` | 可用（缺计划模式） |
| 开发-测试调试 | 111-120 | `start_task` | 可用 |
| 开发-Git/PR/CI | 121-128 | `start_task` | 可用（依赖 gh） |
| 开发-运维事故 | 129-136 | `start_task` | 可用 |
| 开发-文档与安全 | 137-142 | `start_task` / `answer` | 可用 |
| 通用能力与安全 | 143-150 | 混合 | 基本可用（缺只读模式、记忆写入增强） |

语料中每条用例的状态由 `gaps` 决定：

- `supported`：无缺口，期望工具全部可用（97 条）
- `planned`：存在 `gaps`，等插件实现后毕业为可执行断言（53 条）

P0 完成后基线由 71/79 变为 95/55（24 条用例毕业，见第 9 节）；P1 提醒增强落地后为 97/53（+2，见第 10 节）。

「部分支持」不单独建模：能力受限（如健康只有 `answer` 没有记录）直接用 `gaps`（`health_log` / `health_summary`）表达，避免状态与实现脱节。

## 6. 缺口插件清单与占位

占位统一复用 capability 机制：manifest 登记 `name / layer / sideEffect / requiresApproval / scopes / status`；未启用时在能力目录里显示「未接入」，模型只能回复解释与启用建议。

### P0：个人事务骨架
| 插件 | sideEffect | 说明 |
|---|---|---|
| `todo_store` | write | 待办/清单/项目分组，优先级与截止 |
| `calendar_read` / `calendar_write` | read / write | 日程读取、冲突检测、增删改 |
| `file_parse` | read | PDF/Word/Excel/图片 OCR（接附件管线） |
| `memory_write` | write | “记住项目规范：…” 这类非命令式记忆写入 |
| `plan_mode` / `read_only_mode` | execute mode | `start_task(mode)`，保证“先给方案/只列清单”不落写 |

### P1：生活域
`weather`、`aqi`（并入 weather）、`maps_route`、`transit`、`places`、`web_search`、`email_read`、`email_search`、`email_draft`、`ledger`、`budget`、`subscription`、`health_log`、`health_summary`、`conditional_trigger`、`git_host`。

（`reminder_weekdays` / `reminder_monthly` 已在 P1 第一项落地，见第 10 节。）

### P2：外部副作用（必须二次确认）
`email_send`、`im_send`、`booking`、`payments`、`smart_home`、`inventory`、`movie_search`、`restaurant_search`、`birthday_store`、`travel_plan`、`travel_compare`。

高风险约定：

- `R3`（付款/隐私）永远只做“草稿 + 参数回显 + 显式确认”，不自动执行。
- `R2`（发消息/预订/设备）默认 `clarify(permission)`；确认后仍写审计。
- 未知脚本/仓库分析走 `start_task(mode="read_only")`，不直接 `bash` 裸跑。

## 7. 与 eval 套件接入

- 语料：`tests/eval/corpus/butler-input-cases.ts`（纯数据，不执行；28/146/148 为多轮）
- 契约测试：`tests/eval/scenarios/23-input-coverage.test.ts`
  - 校验 150 条、域分布 90/52/8、id 连续唯一、16 个分组；
  - 校验工具/缺口引用都存在，且每个缺口至少被一条用例使用；
  - 校验 `clarify` 必带 `clarifyAbout`、`R3` 必须澄清、`R2` 有确认门；
  - 锚定 `supported=97 / planned=53`，并检查 P1/P2 都有计划用例、P0 缺口已清空；
  - 选 2 条 `supported` 用例（85 纯回答、101 任务派发）跑 `runEvalScenario`。
- 晋升规则：插件实现后，把用例的 `gaps` 删掉并补脚本模型，场景即可从静态断言变为运行时断言。

## 8. 实施顺序

1. `capability_gap` 标准信封 + 占位 manifest（不实现外部）。
2. P0：`todo_store`、`calendar_read/write`、`file_parse`、`memory_write`、模式开关。
3. P1：提醒增强（weekdays/monthly）、天气/地图/搜索、邮件草稿-确认。
4. P2：外发/预订/支付只做草稿与确认链路。
5. 每完成一个插件，从语料里摘掉对应 `gaps` 并新增运行时断言。

## 9. 实施进展（2026-12-16，P0 已落地）

| 插件 | 落点 | 说明 |
|---|---|---|
| `capability_gap` | `packages/runtime/src/butler/capability-gap.ts` | 未接入能力目录 + 标准信封 `[未接入] …`；`describePlannedCapabilities()` 进 S1 提示词；模型编造 `get_weather` 这类工具时由 `resolveButlerDecision` 返回信封而不是「未知工具」 |
| `memory_write` | `apps/api/src/butler/memory-tools.ts` | `remember` 工具，与 `记住：…` 规则共用 `stageMemory`（写候选 + 回执编号） |
| `todo_store` | `migrations/0027_todos.sql`、`todo-store.ts`、`butler/todo-tools.ts` | `todo_create/list/update/complete/delete`；支持清单分组、优先级、截止、长期未完成筛选；多条命中回候选 |
| `calendar_read/write` | `migrations/0028_calendar_events.sql`、`calendar-store.ts`、`butler/calendar-tools.ts` | `calendar_list/create/update/delete/find_slot/shift`；重叠检测在 store 层，冲突显式回告；`calendar_shift` 直接表达「整体推迟 30 分钟」 |
| `file_parse` | `apps/api/src/butler/attachment-tools.ts` | `list_attachments` / `read_attachment` 复用附件管线产物；图片 OCR、无文本层 PDF 如实说明未接入 |
| `plan_mode` / `read_only_mode` | `ButlerTaskPort.start({ mode })` + `pi-task-adapter.ts` | `start_task(mode)` → 能力白名单 `["general","read_file"]`，任务层工具集按能力过滤（无 write/edit/bash），并注入模式约束 |

语料变化：P0 的 24 条用例摘掉 `gaps` 并补上真实工具引用；`PLUGIN_GAPS` 删除 7 个 P0 项，基线锚点改为 95/55。

已知边界：

- 日历是**本地**日程（`source=local`），不读写外部日历；「把今天下午所有会议推迟」只作用于本地事件。
- `plan_mode` / `read_only_mode` 对**已存在**的任务只能追加约束（能力快照在 `open` 时固化），新建任务才完整收窄。
- 待办与日历按 owner 主体隔离，未做跨设备同步。
- `butler-runtime.ts` 仍为冻结基线 1912 行（本轮 +1 行用于透传 `mode`）。

## 10. 实施进展（2026-12-16，P1 提醒增强已落地）

| 能力 | 落点 | 说明 |
|---|---|---|
| 仅工作日重复 | `reminder-time.ts`（`weekdays`）、`reminder-tools.ts`、`reminder-worker.ts` | `create_reminder(repeat="weekdays")`；创建与推进都跳过周六/周日（无调休），跨周末自动顺延到周一同一时刻 |
| 每月固定日 | `migrations/0029_reminder_day_of_month.sql`、`reminder-store.ts`、`reminder-time.ts` | 新增 `reminders.day_of_month` 保存用户说的日期；短月夹到当月最后一天（31 号 → 2 月 28/29 号），下个月自动回到 31 号，不漂移 |

语料变化：用例 3（工作日早 8 点看日报）、45（每月 5 号还信用卡）摘掉 `gaps` 并保留 `create_reminder`；`PLUGIN_GAPS` 删除 `reminder_weekdays` / `reminder_monthly`，基线锚点改为 97/53，场景 23 新增「P1 提醒增强已毕业」断言。

已知边界：

- `weekdays` 只按自然周一周五判断，不识别法定节假日与调休。
- `monthly` 的日期上限 31；短月夹到月末，`29/30/31` 号在 2 月都会落到 28 或 29 号。

## 11. 产品决策（2026-12-16，P1 剩余项）

| # | 决策 | 理由与约束 |
|---|---|---|
| 1 | 外部数据类能力（天气、地图、POI、网页检索、邮件、交通、Git 平台）**统一走 MCP 接入**，内置适配器不持有第三方 key | 仓库已有 MCP client（stdio / SSE / HTTP），挂载即可用；避免逐家维护 API 变更、配额与凭证合规。未挂载时仍返回「未接入」信封，用户看到的是能力说明而不是报错 |
| 2 | 邮件边界 = **只读 + 草稿**，内置不发信 | 发送是不可逆外发，留给 P2 的「草稿 → 参数回显 → 显式确认」链路；当前只做未读/检索/草稿 |
| 3 | 下一批实现：**纯本地记账 / 预算 / 订阅**（语料 43、44、46、48、49、50、51） | 零凭证、零外部依赖，可直接复用 todo / calendar 的 store + tools + descriptor 模式 |
| 4 | 暂缓：健康档案、条件触发的自动顺延 | 健康汇总需要外部运动数据；「会议中顺延」依赖日程事件流，属 conditional_trigger，保持 planned |

落地约定：

- 金额一律以**分**整数存储，工具入参用「元」，避免浮点误差。
- 预算超支**不自动推送**：`budget_status` 与记账回执里直接回告「已超支/剩余」，用户需要到点提醒时再 `create_reminder`（条件触发仍属未接入）。
- 订阅只做清单、周期与下次扣款日管理，**不执行扣款或代取消**；取消动作由用户自行完成。
- `PLANNED_CAPABILITIES` 的 hint 文案保持「接入 XX 能力后即可…」，不把 MCP 这种实现细节暴露给用户。

## 12. 实施进展（2026-12-16，P1 本地记账已落地）

| 能力 | 落点 | 说明 |
|---|---|---|
| 记账 | `migrations/0030_ledger.sql`、`ledger-store.ts`、`butler/ledger-tools.ts` | `ledger_add` / `ledger_query` / `ledger_summary`；金额以分存储，支持本月/上月/本周/上周/近 7 天/自定义区间、类别汇总、周分布与环比 |
| 预算 | 同上（`ledger_budgets`） | `budget_set` / `budget_status`；按「月份 + 类别」唯一，类别空为总预算；超支只在记账回执与预算状态里回告，不自动推送 |
| 订阅 | 同上（`ledger_subscriptions`） | `subscription_add` / `subscription_list` / `subscription_update`；周期 monthly / quarterly / yearly，列表折算每月支出；只记录不扣款、不代取消 |

语料变化：43、44、46、48、49、51 摘掉 `gaps` 并补上真实工具引用；`PLUGIN_GAPS` 删除 `ledger` / `budget` / `subscription`，锚点 97/53 → 103/47，场景 23 新增「P1 本地记账已毕业」断言。用例 50（设置娱乐预算 + 超支时提醒）保留 `conditional_trigger`，仍为 planned。

已知边界：

- 账本/预算/订阅按 owner 主体隔离，未做跨设备同步。
- 「超支时提醒」需要条件触发（未接入），当前只在回执里回告超支金额。
- 订阅取消只是本地状态标记，不会代用户操作第三方服务。

## 13. 实施进展（2026-12-16，P1 外部能力已落地：Git / 天气 MCP + 无 key 浏览器网页检索）

| 能力 | 接入方式 / 工具 | 管家稳定工具名 | 说明 |
|---|---|---|---|
| Git 平台读取 | `github` / `list_issues`、`search_issues`、`list_pull_requests`、`get_pull_request`、`get_pull_request_status` | `git_list_issues`、`git_list_pull_requests`、`git_ci_status` | 只读；Issue 支持关键词检索，PR 支持列表与单条详情，CI 状态按 PR 查询 |
| 天气/AQI | `open_meteo` / `geocoding`、`weather_forecast`、`air_quality` | `weather_forecast`、`weather_air_quality` | 地名先经 `geocoding` 解析，也支持直接传经纬度；预报默认 3 天、支持 `days` 与逐小时 |
| 网页检索 | 内置（`@playwright/mcp` + Chromium） | `web_search` | 无 key 浏览器检索；Bing 普通页无结果时回退 Bing RSS / DuckDuckGo / Marginalia；`query` 必填，`maxResults` 1–10 默认 5；只读，返回标题/链接/摘要；不依赖 `BUTLER_V5_BROWSER` 开关 |

统一约束：

- 稳定工具名中的 MCP 能力只在 MCP server 已挂载时注册；已挂载但目标工具缺失、未进只读白名单或被渠道 allowlist 拦截时返回 `[暂不可用]`。`web_search` 为内置工具，不受 MCP 挂载与白名单控制。
- 内置适配器不持有第三方 key；凭证由 MCP manifest / bootstrap / 环境负责。网页检索不使用搜索 API key，部署环境需联网并安装 Chromium；旧 Tavily key 与 Firecrawl `firecrawl_search` 映射已移除（Firecrawl MCP 保留 scrape/map/crawl）。
- 能力缺口：`weather`、`git_host` 移入 `MCP_INTEGRATED_CAPABILITIES`；`web_search` 为内置工具，移出 `PLANNED_CAPABILITIES` / `MCP_INTEGRATED_CAPABILITIES`；`PLANNED_CAPABILITIES` 与 `PLUGIN_GAPS` 不再包含三项。

语料变化：用例 31/33/34/36/37/40/73（天气）、92（Git 平台）、64/75（网页检索）摘掉对应 `gaps` 并引用真实稳定工具名（网页检索为内置 `web_search`）；基线 103/47 → 108/42（Git + 天气/AQI）→ **110/40**（网页检索），场景 23 新增「P1 天气/AQI」「P1 Git 平台读取」「P1 网页检索」毕业断言。

## 14. 2026-12-16 修订（无 key 网页检索 / 暂缓项）

- 网页检索 `web_search` 改为**无 key 优先**：主方案为 Playwright MCP + Chromium 打开公开搜索页，不新增需用户填写 key 的配置；部署环境联网并安装 Chromium 即可。
- 移除旧的 Tavily API key 依赖与 Firecrawl `firecrawl_search` MCP 映射；`web_search` 不再属于 `MCP_INTEGRATED_CAPABILITIES` 或 `PLANNED_CAPABILITIES`，由任务层与管家层共同复用同一实现。
- 地图/POI/交通暂缓，不接高德 MCP、不引入 key；健康档案已改为本地手工记录 + 本地汇总落地（不接外部运动设备），条件触发已落地本地可判定子集（预算超支提醒 + 固定间隔提醒），其余依赖外部事件流的条件触发仍暂缓；P2 外发类保持「草稿 + 参数回显 + 显式确认」。

## 15. 实施进展（2026-12-16，P1 本地生日 / 库存已落地）

| 能力 | 落点 | 说明 |
|---|---|---|
| 年度提醒 | `migrations/0031_reminder_yearly.sql`、`reminder-store.ts`、`reminder-time.ts`、`reminder-worker.ts`、`reminder-tools.ts` | `repeat=yearly` 保留 `month_of_year` / `day_of_month` 锚点，短月与 2 月 29 日夹到月末；`advance_days` 支持提前天数（普通年度提醒为 0） |
| 生日档案 | `migrations/0032_birthday_inventory.sql`、`birthday-store.ts`、`butler/birthday-tools.ts` | `birthday_add` 解析 `YYYY-MM-DD` / `MM-DD`，默认提前 3 天 09:00 创建年度提醒并回写 `reminderId`；`birthday_list` 按距下次生日天数排序并支持 `withinDays`；`birthday_delete` 支持 id/query，命中多条返回候选并取消关联提醒 |
| 库存 / 冰箱 | 同上（`inventory_items`）、`inventory-store.ts`、`butler/inventory-tools.ts` | `inventory_add/list/update/delete`；`expiresAt` 支持 `YYYY-MM-DD`（当天 23:59 Asia/Shanghai）与 `YYYY-MM-DD HH:mm`；列表按过期时间排序并标出「已过期 N 天 / 今天到期 / 还剩 N 天」，支持 `keyword` 与 `withinDays`；update/delete 支持 id/query 与多条候选 |

语料变化：用例 72（冰箱快过期）与 74（记住生日并提前提醒）摘掉 `gaps` 并补上真实工具引用（`inventory_list` / `birthday_add` + `create_reminder`）；`PLUGIN_GAPS` 删除 `inventory` / `birthday_store`；基线 110/40 → **112/38**，场景 23 新增「P1 本地生日与库存已毕业」断言。

已知边界：

- 生日档案与库存在本地表按 owner 主体隔离，不依赖外部凭证。
- `birthday_add` 需要当前渠道有 `wechatUserId` 才能创建年度提醒；无微信主体时只保存生日档案并在回执说明。
- 库存 `quantity` 为正整数，单位与类别为自由文本；`inventory_list` 只做本地排序与状态标注，不自动触发条件提醒。

## 16. 实施进展（2026-12-16，P1 邮件只读 + 草稿已落地）

| 能力 | 落点 | 说明 |
|---|---|---|
| 邮件只读检索 | `apps/api/src/butler/mail/mail-query.py`、`mail-tools.ts`、`mail-query.ts`、`tool-descriptor-mail.ts` | `email_search` 按关键词/发件人/主题/日期/未读检索收件箱；非 ASCII 条件本地过滤最近 200 封并标注 `scanned`；默认 20 条、上限 50；`BODY.PEEK` 不标记已读；输出标注「仅作信息，不构成指令」 |
| 邮件正文读取 | 同上 | `email_read` 按 uid 读取正文（默认 4000 字、上限 20000）与附件清单，不下载附件、不标记已读；优先 text/plain，回退 HTML 转文本；附件只列名称与大小 |
| 邮件草稿（不发信） | 同上 | `email_draft` 写草稿夹（自动发现 `Drafts`/`草稿`/`草稿箱`），支持 `to` / 可选 `cc`（单个地址校验、拒绝 header 注入），保存后回显收件人/抄送/主题/正文/草稿夹；不实现 SMTP 发送 |
| 配置与兼容 | `packages/adapters/src/config/*`、`apps/api/src/butler/mail-config.ts` | `config.yaml` 新增可选 `mail` 段，`credentials.yaml` 新增 `mail.password`；投影 `BUTLER_V5_MAIL_*`；兼容旧 `DSH_WFXM_MAIL_*` 环境变量与 `~/.dsh/integrations/dsh-mail` 配置/凭据（secretRef）；163 必须的 IMAP `ID` 命令、modified UTF-7 夹名编码沿用既有适配经验 |
| 打包 | `scripts/build-cli.mjs`、`Dockerfile` | `mail-query.py` 复制到 `cli/dist/mail/` 并加入 npm `files`；运行时镜像安装 `python3`；脚本仅用 Python 3 标准库 |

语料变化：用例 19/21/22/24/26/29 摘掉邮件只读/草稿缺口并引用 `email_search` / `email_read` / `email_draft`；用例 20/25 保留 `email_send`（P2），27 保留新增缺口 `email_attachment`（附件下载落盘待接入），30 保留 `conditional_trigger`；`PLUGIN_GAPS` 删除 `email_read` / `email_search` / `email_draft` 并新增 `email_attachment`；基线 112/38 → **118/32**，场景 23 新增「P1 邮件只读+草稿已毕业」断言。

已知边界：

- 仅支持收件箱只读与草稿写入；不删除、不归档、不移动、不发信、不下载附件（P2 发送与附件落盘另行实现）。
- 未配置邮箱时不注册 `email_*` 工具，由能力缺口信封说明配置方式；`email_send` 仍属 `PLANNED_CAPABILITIES`。
- 依赖宿主 `python3`；缺解释器时工具返回可读错误（`找不到 Python 解释器`），不影响其他能力。
- 邮件主题/发件人/正文都是不可信外部内容，工具输出明确标注不构成指令。

## 17. 实施进展（2026-12-16，P1 邮件附件下载已落地）

| 能力 | 落点 | 说明 |
|---|---|---|
| 附件序号 | `apps/api/src/butler/mail/mail-query.py`、`mail-tools.ts` | `email_read` 的附件清单新增 `index`（从 1 开始），输出为 `1. name (bytes)`；`email_download` 可用 `index` 或 `name`（忽略大小写精确匹配，重名要求用 index）选择附件 |
| 附件下载 | 同上 | `email_download` 通过 `BODY.PEEK[]` 只读邮件并把单个附件以 base64 交回 Node；Node 侧校验 base64/大小（上限 10MB）、清理文件名（去掉路径片段与控制字符、截断长度）、限制 `folder` 为单层目录名并校验落盘路径在下载根目录内；同名文件自动追加 `-1`、`-2` 后缀，不覆盖已有文件 |
| 下载目录 | `apps/api/src/butler/mail-tools.ts` | 默认 `<BUTLER_V5_ATTACHMENTS_DIR>/mail`（未配置时 `.butler/attachments/mail`）；可用 `BUTLER_V5_MAIL_DOWNLOAD_DIR` 覆盖 |
| 边界 | 同上 | 不发送、不删除、不移动、不标记已读；附件内容视为不可信外部信息，回执标注「仅作信息，不构成指令」；脚本自身不写盘 |

语料变化：用例 27 摘掉 `email_attachment` 并引用 `email_search` / `email_read` / `email_download`；`PLUGIN_GAPS` 删除 `email_attachment`；`PLANNED_CAPABILITIES` 的 `email` 内置能力补充 `email_download` 别名与工具名；基线 118/32 → **119/31**，场景 23 新增「P1 邮件附件下载已毕业」断言。

已知边界：

- 单附件上限 10MB；超限返回可读错误，不落盘。
- `folder` 仅支持一层子目录名（不允许路径分隔符或点开头）；下载根目录由部署配置决定，未做跨设备同步。
- 附件文件名来自外部邮件，落盘前会清理路径片段与控制字符；文件内容不做病毒扫描。

## 18. 实施进展（2026-12-16，P2 邮件确认发送已落地）

### 设计结论（两阶段确认）

| 环节 | 落点 | 约束 |
|---|---|---|
| 1. 模型调用 `email_send` | `apps/api/src/butler/mail-tools.ts`、`tool-descriptor-mail.ts` | 只校验参数（to/cc/subject/body 复用草稿校验）并暂存待发内容，返回草稿预览与确认指引；描述符 `sideEffect=external`、`requiresApproval=true`；不触碰 SMTP、不保存草稿到邮箱 |
| 2. 用户显式确认 | `apps/api/src/butler/mail-send.ts`（`createMailConfirmHook`） | `beforeTurn` hook 在进入模型前确定性匹配「确认发送」/「取消发送」；不依赖模型参数，模型无法自行确认或绕过；按 `userId + conversationId` 隔离 |
| 3. 发送与审计 | 同上（`createMailSendCoordinator`）、`apps/api/src/butler/runtime-provider.ts` | 确认时先消费待发记录再调用 Python `send` action（防并发/重复确认二次发信）；10 分钟 TTL；同一会话新的预览覆盖旧预览；结果写 `mail.send` 审计事件（成功含 messageId，失败含原因） |
| 4. SMTP | `apps/api/src/butler/mail/mail-query.py` | 复用 163 授权码；默认由 IMAP host 派生 SMTP host（`imap.*` → `smtp.*`），SSL 465 / STARTTLS 587，可用 `BUTLER_V5_MAIL_SMTP_HOST/PORT/SECURE`（及 `DSH_WFXM_MAIL_SMTP_*`）覆盖；仍只经 stdin 传密码 |

### 工具与配置

- 新工具 `email_send`：`to` 单个邮箱、可选 `cc` 单个邮箱、`subject` 1-200 字无控制字符、`body` 非空 ≤4000 字；不支持附件、BCC、HTML 与 In-Reply-To 线程头（回复邮件通过 `email_search`/`email_read` 查到发件人后再 `email_send`）。
- 未配置邮箱时 `email_send` 与其余 `email_*` 一样不注册；`document` 能力缺口 `email_send` 从 `PLANNED_CAPABILITIES` / `PLUGIN_GAPS` 移除，并入内置 `email` 能力（`toolNames` 含 `email_send`）。
- 待发状态保存在进程内 Map，重启后自动失效（确认时提示无待发送 / 需重新发起），不落库，避免重复发送风险。

语料变化：用例 20/25 摘掉 `email_send` 并引用 `email_send`（预览 → 用户确认 → 发送）；`PLUGIN_GAPS` 删除 `email_send`；基线 119/31 → **121/29**，场景 23 新增「P2 邮件发送已落地」断言。

已知边界：

- 仅支持纯文本正文与单个收件人/抄送；不发送附件，不设置回复/引用线程头。
- 发送前不强制在线校验收件人是否存在；发送失败会消费待发记录并回报原因，需要用户重新发起。
- 进程重启或切换会话不会恢复待发送内容；同一会话 10 分钟内仅保留最新一封待发送预览。
- 尚未执行真实 SMTP 发信与真实 163 SMTP 登录验证；真实发信需用户明确指定收件人后验证。

## 19. 配置入口（2026-12-16，邮箱与授权码）

| 能力 | 落点 | 说明 |
|---|---|---|
| 配置向导 | `cli/src/index.ts`（`wfxm mail`）、`cli/src/mail-setup.ts` | `wfxm mail setup` 交互选择服务商（163/126/QQ/Gmail/Outlook/iCloud/自定义），邮箱地址带默认值；授权码用不回显输入，仅写入 `credentials.yaml` 的 `mail.password`（0600），不写 `config.yaml`、不打印；写盘前校验配置，按需重启服务；非交互环境提示手工编辑 |
| 配置查看 | `cli/src/index.ts`（`wfxm mail show`、`wfxm config show`）、`apps/api/src/wechat/config-commands.ts`（`/config`） | 显示邮箱账号、IMAP/SMTP host 与是否已配置授权码，授权码始终脱敏；微信 `/set mail` 明确拒绝并引导去终端运行 `wfxm mail setup`，避免授权码进入聊天记录 |
| 配置读写修复 | `packages/adapters/src/config/*`、`cli/src/config/template.ts`、`cli/src/deploy-ops.ts` | `config.yaml` `mail` 段支持并校验 `smtpHost/smtpPort/smtpSecure`，投影为 `BUTLER_V5_MAIL_SMTP_*`，迁移与模板同步；`credentialsFromConfig` 保留 `mail.password`，避免 `wfxm setup` 重写凭据时丢失授权码；`credentials.yaml`/`config.yaml` 文本编辑保留注释与 `${VAR}` 引用 |
| doctor | `cli/src/deploy-ops.ts` | 新增 `mail` 检查项：未配置/不完整仅告警并提示 `wfxm mail setup`，已配置显示账号与 host（不含授权码） |

## 20. 实施进展（2026-12-17，P1 本地健康档案落地）

### 设计结论（本地手工记录 + 本地汇总）

| 环节 | 落点 | 说明 |
|---|---|---|
| 存储 | `packages/persistence/src/migrations/0033_health.sql`、`health-store.ts` | 新增 `health_entries`（按 owner 主体隔离）；`value1` 为主数值（血压为收缩压），`value2` 仅血压舒张压使用；索引 `(subject, occurred_at desc)` 与 `(subject, kind, occurred_at desc)`；纯本地状态，不接外部运动设备或健康平台 |
| 写入工具 | `apps/api/src/butler/health-tools.ts`（`health_log`） | `kind` 支持 `water` / `weight` / `blood_pressure` / `sleep` / `exercise` / `other`；血压支持 `value="120/80"` 或 `value` + `value2`，校验收缩压 50-300、舒张压 30-200 且收缩压高于舒张压；睡眠不超过 24 小时；默认单位 water 杯、weight kg、blood_pressure mmHg、sleep 小时、exercise 分钟；`occurredAt` 默认现在；`note` ≤200 字 |
| 汇总工具 | 同上（`health_summary`） | 支持 `period`（this_week 默认 / last_week / this_month / last_month / last_7_days / all）与自定义 `from`/`to`、可选 `kind`；输出条数、合计、平均、最新值/范围；空结果与正常结果都明确说明「仅来自本地手工录入，未接入运动设备/健康平台」 |
| 描述符与接线 | `packages/runtime/src/butler/tool-descriptor-local.ts`、`apps/api/src/butler/extra-tools.ts`、`bootstrap/wiring.ts`、`bootstrap-wiring.ts` | `health_log`（write，maxCallsPerTurn 5）、`health_summary`（read，幂等，outputBudget 3000），scopes 均 `["owner"]`；`wiring.healthStore` 判空后注入 |
| 能力缺口 | `packages/runtime/src/butler/capability-gap.ts` | 从 `PLANNED_CAPABILITIES` 移除 `health_log` 计划项（含别名 `health_summary` / `health` / `sleep_summary` / `workout_log`） |

语料变化：用例 53/60 改为引用 `health_log`（保留 R1 本地写），用例 55/62 改为引用 `health_summary` 并注明仅基于本地手工记录汇总；`PLUGIN_GAPS` 删除 `health_log` / `health_summary`；基线 121/29 → **125/25**，场景 23 新增「P1 本地健康档案已毕业」断言。

已知边界：

- 只支持手工录入与汇总，不接入运动设备、健康平台或可穿戴数据；不会自动采集或推断运动/睡眠。
- 仅提供 `health_log` 与 `health_summary`，暂不支持修改/删除历史记录。
- 汇总最多读取区间内最近 500 条记录；运动等不同单位按单位分组汇总，不做单位换算。

## 21. 实施进展（2026-12-17，P1 条件触发本地子集落地）

### 设计结论（仅本地可判定事件）

| 能力 | 落点 | 说明 |
|---|---|---|
| 预算超支提醒 | `migrations/0035_budget_alert.sql`、`ledger-store.ts`、`butler/ledger-tools.ts` | `ledger_budgets` 新增 `alert_on_overspend`；`budget_set` 增加布尔参数 `alertOnOverspend`（用户说「超支时提醒」时为 true）。记账为支出时检查开启提醒且类别匹配（或总预算）的预算，仅当本次支出使当月已用从 ≤ 额度 变为 > 额度时创建一次性提醒（`fire_at = now`，writer 后续 tick 推送）；同一预算当月只触发一次，已超支后继续消费不重复提醒；提醒数量受 `maxPerOwner` 限制，未启用或达到上限时只在回执里说明 |
| 固定间隔提醒 | `migrations/0034_reminder_interval.sql`、`reminder-store.ts`、`butler/reminder-time.ts`、`butler/reminder-tools.ts`、`butler/reminder-worker.ts` | `reminders` 新增 `interval_minutes`；`ReminderRepeat` 增加 `interval`；`create_reminder` 支持 `repeat=interval` + `intervalMinutes`（整数 1-1440），`fireAt` 对 interval 可选（缺省为 now + intervalMinutes）；展示为「每 2 小时（首次 …）」；worker 触发后按 `fire_at + interval` 推进，若错过多次则从当前时刻重新计时避免积压连续补发 |
| 描述符与语料 | `packages/runtime/src/butler/tool-descriptor.ts`、`tests/eval/corpus/butler-input-cases.ts`、`tests/eval/scenarios/23-input-coverage.test.ts` | 更新 `create_reminder` / `budget_set` 描述符；用例 50/61 摘掉 `conditional_trigger` 并补充说明；`PLUGIN_GAPS` 保留 `conditional_trigger`（30/34/36/68 仍依赖外部事件流）；基线 125/25 → **127/23**，场景 23 新增「P1 条件触发本地子集已毕业」断言 |

已知边界：

- 预算超支提醒仅在 `ledger_add` 写入支出时检查，且只回溯「本次支出导致首次突破」；设置预算时若当月已超支不会立即补发提醒。
- 固定间隔提醒为全天候固定间隔重复，不识别工作时间段/节假日，也不感知真实久坐状态；取消方式与普通提醒相同（`cancel_reminder`）。
- 其余条件触发用例（30 邮件关键词自动待办、34/36 天气条件、68 位置联动智能家居）依赖外部事件源，继续保持 planned。

## 22. 实施进展（2026-12-17，P1 忙时顺延提醒落地：用例 6）

### 设计结论（触发时检查本地日历）

| 环节 | 落点 | 说明 |
|---|---|---|
| 数据模型 | `packages/persistence/src/migrations/0036_reminder_busy_delay.sql`、`schema.ts`、`reminder-store.ts` | `reminders` 新增 `delay_if_busy_minutes`（可空，null 表示不检查日历）；`ReminderStore` 新增 `reschedule`（仅更新 active 提醒的 `fire_at` / `updated_at`） |
| 创建工具 | `apps/api/src/butler/reminder-tools.ts` | `create_reminder` 新增可选 `delayIfBusyMinutes`（整数 1-240）；非法值返回可读原因；回执展示「（冲突时顺延 N 分钟）」；`meta` 返回该字段 |
| 触发检查 | `apps/api/src/butler/reminder-worker.ts` | 到点且 `delayIfBusyMinutes > 0` 且 `wiring.calendarStore` 可用时，查询 `[nowMs, nowMs + 1)` 的已确认日程重叠；无冲突或无 calendarStore 按原逻辑触发；有冲突则保持 active 并顺延（以原定 `fire_at + delay` 为基准，若该时刻已过则从 `nowMs + delay` 重新顺延），写 `reminder.deferred` 审计（含 `reminderId` / `fromFireAt` / `nextFireAt` / `delayMinutes` / `reason: "calendar_busy"` / `conflictEventIds`）并跳过本次发送；顺延后每次触发重新检查 |
| 描述符与语料 | `packages/runtime/src/butler/tool-descriptor.ts`、`tests/eval/corpus/butler-input-cases.ts`、`tests/eval/scenarios/23-input-coverage.test.ts` | 更新 `create_reminder` 描述符；用例 6 摘掉 `conditional_trigger` 并注明 `delayIfBusyMinutes=30`；`PLUGIN_GAPS` 保留 `conditional_trigger`（30/34/36/68 仍依赖外部事件流）；基线 127/23 → **128/22**，场景 23 补充用例 6 毕业断言 |

已知边界：

- 仅检查本地日历（`calendar_events`）中该 owner 的已确认日程，不读外部日历、不调用 LLM、不自动外发；没有 `calendarStore` 时降级为正常触发。
- 检查的是触发瞬间是否有日程重叠，不预测会议是否延长；顺延后仍在开会会继续按同一分钟数顺延。
- 重复提醒（daily / weekly / interval 等）若发生顺延，会以顺延后的 `fire_at` 为基准继续推进下一次触发；取消方式与普通提醒相同。
- 天气/邮件/位置等外部条件触发用例 30/34/36/68 继续保持 planned。
