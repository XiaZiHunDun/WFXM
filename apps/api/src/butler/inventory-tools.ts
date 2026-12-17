/**
 * 本地库存 / 冰箱过期记录（P20）：纯本地状态，没有外部副作用。
 *
 * `inventory_add` 记入物品与过期时间；`inventory_list` 按过期时间列出并可筛选
 * 快过期物品；`inventory_update` 修改数量/过期时间等；`inventory_delete` 删除。
 */
import type { LLMTool } from "@butler/adapters"
import type { InventoryItemPatch, InventoryItemRecord, InventoryStore } from "@butler/persistence"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { formatReminderTime, parseShanghaiDateTime } from "./reminder-time.js"

export const INVENTORY_TOOL_NAMES = [
  "inventory_add",
  "inventory_list",
  "inventory_update",
  "inventory_delete",
] as const

export const INVENTORY_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "inventory_add",
    description:
      "把一件物品加入本地库存/冰箱记录，可带过期时间。用户说「冰箱里有牛奶两盒，周二过期」「记一下鸡蛋还有6个」时使用。expiresAt 用 Asia/Shanghai 的日期 YYYY-MM-DD 或时间 YYYY-MM-DD HH:mm；只传日期表示当天结束到期。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "物品名称，如「牛奶」「鸡蛋」。" },
        quantity: { type: "number", description: "数量，正整数，默认 1。" },
        unit: { type: "string", description: "单位，如「盒」「个」「瓶」，默认「份」。" },
        category: { type: "string", description: "类别，如「蔬菜」「乳制品」，可选。" },
        expiresAt: {
          type: "string",
          description: "过期时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（Asia/Shanghai），可选。",
        },
        note: { type: "string", description: "备注，可选。" },
      },
      required: ["name"],
    },
  },
  {
    name: "inventory_list",
    description:
      "列出本地库存/冰箱里的物品，按过期时间排序并标出已过期或还剩几天。用户问「冰箱里有什么快过期」「今晚做什么菜」时使用；withinDays 只看 N 天内过期（含已过期）的物品，keyword 按名称/类别/备注筛选。只读。",
    parameters: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "按名称/类别/备注关键词过滤，可选。" },
        withinDays: { type: "number", description: "只看 N 天内到期（含已过期）的物品，可选。" },
      },
    },
  },
  {
    name: "inventory_update",
    description:
      "修改或消耗一条库存物品：改数量、单位、类别、过期时间或备注。id 与 query 二选一；query 命中多条时返回候选，先反问用户。expiresAt 传空字符串表示清除过期时间。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "库存物品 id（已知时优先）。" },
        query: { type: "string", description: "物品名称关键词。" },
        name: { type: "string", description: "新名称。" },
        quantity: { type: "number", description: "新数量（正整数）。" },
        unit: { type: "string", description: "新单位。" },
        category: { type: "string", description: "新类别。" },
        expiresAt: {
          type: "string",
          description: "新的过期时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm；传空字符串表示清除。",
        },
        note: { type: "string", description: "新备注。" },
      },
    },
  },
  {
    name: "inventory_delete",
    description: "删除一条库存记录（比如已经吃完）。id 与 query 二选一；query 命中多条时返回候选。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "库存物品 id。" },
        query: { type: "string", description: "物品名称关键词。" },
      },
    },
  },
]

export interface InventoryToolContext {
  readonly wechatUserId?: string
  readonly conversationId: string
  readonly inventoryStore?: InventoryStore
  /** 测试注入固定时钟。 */
  readonly nowMs?: () => number
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_QUANTITY = 9999
const MAX_NAME_CHARS = 80
const MAX_UNIT_CHARS = 20
const MAX_CATEGORY_CHARS = 40
const MAX_NOTE_CHARS = 300
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
/** 列表展示上限，与存储层默认对齐；超出时明确提示截断。 */
const LIST_LIMIT = 200

function subjectOf(ctx: InventoryToolContext): string {
  return ctx.wechatUserId?.trim() || "owner"
}

function now(ctx: InventoryToolContext): number {
  return ctx.nowMs?.() ?? Date.now()
}

function requireStore(ctx: InventoryToolContext): InventoryStore | null {
  return ctx.inventoryStore ?? null
}

function shanghaiParts(ms: number): {
  readonly year: number
  readonly month: number
  readonly day: number
} {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  }
}

