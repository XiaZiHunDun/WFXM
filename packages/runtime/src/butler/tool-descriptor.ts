/**
 * Phase 19-D：管家工具描述符。
 *
 * 新增工具 = 一条描述符 + 一个 executor；权限、副作用、预算、超时、
 * 审计口径全部集中在这里，不再散落在 `toolSpecs` 与 `executeTool` 两处。
 *
 * 权限边界（spec §4.2）：管家层只有只读 / 任务路由 / 外发 / 记忆 / 能力管理；
 * `write_file` / `edit_file` / `run_command` 永不出现，写工作区归任务层。
 */
import type { ButlerToolSpec } from "./model-port.js"
import type { ButlerSideEffect } from "./hooks.js"
import { LOCAL_LIFE_TOOL_DESCRIPTORS } from "./tool-descriptor-local.js"
import { MAIL_TOOL_DESCRIPTORS } from "./tool-descriptor-mail.js"

export type ButlerToolLayer = "butler" | "task" | "both"

export type ButlerToolScope = "turn" | "session" | "project" | "owner"

export interface ButlerToolDescriptor extends ButlerToolSpec {
  readonly layer: ButlerToolLayer
  readonly sideEffect: ButlerSideEffect
  readonly requiresApproval?: boolean
  readonly idempotent?: boolean
  readonly maxCallsPerTurn?: number
  readonly timeoutMs?: number
  readonly outputBudgetChars?: number
  readonly scopes: readonly ButlerToolScope[]
  /** 一句话摘要，供 S2 能力目录使用。 */
  readonly summary: string
}

function spec(
  name: string,
  description: string,
  properties: Readonly<Record<string, unknown>> | undefined,
  required: readonly string[] | undefined,
): Pick<ButlerToolDescriptor, "name" | "description" | "parameters"> {
  return {
    name,
    description,
    parameters: {
      type: "object",
      ...(properties === undefined ? {} : { properties }),
      ...(required === undefined ? {} : { required }),
    },
  }
}

const SEARCH_TOOL = spec(
  "session_search",
  "检索本用户过去的会话历史，用于回答“上次那个问题怎么处理的”这类问题。只读，不修改任何状态。",
  {
    query: { type: "string", description: "检索关键词或短句" },
    limit: { type: "number", description: "最多返回几条，默认 5" },
  },
  ["query"],
)

const START_TASK_TOOL = spec(
  "start_task",
  "把编码任务交给任务层执行。明确的编码、开发、重构、测试、修 bug 或跨文件代码排查需求应直接调用本工具，不要先自己 read_file/list_dir 长链排查或反复追问；即使工作区为空或上下文不完整也交给任务层核实。目标尽量具体、可验证。plan/read_only 不含命令能力（不能跑测试/构建），仅用于纯只读分析或先给方案；用户只是「不要改代码」但仍要求跑测试/检查命令时，用默认 execute 并在 constraints 写明「不要修改代码，只运行检查命令」。",
  {
    goal: { type: "string", description: "任务目标" },
    constraints: {
      type: "array",
      items: { type: "string" },
      description: "用户明确提出的约束，可选",
    },
    mode: {
      type: "string",
      enum: ["execute", "plan", "read_only"],
      description:
        "execute（默认）可落写且可运行命令；plan/read_only 只读分析且无命令能力。只要求不改代码但要跑测试/检查时用 execute 并加约束。",
    },
  },
  ["goal"],
)

const CONTINUE_TASK_TOOL = spec(
  "continue_task",
  "在最近的任务上继续追加要求，复用该任务的上下文。",
  {
    goal: { type: "string", description: "追加要求；缺省表示继续完成原任务" },
    taskId: { type: "string", description: "可选任务 ID，缺省用最近任务" },
    constraints: { type: "array", items: { type: "string" }, description: "新增约束，可选" },
  },
  undefined,
)

const LIST_TASKS_TOOL = spec("list_tasks", "列出当前项目的任务及状态。", undefined, undefined)

