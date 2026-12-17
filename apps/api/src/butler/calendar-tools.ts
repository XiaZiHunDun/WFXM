/**
 * 本地日程工具（P20 P0 calendar_read / calendar_write）。
 *
 * 只读写本地 `calendar_events`：列出、增删改、顺延、找空档。所有时间按
 * Asia/Shanghai 解释；冲突一律显式回告，不静默覆盖已有安排。
 */
import type { LLMTool } from "@butler/adapters"
import type { CalendarEventRecord, CalendarStore } from "@butler/persistence"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { formatReminderTime, parseShanghaiDateTime } from "./reminder-time.js"

export const CALENDAR_TOOL_NAMES = [
  "calendar_list",
  "calendar_create",
  "calendar_update",
  "calendar_delete",
  "calendar_find_slot",
  "calendar_shift",
] as const

const TIME_HINT = "时间格式 YYYY-MM-DD HH:mm（Asia/Shanghai）"

export const CALENDAR_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "calendar_list",
    description:
      "列出本地日程。用户问「我今天/这周有什么安排」「避开已有日程」时先调用它。from/to 接受日期或日期时间，默认今天起 7 天。只读。",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "起始日期或时间，如 2026-12-18。" },
        to: { type: "string", description: "结束日期或时间（不含），如 2026-12-19。" },
        days: { type: "number", description: "未给 from/to 时，从今天起看几天，默认 7。" },
      },
    },
  },
  {
    name: "calendar_create",
    description:
      "在本地日历新建一个日程。创建前建议先用 calendar_list/calendar_find_slot 避开冲突；若时间冲突，工具会在结果里回告冲突事件。",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "日程标题。" },
        startsAt: { type: "string", description: `开始时间，${TIME_HINT}。` },
        endsAt: { type: "string", description: `结束时间；与 durationMinutes 二选一。` },
        durationMinutes: { type: "number", description: "时长（分钟），默认 60。" },
        location: { type: "string", description: "地点，可选。" },
        notes: { type: "string", description: "备注，可选。" },
      },
      required: ["title", "startsAt"],
    },
  },
  {
    name: "calendar_update",
    description:
      "修改一个日程的标题/时间/地点/备注。id 与 query 二选一；query 命中多条时返回候选，先反问。只改时间时保留原时长。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "日程 id。" },
        query: { type: "string", description: "标题关键词。" },
        onDate: { type: "string", description: "限定日期，如 2026-12-18，用于消歧。" },
        startsAt: { type: "string", description: `新开始时间，${TIME_HINT}。` },
        endsAt: { type: "string", description: "新结束时间。" },
        durationMinutes: { type: "number", description: "新时长（分钟）。" },
        title: { type: "string", description: "新标题。" },
        location: { type: "string", description: "新地点。" },
        notes: { type: "string", description: "新备注。" },
      },
    },
  },
  {
    name: "calendar_delete",
    description: "取消（删除）一个本地日程。id 与 query 二选一；多条命中时返回候选。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "日程 id。" },
        query: { type: "string", description: "标题关键词。" },
        onDate: { type: "string", description: "限定日期，用于消歧。" },
      },
    },
  },
  {
    name: "calendar_find_slot",
    description:
      "在指定日期找一段连续空闲时间（用于「找 1 小时见客户」「安排健身别冲突」）。只考虑本地日程。只读。",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "日期，如 2026-12-18。" },
        durationMinutes: { type: "number", description: "需要的时长（分钟）。" },
        from: {
          type: "string",
          description: "时段起点，如 13:00 或 2026-12-18 13:00，默认 09:00。",
        },
        to: { type: "string", description: "时段终点，默认 18:00。" },
      },
      required: ["date", "durationMinutes"],
    },
  },
  {
    name: "calendar_shift",
    description:
      "把一段时间内的日程整体顺延（如「今天下午所有会议推迟 30 分钟」）。query 可只顺延标题匹配的日程。顺延后如有冲突会回告。",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "范围起点，日期或时间。" },
        to: { type: "string", description: "范围终点（不含）。" },
        shiftMinutes: { type: "number", description: "顺延分钟数，负数表示提前。" },
        query: { type: "string", description: "只顺延标题包含该关键词的日程，可选。" },
      },
      required: ["from", "to", "shiftMinutes"],
    },
  },
]

export interface CalendarToolContext {
  readonly wechatUserId?: string
  readonly conversationId: string
  readonly calendarStore?: CalendarStore
  readonly nowMs?: () => number
}

const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS
const DEFAULT_DURATION_MINUTES = 60
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_ONLY = /^(\d{2}):(\d{2})$/
const MAX_LIST_RANGE_DAYS = 366