/** 过期日期（按 Asia/Shanghai 日历日）相对今天的天数：负数已过期，0 今天到期。 */
function expiryDayDiff(expiresAtMs: number, nowMs: number): number {
  const today = shanghaiParts(nowMs)
  const expiry = shanghaiParts(expiresAtMs)
  return Math.round(
    (Date.UTC(expiry.year, expiry.month - 1, expiry.day) -
      Date.UTC(today.year, today.month - 1, today.day)) /
      DAY_MS,
  )
}

function expiryLabel(expiresAtMs: number | null, nowMs: number): string {
  if (expiresAtMs === null) return "未设过期"
  const days = expiryDayDiff(expiresAtMs, nowMs)
  if (days < 0) return `已过期 ${-days} 天`
  if (days === 0) return "今天到期"
  return `还剩 ${days} 天`
}

type ParsedExpiry =
  | { readonly ok: true; readonly expiresAtMs: number }
  | {
      readonly ok: false
      readonly reason: string
    }

function parseExpiry(raw: string): ParsedExpiry {
  const trimmed = raw.trim()
  const text = DATE_ONLY.test(trimmed) ? `${trimmed} 23:59` : trimmed
  const parsed = parseShanghaiDateTime(text)
  if (!parsed.ok) return { ok: false, reason: parsed.reason }
  return { ok: true, expiresAtMs: parsed.fireAtMs }
}

function parseQuantity(raw: unknown, fallback?: number): number | null {
  if (raw === undefined || raw === null || raw === "") {
    return fallback ?? null
  }
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0 || value > MAX_QUANTITY) {
    return null
  }
  return value
}

function formatItemLine(item: InventoryItemRecord, nowMs: number): string {
  const amount = `${item.name} ${item.quantity}${item.unit}`
  const parts = [amount, expiryLabel(item.expiresAtMs, nowMs)]
  if (item.expiresAtMs !== null) parts.push(`到期 ${formatReminderTime(item.expiresAtMs)}`)
  if (item.category.length > 0) parts.push(`类别 ${item.category}`)
  if (item.note.length > 0) parts.push(`备注 ${item.note}`)
  return parts.join("｜")
}

function numbered(rows: readonly InventoryItemRecord[], nowMs: number, withId = false): string {
  return rows
    .map(
      (item, index) =>
        `${index + 1}. ${formatItemLine(item, nowMs)}${withId ? `（id=${item.id}）` : ""}`,
    )
    .join("\n")
}

type TargetResult =
  | { readonly kind: "found"; readonly item: InventoryItemRecord }
  | { readonly kind: "candidates"; readonly rows: readonly InventoryItemRecord[] }
  | { readonly kind: "missing"; readonly reason: string }

async function resolveTarget(
  store: InventoryStore,
  subject: string,
  args: Readonly<Record<string, unknown>>,
): Promise<TargetResult> {
  const id = typeof args["id"] === "string" ? args["id"].trim() : ""
  if (id.length > 0) {
    const record = await store.get(id)
    if (!record || record.subject !== subject) {
      return { kind: "missing", reason: "未找到这条库存记录，可能已被删除。" }
    }
    return { kind: "found", item: record }
  }
  const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : ""
  if (query.length === 0) return { kind: "missing", reason: "请给出要操作的库存物品关键词或 id。" }
  const rows = await store.listBySubject({ subject, keyword: query })
  if (rows.length === 0) return { kind: "missing", reason: "未找到匹配的库存记录。" }
  if (rows.length === 1) {
    const only = rows[0]
    if (!only) return { kind: "missing", reason: "未找到匹配的库存记录。" }
    return { kind: "found", item: only }
  }
  return { kind: "candidates", rows: rows.slice(0, 10) }
}