const TASK_STATUS_TOOL = spec(
  "task_status",
  "查询单个任务的状态。",
  { taskId: { type: "string", description: "任务 ID" } },
  ["taskId"],
)

const CANCEL_TASK_TOOL = spec(
  "cancel_task",
  "取消一个任务；正在执行的任务会被中止，不留后续执行。",
  { taskId: { type: "string", description: "任务 ID；缺省用本会话最近任务" } },
  undefined,
)

const PROJECT_STATUS_TOOL = spec(
  "project_status",
  "查看当前项目概况：任务计数、待审批、最近失败。",
  undefined,
  undefined,
)

const TASK_LOG_TOOL = spec(
  "task_log",
  "查看任务日志尾部或失败摘要。",
  {
    taskId: { type: "string", description: "任务 ID；缺省用本会话最近任务" },
    lines: { type: "number", description: "返回最后几行，默认 20，上限 80" },
  },
  undefined,
)

const READ_FILE_TOOL = spec(
  "read_file",
  "读取工作区内的 UTF-8 文本文件；敏感文件与超大文件会被拒绝或截断。只读。",
  {
    path: { type: "string", description: "相对项目工作区的路径" },
    offset: { type: "number", description: "起始行号（从 0 开始），可选" },
    limit: { type: "number", description: "最多读取行数，可选" },
  },
  ["path"],
)

const LIST_DIR_TOOL = spec(
  "list_dir",
  "列出工作区目录内容（目录在前，隐藏点文件与构建产物）。只读。",
  { path: { type: "string", description: "相对路径，默认工作区根目录" } },
  undefined,
)

const RECALL_HISTORY_TOOL = spec(
  "recall_history",
  "兼容旧入口：检索本用户的历史会话片段（与 session_search 等价）；模型工具面已隐藏，优先用 session_search。只读。",
  {
    query: { type: "string", description: "检索关键词" },
    limit: { type: "number", description: "最多返回几条" },
  },
  ["query"],
)

const RECALL_MEMORY_TOOL = spec(
  "recall_durable_memory",
  "检索长期记忆（用户画像、项目约定）。只读。",
  {
    query: { type: "string", description: "检索关键词" },
    limit: { type: "number", description: "最多返回几条" },
  },
  ["query"],
)

const RECALL_DOCUMENT_TOOL = spec(
  "recall_document",
  "检索项目文档片段。只读；未接入文档来源时不可用。",
  { query: { type: "string", description: "检索关键词" }, limit: { type: "number" } },
  ["query"],
)

const RECALL_PROJECT_KNOWLEDGE_TOOL = spec(
  "recall_project_knowledge",
  "检索项目知识（约定、决策记录）。只读；未接入知识来源时不可用。",
  { query: { type: "string", description: "检索关键词" }, limit: { type: "number" } },
  ["query"],
)

const CURRENT_TIME_TOOL = spec(
  "get_current_time",
  "获取当前时间（Asia/Shanghai）。",
  undefined,
  undefined,
)

const SUMMARIZE_TODAY_TOOL = spec(
  "summarize_today",
  "汇总当前项目今天的任务概况。只读。",
  undefined,
  undefined,
)

const SEND_FILE_TOOL = spec(
  "send_wechat_file",
  "把工作区里的文件、图片，或统一产物库里的文件发回给当前微信用户。path 与 artifactId 二选一；caption 可选。",
  {
    path: { type: "string", description: "相对项目工作区的文件路径" },
    artifactId: { type: "string", description: "统一产物库的 artifactId（与 path 二选一）" },
    caption: { type: "string", description: "可选说明文字" },
    confirm: { type: "boolean", description: "开启发送前确认时，必须显式传 true" },
  },
  undefined,
)

const SKILL_TOOL = spec(
  "skill",
  "加载一个 Skill 的完整说明。任务匹配某个 Skill，或用户点名某个 Skill 时先加载。",
  {
    name: { type: "string", description: "Skill 名称，取自可用列表" },
    reload: { type: "boolean", description: "新增/修改 Skill 文件后先重载目录" },
  },
  undefined,
)

