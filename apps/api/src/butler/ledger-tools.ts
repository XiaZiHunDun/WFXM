/**
 * 记账 / 预算 / 订阅工具（P20 P1）：纯本地状态，没有外部副作用。
 *
 * 八个工具：`ledger_add` / `ledger_query` / `ledger_summary` / `budget_set` /
 * `budget_status` / `subscription_add` / `subscription_list` / `subscription_update`。
 * 金额一律以「分」整数存储，工具入参用「元」；预算超支只在回执里回告，
 * 不自动推送（到点提醒仍走 create_reminder）。
 */
import type { LLMTool } from "@butler/adapters"
import type {
  LedgerDirection,
  LedgerEntryRecord,
  LedgerPeriod,
  LedgerStore,
  LedgerSubscriptionRecord,
  ReminderRecord,
  ReminderStore,
  SubscriptionCycle,
  SubscriptionStatus,
} from "@butler/persistence"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { parseReminderConfig } from "./reminder-config.js"
import { formatReminderTime, parseShanghaiDateTime } from "./reminder-time.js"

export const LEDGER_TOOL_NAMES = [
  "ledger_add",
  "ledger_query",
  "ledger_summary",
  "budget_set",
  "budget_status",
  "subscription_add",
  "subscription_list",
  "subscription_update",
] as const

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_AMOUNT_CENTS = 100_000_000_00
const MAX_DETAIL_ROWS = 20
const MONTHLY_PERIOD: LedgerPeriod = "monthly"

export const LEDGER_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "ledger_add",
    description:
      "记一笔收支到本地账本。用户说「记一笔」「花了 35 元」「午餐 35」时使用。amount 用元（可带小数），direction 默认 expense；category 用简短中文词（餐饮、交通、购物、娱乐、房租、医疗等），merchant 是商户，note 是补充说明。occurredAt 不定时默认当前时间。",
    parameters: {
      type: "object",
      properties: {
        amount: { type: "number", description: "金额，单位元，正数。" },
        direction: {
          type: "string",
          enum: ["expense", "income"],
          description: "expense（默认，支出）/ income（收入）。",
        },
        category: { type: "string", description: "类别，如「餐饮」「交通」，可选。" },
        merchant: { type: "string", description: "商户或对方，可选。" },
        note: { type: "string", description: "备注，可选。" },
        occurredAt: {
          type: "string",
          description: "发生时间 YYYY-MM-DD HH:mm（Asia/Shanghai），默认现在。",
        },
      },
      required: ["amount"],
    },
  },
  {
    name: "ledger_query",
    description:
      "查询本地账本。问「这个月花了多少」「上周打车花了多少」时用 period 选区间；问「按类别汇总」时传 groupBy=category。需要两段时间对比（如「上周和再上周」）时调用两次再对比。只读，不修改数据。",
    parameters: {
      type: "object",
      properties: {
        period: {
          type: "string",
          enum: ["this_month", "last_month", "this_week", "last_week", "last_7_days", "all"],
          description: "查询区间，默认 this_month。",
        },
        from: { type: "string", description: "自定义起始时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm。" },
        to: { type: "string", description: "自定义结束时间，日期表示当天结束。" },
        category: { type: "string", description: "只看某个类别。" },
        keyword: { type: "string", description: "按商户/备注/类别关键词过滤。" },
        direction: {
          type: "string",
          enum: ["expense", "income", "all"],
          description: "expense（默认）/ income / all。",
        },
        groupBy: {
          type: "string",
          enum: ["none", "category"],
          description: "none（默认，列出明细）/ category（按类别汇总）。",
        },
      },
    },
  },
  {
    name: "ledger_summary",
    description:
      "生成月度消费报告：收入、支出、净额、按周支出分布、类别 Top5，以及与上月的环比。用户问「这个月的消费报告」「按周对比」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        month: { type: "string", description: "月份 YYYY-MM，默认当前月。" },
        compare: { type: "boolean", description: "是否与上月对比，默认 true。" },
      },
    },
  },
  {
    name: "budget_set",
    description:
      "设置每月预算。用户说「设置本月娱乐预算 800 元」时使用；category 留空表示总预算。用户明确说「超支时提醒」时传 alertOnOverspend=true，当月首次突破该预算会创建一次性提醒。预算是按月的通用额度，会一直生效，直到再次修改。写入后返回本月当前已用与剩余。",
    parameters: {
      type: "object",
      properties: {
        amount: { type: "number", description: "预算金额，单位元。" },
        category: { type: "string", description: "类别，留空表示总预算。" },
        alertOnOverspend: {
          type: "boolean",
          description: "是否在当月首次超支时主动提醒，默认 false；用户说「超支时提醒」时传 true。",
        },
      },
      required: ["amount"],
    },
  },
  {
    name: "budget_status",
    description:
      "查看预算执行情况：每个预算的额度、本月已用、剩余或超支金额。用户问「预算还剩多少」「有没有超支」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        month: { type: "string", description: "月份 YYYY-MM，默认当前月。" },
      },
    },
  },
  {
    name: "subscription_add",
    description:
      "把一个订阅服务记入本地清单。用户说「我在用 Netflix，每月 60」时使用。cycle 支持 monthly / quarterly / yearly；nextChargeAt 是下次扣款日。只记录，不执行扣款或取消。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "订阅名称。" },
        amount: { type: "number", description: "每期金额，单位元。" },
        cycle: {
          type: "string",
          enum: ["monthly", "quarterly", "yearly"],
          description: "扣费周期，默认 monthly。",
        },
        nextChargeAt: { type: "string", description: "下次扣款日 YYYY-MM-DD，可选。" },
        note: { type: "string", description: "备注，可选。" },
      },
      required: ["name", "amount"],
    },
  },
  {
    name: "subscription_list",
    description:
      "列出本地订阅清单并折算每月总支出。用户问「我有哪些订阅」「哪些可以取消」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["active", "paused", "cancelled", "all"],
          description: "active（默认）/ paused / cancelled / all。",
        },
      },
    },
  },
  {
    name: "subscription_update",
    description:
      "修改或停用一个订阅：改价、改周期、改下次扣款日，或把状态改成 paused（暂停）/ cancelled（已取消）。id 与 query 二选一；query 命中多条时返回候选，先反问用户。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "订阅 id（已知时优先）。" },
        query: { type: "string", description: "订阅名称关键词。" },
        status: {
          type: "string",
          enum: ["active", "paused", "cancelled"],
          description: "新状态。",
        },
        amount: { type: "number", description: "新金额（元）。" },
        cycle: {
          type: "string",
          enum: ["monthly", "quarterly", "yearly"],
          description: "新周期。",
        },
        nextChargeAt: {
          type: "string",
          description: "新的下次扣款日 YYYY-MM-DD；传空字符串表示清空。",
        },
        note: { type: "string", description: "新备注。" },
      },
    },
  },
]

