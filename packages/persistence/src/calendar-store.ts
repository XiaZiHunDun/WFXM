import { and, asc, eq, gt, lt, ne } from "drizzle-orm"
import type { ButlerDb } from "./db.js"
import { calendarEvents } from "./schema.js"

export type CalendarEventStatus = "confirmed" | "cancelled"

export interface CalendarEventRecord {
  readonly id: string
  readonly subject: string
  readonly title: string
  readonly startsAtMs: number
  readonly endsAtMs: number
  readonly location: string
  readonly notes: string
  readonly status: CalendarEventStatus
  /** 预留：local / 未来接入的外部日历。 */
  readonly source: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface CalendarEventPatch {
  readonly title?: string
  readonly startsAtMs?: number
  readonly endsAtMs?: number
  readonly location?: string
  readonly notes?: string
  readonly status?: CalendarEventStatus
}

export interface CalendarStore {
  readonly create: (record: CalendarEventRecord) => Promise<CalendarEventRecord>
  readonly get: (id: string) => Promise<CalendarEventRecord | null>
  readonly listRange: (input: {
    readonly subject: string
    readonly fromMs: number
    readonly toMs: number
    readonly includeCancelled?: boolean
    readonly limit?: number
  }) => Promise<readonly CalendarEventRecord[]>
  readonly update: (input: {
    readonly id: string
    readonly subject: string
    readonly patch: CalendarEventPatch
  }) => Promise<CalendarEventRecord | null>
  readonly cancel: (input: {
    readonly id: string
    readonly subject: string
  }) => Promise<CalendarEventRecord | null>
  /** 与 [fromMs, toMs) 有重叠的事件（端点相接不算冲突）。 */
  readonly listOverlapping: (input: {
    readonly subject: string
    readonly fromMs: number
    readonly toMs: number
    readonly excludeId?: string
  }) => Promise<readonly CalendarEventRecord[]>
}

function toRecord(row: typeof calendarEvents.$inferSelect): CalendarEventRecord {
  return {
    id: row.eventId,
    subject: row.subject,
    title: row.title,
    startsAtMs: row.startsAt.getTime(),
    endsAtMs: row.endsAt.getTime(),
    location: row.location,
    notes: row.notes,
    status: row.status as CalendarEventStatus,
    source: row.source,
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

export function createCalendarStore(db: ButlerDb): CalendarStore {
  return {
    async create(record) {
      await db.insert(calendarEvents).values({
        eventId: record.id,
        subject: record.subject,
        title: record.title,
        startsAt: new Date(record.startsAtMs),
        endsAt: new Date(record.endsAtMs),
        location: record.location,
        notes: record.notes,
        status: record.status,
        source: record.source,
        createdAt: new Date(record.createdAtMs),
        updatedAt: new Date(record.updatedAtMs),
      })
      return record
    },

    async get(id) {
      const rows = await db
        .select()
        .from(calendarEvents)
        .where(eq(calendarEvents.eventId, id))
        .limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async listRange(input) {
      const filters = [
        eq(calendarEvents.subject, input.subject),
        // 与区间有重叠：事件开始早于区间结束，且事件结束晚于区间开始。
        lt(calendarEvents.startsAt, new Date(input.toMs)),
        gt(calendarEvents.endsAt, new Date(input.fromMs)),
      ]
      if (input.includeCancelled !== true) filters.push(eq(calendarEvents.status, "confirmed"))
      const rows = await db
        .select()
        .from(calendarEvents)
        .where(and(...filters))
        .orderBy(asc(calendarEvents.startsAt))
        .limit(input.limit ?? 100)
      return rows.map(toRecord)
    },

    async update(input) {
      const patch = input.patch
      const values: Record<string, unknown> = { updatedAt: new Date() }
      if (patch.title !== undefined) values["title"] = patch.title
      if (patch.startsAtMs !== undefined) values["startsAt"] = new Date(patch.startsAtMs)
      if (patch.endsAtMs !== undefined) values["endsAt"] = new Date(patch.endsAtMs)
      if (patch.location !== undefined) values["location"] = patch.location
      if (patch.notes !== undefined) values["notes"] = patch.notes
      if (patch.status !== undefined) values["status"] = patch.status
      const rows = await db
        .update(calendarEvents)
        .set(values)
        .where(and(eq(calendarEvents.eventId, input.id), eq(calendarEvents.subject, input.subject)))
        .returning()
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async cancel(input) {
      const rows = await db
        .update(calendarEvents)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(
          and(
            eq(calendarEvents.eventId, input.id),
            eq(calendarEvents.subject, input.subject),
            eq(calendarEvents.status, "confirmed"),
          ),
        )
        .returning()
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async listOverlapping(input) {
      const filters = [
        eq(calendarEvents.subject, input.subject),
        eq(calendarEvents.status, "confirmed"),
        lt(calendarEvents.startsAt, new Date(input.toMs)),
        gt(calendarEvents.endsAt, new Date(input.fromMs)),
      ]
      if (input.excludeId !== undefined) {
        filters.push(ne(calendarEvents.eventId, input.excludeId))
      }
      const rows = await db
        .select()
        .from(calendarEvents)
        .where(and(...filters))
        .orderBy(asc(calendarEvents.startsAt))
        .limit(50)
      return rows.map(toRecord)
    },
  }
}