const CAPABILITY_TOOL = spec(
  "capability_manage",
  "管理能力中心（安装/启停/卸载 Skill、工具包与 MCP server）。安装类操作只创建请求，MCP 凭据只能用 ${ENV} 引用。",
  undefined,
  undefined,
)

const CACHE_CLEAN_TOOL = spec(
  "cache_clean",
  "清理缓存文件。写操作，仅作用于缓存目录。",
  undefined,
  undefined,
)

const CREATE_REMINDER_TOOL = spec(
  "create_reminder",
  "创建提醒。用户说“明早提醒我”“久坐超过2小时就提醒我”时使用；固定间隔用 repeat=interval + intervalMinutes；会议中等忙时顺延用 delayIfBusyMinutes。",
  undefined,
  undefined,
)

const LIST_REMINDERS_TOOL = spec(
  "list_reminders",
  "列出尚未触发的提醒（含提醒 ID，可用于 cancel_reminder）。只读。",
  undefined,
  undefined,
)

const REMEMBER_TOOL = spec(
  "remember",
  "把用户明确要求长期记住的信息写入候选记忆。",
  {
    text: { type: "string", description: "要长期记住的内容" },
    corrects: { type: "boolean", description: "是否在纠正旧记忆" },
    supersedesId: { type: "string", description: "要取代的旧记忆编号" },
  },
  ["text"],
)

const REJECT_MEMORY_TOOL = spec(
  "reject_memory",
  "丢弃一条尚未确认的候选记忆；需要用户上一轮候选回执中的编号。",
  { id: { type: "string", description: "候选记忆的短编号或完整 id" } },
  ["id"],
)

const CONFIRM_MEMORY_TOOL = spec(
  "confirm_memory",
  "确认一条待审候选记忆；需要用户上一轮候选回执中的编号。",
  { id: { type: "string", description: "候选记忆的短编号或完整 id" } },
  ["id"],
)

const TODO_CREATE_TOOL = spec(
  "todo_create",
  "把一件或多件事加入个人待办。",
  {
    titles: { type: "array", items: { type: "string" }, description: "待办标题" },
    listName: { type: "string" },
    priority: { type: "string" },
    dueAt: { type: "string" },
    notes: { type: "string" },
  },
  ["titles"],
)

const TODO_LIST_TOOL = spec(
  "todo_list",
  "列出个人待办。只读。",
  {
    status: { type: "string" },
    listName: { type: "string" },
    staleDays: { type: "number" },
  },
  undefined,
)

const TODO_UPDATE_TOOL = spec(
  "todo_update",
  "修改一条待办。",
  {
    id: { type: "string" },
    query: { type: "string" },
    title: { type: "string" },
    notes: { type: "string" },
    listName: { type: "string" },
    priority: { type: "string" },
    dueAt: { type: "string" },
  },
  undefined,
)

const TODO_COMPLETE_TOOL = spec(
  "todo_complete",
  "把一条待办标记完成。",
  { id: { type: "string" }, query: { type: "string" } },
  undefined,
)

const TODO_DELETE_TOOL = spec(
  "todo_delete",
  "删除一条待办。",
  { id: { type: "string" }, query: { type: "string" } },
  undefined,
)

const LEDGER_ADD_TOOL = spec(
  "ledger_add",
  "记一笔收支到本地账本。",
  {
    amount: { type: "number", description: "金额（元）" },
    direction: { type: "string", description: "expense / income" },
    category: { type: "string" },
    merchant: { type: "string" },
    note: { type: "string" },
    occurredAt: { type: "string" },
  },
  ["amount"],
)

const LEDGER_QUERY_TOOL = spec(
  "ledger_query",
  "查询本地账本，可按区间、类别、关键词筛选或按类别汇总。只读。",
  {
    period: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    category: { type: "string" },
    keyword: { type: "string" },
    direction: { type: "string" },
    groupBy: { type: "string" },
  },
  undefined,
)

