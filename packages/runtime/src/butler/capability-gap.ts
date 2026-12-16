/**
 * Phase 20 P0：能力缺口标准信封。
 *
 * 「未接入」是合法结果：模型必须明确说未接入，不能假装完成，也不能用
 * `read_file` / `bash` 绕过。这里集中三件事：
 *   1. 未接入能力目录（提示词 S1 用一句话列出）；
 *   2. 统一信封文案（模型复述给用户，或作为未知工具的兜底输出）；
 *   3. 未知工具名 → 缺口信封（模型编造 `get_weather` 这类工具时不再只是
 *      「未知工具」，而是拿到可复述的未接入说明）。
 *
 * 插件实现后：从 `PLANNED_CAPABILITIES` 移除该项，并同步摘掉语料里的 gaps。
 */

export interface PlannedCapability {
  readonly id: string
  /** 面向用户的能力名。 */
  readonly label: string
  /** 一句话说明这个能力做什么、现在为什么做不了。 */
  readonly summary: string
  /** 启用建议。 */
  readonly hint: string
  /** 模型容易编造的工具名（归一化后参与匹配）。 */
  readonly aliases: readonly string[]
}

export const PLANNED_CAPABILITIES: readonly PlannedCapability[] = [
  {
    id: "weather",
    label: "天气与空气质量",
    summary: "实时天气、未来预报和空气质量需要外部数据源",
    hint: "接入天气能力后即可查询，现在可以先帮你设与天气无关的提醒",
    aliases: ["weather", "weather_forecast", "aqi", "air_quality", "forecast"],
  },
  {
    id: "maps_route",
    label: "地图与通勤路线",
    summary: "路线规划、通勤耗时和出门时间推算需要地图服务",
    hint: "接入地图能力后即可规划路线",
    aliases: ["maps_route", "route", "route_plan", "directions", "commute"],
  },
  {
    id: "transit",
    label: "公共交通实时状态",
    summary: "地铁/公交实时运行状态需要交通数据源",
    hint: "接入交通能力后即可查询实时状态",
    aliases: ["transit", "metro_status", "bus_status"],
  },
  {
    id: "places",
    label: "周边地点检索",
    summary: "附近药店、餐厅、影院等 POI 需要位置与地图数据",
    hint: "接入地点检索能力后即可按位置筛选",
    aliases: ["places", "nearby", "poi", "places_search"],
  },
  {
    id: "web_search",
    label: "网页检索",
    summary: "实时网页检索与摘要需要搜索服务",
    hint: "接入网页检索能力后即可查最新信息",
    aliases: ["web_search", "search_web", "browse", "web_lookup"],
  },
  {
    id: "email",
    label: "邮件读写",
    summary: "收发和检索邮件需要接入邮箱账号",
    hint: "接入邮箱后我可以读未读、起草草稿，发送前仍需你确认",
    aliases: [
      "email",
      "email_read",
      "email_search",
      "email_draft",
      "email_send",
      "read_email",
      "search_email",
      "send_email",
      "mail",
    ],
  },
  {
    id: "ledger",
    label: "记账与消费汇总",
    summary: "记账、分类汇总和预算需要账本数据",
    hint: "接入记账能力后即可记录并汇总",
    aliases: ["ledger", "budget", "subscription", "expense", "accounting", "bookkeeping"],
  },
  {
    id: "health_log",
    label: "健康档案",
    summary: "体重、血压、饮水、睡眠等需要健康记录存储",
    hint: "接入健康记录能力后即可写入并汇总",
    aliases: ["health_log", "health_summary", "health", "sleep_summary", "workout_log"],
  },
  {
    id: "conditional_trigger",
    label: "条件触发",
    summary: "「如果我在开会就顺延」「下雨就改室内」这类条件触发还不支持",
    hint: "接入条件触发能力后才能按条件自动顺延",
    aliases: ["conditional_trigger", "conditional_reminder", "auto_reschedule"],
  },
  {
    id: "reminder_repeat",
    label: "复杂重复提醒",
    summary: "仅工作日、每月固定日这类重复规则还不支持（现在支持一次/每天/每周）",
    hint: "接入重复规则能力后即可按工作日或每月固定日提醒",
    aliases: ["reminder_weekdays", "reminder_monthly", "weekday_reminder", "monthly_reminder"],
  },
  {
    id: "git_host",
    label: "Git 平台读取",
    summary: "Issue / PR / CI 状态需要 Git 平台访问",
    hint: "接入 Git 平台能力后即可读取 Issue 与流水线",
    aliases: ["git_host", "github", "gitlab", "list_issues", "list_pull_requests", "ci_status"],
  },
  {
    id: "im_send",
    label: "向他人发消息",
    summary: "给同事或同行人发消息属于外部不可逆动作",
    hint: "接入外部消息能力后，也只做草稿 + 你确认后发送",
    aliases: ["im_send", "send_message", "send_im"],
  },
  {
    id: "booking",
    label: "预约与预订",
    summary: "约牙医、订酒店、订票需要外部预约系统",
    hint: "接入预订能力后，只会先给方案和价格，确认后才下单",
    aliases: ["booking", "book_hotel", "book_flight", "reserve"],
  },
  {
    id: "payments",
    label: "支付与转账",
    summary: "付款、转账属于资金动作，当前不做任何自动执行",
    hint: "接入支付能力后也只做参数回显与显式确认",
    aliases: ["payments", "payment", "transfer", "pay"],
  },
  {
    id: "smart_home",
    label: "智能家居控制",
    summary: "空调、灯光等设备控制需要接入家居网关",
    hint: "接入家居能力后，执行前会先确认",
    aliases: ["smart_home", "device_control", "home_device"],
  },
  {
    id: "inventory",
    label: "库存与过期提醒",
    summary: "冰箱库存与过期提醒需要库存数据",
    hint: "接入库存能力后即可按过期时间提醒",
    aliases: ["inventory", "fridge", "pantry"],
  },
  {
    id: "local_search",
    label: "影讯与餐厅推荐",
    summary: "电影排片、评分和餐厅推荐需要本地生活数据",
    hint: "接入本地生活能力后即可推荐",
    aliases: ["movie_search", "restaurant_search", "movie", "restaurant"],
  },
  {
    id: "birthday_store",
    label: "生日档案",
    summary: "生日档案与年度提醒需要独立的档案存储",
    hint: "接入生日档案后即可每年提前提醒",
    aliases: ["birthday_store", "birthday"],
  },
  {
    id: "travel_plan",
    label: "行程规划与比价",
    summary: "多日行程、高铁航班比价需要外部行程数据",
    hint: "接入行程能力后即可规划与比价",
    aliases: ["travel_plan", "travel_compare", "trip_plan", "flight_compare"],
  },
]

