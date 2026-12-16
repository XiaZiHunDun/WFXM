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
| 提醒与日程 | 1-10 | `butler_tool`（提醒） | 部分（仅 once/daily/weekly） |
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

- `supported`：无缺口，期望工具全部可用（71 条）
- `planned`：存在 `gaps`，等插件实现后毕业为可执行断言（79 条）

「部分支持」不单独建模：能力受限（如提醒只有日/周重复）直接用 `gaps`（`reminder_weekdays` / `reminder_monthly`）表达，避免状态与实现脱节。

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
`weather`、`aqi`（并入 weather）、`maps_route`、`transit`、`places`、`web_search`、`email_read`、`email_search`、`email_draft`、`ledger`、`budget`、`subscription`、`health_log`、`health_summary`、`conditional_trigger`、`reminder_weekdays`、`reminder_monthly`、`git_host`。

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
  - 锚定 `supported=71 / planned=79`，并检查 P0/P1/P2 都有计划用例；
  - 选 2 条 `supported` 用例（85 纯回答、101 任务派发）跑 `runEvalScenario`。
- 晋升规则：插件实现后，把用例的 `gaps` 删掉并补脚本模型，场景即可从静态断言变为运行时断言。

## 8. 实施顺序

1. `capability_gap` 标准信封 + 占位 manifest（不实现外部）。
2. P0：`todo_store`、`calendar_read/write`、`file_parse`、`memory_write`、模式开关。
3. P1：提醒增强（weekdays/monthly）、天气/地图/搜索、邮件草稿-确认。
4. P2：外发/预订/支付只做草稿与确认链路。
5. 每完成一个插件，从语料里摘掉对应 `gaps` 并新增运行时断言。