const LEDGER_SUMMARY_TOOL = spec(
  "ledger_summary",
  "生成月度消费报告（按周分布、类别 Top、环比）。只读。",
  { month: { type: "string" }, compare: { type: "boolean" } },
  undefined,
)

const BUDGET_SET_TOOL = spec(
  "budget_set",
  "设置每月预算；category 留空表示总预算；alertOnOverspend=true 时当月首次超支会创建提醒。",
  {
    amount: { type: "number", description: "预算金额（元）" },
    category: { type: "string" },
    alertOnOverspend: { type: "boolean", description: "超支时是否主动提醒" },
  },
  ["amount"],
)

const BUDGET_STATUS_TOOL = spec(
  "budget_status",
  "查看预算执行情况（已用、剩余或超支）。只读。",
  { month: { type: "string" } },
  undefined,
)

const SUBSCRIPTION_ADD_TOOL = spec(
  "subscription_add",
  "把一个订阅服务记入本地清单。",
  {
    name: { type: "string" },
    amount: { type: "number", description: "每期金额（元）" },
    cycle: { type: "string" },
    nextChargeAt: { type: "string" },
    note: { type: "string" },
  },
  ["name", "amount"],
)

const SUBSCRIPTION_LIST_TOOL = spec(
  "subscription_list",
  "列出本地订阅清单并折算每月支出。只读。",
  { status: { type: "string" } },
  undefined,
)

const SUBSCRIPTION_UPDATE_TOOL = spec(
  "subscription_update",
  "修改或停用一个订阅。",
  {
    id: { type: "string" },
    query: { type: "string" },
    status: { type: "string" },
    amount: { type: "number" },
    cycle: { type: "string" },
    nextChargeAt: { type: "string" },
    note: { type: "string" },
  },
  undefined,
)

const LIST_ATTACHMENTS_TOOL = spec(
  "list_attachments",
  "列出用户上传过的附件。只读。",
  { limit: { type: "number" } },
  undefined,
)

const READ_ATTACHMENT_TOOL = spec(
  "read_attachment",
  "读取一个附件的解析文本。只读。",
  {
    id: { type: "string" },
    query: { type: "string" },
    maxChars: { type: "number" },
  },
  undefined,
)

const CALENDAR_LIST_TOOL = spec(
  "calendar_list",
  "列出本地日程。只读。",
  { from: { type: "string" }, to: { type: "string" }, days: { type: "number" } },
  undefined,
)

const CALENDAR_CREATE_TOOL = spec(
  "calendar_create",
  "新建本地日程。",
  {
    title: { type: "string" },
    startsAt: { type: "string" },
    endsAt: { type: "string" },
    durationMinutes: { type: "number" },
    location: { type: "string" },
    notes: { type: "string" },
  },
  ["title", "startsAt"],
)

const CALENDAR_UPDATE_TOOL = spec(
  "calendar_update",
  "修改一个本地日程。",
  {
    id: { type: "string" },
    query: { type: "string" },
    onDate: { type: "string" },
    startsAt: { type: "string" },
    endsAt: { type: "string" },
    durationMinutes: { type: "number" },
    title: { type: "string" },
    location: { type: "string" },
    notes: { type: "string" },
  },
  undefined,
)

const CALENDAR_DELETE_TOOL = spec(
  "calendar_delete",
  "取消一个本地日程。",
  { id: { type: "string" }, query: { type: "string" }, onDate: { type: "string" } },
  undefined,
)

const CALENDAR_FIND_SLOT_TOOL = spec(
  "calendar_find_slot",
  "在指定日期找一段空闲时间。只读。",
  {
    date: { type: "string" },
    durationMinutes: { type: "number" },
    from: { type: "string" },
    to: { type: "string" },
  },
  ["date", "durationMinutes"],
)