export function makeInventoryAddTool(ctx: InventoryToolContext): ToolDefinition {
  return {
    name: makeToolName("inventory_add"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "库存功能暂不可用，请联系管理员。" }
        const name = typeof args["name"] === "string" ? args["name"].trim() : ""
        if (name.length === 0) return { ok: false, reason: "请给出物品名称。" }
        if (name.length > MAX_NAME_CHARS)
          return { ok: false, reason: "物品名称过长，请控制在 80 字以内。" }
        const quantity = parseQuantity(args["quantity"], 1)
        if (quantity === null) {
          return { ok: false, reason: `quantity 需要是 1-${MAX_QUANTITY} 的整数。` }
        }
        const unitRaw = typeof args["unit"] === "string" ? args["unit"].trim() : ""
        const unit = unitRaw.length > 0 ? unitRaw : "份"
        if (unit.length > MAX_UNIT_CHARS)
          return { ok: false, reason: "单位过长，请控制在 20 字以内。" }
        const category = typeof args["category"] === "string" ? args["category"].trim() : ""
        if (category.length > MAX_CATEGORY_CHARS)
          return { ok: false, reason: "类别过长，请控制在 40 字以内。" }
        const note = typeof args["note"] === "string" ? args["note"].trim() : ""
        if (note.length > MAX_NOTE_CHARS)
          return { ok: false, reason: "备注过长，请控制在 300 字以内。" }

        let expiresAtMs: number | null = null
        const expiresRaw = typeof args["expiresAt"] === "string" ? args["expiresAt"].trim() : ""
        if (expiresRaw.length > 0) {
          const parsed = parseExpiry(expiresRaw)
          if (!parsed.ok) return { ok: false, reason: parsed.reason }
          expiresAtMs = parsed.expiresAtMs
        }

        const nowMs = now(ctx)
        const record: InventoryItemRecord = {
          id: crypto.randomUUID(),
          subject: subjectOf(ctx),
          name,
          quantity,
          unit,
          category,
          expiresAtMs,
          note,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        }
        await store.create(record)
        return {
          ok: true,
          output: `已加入库存：${formatItemLine(record, nowMs)}`,
          meta: { itemId: record.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeInventoryListTool(ctx: InventoryToolContext): ToolDefinition {
  return {
    name: makeToolName("inventory_list"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "库存功能暂不可用，请联系管理员。" }
        const keyword = typeof args["keyword"] === "string" ? args["keyword"].trim() : ""
        let withinDays: number | null = null
        const withinRaw = args["withinDays"]
        if (withinRaw !== undefined && withinRaw !== null && withinRaw !== "") {
          if (typeof withinRaw !== "number" || !Number.isFinite(withinRaw) || withinRaw < 0) {
            return { ok: false, reason: "withinDays 需要是大于等于 0 的数字。" }
          }
          withinDays = Math.floor(withinRaw)
        }
        const nowMs = now(ctx)
        const rows = await store.listBySubject({
          subject: subjectOf(ctx),
          ...(keyword.length > 0 ? { keyword } : {}),
          limit: LIST_LIMIT + 1,
        })
        const truncated = rows.length > LIST_LIMIT
        const visible = truncated ? rows.slice(0, LIST_LIMIT) : rows
        const filtered =
          withinDays === null
            ? visible
            : visible.filter(
                (item) =>
                  item.expiresAtMs !== null && expiryDayDiff(item.expiresAtMs, nowMs) <= withinDays,
              )
        const sorted = [...filtered].sort((left, right) => {
          const leftExpiry = left.expiresAtMs ?? Number.POSITIVE_INFINITY
          const rightExpiry = right.expiresAtMs ?? Number.POSITIVE_INFINITY
          if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry
          return left.createdAtMs - right.createdAtMs
        })
        if (sorted.length === 0) {
          return {
            ok: true,
            output:
              withinDays === null
                ? "库存里没有匹配的物品。"
                : `${withinDays} 天内没有到期或已过期的物品。`,
          }
        }
        const header =
          withinDays === null
            ? `库存物品（${sorted.length} 件）：`
            : `${withinDays} 天内到期或已过期（${sorted.length} 件）：`
        return {
          ok: true,
          output: `${header}${truncated ? "\n（仅显示最近 200 条）" : ""}\n${numbered(sorted, nowMs)}`,
          meta: { itemIds: sorted.map((item) => item.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeInventoryUpdateTool(ctx: InventoryToolContext): ToolDefinition {
  return {
    name: makeToolName("inventory_update"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "库存功能暂不可用，请联系管理员。" }
        const subject = subjectOf(ctx)
        const nowMs = now(ctx)
        const target = await resolveTarget(store, subject, args)
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return {
            ok: true,
            output: `找到多条匹配的库存物品，请先确认要修改哪一条：\n${numbered(target.rows, nowMs, true)}`,
            meta: { itemIds: target.rows.map((row) => row.id) },
          }
        }
        const patch: { -readonly [K in keyof InventoryItemPatch]: InventoryItemPatch[K] } = {}
        const raw = args as Record<string, unknown>
        if (typeof raw["name"] === "string") {
          const name = raw["name"].trim()
          if (name.length === 0) return { ok: false, reason: "物品名称不能为空。" }
          if (name.length > MAX_NAME_CHARS)
            return { ok: false, reason: "物品名称过长，请控制在 80 字以内。" }
          patch.name = name
        }
        if (raw["quantity"] !== undefined) {
          const quantity = parseQuantity(raw["quantity"])
          if (quantity === null) {
            return { ok: false, reason: `quantity 需要是 1-${MAX_QUANTITY} 的整数。` }
          }
          patch.quantity = quantity
        }
        if (typeof raw["unit"] === "string") {
          const unit = raw["unit"].trim()
          if (unit.length === 0) return { ok: false, reason: "单位不能为空。" }
          if (unit.length > MAX_UNIT_CHARS)
            return { ok: false, reason: "单位过长，请控制在 20 字以内。" }
          patch.unit = unit
        }
        if (typeof raw["category"] === "string") {
          const category = raw["category"].trim()
          if (category.length > MAX_CATEGORY_CHARS) {
            return { ok: false, reason: "类别过长，请控制在 40 字以内。" }
          }
          patch.category = category
        }
        if (typeof raw["note"] === "string") {
          const note = raw["note"].trim()
          if (note.length > MAX_NOTE_CHARS)
            return { ok: false, reason: "备注过长，请控制在 300 字以内。" }
          patch.note = note
        }
        if (typeof raw["expiresAt"] === "string") {
          const expiresRaw = raw["expiresAt"].trim()
          if (expiresRaw.length === 0) {
            patch.expiresAtMs = null
          } else {
            const parsed = parseExpiry(expiresRaw)
            if (!parsed.ok) return { ok: false, reason: parsed.reason }
            patch.expiresAtMs = parsed.expiresAtMs
          }
        }
        if (Object.keys(patch).length === 0) {
          return { ok: false, reason: "请给出要修改的字段（数量、单位、过期时间等）。" }
        }
        const updated = await store.update({ id: target.item.id, subject, patch })
        if (updated === null) return { ok: false, reason: "修改失败，请稍后重试。" }
        return {
          ok: true,
          output: `已更新库存：${formatItemLine(updated, nowMs)}`,
          meta: { itemId: updated.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeInventoryDeleteTool(ctx: InventoryToolContext): ToolDefinition {
  return {
    name: makeToolName("inventory_delete"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "库存功能暂不可用，请联系管理员。" }
        const subject = subjectOf(ctx)
        const nowMs = now(ctx)
        const target = await resolveTarget(store, subject, args)
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return {
            ok: true,
            output: `找到多条匹配的库存物品，请先确认要删除哪一条：\n${numbered(target.rows, nowMs, true)}`,
            meta: { itemIds: target.rows.map((row) => row.id) },
          }
        }
        const item = target.item
        const removed = await store.remove({ id: item.id, subject })
        if (!removed) return { ok: false, reason: "删除失败，请稍后重试。" }
        return {
          ok: true,
          output: `已删除库存：${formatItemLine(item, nowMs)}`,
          meta: { itemId: item.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeInventoryTools(ctx: InventoryToolContext): readonly ToolDefinition[] {
  return [
    makeInventoryAddTool(ctx),
    makeInventoryListTool(ctx),
    makeInventoryUpdateTool(ctx),
    makeInventoryDeleteTool(ctx),
  ]
}
