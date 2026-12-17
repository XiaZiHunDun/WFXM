/**
 * Phase 20：本地生活工具（生日 / 库存 / 健康档案）描述符。
 *
 * 独立于 `tool-descriptor.ts` 以控制单文件体积；由 `BUTLER_TOOL_DESCRIPTORS`
 * 展开合并，仍是管家工具面的唯一事实源。
 */
import type { ButlerToolDescriptor } from "./tool-descriptor.js"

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

const BIRTHDAY_ADD_TOOL = spec(
  "birthday_add",
  "把一位亲友的生日记入本地生日档案，并按提前天数自动创建年度提醒。",
  {
    name: { type: "string", description: "亲友姓名或称呼" },
    birthday: { type: "string", description: "生日日期 YYYY-MM-DD 或 MM-DD" },
    advanceDays: { type: "number", description: "提前多少天提醒，0-30，默认 3" },
    time: { type: "string", description: "提醒时间 HH:mm（Asia/Shanghai），默认 09:00" },
    notes: { type: "string", description: "备注，可选" },
  },
  ["name", "birthday"],
)

const BIRTHDAY_LIST_TOOL = spec(
  "birthday_list",
  "列出本地生日档案，按距离下一次生日排序。只读。",
  { withinDays: { type: "number", description: "只看未来 N 天内过生日的人，可选" } },
  undefined,
)

const BIRTHDAY_DELETE_TOOL = spec(
  "birthday_delete",
  "删除一条生日档案并取消关联的年度提醒。",
  { id: { type: "string" }, query: { type: "string" } },
  undefined,
)

const INVENTORY_ADD_TOOL = spec(
  "inventory_add",
  "把一件物品加入本地库存/冰箱记录，可带过期时间。",
  {
    name: { type: "string", description: "物品名称" },
    quantity: { type: "number", description: "数量（正整数），默认 1" },
    unit: { type: "string", description: "单位，默认「份」" },
    category: { type: "string", description: "类别，可选" },
    expiresAt: { type: "string", description: "过期时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm" },
    note: { type: "string", description: "备注，可选" },
  },
  ["name"],
)

const INVENTORY_LIST_TOOL = spec(
  "inventory_list",
  "列出本地库存/冰箱物品，按过期时间排序并标出过期状态。只读。",
  {
    keyword: { type: "string", description: "按名称/类别/备注关键词筛选" },
    withinDays: { type: "number", description: "只看 N 天内到期（含已过期）的物品" },
  },
  undefined,
)

const INVENTORY_UPDATE_TOOL = spec(
  "inventory_update",
  "修改或消耗一条库存物品。",
  {
    id: { type: "string" },
    query: { type: "string" },
    name: { type: "string" },
    quantity: { type: "number" },
    unit: { type: "string" },
    category: { type: "string" },
    expiresAt: { type: "string", description: "传空字符串表示清除过期时间" },
    note: { type: "string" },
  },
  undefined,
)

const INVENTORY_DELETE_TOOL = spec(
  "inventory_delete",
  "删除一条库存记录。",
  { id: { type: "string" }, query: { type: "string" } },
  undefined,
)

const HEALTH_LOG_TOOL = spec(
  "health_log",
  "手工记录一条本地健康数据（饮水/体重/血压/睡眠/运动等）；不接入外部运动设备。",
  {
    kind: {
      type: "string",
      enum: ["water", "weight", "blood_pressure", "sleep", "exercise", "other"],
    },
    value: {
      type: ["number", "string"],
      description: '主数值；血压为收缩压，也可直接传 "120/80"',
    },
    value2: { type: "number", description: "血压舒张压" },
    unit: {
      type: "string",
      description: "单位，默认 water 杯 / weight kg / sleep 小时 / exercise 分钟",
    },
    occurredAt: { type: "string", description: "发生时间 YYYY-MM-DD HH:mm（Asia/Shanghai）" },
    note: { type: "string", description: "备注，可选" },
  },
  ["kind", "value"],
)

const HEALTH_SUMMARY_TOOL = spec(
  "health_summary",
  "汇总本地手工健康记录（仅本地录入数据，不接入外部运动设备）；支持按周/月与类型筛选。只读。",
  {
    period: {
      type: "string",
      enum: ["this_week", "last_week", "this_month", "last_month", "last_7_days", "all"],
    },
    from: { type: "string", description: "自定义起始时间" },
    to: { type: "string", description: "自定义结束时间" },
    kind: {
      type: "string",
      enum: ["water", "weight", "blood_pressure", "sleep", "exercise", "other"],
    },
  },
  undefined,
)

export const LOCAL_LIFE_TOOL_DESCRIPTORS: Readonly<Record<string, ButlerToolDescriptor>> = {
  birthday_add: {
    ...BIRTHDAY_ADD_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "记住生日并创建年度提醒",
  },
  birthday_list: {
    ...BIRTHDAY_LIST_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 2_000,
    scopes: ["owner"],
    summary: "列出近期生日",
  },
  birthday_delete: {
    ...BIRTHDAY_DELETE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 3,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "删除生日档案并取消提醒",
  },
  inventory_add: {
    ...INVENTORY_ADD_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 5,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "加入本地库存/冰箱记录",
  },
  inventory_list: {
    ...INVENTORY_LIST_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "列出库存与过期状态",
  },
  inventory_update: {
    ...INVENTORY_UPDATE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 5,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "修改或消耗库存物品",
  },
  inventory_delete: {
    ...INVENTORY_DELETE_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 5,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "删除库存记录",
  },
  health_log: {
    ...HEALTH_LOG_TOOL,
    layer: "butler",
    sideEffect: "write",
    maxCallsPerTurn: 5,
    timeoutMs: 15_000,
    scopes: ["owner"],
    summary: "手工记录本地健康数据",
  },
  health_summary: {
    ...HEALTH_SUMMARY_TOOL,
    layer: "butler",
    sideEffect: "read",
    idempotent: true,
    outputBudgetChars: 3_000,
    scopes: ["owner"],
    summary: "汇总本地手工健康记录",
  },
}