const CALENDAR_SHIFT_TOOL = spec(
  "calendar_shift",
  "把一段时间内的日程整体顺延。",
  {
    from: { type: "string" },
    to: { type: "string" },
    shiftMinutes: { type: "number" },
    query: { type: "string" },
  },
  ["from", "to", "shiftMinutes"],
)

const CANCEL_REMINDER_TOOL = spec(
  "cancel_reminder",
  "取消一个提醒。优先用 query 传提醒内容关键词；只有明确知道提醒 ID 时才传 id。多条匹配时会返回候选列表。",
  {
    id: { type: "string", description: "提醒 ID（来自 list_reminders；不确定时改用 query）" },
    query: { type: "string", description: "提醒内容关键词" },
  },
  undefined,
)

const WEATHER_FORECAST_TOOL = spec(
  "weather_forecast",
  "查询指定地点的当前天气与未来天气预报（走已挂载的 Open-Meteo MCP 只读能力）。只读。",
  {
    location: { type: "string", description: "城市或地点名称，如「北京」「上海」" },
    latitude: { type: "number", description: "可选纬度；与 longitude 一起提供时跳过地名解析" },
    longitude: { type: "number", description: "可选经度" },
    days: { type: "number", description: "预报天数 1-16，默认 3" },
    includeHourly: {
      type: "boolean",
      description: "是否返回逐小时数据（判断具体时段是否下雨时设为 true）",
    },
  },
  undefined,
)

const WEATHER_AIR_QUALITY_TOOL = spec(
  "weather_air_quality",
  "查询指定地点的当前空气质量与 AQI（走已挂载的 Open-Meteo MCP 只读能力）。只读。",
  {
    location: { type: "string", description: "城市或地点名称，如「北京」「上海」" },
    latitude: { type: "number", description: "可选纬度；与 longitude 一起提供时跳过地名解析" },
    longitude: { type: "number", description: "可选经度" },
  },
  undefined,
)

const GIT_LIST_ISSUES_TOOL = spec(
  "git_list_issues",
  "读取 Git 平台的 Issue 列表或按关键词检索 Issue（走已挂载的 MCP 只读能力）。只读。",
  {
    owner: { type: "string", description: "仓库 owner / 组织名" },
    repo: { type: "string", description: "仓库名" },
    query: { type: "string", description: "检索关键词；提供时走搜索" },
    state: { type: "string", description: "open / closed / all，可选" },
    limit: { type: "number", description: "最多返回条数，可选" },
  },
  undefined,
)

const GIT_LIST_PULL_REQUESTS_TOOL = spec(
  "git_list_pull_requests",
  "列出仓库 Pull Request，或按编号查看单个 PR 详情（走已挂载的 MCP 只读能力）。只读。",
  {
    owner: { type: "string", description: "仓库 owner / 组织名" },
    repo: { type: "string", description: "仓库名" },
    number: { type: "number", description: "PR 编号；提供时查看单个 PR" },
    state: { type: "string", description: "open / closed / all，可选" },
    limit: { type: "number", description: "最多返回条数，可选" },
  },
  undefined,
)

const GIT_CI_STATUS_TOOL = spec(
  "git_ci_status",
  "查看某个 Pull Request 的 CI 检查与流水线状态（走已挂载的 MCP 只读能力）。只读。",
  {
    owner: { type: "string", description: "仓库 owner / 组织名" },
    repo: { type: "string", description: "仓库名" },
    number: { type: "number", description: "PR 编号" },
  },
  ["owner", "repo", "number"],
)

const WEB_SEARCH_TOOL = spec(
  "web_search",
  "检索公开网页并返回标题、链接与摘要（无 key 浏览器检索，部署环境联网即可）。只读。",
  {
    query: { type: "string", description: "检索关键词或问题" },
    maxResults: { type: "number", description: "最多返回条数 1-10，默认 5" },
  },
  ["query"],
)