export interface LedgerToolContext {
  readonly wechatUserId?: string
  readonly conversationId: string
  readonly ledgerStore?: LedgerStore
  readonly reminderStore?: ReminderStore | null
  readonly env?: NodeJS.ProcessEnv
  /** 测试注入固定时钟。 */
  readonly nowMs?: () => number
}

const CYCLE_LABEL: Readonly<Record<SubscriptionCycle, string>> = {
  monthly: "每月",
  quarterly: "每季度",
  yearly: "每年",
}

const STATUS_LABEL: Readonly<Record<SubscriptionStatus, string>> = {
  active: "在用",
  paused: "已暂停",
  cancelled: "已取消",
}

function subjectOf(ctx: LedgerToolContext): string {
  return ctx.wechatUserId?.trim() || "owner"
}

function now(ctx: LedgerToolContext): number {
  return ctx.nowMs?.() ?? Date.now()
}

function requireStore(ctx: LedgerToolContext): LedgerStore | null {
  return ctx.ledgerStore ?? null
}

/** `350 → ¥3.50`、`3500 → ¥35.00`。 */
export function formatYuan(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`
}

/** 元（数字或字符串）→ 分；非法返回 null。 */
export function parseAmountCents(raw: unknown): number | null {
  const text =
    typeof raw === "number"
      ? String(raw)
      : typeof raw === "string"
        ? raw.replace(/[¥￥元,\s]/g, "")
        : ""
  if (text.length === 0) return null
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) return null
  const cents = Math.round(value * 100)
  if (cents <= 0 || cents > MAX_AMOUNT_CENTS) return null
  return cents
}

interface ShanghaiParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly weekday: number
}

function shanghaiParts(ms: number): ShanghaiParts {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  }
}

function shanghaiMs(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute) - SHANGHAI_OFFSET_MS
}

interface Range {
  readonly fromMs: number
  readonly toMs: number
  readonly label: string
}

function monthRange(year: number, month: number): Range {
  return {
    fromMs: shanghaiMs(year, month, 1),
    toMs: shanghaiMs(year, month + 1, 1) - 1,
    label: `${year}-${String(month).padStart(2, "0")}`,
  }
}

function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const index = year * 12 + (month - 1) + delta
  return { year: Math.floor(index / 12), month: (index % 12) + 1 }
}

function parseMonthKey(text: string): { year: number; month: number } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(text.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  if (month < 1 || month > 12) return null
  return { year, month }
}

/** 本周一 00:00 起，周一为一周第一天（与 `weekdays` 提醒口径一致）。 */
function weekRange(nowMs: number, weeksAgo: number): Range {
  const p = shanghaiParts(nowMs)
  const mondayOffset = (p.weekday + 6) % 7
  const mondayMs = shanghaiMs(p.year, p.month, p.day - mondayOffset) - weeksAgo * 7 * DAY_MS
  return {
    fromMs: mondayMs,
    toMs: mondayMs + 7 * DAY_MS - 1,
    label: weeksAgo === 0 ? "本周" : "上周",
  }
}

/** 允许只给日期（`2026-12-20`）：扣款日、区间端点不需要精确到分。 */
function parseDateish(text: string): ReturnType<typeof parseShanghaiDateTime> {
  return /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? parseShanghaiDateTime(`${text} 00:00`)
    : parseShanghaiDateTime(text)
}

type ResolvedRange =
  { readonly ok: true; readonly range: Range } | { readonly ok: false; readonly reason: string }

function resolveRange(args: Readonly<Record<string, unknown>>, nowMs: number): ResolvedRange {
  const fromRaw = typeof args["from"] === "string" ? args["from"].trim() : ""
  const toRaw = typeof args["to"] === "string" ? args["to"].trim() : ""
  if (fromRaw.length > 0 || toRaw.length > 0) {
    if (fromRaw.length === 0 || toRaw.length === 0) {
      return { ok: false, reason: "自定义区间需要同时给出 from 与 to。" }
    }
    const from = parseDateish(fromRaw)
    if (!from.ok) return { ok: false, reason: from.reason }
    const to = parseDateish(toRaw)
    if (!to.ok) return { ok: false, reason: to.reason }
    const toMs = toRaw.length === 10 ? to.fireAtMs + DAY_MS - 1 : to.fireAtMs
    if (toMs < from.fireAtMs) {
      return { ok: false, reason: "结束时间早于起始时间。" }
    }
    return {
      ok: true,
      range: { fromMs: from.fireAtMs, toMs, label: `${fromRaw} ~ ${toRaw}` },
    }
  }

  const period = typeof args["period"] === "string" ? args["period"] : "this_month"
  const p = shanghaiParts(nowMs)
  if (period === "this_month") return { ok: true, range: monthRange(p.year, p.month) }
  if (period === "last_month") {
    const previous = shiftMonth(p.year, p.month, -1)
    return { ok: true, range: monthRange(previous.year, previous.month) }
  }
  if (period === "this_week") return { ok: true, range: weekRange(nowMs, 0) }
  if (period === "last_week") return { ok: true, range: weekRange(nowMs, 1) }
  if (period === "last_7_days") {
    const start = shanghaiMs(p.year, p.month, p.day - 6)
    return { ok: true, range: { fromMs: start, toMs: nowMs, label: "最近 7 天" } }
  }
  if (period === "all") {
    return { ok: true, range: { fromMs: 0, toMs: nowMs, label: "全部" } }
  }
  return {
    ok: false,
    reason: "period 只支持 this_month、last_month、this_week、last_week、last_7_days 或 all。",
  }
}

function directionOf(
  raw: unknown,
  fallback: LedgerDirection | "all",
): LedgerDirection | "all" | null {
  if (raw === undefined || raw === null || raw === "") return fallback
  if (raw === "expense" || raw === "income" || raw === "all") return raw
  return null
}

function categoryLabel(category: string): string {
  return category.length > 0 ? category : "未分类"
}

function entryLine(entry: LedgerEntryRecord): string {
  const parts = [
    formatReminderTime(entry.occurredAtMs).slice(5),
    categoryLabel(entry.category),
    `${entry.direction === "income" ? "+" : "-"}${formatYuan(entry.amountCents)}`,
  ]
  if (entry.merchant.length > 0) parts.push(entry.merchant)
  if (entry.note.length > 0) parts.push(entry.note)
  return parts.join(" ")
}

/** 某个月里按自然周（1-7、8-14…）聚合支出。 */
function weeklyBuckets(
  entries: readonly LedgerEntryRecord[],
  year: number,
  month: number,
): readonly { readonly label: string; readonly totalCents: number }[] {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const buckets = new Map<number, number>()
  for (const entry of entries) {
    if (entry.direction !== "expense") continue
    const day = shanghaiParts(entry.occurredAtMs).day
    const index = Math.floor((day - 1) / 7)
    buckets.set(index, (buckets.get(index) ?? 0) + entry.amountCents)
  }
  return [...buckets.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([index, totalCents]) => ({
      label: `第 ${index + 1} 周（${index * 7 + 1}-${Math.min(index * 7 + 7, lastDay)} 日）`,
      totalCents,
    }))
}

async function budgetLine(
  store: LedgerStore,
  subject: string,
  monthMs: number,
): Promise<string | null> {
  const p = shanghaiParts(monthMs)
  const range = monthRange(p.year, p.month)
  const budgets = await store.listBudgets({ subject, period: MONTHLY_PERIOD })
  if (budgets.length === 0) return null
  const parts: string[] = []
  for (const budget of budgets) {
    const spent = await store.totalInRange({
      subject,
      fromMs: range.fromMs,
      toMs: range.toMs,
      direction: "expense",
      ...(budget.category.length > 0 ? { category: budget.category } : {}),
    })
    const label = budget.category.length > 0 ? budget.category : "总预算"
    const diff = budget.amountCents - spent
    parts.push(
      diff >= 0
        ? `${label}已用 ${formatYuan(spent)}/${formatYuan(budget.amountCents)}（剩余 ${formatYuan(diff)}）`
        : `${label}已用 ${formatYuan(spent)}/${formatYuan(budget.amountCents)}（超支 ${formatYuan(-diff)}）`,
    )
  }
  return parts.join("；")
}

/**
 * 当月预算首次被本次支出突破时创建一次性提醒（纯本地事件触发）。
 * 只对开启 alertOnOverspend 且与支出类别匹配（或总预算）的预算生效。
 */
async function createOverspendAlerts(input: {
  readonly store: LedgerStore
  readonly ctx: LedgerToolContext
  readonly subject: string
  readonly monthMs: number
  readonly expenseCents: number
  readonly category: string
  readonly nowMs: number
}): Promise<{ readonly ids: readonly string[]; readonly lines: readonly string[] }> {
  const p = shanghaiParts(input.monthMs)
  const range = monthRange(p.year, p.month)
  const budgets = await input.store.listBudgets({
    subject: input.subject,
    period: MONTHLY_PERIOD,
  })
  const ids: string[] = []
  const lines: string[] = []
  for (const budget of budgets) {
    if (!budget.alertOnOverspend) continue
    if (budget.category.length > 0 && budget.category !== input.category) continue
    const spentAfter = await input.store.totalInRange({
      subject: input.subject,
      fromMs: range.fromMs,
      toMs: range.toMs,
      direction: "expense",
      ...(budget.category.length > 0 ? { category: budget.category } : {}),
    })
    const spentBefore = spentAfter - input.expenseCents
    if (spentBefore > budget.amountCents || spentAfter <= budget.amountCents) continue
    const label = budget.category.length > 0 ? `「${budget.category}」` : "总"
    const content = `本月${label}预算 ${formatYuan(budget.amountCents)} 已超支：已用 ${formatYuan(spentAfter)}（超支 ${formatYuan(spentAfter - budget.amountCents)}）`
    const reminderStore = input.ctx.reminderStore ?? null
    const wechatUserId = input.ctx.wechatUserId?.trim()
    const config = parseReminderConfig(input.ctx.env ?? process.env)
    if (reminderStore === null || reminderStore === undefined || !wechatUserId || !config.enabled) {
      lines.push(
        `本月${label}预算超支 ${formatYuan(spentAfter - budget.amountCents)}（当前环境未启用提醒，未推送）`,
      )
      continue
    }
    if ((await reminderStore.countActiveBySubject(input.subject)) >= config.maxPerOwner) {
      lines.push(`超支提醒未创建：提醒数量已达上限（${config.maxPerOwner} 条）。`)
      continue
    }
    const record: ReminderRecord = {
      id: crypto.randomUUID(),
      subject: input.subject,
      wechatUserId,
      conversationId: input.ctx.conversationId,
      content,
      fireAtMs: input.nowMs,
      repeat: "once",
      dayOfMonth: null,
      monthOfYear: null,
      advanceDays: 0,
      intervalMinutes: null,
      delayIfBusyMinutes: null,
      status: "active",
      attemptCount: 0,
      lastAttemptAtMs: null,
      lastError: null,
      firedAtMs: null,
      createdAtMs: input.nowMs,
      updatedAtMs: input.nowMs,
    }
    await reminderStore.create(record)
    ids.push(record.id)
    lines.push(`已创建超支提醒：${content}`)
  }
  return { ids, lines }
}

export function makeLedgerAddTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("ledger_add"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "记账功能暂不可用，请联系管理员。" }
        const amountCents = parseAmountCents(args["amount"])
        if (amountCents === null) return { ok: false, reason: "请给出大于 0 的金额（单位元）。" }
        const direction = directionOf(args["direction"], "expense")
        if (direction === null || direction === "all") {
          return { ok: false, reason: "direction 只支持 expense 或 income。" }
        }
        const category = typeof args["category"] === "string" ? args["category"].trim() : ""
        const merchant = typeof args["merchant"] === "string" ? args["merchant"].trim() : ""
        const note = typeof args["note"] === "string" ? args["note"].trim() : ""
        if (category.length > 40 || merchant.length > 80 || note.length > 200) {
          return { ok: false, reason: "类别、商户或备注过长，请精简后再记。" }
        }

        const nowMs = now(ctx)
        let occurredAtMs = nowMs
        const occurredRaw = typeof args["occurredAt"] === "string" ? args["occurredAt"].trim() : ""
        if (occurredRaw.length > 0) {
          const parsed = parseShanghaiDateTime(occurredRaw)
          if (!parsed.ok) return { ok: false, reason: parsed.reason }
          occurredAtMs = parsed.fireAtMs
        }

        const record: LedgerEntryRecord = {
          id: crypto.randomUUID(),
          subject: subjectOf(ctx),
          direction,
          amountCents,
          category,
          merchant,
          note,
          occurredAtMs,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        }
        await store.createEntry(record)

        const head = `已记${direction === "income" ? "收入" : "支出"}：${formatYuan(amountCents)} ${categoryLabel(category)}${merchant.length > 0 ? `（${merchant}）` : ""} ${formatReminderTime(occurredAtMs)}`
        const lines = [head]
        const occurred = shanghaiParts(occurredAtMs)
        const current = shanghaiParts(nowMs)
        const currentMonth = occurred.year === current.year && occurred.month === current.month
        let alertIds: readonly string[] = []
        if (currentMonth) {
          const budget = await budgetLine(store, record.subject, occurredAtMs)
          if (budget !== null) lines.push(`本月预算：${budget}`)
          if (direction === "expense") {
            const alerts = await createOverspendAlerts({
              store,
              ctx,
              subject: record.subject,
              monthMs: occurredAtMs,
              expenseCents: amountCents,
              category,
              nowMs,
            })
            alertIds = alerts.ids
            lines.push(...alerts.lines)
          }
        } else if (direction === "expense") {
          lines.push(
            `补记 ${occurred.year}-${String(occurred.month).padStart(2, "0")}，不计入本月预算。`,
          )
        }
        return {
          ok: true,
          output: lines.join("\n"),
          meta: {
            entryId: record.id,
            direction,
            amountCents,
            ...(alertIds.length > 0 ? { overspendAlertIds: alertIds } : {}),
          },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeLedgerQueryTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("ledger_query"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "记账功能暂不可用，请联系管理员。" }
        const range = resolveRange(args, now(ctx))
        if (!range.ok) return { ok: false, reason: range.reason }
        const direction = directionOf(args["direction"], "expense")
        if (direction === null) {
          return { ok: false, reason: "direction 只支持 expense、income 或 all。" }
        }
        const subject = subjectOf(ctx)
        const category = typeof args["category"] === "string" ? args["category"].trim() : ""
        const keyword = typeof args["keyword"] === "string" ? args["keyword"].trim() : ""
        const groupBy = args["groupBy"] === "category" ? "category" : "none"

        if (groupBy === "category") {
          const rows = await store.summarizeByCategory({
            subject,
            fromMs: range.range.fromMs,
            toMs: range.range.toMs,
            ...(direction === "all" ? {} : { direction }),
            ...(category.length > 0 ? { category } : {}),
            ...(keyword.length > 0 ? { keyword } : {}),
          })
          if (rows.length === 0) {
            return {
              ok: true,
              output: `${range.range.label} 没有${direction === "income" ? "收入" : "支出"}记录。`,
            }
          }
          const total = rows.reduce((sum, row) => sum + row.totalCents, 0)
          const lines = rows.map(
            (row, index) =>
              `${index + 1}. ${categoryLabel(row.category)} ${formatYuan(row.totalCents)}（${row.count} 笔）`,
          )
          return {
            ok: true,
            output: `${range.range.label} 合计 ${formatYuan(total)}：\n${lines.join("\n")}`,
            meta: { totalCents: total, categories: rows.length },
          }
        }

        const filters = {
          subject,
          fromMs: range.range.fromMs,
          toMs: range.range.toMs,
          ...(direction === "all" ? {} : { direction }),
          ...(category.length > 0 ? { category } : {}),
          ...(keyword.length > 0 ? { keyword } : {}),
        }
        const totals = await store.summarizeEntries(filters)
        if (totals.count === 0) {
          return { ok: true, output: `${range.range.label} 没有匹配的记录。` }
        }
        const entries = await store.listEntries({ ...filters, limit: MAX_DETAIL_ROWS })
        const total = totals.incomeCents - totals.expenseCents
        const lines = entries.map((entry, index) => `${index + 1}. ${entryLine(entry)}`)
        const more =
          totals.count > entries.length
            ? `\n（仅显示最近 ${entries.length} 条，共 ${totals.count} 笔，可用 category / keyword 缩小范围）`
            : ""
        return {
          ok: true,
          output: `${range.range.label} 共 ${totals.count} 笔，净额 ${formatYuan(Math.abs(total))}${total < 0 ? "（支出）" : ""}：\n${lines.join("\n")}${more}`,
          meta: { count: totals.count, netCents: total },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeLedgerSummaryTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("ledger_summary"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "记账功能暂不可用，请联系管理员。" }
        const nowMs = now(ctx)
        const monthRaw = typeof args["month"] === "string" ? args["month"].trim() : ""
        const current = shanghaiParts(nowMs)
        const target =
          monthRaw.length > 0
            ? parseMonthKey(monthRaw)
            : { year: current.year, month: current.month }
        if (target === null) return { ok: false, reason: "month 需要是 YYYY-MM 格式。" }

        const subject = subjectOf(ctx)
        const range = monthRange(target.year, target.month)
        const totals = await store.summarizeEntries({
          subject,
          fromMs: range.fromMs,
          toMs: range.toMs,
        })
        if (totals.count === 0) {
          return { ok: true, output: `${range.label} 还没有记账记录。` }
        }
        const expense = totals.expenseCents
        const income = totals.incomeCents
        const entries = await store.listEntries({
          subject,
          fromMs: range.fromMs,
          toMs: range.toMs,
          limit: 10_000,
        })

        const lines = [
          `${range.label} 支出 ${formatYuan(expense)}，收入 ${formatYuan(income)}，净额 ${formatYuan(Math.abs(expense - income))}${expense > income ? "（净支出）" : ""}`,
        ]
        const weekly = weeklyBuckets(entries, target.year, target.month)
        if (weekly.length > 0) {
          lines.push(
            `按周支出：${weekly.map((bucket) => `${bucket.label} ${formatYuan(bucket.totalCents)}`).join("；")}`,
          )
        }
        const categories = await store.summarizeByCategory({
          subject,
          fromMs: range.fromMs,
          toMs: range.toMs,
          direction: "expense",
        })
        const top = categories.slice(0, 5)
        if (top.length > 0) {
          lines.push(
            `支出 Top${top.length}：${top.map((row) => `${categoryLabel(row.category)} ${formatYuan(row.totalCents)}`).join("；")}`,
          )
        }
        if (args["compare"] !== false) {
          const previous = shiftMonth(target.year, target.month, -1)
          const previousRange = monthRange(previous.year, previous.month)
          const previousExpense = await store.totalInRange({
            subject,
            fromMs: previousRange.fromMs,
            toMs: previousRange.toMs,
            direction: "expense",
          })
          const diff = expense - previousExpense
          lines.push(
            previousExpense === 0
              ? `${previousRange.label} 没有支出记录，暂不可比`
              : `环比上月（${formatYuan(previousExpense)}）：${diff >= 0 ? "增加" : "减少"} ${formatYuan(Math.abs(diff))}`,
          )
        }
        return {
          ok: true,
          output: lines.join("\n"),
          meta: { expenseCents: expense, incomeCents: income },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeBudgetSetTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("budget_set"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "预算功能暂不可用，请联系管理员。" }
        const amountCents = parseAmountCents(args["amount"])
        if (amountCents === null)
          return { ok: false, reason: "请给出大于 0 的预算金额（单位元）。" }
        const category = typeof args["category"] === "string" ? args["category"].trim() : ""
        const alertOnOverspend = args["alertOnOverspend"] === true
        const subject = subjectOf(ctx)
        const nowMs = now(ctx)
        await store.upsertBudget({
          subject,
          period: MONTHLY_PERIOD,
          category,
          amountCents,
          alertOnOverspend,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        })
        const status = await budgetLine(store, subject, nowMs)
        const label = category.length > 0 ? `「${category}」` : "总"
        const alertNote = alertOnOverspend ? "（超支时提醒已开启）" : ""
        return {
          ok: true,
          output: `已设置每月${label}预算 ${formatYuan(amountCents)}${alertNote}${status === null ? "" : `\n本月：${status}`}`,
          meta: { category, amountCents, alertOnOverspend },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeBudgetStatusTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("budget_status"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "预算功能暂不可用，请联系管理员。" }
        const nowMs = now(ctx)
        const monthRaw = typeof args["month"] === "string" ? args["month"].trim() : ""
        const current = shanghaiParts(nowMs)
        const target =
          monthRaw.length > 0
            ? parseMonthKey(monthRaw)
            : { year: current.year, month: current.month }
        if (target === null) return { ok: false, reason: "month 需要是 YYYY-MM 格式。" }
        const subject = subjectOf(ctx)
        const budgets = await store.listBudgets({ subject, period: MONTHLY_PERIOD })
        if (budgets.length === 0) {
          return { ok: true, output: "还没有设置预算。可以说「设置本月餐饮预算 800 元」。" }
        }
        const range = monthRange(target.year, target.month)
        const lines: string[] = [`${range.label} 预算执行：`]
        for (const budget of budgets) {
          const spent = await store.totalInRange({
            subject,
            fromMs: range.fromMs,
            toMs: range.toMs,
            direction: "expense",
            ...(budget.category.length > 0 ? { category: budget.category } : {}),
          })
          const label = budget.category.length > 0 ? budget.category : "总预算"
          const diff = budget.amountCents - spent
          lines.push(
            diff >= 0
              ? `- ${label}：已用 ${formatYuan(spent)}，额度 ${formatYuan(budget.amountCents)}，剩余 ${formatYuan(diff)}`
              : `- ${label}：已用 ${formatYuan(spent)}，额度 ${formatYuan(budget.amountCents)}，超支 ${formatYuan(-diff)}`,
          )
        }
        return { ok: true, output: lines.join("\n"), meta: { budgets: budgets.length } }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

function cycleOf(raw: unknown): SubscriptionCycle | null {
  if (raw === undefined || raw === null || raw === "") return "monthly"
  if (raw === "monthly" || raw === "quarterly" || raw === "yearly") return raw
  return null
}

function statusOf(raw: unknown): SubscriptionStatus | null {
  if (raw === undefined || raw === null || raw === "") return "active"
  if (raw === "active" || raw === "paused" || raw === "cancelled") return raw
  return null
}

/** 折算成每月支出（分），用于「每月总支出」估算。 */
function monthlyEquivalentCents(record: LedgerSubscriptionRecord): number {
  if (record.cycle === "monthly") return record.amountCents
  if (record.cycle === "quarterly") return Math.round(record.amountCents / 3)
  return Math.round(record.amountCents / 12)
}

function subscriptionLine(record: LedgerSubscriptionRecord): string {
  const next =
    record.nextChargeAtMs === null
      ? ""
      : `，下次 ${formatReminderTime(record.nextChargeAtMs).slice(0, 10)}`
  const status = record.status === "active" ? "" : `（${STATUS_LABEL[record.status]}）`
  return `${record.name}：${formatYuan(record.amountCents)} ${CYCLE_LABEL[record.cycle]}${next}${status}`
}

type SubscriptionTarget =
  | { readonly kind: "found"; readonly record: LedgerSubscriptionRecord }
  | { readonly kind: "candidates"; readonly rows: readonly LedgerSubscriptionRecord[] }
  | { readonly kind: "missing"; readonly reason: string }

async function resolveSubscription(
  store: LedgerStore,
  subject: string,
  args: Readonly<Record<string, unknown>>,
): Promise<SubscriptionTarget> {
  const id = typeof args["id"] === "string" ? args["id"].trim() : ""
  if (id.length > 0) {
    const record = await store.getSubscription(id)
    if (!record || record.subject !== subject) {
      return { kind: "missing", reason: "未找到这条订阅，可能已被删除。" }
    }
    return { kind: "found", record }
  }
  const query = typeof args["query"] === "string" ? args["query"].trim() : ""
  if (query.length === 0) return { kind: "missing", reason: "请给出要修改的订阅 id 或名称关键词。" }
  const rows = await store.listSubscriptions({ subject })
  const needle = query.toLowerCase()
  const matches = rows.filter((row) => row.name.toLowerCase().includes(needle))
  if (matches.length === 0) return { kind: "missing", reason: "未找到匹配的订阅。" }
  if (matches.length === 1) {
    const only = matches[0]
    if (!only) return { kind: "missing", reason: "未找到匹配的订阅。" }
    return { kind: "found", record: only }
  }
  return { kind: "candidates", rows: matches.slice(0, 10) }
}

export function makeSubscriptionAddTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("subscription_add"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "订阅功能暂不可用，请联系管理员。" }
        const name = typeof args["name"] === "string" ? args["name"].trim() : ""
        if (name.length === 0) return { ok: false, reason: "请给出订阅名称。" }
        if (name.length > 60) return { ok: false, reason: "订阅名称过长，请控制在 60 字以内。" }
        const amountCents = parseAmountCents(args["amount"])
        if (amountCents === null)
          return { ok: false, reason: "请给出大于 0 的每期金额（单位元）。" }
        const cycle = cycleOf(args["cycle"])
        if (cycle === null) {
          return { ok: false, reason: "cycle 只支持 monthly、quarterly 或 yearly。" }
        }
        let nextChargeAtMs: number | null = null
        const nextRaw = typeof args["nextChargeAt"] === "string" ? args["nextChargeAt"].trim() : ""
        if (nextRaw.length > 0) {
          const parsed = parseDateish(nextRaw)
          if (!parsed.ok) return { ok: false, reason: parsed.reason }
          nextChargeAtMs = parsed.fireAtMs
        }
        const nowMs = now(ctx)
        const record: LedgerSubscriptionRecord = {
          id: crypto.randomUUID(),
          subject: subjectOf(ctx),
          name,
          amountCents,
          cycle,
          nextChargeAtMs,
          status: "active",
          note: typeof args["note"] === "string" ? args["note"].trim() : "",
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        }
        await store.createSubscription(record)
        return {
          ok: true,
          output: `已记录订阅：${subscriptionLine(record)}`,
          meta: { subscriptionId: record.id, cycle },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeSubscriptionListTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("subscription_list"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "订阅功能暂不可用，请联系管理员。" }
        const rawStatus = args["status"]
        let status: SubscriptionStatus | undefined = "active"
        if (rawStatus === "all") {
          status = undefined
        } else if (rawStatus !== undefined && rawStatus !== null && rawStatus !== "") {
          const parsed = statusOf(rawStatus)
          if (parsed === null) {
            return { ok: false, reason: "status 只支持 active、paused、cancelled 或 all。" }
          }
          status = parsed
        }
        const rows = await store.listSubscriptions({
          subject: subjectOf(ctx),
          ...(status === undefined ? {} : { status }),
        })
        if (rows.length === 0) return { ok: true, output: "还没有记录订阅。" }
        const active = rows.filter((row) => row.status === "active")
        const monthly = active.reduce((sum, row) => sum + monthlyEquivalentCents(row), 0)
        const lines = rows.map((row, index) => `${index + 1}. ${subscriptionLine(row)}`)
        return {
          ok: true,
          output: `订阅 ${rows.length} 条（在用 ${active.length} 条，折算每月 ${formatYuan(monthly)}）：\n${lines.join("\n")}`,
          meta: { count: rows.length, monthlyCents: monthly },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeSubscriptionUpdateTool(ctx: LedgerToolContext): ToolDefinition {
  return {
    name: makeToolName("subscription_update"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "订阅功能暂不可用，请联系管理员。" }
        const subject = subjectOf(ctx)
        const target = await resolveSubscription(store, subject, args)
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          const lines = target.rows.map(
            (row, index) => `${index + 1}. ${subscriptionLine(row)}（id=${row.id}）`,
          )
          return {
            ok: true,
            output: `找到多条匹配的订阅，请先确认要改哪一条：\n${lines.join("\n")}`,
            meta: { subscriptionIds: target.rows.map((row) => row.id) },
          }
        }

        const statusRaw = args["status"]
        const status =
          statusRaw === undefined || statusRaw === null || statusRaw === ""
            ? undefined
            : statusOf(statusRaw)
        if (status === null) {
          return { ok: false, reason: "status 只支持 active、paused 或 cancelled。" }
        }
        const cycleRaw = args["cycle"]
        const cycle =
          cycleRaw === undefined || cycleRaw === null || cycleRaw === ""
            ? undefined
            : cycleOf(cycleRaw)
        if (cycle === null) {
          return { ok: false, reason: "cycle 只支持 monthly、quarterly 或 yearly。" }
        }
        const amountRaw = args["amount"]
        const amountCents = amountRaw === undefined ? undefined : parseAmountCents(amountRaw)
        if (amountCents === null)
          return { ok: false, reason: "金额需要是大于 0 的数字（单位元）。" }
        const nextRaw =
          typeof args["nextChargeAt"] === "string" ? args["nextChargeAt"].trim() : undefined
        let nextChargeAtMs: number | null | undefined
        if (nextRaw !== undefined) {
          if (nextRaw.length === 0) {
            nextChargeAtMs = null
          } else {
            const parsed = parseDateish(nextRaw)
            if (!parsed.ok) return { ok: false, reason: parsed.reason }
            nextChargeAtMs = parsed.fireAtMs
          }
        }
        const note = typeof args["note"] === "string" ? args["note"].trim() : undefined
        const updated = await store.updateSubscription({
          id: target.record.id,
          subject,
          patch: {
            ...(status === undefined ? {} : { status }),
            ...(cycle === undefined ? {} : { cycle }),
            ...(amountCents === undefined ? {} : { amountCents }),
            ...(nextChargeAtMs === undefined ? {} : { nextChargeAtMs }),
            ...(note === undefined ? {} : { note }),
          },
        })
        if (updated === null) return { ok: false, reason: "修改失败，请稍后重试。" }
        return {
          ok: true,
          output: `已更新订阅：${subscriptionLine(updated)}`,
          meta: { subscriptionId: updated.id, status: updated.status },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeLedgerTools(ctx: LedgerToolContext): readonly ToolDefinition[] {
  return [
    makeLedgerAddTool(ctx),
    makeLedgerQueryTool(ctx),
    makeLedgerSummaryTool(ctx),
    makeBudgetSetTool(ctx),
    makeBudgetStatusTool(ctx),
    makeSubscriptionAddTool(ctx),
    makeSubscriptionListTool(ctx),
    makeSubscriptionUpdateTool(ctx),
  ]
}