const VERB_PREFIXES = new Set([
  "get",
  "query",
  "check",
  "read",
  "fetch",
  "search",
  "list",
  "create",
  "send",
  "run",
  "call",
  "do",
])

const FILLER_SUFFIXES = new Set(["tool", "api", "query", "service", "v1", "v2"])

function normalize(name: string): readonly string[] {
  const tokens = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .split("_")
    .filter((token) => token.length > 0)
  // 去掉动词前缀与填充后缀，`get_weather_forecast` 也会归一到 `weather_forecast`。
  const stripped = [...tokens]
  while (stripped.length > 1 && VERB_PREFIXES.has(stripped[0] ?? "")) stripped.shift()
  while (stripped.length > 1 && FILLER_SUFFIXES.has(stripped[stripped.length - 1] ?? "")) {
    stripped.pop()
  }
  return [tokens.join("_"), stripped.join("_")]
}

const CAPABILITY_BY_KEY: ReadonlyMap<string, PlannedCapability> = new Map(
  PLANNED_CAPABILITIES.flatMap((capability) =>
    [capability.id, ...capability.aliases].flatMap((alias) =>
      normalize(alias).map((key) => [key, capability] as const),
    ),
  ),
)

/** 按 id 或工具别名找未接入能力；找不到返回 null。 */
export function findPlannedCapability(idOrToolName: string): PlannedCapability | null {
  return CAPABILITY_BY_KEY.get(idOrToolName.trim().toLowerCase()) ?? null
}

/**
 * 标准信封。未知 id 也给出统一格式，避免各处自造文案。
 */
export function formatCapabilityGap(idOrToolName: string): string {
  const capability = findPlannedCapability(idOrToolName)
  if (capability === null) {
    return `[未接入] ${idOrToolName}：这个能力还没有接入，我不会假装完成，也不建议用其它工具绕过。`
  }
  return `[未接入] ${capability.label}：${capability.summary}。启用方式：${capability.hint}。`
}

/** 未知工具名 → 缺口信封；不是已知缺口时返回 null（保持原有「未知工具」路径）。 */
export function formatCapabilityGapForTool(toolName: string): string | null {
  const [raw, stripped] = normalize(toolName)
  const capability =
    CAPABILITY_BY_KEY.get(raw ?? "") ??
    CAPABILITY_BY_KEY.get(stripped ?? "") ??
    findPlannedCapability(toolName)
  return capability === null ? null : formatCapabilityGap(capability.id)
}

/** 未接入能力一句话清单（提示词 S1 用，控制预算）。 */
export function describePlannedCapabilities(): string {
  const labels = PLANNED_CAPABILITIES.map((capability) => capability.label).join("、")
  return `尚未接入的能力：${labels}。用户需要这些能力时，直接说明「还没接入」并给出启用建议，不要编造结果，也不要用 read_file / bash 绕过。`
}