/** 描述符表：管家层工具面的唯一事实源。 */
export const BUTLER_TOOL_DESCRIPTORS: Readonly<Record<string, ButlerToolDescriptor>> = {
  session_search: {
    ...SEARCH_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 2_000,
    scopes: ["owner", "session"],
    summary: "检索历史会话",
  },
  start_task: {
    ...START_TASK_TOOL,
    layer: "task",
    sideEffect: "write",
    maxCallsPerTurn: 1,
    timeoutMs: 60_000,
    scopes: ["project", "session"],
    summary: "把编码任务交给任务层",
  },
  continue_task: {
    ...CONTINUE_TASK_TOOL,
    layer: "task",
    sideEffect: "write",
    maxCallsPerTurn: 1,
    timeoutMs: 60_000,
    scopes: ["project", "session"],
    summary: "在最近任务上继续追加要求",
  },
  list_tasks: {
    ...LIST_TASKS_TOOL,
    layer: "task",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["project", "session"],
    summary: "列出任务",
  },
  task_status: {
    ...TASK_STATUS_TOOL,
    layer: "task",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 2_000,
    scopes: ["project", "session"],
    summary: "查询任务状态",
  },
  cancel_task: {
    ...CANCEL_TASK_TOOL,
    layer: "task",
    sideEffect: "write",
    maxCallsPerTurn: 1,
    timeoutMs: 30_000,
    scopes: ["project", "session"],
    summary: "取消任务",
  },
  project_status: {
    ...PROJECT_STATUS_TOOL,
    layer: "task",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 2_000,
    scopes: ["project"],
    summary: "查看项目概况",
  },
  task_log: {
    ...TASK_LOG_TOOL,
    layer: "task",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 4_000,
    scopes: ["project", "session"],
    summary: "查看任务日志",
  },
  read_file: {
    ...READ_FILE_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 4_000,
    scopes: ["project"],
    summary: "读取工作区文件（受护栏）",
  },
  list_dir: {
    ...LIST_DIR_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 4_000,
    scopes: ["project"],
    summary: "列出工作区目录（受护栏）",
  },
  recall_history: {
    ...RECALL_HISTORY_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 2_000,
    scopes: ["owner", "session", "project"],
    summary: "检索历史会话（兼容旧入口，已隐藏；模型使用 session_search）",
  },
  recall_durable_memory: {
    ...RECALL_MEMORY_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 1_500,
    scopes: ["owner"],
    summary: "检索长期记忆",
  },
  recall_document: {
    ...RECALL_DOCUMENT_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 1_500,
    scopes: ["project"],
    summary: "检索项目文档",
  },
  recall_project_knowledge: {
    ...RECALL_PROJECT_KNOWLEDGE_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 1_500,
    scopes: ["project"],
    summary: "检索项目知识",
  },
  get_current_time: {
    ...CURRENT_TIME_TOOL,
    layer: "butler",
    sideEffect: "none",
    idempotent: true,
    outputBudgetChars: 200,
    scopes: ["turn"],
    summary: "获取当前时间",
  },
  summarize_today: {
    ...SUMMARIZE_TODAY_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 2_000,
    scopes: ["project", "session"],
    summary: "汇总今天的任务",
  },
  send_wechat_file: {
    ...SEND_FILE_TOOL,
    layer: "butler",
    sideEffect: "external",
    requiresApproval: true,
    maxCallsPerTurn: 3,
    timeoutMs: 30_000,
    scopes: ["turn", "project"],
    summary: "把文件发回微信",
  },
  skill: {
    ...SKILL_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 4_000,
    scopes: ["project"],
    summary: "加载 Skill 说明",
  },
  capability_manage: {
    ...CAPABILITY_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 1,
    timeoutMs: 30_000,
    scopes: ["project", "owner"],
    summary: "管理能力中心",
  },
  cache_clean: {
    ...CACHE_CLEAN_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 1,
    timeoutMs: 30_000,
    scopes: ["project"],
    summary: "清理缓存",
  },
  create_reminder: {
    ...CREATE_REMINDER_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner", "session"],
    summary: "创建提醒",
  },
  list_reminders: {
    ...LIST_REMINDERS_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 1_500,
    scopes: ["owner"],
    summary: "列出提醒",
  },
  cancel_reminder: {
    ...CANCEL_REMINDER_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "取消提醒",
  },
  remember: {
    ...REMEMBER_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 2,
    timeoutMs: 15_000,
    scopes: ["owner", "session", "project"],
    summary: "写候选记忆（需确认后生效）",
  },
  reject_memory: {
    ...REJECT_MEMORY_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 2,
    timeoutMs: 15_000,
    scopes: ["owner", "session", "project"],
    summary: "丢弃候选记忆",
  },
  confirm_memory: {
    ...CONFIRM_MEMORY_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 2,
    timeoutMs: 15_000,
    scopes: ["owner", "session", "project"],
    summary: "确认候选记忆",
  },
  todo_create: {
    ...TODO_CREATE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 5,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "加入个人待办",
  },
  todo_list: {
    ...TODO_LIST_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "列出个人待办",
  },
  todo_update: {
    ...TODO_UPDATE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "修改待办",
  },
  todo_complete: {
    ...TODO_COMPLETE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "完成待办",
  },
  todo_delete: {
    ...TODO_DELETE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "删除待办",
  },
  ledger_add: {
    ...LEDGER_ADD_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 5,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "记一笔收支",
  },
  ledger_query: {
    ...LEDGER_QUERY_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "查询账本与类别汇总",
  },
  ledger_summary: {
    ...LEDGER_SUMMARY_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "生成月度消费报告",
  },
  budget_set: {
    ...BUDGET_SET_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "设置每月预算",
  },
  budget_status: {
    ...BUDGET_STATUS_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "查看预算执行情况",
  },
  subscription_add: {
    ...SUBSCRIPTION_ADD_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "记录订阅",
  },
  subscription_list: {
    ...SUBSCRIPTION_LIST_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "列出订阅清单",
  },
  subscription_update: {
    ...SUBSCRIPTION_UPDATE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "修改或停用订阅",
  },
  list_attachments: {
    ...LIST_ATTACHMENTS_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "列出附件",
  },
  read_attachment: {
    ...READ_ATTACHMENT_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 8_000,
    scopes: ["owner"],
    summary: "读取附件解析文本",
  },
  calendar_list: {
    ...CALENDAR_LIST_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "列出本地日程",
  },
  calendar_create: {
    ...CALENDAR_CREATE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 4,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "新建日程",
  },
  calendar_update: {
    ...CALENDAR_UPDATE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 4,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "修改日程",
  },
  calendar_delete: {
    ...CALENDAR_DELETE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 4,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "取消日程",
  },
  calendar_find_slot: {
    ...CALENDAR_FIND_SLOT_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 2_000,
    scopes: ["owner"],
    summary: "找空闲时段",
  },
  calendar_shift: {
    ...CALENDAR_SHIFT_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 1,
    timeoutMs: 20_000,
    scopes: ["owner"],
    summary: "整体顺延日程",
  },
  weather_forecast: {
    ...WEATHER_FORECAST_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 6_000,
    scopes: ["turn", "owner", "project"],
    summary: "查询当前天气与预报",
  },
  weather_air_quality: {
    ...WEATHER_AIR_QUALITY_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["turn", "owner", "project"],
    summary: "查询当前空气质量与 AQI",
  },
  git_list_issues: {
    ...GIT_LIST_ISSUES_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 4_000,
    scopes: ["project", "owner"],
    summary: "读取或检索 Git 平台 Issue",
  },
  git_list_pull_requests: {
    ...GIT_LIST_PULL_REQUESTS_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 4_000,
    scopes: ["project", "owner"],
    summary: "列出或查看 Pull Request",
  },
  git_ci_status: {
    ...GIT_CI_STATUS_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 4_000,
    scopes: ["project", "owner"],
    summary: "查看 PR 的 CI 状态",
  },
  web_search: {
    ...WEB_SEARCH_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 6_000,
    scopes: ["turn", "owner", "project"],
    summary: "检索网页信息与摘要",
  },
  ...LOCAL_LIFE_TOOL_DESCRIPTORS,
  ...MAIL_TOOL_DESCRIPTORS,
}

