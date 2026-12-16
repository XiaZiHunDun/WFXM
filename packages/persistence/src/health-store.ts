import { and, desc, eq, gte, lte } from "drizzle-orm"
import type { ButlerDb } from "./db.js"
import { healthEntries } from "./schema.js"

export type HealthKind = "water" | "weight" | "blood_pressure" | "sleep" | "exercise" | "other"

export interface HealthEntryRecord {
  readonly id: string
  readonly subject: string
  readonly kind: HealthKind
  /** 主数值；血压为收缩压。 */
  readonly value1: number
  /** 仅血压的舒张压使用；其它类型为 null。 */
  readonly value2: number | null
  readonly unit: string
  readonly note: string
  readonly occurredAtMs: number
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface HealthStore {
  readonly create: (record: HealthEntryRecord) => Promise<HealthEntryRecord>
  readonly listBySubject: (input: {
    readonly subject: string
    readonly fromMs?: number
    readonly toMs?: number
    readonly kind?: HealthKind
    readonly limit?: number
  }) => Promise<readonly HealthEntryRecord[]>
}

function toRecord(row: typeof healthEntries.$inferSelect): HealthEntryRecord {
  return {
    id: row.entryId,
    subject: row.subject,
    kind: row.kind as HealthKind,
    value1: row.value1,
    value2: row.value2,
    unit: row.unit,
    note: row.note,
    occurredAtMs: row.occurredAt.getTime(),
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

export function createHealthStore(db: ButlerDb): HealthStore {
  return {
    async create(record) {
      await db.insert(healthEntries).values({
        entryId: record.id,
        subject: record.subject,
        kind: record.kind,
        value1: record.value1,
        value2: record.value2,
        unit: record.unit,
        note: record.note,
        occurredAt: new Date(record.occurredAtMs),
        createdAt: new Date(record.createdAtMs),
        updatedAt: new Date(record.updatedAtMs),
      })
      return record
    },

    async listBySubject(input) {
      const filters = [eq(healthEntries.subject, input.subject)]
      if (input.fromMs !== undefined) {
        filters.push(gte(healthEntries.occurredAt, new Date(input.fromMs)))
      }
      if (input.toMs !== undefined) {
        filters.push(lte(healthEntries.occurredAt, new Date(input.toMs)))
      }
      if (input.kind !== undefined) {
        filters.push(eq(healthEntries.kind, input.kind))
      }
      const rows = await db
        .select()
        .from(healthEntries)
        .where(and(...filters))
        .orderBy(desc(healthEntries.occurredAt), desc(healthEntries.createdAt))
        .limit(input.limit ?? 500)
      return rows.map(toRecord)
    },
  }
}