function subjectOf(ctx: CalendarToolContext): string {
  return ctx.wechatUserId?.trim() || "owner"
}

function nowMsOf(ctx: CalendarToolContext): number {
  return ctx.nowMs?.() ?? Date.now()
}

function requireStore(ctx: CalendarToolContext): CalendarStore | null {
  return ctx.calendarStore ?? null
}

/** 把「今天 00:00」这类边界换算成时间戳（Asia/Shanghai）。 */
function startOfShanghaiDay(ms: number): number {
  const shifted = new Date(ms + 8 * 60 * MINUTE_MS)
  const dayStartUtc = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    0,
    0,
    0,
  )
  return dayStartUtc - 8 * 60 * MINUTE_MS
}

function parseBoundary(text: string, edge: "start" | "end"): number | null {
  const dateOnly = DATE_ONLY.exec(text)
  if (dateOnly) {
    const parsed = parseShanghaiDateTime(`${text} 00:00`)
    if (!parsed.ok) return null
    return edge === "start" ? parsed.fireAtMs : parsed.fireAtMs + DAY_MS
  }
  const parsed = parseShanghaiDateTime(text)
  return parsed.ok ? parsed.fireAtMs : null
}

function parseClock(dateText: string, clock: string): number | null {
  const match = TIME_ONLY.exec(clock)
  if (!match) return null
  const parsed = parseShanghaiDateTime(`${dateText} ${clock}`)
  return parsed.ok ? parsed.fireAtMs : null
}

function formatRange(record: Pick<CalendarEventRecord, "startsAtMs" | "endsAtMs">): string {
  const start = formatReminderTime(record.startsAtMs)
  const end = formatReminderTime(record.endsAtMs)
  const sameDay = start.slice(0, 10) === end.slice(0, 10)
  return sameDay ? `${start}–${end.slice(11)}` : `${start}–${end}`
}

export function formatCalendarLine(record: CalendarEventRecord): string {
  const parts = [formatRange(record), record.title]
  if (record.location.length > 0) parts.push(`地点 ${record.location}`)
  if (record.notes.length > 0) parts.push(`备注 ${record.notes}`)
  return parts.join("｜")
}

function numbered(rows: readonly CalendarEventRecord[], withId = false): string {
  return rows
    .map(
      (row, index) => `${index + 1}. ${formatCalendarLine(row)}${withId ? `（id=${row.id}）` : ""}`,
    )
    .join("\n")
}

function conflictNotice(rows: readonly CalendarEventRecord[]): string {
  if (rows.length === 0) return ""
  return `\n注意：与已有日程冲突 → ${rows.map((row) => formatCalendarLine(row)).join("；")}`
}

type TargetResult =
  | { readonly kind: "found"; readonly event: CalendarEventRecord }
  | { readonly kind: "candidates"; readonly rows: readonly CalendarEventRecord[] }
  | { readonly kind: "missing"; readonly reason: string }

async function resolveTarget(
  store: CalendarStore,
  subject: string,
  args: Readonly<Record<string, unknown>>,
  nowMs: number,
): Promise<TargetResult> {
  const id = typeof args["id"] === "string" ? args["id"].trim() : ""
  if (id.length > 0) {
    const record = await store.get(id)
    if (!record || record.subject !== subject || record.status !== "confirmed") {
      return { kind: "missing", reason: "未找到这个日程，可能已取消。" }
    }
    return { kind: "found", event: record }
  }
  const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : ""
  if (query.length === 0) return { kind: "missing", reason: "请给出日程 id 或标题关键词。" }
  const onDate = typeof args["onDate"] === "string" ? args["onDate"].trim() : ""
  const windowStart =
    onDate.length > 0 ? parseBoundary(onDate, "start") : startOfShanghaiDay(nowMs) - 30 * DAY_MS
  const windowEnd = onDate.length > 0 ? parseBoundary(onDate, "end") : nowMs + 365 * DAY_MS
  if (windowStart === null || windowEnd === null) {
    return { kind: "missing", reason: "日期格式不正确，请用 YYYY-MM-DD。" }
  }
  const rows = await store.listRange({ subject, fromMs: windowStart, toMs: windowEnd, limit: 200 })
  const matches = rows.filter(
    (row) => row.title.toLowerCase().includes(query) || row.notes.toLowerCase().includes(query),
  )
  if (matches.length === 0) return { kind: "missing", reason: "未找到匹配的日程。" }
  if (matches.length === 1) {
    const only = matches[0]
    if (!only) return { kind: "missing", reason: "未找到匹配的日程。" }
    return { kind: "found", event: only }
  }
  return { kind: "candidates", rows: matches.slice(0, 10) }
}