/** 渠道注入的媒体工具：只有工具名，没有描述符，按副作用归类。 */
const EXTERNAL_TOOL_PATTERN = /(?:^|_)(?:generate|synthesize)$|^send_/

const READ_ONLY_TOOL_PATTERN = /(?:^|_)(?:transcribe|understand|list|recall|search)(?:_|$)/

/**
 * 解析工具副作用。
 *
 * 未登记的工具（MCP、渠道扩展）默认 `external`：门禁 hook 按 fail-closed
 * 处理，宁可阻断一次也不要静默放行未知副作用。
 */
export function resolveToolSideEffect(name: string): ButlerSideEffect {
  const descriptor = BUTLER_TOOL_DESCRIPTORS[name]
  if (descriptor !== undefined) return descriptor.sideEffect
  if (READ_ONLY_TOOL_PATTERN.test(name)) return "read"
  if (EXTERNAL_TOOL_PATTERN.test(name)) return "external"
  return "external"
}

/** 未登记工具的默认描述符：仍然受预算与审计约束。 */
export function descriptorOf(name: string): ButlerToolDescriptor {
  const described = BUTLER_TOOL_DESCRIPTORS[name]
  if (described !== undefined) return described
  const sideEffect = resolveToolSideEffect(name)
  return {
    name,
    description: "",
    parameters: { type: "object" },
    layer: "butler",
    sideEffect,
    ...(sideEffect === "external" ? { requiresApproval: true } : {}),
    outputBudgetChars: 4_000,
    scopes: ["turn"],
    summary: "渠道扩展工具",
  }
}

