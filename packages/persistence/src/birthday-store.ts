import { and, asc, eq } from "drizzle-orm"
import type { ButlerDb } from "./db.js"
import { birthdays } from "./schema.js"

export interface BirthdayRecord {
  readonly id: string
  readonly subject: string
  readonly name: string
  /** 1-12，按 Asia/Shanghai 的日历月。 */
  readonly month: number
  /** 1-31；短月由展示/提醒逻辑夹到月末。 */
  readonly day: number
  readonly birthYear: number | null
  readonly advanceDays: number
  readonly notes: string
  readonly reminderId: string | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface BirthdayPatch {
  readonly name?: string
  readonly month?: number
  readonly day?: number
  readonly birthYear?: number | null
  readonly advanceDays?: number
  readonly notes?: string
  readonly reminderId?: string | null
}

export interface BirthdayStore {
  readonly create: (record: BirthdayRecord) => Promise<BirthdayRecord>
  readonly get: (id: string) => Promise<BirthdayRecord | null>
  readonly listBySubject: (input: {
    readonly subject: string
    readonly limit?: number
  }) => Promise<readonly BirthdayRecord[]>
  readonly update: (input: {
    readonly id: string
    readonly subject: string
    readonly patch: BirthdayPatch
  }) => Promise<BirthdayRecord | null>
  readonly remove: (input: { readonly id: string; readonly subject: string }) => Promise<boolean>
}

function toRecord(row: typeof birthdays.$inferSelect): BirthdayRecord {
  return {
    id: row.birthdayId,
    subject: row.subject,
    name: row.name,
    month: row.month,
    day: row.day,
    birthYear: row.birthYear,
    advanceDays: row.advanceDays,
    notes: row.notes,
    reminderId: row.reminderId,
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

export function createBirthdayStore(db: ButlerDb): BirthdayStore {
  return {
    async create(record) {
      await db.insert(birthdays).values({
        birthdayId: record.id,
        subject: record.subject,
        name: record.name,
        month: record.month,
        day: record.day,
        birthYear: record.birthYear,
        advanceDays: record.advanceDays,
        notes: record.notes,
        reminderId: record.reminderId,
        createdAt: new Date(record.createdAtMs),
        updatedAt: new Date(record.updatedAtMs),
      })
      return record
    },

    async get(id) {
      const rows = await db.select().from(birthdays).where(eq(birthdays.birthdayId, id)).limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async listBySubject(input) {
      const rows = await db
        .select()
        .from(birthdays)
        .where(eq(birthdays.subject, input.subject))
        .orderBy(asc(birthdays.month), asc(birthdays.day), asc(birthdays.createdAt))
        .limit(input.limit ?? 200)
      return rows.map(toRecord)
    },

    async update(input) {
      const patch = input.patch
      const values: Record<string, unknown> = { updatedAt: new Date() }
      if (patch.name !== undefined) values["name"] = patch.name
      if (patch.month !== undefined) values["month"] = patch.month
      if (patch.day !== undefined) values["day"] = patch.day
      if (patch.birthYear !== undefined) values["birthYear"] = patch.birthYear
      if (patch.advanceDays !== undefined) values["advanceDays"] = patch.advanceDays
      if (patch.notes !== undefined) values["notes"] = patch.notes
      if (patch.reminderId !== undefined) values["reminderId"] = patch.reminderId
      const rows = await db
        .update(birthdays)
        .set(values)
        .where(and(eq(birthdays.birthdayId, input.id), eq(birthdays.subject, input.subject)))
        .returning()
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async remove(input) {
      const rows = await db
        .delete(birthdays)
        .where(and(eq(birthdays.birthdayId, input.id), eq(birthdays.subject, input.subject)))
        .returning()
      return rows.length > 0
    },
  }
}