export function makeCalendarListTool(ctx: CalendarToolContext): ToolDefinition {
  return {
    name: makeToolName("calendar_list"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "日程功能暂不可用，请联系管理员。" }
        const subject = subjectOf(ctx)
        const nowMs = nowMsOf(ctx)
        const days =
          typeof args["days"] === "number" && Number.isFinite(args["days"]) && args["days"] > 0
            ? Math.min(Math.floor(args["days"]), MAX_LIST_RANGE_DAYS)
            : 7
        const fromRaw = typeof args["from"] === "string" ? args["from"].trim() : ""
        const toRaw = typeof args["to"] === "string" ? args["to"].trim() : ""
        const fromMs =
          fromRaw.length > 0 ? parseBoundary(fromRaw, "start") : startOfShanghaiDay(nowMs)
        const toMs =
          toRaw.length > 0 ? parseBoundary(toRaw, "end") : (fromMs ?? nowMs) + days * DAY_MS
        if (fromMs === null || toMs === null) {
          return { ok: false, reason: `日期格式不正确，请用 YYYY-MM-DD 或 ${TIME_HINT}。` }
        }
        if (toMs <= fromMs) return { ok: false, reason: "结束时间需要晚于开始时间。" }
        const rows = await store.listRange({ subject, fromMs, toMs })
        if (rows.length === 0) {
          return {
            ok: true,
            output: `${formatReminderTime(fromMs).slice(0, 10)} 起这段时间没有日程。`,
          }
        }
        return {
          ok: true,
          output: `日程（${rows.length} 条）：\n${numbered(rows)}`,
          meta: { eventIds: rows.map((row) => row.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeCalendarCreateTool(ctx: CalendarToolContext): ToolDefinition {
  return {
    name: makeToolName("calendar_create"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "日程功能暂不可用，请联系管理员。" }
        const title = typeof args["title"] === "string" ? args["title"].trim() : ""
        if (title.length === 0) return { ok: false, reason: "请给出日程标题。" }
        if (title.length > 200) return { ok: false, reason: "日程标题过长，请控制在 200 字以内。" }
        const startsRaw = typeof args["startsAt"] === "string" ? args["startsAt"].trim() : ""
        if (startsRaw.length === 0) return { ok: false, reason: `请给出开始时间（${TIME_HINT}）。` }
        const starts = parseShanghaiDateTime(startsRaw)
        if (!starts.ok) return { ok: false, reason: starts.reason }

        let endsAtMs: number
        const endsRaw = typeof args["endsAt"] === "string" ? args["endsAt"].trim() : ""
        if (endsRaw.length > 0) {
          const ends = parseShanghaiDateTime(endsRaw)
          if (!ends.ok) return { ok: false, reason: ends.reason }
          endsAtMs = ends.fireAtMs
        } else {
          const minutes =
            typeof args["durationMinutes"] === "number" &&
            Number.isFinite(args["durationMinutes"]) &&
            args["durationMinutes"] > 0
              ? Math.min(Math.floor(args["durationMinutes"]), 24 * 60)
              : DEFAULT_DURATION_MINUTES
          endsAtMs = starts.fireAtMs + minutes * MINUTE_MS
        }
        if (endsAtMs <= starts.fireAtMs) {
          return { ok: false, reason: "结束时间需要晚于开始时间。" }
        }

        const subject = subjectOf(ctx)
        const nowMs = nowMsOf(ctx)
        const record: CalendarEventRecord = {
          id: crypto.randomUUID(),
          subject,
          title,
          startsAtMs: starts.fireAtMs,
          endsAtMs,
          location: typeof args["location"] === "string" ? args["location"].trim() : "",
          notes: typeof args["notes"] === "string" ? args["notes"].trim() : "",
          status: "confirmed",
          source: "local",
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        }
        const conflicts = await store.listOverlapping({
          subject,
          fromMs: record.startsAtMs,
          toMs: record.endsAtMs,
        })
        await store.create(record)
        return {
          ok: true,
          output: `已创建日程：${formatCalendarLine(record)}${conflictNotice(conflicts)}`,
          meta: { eventId: record.id, conflicts: conflicts.map((row) => row.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeCalendarUpdateTool(ctx: CalendarToolContext): ToolDefinition {
  return {
    name: makeToolName("calendar_update"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "日程功能暂不可用，请联系管理员。" }
        const target = await resolveTarget(store, subjectOf(ctx), args, nowMsOf(ctx))
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return {
            ok: true,
            output: `找到多个匹配的日程，请先确认改哪一个：\n${numbered(target.rows, true)}`,
          }
        }
        const current = target.event
        const startsRaw = typeof args["startsAt"] === "string" ? args["startsAt"].trim() : ""
        const endsRaw = typeof args["endsAt"] === "string" ? args["endsAt"].trim() : ""
        const durationRaw = args["durationMinutes"]
        const titleRaw = typeof args["title"] === "string" ? args["title"].trim() : undefined
        if (titleRaw !== undefined) {
          if (titleRaw.length === 0) return { ok: false, reason: "日程标题不能为空。" }
          if (titleRaw.length > 200) {
            return { ok: false, reason: "日程标题过长，请控制在 200 字以内。" }
          }
        }

        let startsAtMs = current.startsAtMs
        if (startsRaw.length > 0) {
          const parsed = parseShanghaiDateTime(startsRaw)
          if (!parsed.ok) return { ok: false, reason: parsed.reason }
          startsAtMs = parsed.fireAtMs
        }
        let endsAtMs = current.endsAtMs
        if (endsRaw.length > 0) {
          const parsed = parseShanghaiDateTime(endsRaw)
          if (!parsed.ok) return { ok: false, reason: parsed.reason }
          endsAtMs = parsed.fireAtMs
        } else if (startsAtMs !== current.startsAtMs) {
          // 只改开始时间：保留原时长。
          endsAtMs = startsAtMs + (current.endsAtMs - current.startsAtMs)
        }
        if (typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw > 0) {
          endsAtMs = startsAtMs + Math.min(Math.floor(durationRaw), 24 * 60) * MINUTE_MS
        }
        if (endsAtMs <= startsAtMs) return { ok: false, reason: "结束时间需要晚于开始时间。" }

        const patch = {
          ...(startsAtMs === current.startsAtMs ? {} : { startsAtMs }),
          ...(endsAtMs === current.endsAtMs ? {} : { endsAtMs }),
          ...(titleRaw === undefined ? {} : { title: titleRaw }),
          ...(typeof args["location"] === "string" ? { location: args["location"].trim() } : {}),
          ...(typeof args["notes"] === "string" ? { notes: args["notes"].trim() } : {}),
        }
        if (Object.keys(patch).length === 0) {
          return { ok: false, reason: "请给出要修改的内容（时间、标题、地点或备注）。" }
        }
        const conflicts = await store.listOverlapping({
          subject: current.subject,
          fromMs: startsAtMs,
          toMs: endsAtMs,
          excludeId: current.id,
        })
        const updated = await store.update({ id: current.id, subject: current.subject, patch })
        if (!updated) return { ok: false, reason: "更新失败，请稍后重试。" }
        return {
          ok: true,
          output: `已更新日程：${formatCalendarLine(updated)}${conflictNotice(conflicts)}`,
          meta: { eventId: updated.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeCalendarDeleteTool(ctx: CalendarToolContext): ToolDefinition {
  return {
    name: makeToolName("calendar_delete"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "日程功能暂不可用，请联系管理员。" }
        const target = await resolveTarget(store, subjectOf(ctx), args, nowMsOf(ctx))
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return {
            ok: true,
            output: `找到多个匹配的日程，请先确认取消哪一个：\n${numbered(target.rows, true)}`,
          }
        }
        const cancelled = await store.cancel({ id: target.event.id, subject: target.event.subject })
        if (!cancelled) return { ok: false, reason: "取消失败，请稍后重试。" }
        return { ok: true, output: `已取消日程：${formatCalendarLine(cancelled)}` }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeCalendarFindSlotTool(ctx: CalendarToolContext): ToolDefinition {
  return {
    name: makeToolName("calendar_find_slot"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "日程功能暂不可用，请联系管理员。" }
        const date = typeof args["date"] === "string" ? args["date"].trim() : ""
        if (!DATE_ONLY.test(date)) return { ok: false, reason: "请给出日期，格式 YYYY-MM-DD。" }
        const minutes =
          typeof args["durationMinutes"] === "number" &&
          Number.isFinite(args["durationMinutes"]) &&
          args["durationMinutes"] > 0
            ? Math.min(Math.floor(args["durationMinutes"]), 24 * 60)
            : 0
        if (minutes === 0) return { ok: false, reason: "请给出需要的时长（分钟）。" }
        const dayStart = parseBoundary(date, "start")
        if (dayStart === null) return { ok: false, reason: "日期不合法。" }
        const fromRaw = typeof args["from"] === "string" ? args["from"].trim() : "09:00"
        const toRaw = typeof args["to"] === "string" ? args["to"].trim() : "18:00"
        const windowStart = TIME_ONLY.test(fromRaw)
          ? parseClock(date, fromRaw)
          : parseBoundary(fromRaw, "start")
        const windowEnd = TIME_ONLY.test(toRaw)
          ? parseClock(date, toRaw)
          : parseBoundary(toRaw, "end")
        if (windowStart === null || windowEnd === null) {
          return { ok: false, reason: "时段格式不正确，请用 HH:mm 或完整日期时间。" }
        }
        if (windowEnd <= windowStart) {
          return { ok: false, reason: "时段终点需要晚于起点。" }
        }
        const rows = await store.listRange({
          subject: subjectOf(ctx),
          fromMs: windowStart,
          toMs: windowEnd,
        })
        const durationMs = minutes * MINUTE_MS
        let cursor = windowStart
        for (const row of rows) {
          if (row.startsAtMs - cursor >= durationMs) break
          cursor = Math.max(cursor, row.endsAtMs)
        }
        if (cursor + durationMs > windowEnd) {
          return {
            ok: true,
            output: `${date} ${fromRaw}–${toRaw} 没有 ${minutes} 分钟的连续空档。已有：\n${numbered(rows)}`,
          }
        }
        const start = formatReminderTime(cursor)
        const end = formatReminderTime(cursor + durationMs).slice(11)
        return {
          ok: true,
          output: `${date} 可安排 ${minutes} 分钟：${start}–${end}。`,
          meta: { startsAtMs: cursor, endsAtMs: cursor + durationMs },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeCalendarShiftTool(ctx: CalendarToolContext): ToolDefinition {
  return {
    name: makeToolName("calendar_shift"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "日程功能暂不可用，请联系管理员。" }
        const fromRaw = typeof args["from"] === "string" ? args["from"].trim() : ""
        const toRaw = typeof args["to"] === "string" ? args["to"].trim() : ""
        if (fromRaw.length === 0 || toRaw.length === 0) {
          return { ok: false, reason: "请给出顺延的时间范围（起止日期或时间）。" }
        }
        const fromMs = parseBoundary(fromRaw, "start")
        const toMs = parseBoundary(toRaw, "end")
        if (fromMs === null || toMs === null) return { ok: false, reason: "时间格式不正确。" }
        if (toMs <= fromMs) return { ok: false, reason: "结束时间需要晚于开始时间。" }
        const shiftMinutes = args["shiftMinutes"]
        if (
          typeof shiftMinutes !== "number" ||
          !Number.isFinite(shiftMinutes) ||
          shiftMinutes === 0
        ) {
          return { ok: false, reason: "请给出非零的顺延分钟数。" }
        }
        const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : ""
        const subject = subjectOf(ctx)
        const rows = await store.listRange({ subject, fromMs, toMs })
        const targets =
          query.length === 0 ? rows : rows.filter((row) => row.title.toLowerCase().includes(query))
        if (targets.length === 0) {
          return { ok: true, output: "这段时间没有需要顺延的日程。" }
        }
        const delta = Math.trunc(shiftMinutes) * MINUTE_MS
        const shifted: CalendarEventRecord[] = []
        const targetIds = new Set(targets.map((row) => row.id))
        const conflicts: CalendarEventRecord[] = []
        for (const row of targets) {
          const startsAtMs = row.startsAtMs + delta
          const endsAtMs = row.endsAtMs + delta
          const overlapping = await store.listOverlapping({
            subject,
            fromMs: startsAtMs,
            toMs: endsAtMs,
            excludeId: row.id,
          })
          // 同批被顺延的日程会一起移动，不把彼此的旧位置算作冲突。
          conflicts.push(...overlapping.filter((event) => !targetIds.has(event.id)))
          const updated = await store.update({
            id: row.id,
            subject,
            patch: { startsAtMs, endsAtMs },
          })
          if (updated) shifted.push(updated)
        }
        const head = `已顺延 ${shifted.length} 个日程（${shiftMinutes > 0 ? "+" : ""}${shiftMinutes} 分钟）：`
        return {
          ok: true,
          output: `${head}\n${numbered(shifted)}${conflictNotice(conflicts)}`,
          meta: { eventIds: shifted.map((row) => row.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeCalendarTools(ctx: CalendarToolContext): readonly ToolDefinition[] {
  return [
    makeCalendarListTool(ctx),
    makeCalendarCreateTool(ctx),
    makeCalendarUpdateTool(ctx),
    makeCalendarDeleteTool(ctx),
    makeCalendarFindSlotTool(ctx),
    makeCalendarShiftTool(ctx),
  ]
}