/** 管家层可执行的只读工具名（D4）。 */
export const BUTLER_READ_ONLY_TOOLS = [
  "recall_history",
  "recall_durable_memory",
  "recall_document",
  "recall_project_knowledge",
  "get_current_time",
  "summarize_today",
  "read_file",
  "list_dir",
] as const

/** 永不出现于管家路径的写工作区工具（D5，仅用于测试与文档）。 */
export const BUTLER_FORBIDDEN_TOOLS = ["write_file", "edit_file", "run_command"] as const

export function isForbiddenButlerTool(name: string): boolean {
  return (BUTLER_FORBIDDEN_TOOLS as readonly string[]).includes(name)
}

export interface ButlerToolSpecInput {
  readonly hasTasks: boolean
  readonly memoryRecall: boolean
  readonly workspaceRead: boolean
  readonly documentRecall: boolean
  readonly projectKnowledgeRecall: boolean
  readonly extras?: readonly ButlerToolSpec[]
}

/**
 * 生成本轮 toolSpecs：只读工具只在依赖齐备时出现，避免模型看到必然失败的入口；
 * 写工作区工具即便被渠道误注入也在这里剔除（D5）。
 */
export function buildButlerToolSpecs(input: ButlerToolSpecInput): readonly ButlerToolSpec[] {
  const names = ["session_search"]
  if (input.hasTasks) {
    names.push(
      "start_task",
      "continue_task",
      "list_tasks",
      "task_status",
      "cancel_task",
      "project_status",
      "task_log",
      "summarize_today",
    )
  }
  names.push("get_current_time")
  if (input.memoryRecall) names.push("recall_durable_memory")
  if (input.workspaceRead) names.push("read_file", "list_dir")
  if (input.documentRecall) names.push("recall_document")
  if (input.projectKnowledgeRecall) names.push("recall_project_knowledge")
  const specs: ButlerToolSpec[] = names.map((name) => {
    const descriptor = descriptorOf(name)
    return {
      name: descriptor.name,
      description: descriptor.description,
      parameters: descriptor.parameters,
    }
  })
  specs.push(...(input.extras ?? []))
  return specs.filter((tool) => !isForbiddenButlerTool(tool.name))
}
