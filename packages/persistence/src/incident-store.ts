import { and, desc, eq, gte, lt, sql } from "drizzle-orm"
import type { ButlerDb } from "./db.js"
import { incidents } from "./schema.js"

/** 用户可见失败发生的阶段。 */
export type IncidentStage =
  | "inbound"
  | "llm"
  | "tool"
  | "task"
  | "media"
  | "notification"
  | "request"
  | "startup"

export type IncidentStatus = "open" | "reported" | "resolved"

export interface IncidentRecord {
  readonly incidentId: string
  readonly createdAt: Date
  readonly lastSeenAt: Date
  readonly occurrenceCount: number
  readonly status: IncidentStatus
  readonly stage: IncidentStage
  readonly errorCode: string
  readonly turnId: string | null
  readonly messageId: string | null
  readonly conversationId: string | null
  readonly subject: string
  readonly projectId: string | null
  readonly taskId: string | null
  readonly runId: string | null
  readonly stepId: string | null
  readonly toolName: string | null
  readonly summary: string
  readonly detail: Readonly<Record<string, unknown>>
  readonly appVersion: string | null
}

export interface IncidentRecordInput {
  readonly incidentId: string
  readonly stage: IncidentStage
  readonly errorCode: string
  readonly createdAt: Date
  readonly lastSeenAt: Date
  readonly turnId?: string | null
  readonly messageId?: string | null
  readonly conversationId?: string | null
  readonly subject?: string
  readonly projectId?: string | null
  readonly taskId?: string | null
  readonly runId?: string | null
  readonly stepId?: string | null
  readonly toolName?: string | null
  readonly summary?: string
  readonly detail?: Readonly<Record<string, unknown>>
  readonly appVersion?: string | null
}

export interface IncidentListFilter {
  readonly subject?: string
  readonly conversationId?: string
  readonly stage?: IncidentStage
  readonly status?: IncidentStatus
  /** Inclusive lower bound on `createdAt` (epoch ms). */
  readonly sinceMs?: number
  readonly limit?: number
}

export interface IncidentStatBucket {
  readonly key: string
  readonly count: number
}

export interface IncidentStatsFilter {
  /** Inclusive lower bound on `createdAt` (epoch ms). */
  readonly sinceMs?: number
  readonly subject?: string
  readonly stage?: IncidentStage
  readonly errorCode?: string
  /** Max buckets per dimension; defaults to 10. */
  readonly topLimit?: number
}

/** Phase 3：按错误码 / 阶段 / 版本聚合，计数使用 `occurrence_count` 之和。 */
export interface IncidentStats {
  readonly total: number
  readonly byErrorCode: readonly IncidentStatBucket[]
  readonly byStage: readonly IncidentStatBucket[]
  readonly byAppVersion: readonly IncidentStatBucket[]
}

export interface IncidentStore {
  /**
   * Insert or accumulate a failure. Dedupe key is
   * `(turnId, stage, errorCode)` for turn-scoped failures and
   * `(messageId, stage, errorCode)` for notification-style failures.
   */
  readonly record: (input: IncidentRecordInput) => Promise<IncidentRecord>
  readonly getById: (incidentId: string) => Promise<IncidentRecord | null>
  /** Most recent `open` incident for a subject since `sinceMs`. */
  readonly findLastOpen: (subject: string, sinceMs: number) => Promise<IncidentRecord | null>
  readonly list: (filter?: IncidentListFilter) => Promise<readonly IncidentRecord[]>
  readonly stats: (filter?: IncidentStatsFilter) => Promise<IncidentStats>
  /** Delete rows older than `retentionDays`; returns deleted count. */
  readonly prune: (input: {
    readonly retentionDays: number
    readonly nowMs?: number
  }) => Promise<number>
}

const DAY_MS = 24 * 60 * 60 * 1000

function toRecord(row: typeof incidents.$inferSelect): IncidentRecord {
  return {
    incidentId: row.incidentId,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    occurrenceCount: row.occurrenceCount,
    status: row.status as IncidentStatus,
    stage: row.stage as IncidentStage,
    errorCode: row.errorCode,
    turnId: row.turnId,
    messageId: row.messageId,
    conversationId: row.conversationId,
    subject: row.subject,
    projectId: row.projectId,
    taskId: row.taskId,
    runId: row.runId,
    stepId: row.stepId,
    toolName: row.toolName,
    summary: row.summary,
    detail: (row.detail ?? {}) as Readonly<Record<string, unknown>>,
    appVersion: row.appVersion,
  }
}

function dedupeCondition(input: IncidentRecordInput) {
  const turnId = input.turnId?.trim() ?? ""
  if (turnId !== "") {
    return and(
      eq(incidents.turnId, turnId),
      eq(incidents.stage, input.stage),
      eq(incidents.errorCode, input.errorCode),
    )
  }
  const messageId = input.messageId?.trim() ?? ""
  if (messageId !== "") {
    return and(
      eq(incidents.messageId, messageId),
      eq(incidents.stage, input.stage),
      eq(incidents.errorCode, input.errorCode),
    )
  }
  return undefined
}

export function createIncidentStore(db: ButlerDb): IncidentStore {
  async function accumulate(
    input: IncidentRecordInput,
    row: typeof incidents.$inferSelect,
  ): Promise<IncidentRecord> {
    const updated = await db
      .update(incidents)
      .set({
        lastSeenAt: input.lastSeenAt,
        occurrenceCount: sql`${incidents.occurrenceCount} + 1`,
        summary: input.summary ?? row.summary,
        detail: (input.detail ?? row.detail) as Record<string, unknown>,
      })
      .where(eq(incidents.incidentId, row.incidentId))
      .returning()
    return toRecord(updated[0] ?? row)
  }

  return {
    async record(input) {
      const dedupe = dedupeCondition(input)
      if (dedupe !== undefined) {
        const existing = await db.select().from(incidents).where(dedupe).limit(1)
        const row = existing[0]
        if (row !== undefined) return accumulate(input, row)
      }

      const insertRow: typeof incidents.$inferInsert = {
        incidentId: input.incidentId,
        createdAt: input.createdAt,
        lastSeenAt: input.lastSeenAt,
        occurrenceCount: 1,
        status: "open",
        stage: input.stage,
        errorCode: input.errorCode,
        turnId: input.turnId?.trim() || null,
        messageId: input.messageId?.trim() || null,
        conversationId: input.conversationId?.trim() || null,
        subject: input.subject?.trim() ?? "",
        projectId: input.projectId?.trim() || null,
        taskId: input.taskId?.trim() || null,
        runId: input.runId?.trim() || null,
        stepId: input.stepId?.trim() || null,
        toolName: input.toolName?.trim() || null,
        summary: input.summary ?? "",
        detail: (input.detail ?? {}) as Record<string, unknown>,
        appVersion: input.appVersion?.trim() || null,
      }
      try {
        const inserted = await db.insert(incidents).values(insertRow).returning()
        const row = inserted[0]
        if (row === undefined) throw new Error("incident insert returned no row")
        return toRecord(row)
      } catch (err) {
        // Concurrent writer won the dedupe key — accumulate instead of failing.
        if (dedupe !== undefined) {
          const existing = await db.select().from(incidents).where(dedupe).limit(1)
          const row = existing[0]
          if (row !== undefined) return accumulate(input, row)
        }
        throw err
      }
    },

    async getById(incidentId) {
      const rows = await db
        .select()
        .from(incidents)
        .where(eq(incidents.incidentId, incidentId))
        .limit(1)
      return rows[0] === undefined ? null : toRecord(rows[0])
    },

    async findLastOpen(subject, sinceMs) {
      const rows = await db
        .select()
        .from(incidents)
        .where(
          and(
            eq(incidents.subject, subject),
            eq(incidents.status, "open"),
            gte(incidents.createdAt, new Date(sinceMs)),
          ),
        )
        .orderBy(desc(incidents.lastSeenAt))
        .limit(1)
      return rows[0] === undefined ? null : toRecord(rows[0])
    },

    async list(filter = {}) {
      const limit = filter.limit ?? 50
      if (limit <= 0) return []
      const conditions = [
        filter.subject ? eq(incidents.subject, filter.subject) : undefined,
        filter.conversationId ? eq(incidents.conversationId, filter.conversationId) : undefined,
        filter.stage ? eq(incidents.stage, filter.stage) : undefined,
        filter.status ? eq(incidents.status, filter.status) : undefined,
        filter.sinceMs === undefined
          ? undefined
          : gte(incidents.createdAt, new Date(filter.sinceMs)),
      ].filter((value): value is NonNullable<typeof value> => value !== undefined)
      const rows = await db
        .select()
        .from(incidents)
        .where(conditions.length === 0 ? undefined : and(...conditions))
        .orderBy(desc(incidents.lastSeenAt))
        .limit(limit)
      return rows.map(toRecord)
    },

    async stats(filter = {}) {
      const topLimit = Math.max(1, filter.topLimit ?? 10)
      const conditions = [
        filter.sinceMs === undefined
          ? undefined
          : gte(incidents.createdAt, new Date(filter.sinceMs)),
        filter.subject ? eq(incidents.subject, filter.subject) : undefined,
        filter.stage ? eq(incidents.stage, filter.stage) : undefined,
        filter.errorCode ? eq(incidents.errorCode, filter.errorCode) : undefined,
      ].filter((value): value is NonNullable<typeof value> => value !== undefined)
      const where = conditions.length === 0 ? undefined : and(...conditions)
      const occurrences = sql<number>`coalesce(sum(${incidents.occurrenceCount}), 0)::int`

      const totalRows = await db.select({ count: occurrences }).from(incidents).where(where)
      const byErrorCode = await db
        .select({ key: incidents.errorCode, count: occurrences })
        .from(incidents)
        .where(where)
        .groupBy(incidents.errorCode)
        .orderBy(desc(occurrences))
        .limit(topLimit)
      const byStage = await db
        .select({ key: incidents.stage, count: occurrences })
        .from(incidents)
        .where(where)
        .groupBy(incidents.stage)
        .orderBy(desc(occurrences))
        .limit(topLimit)
      const byAppVersion = await db
        .select({ key: incidents.appVersion, count: occurrences })
        .from(incidents)
        .where(where)
        .groupBy(incidents.appVersion)
        .orderBy(desc(occurrences))
        .limit(topLimit)

      return {
        total: totalRows[0]?.count ?? 0,
        byErrorCode,
        byStage,
        byAppVersion: byAppVersion.map((row) => ({
          key: row.key ?? "unknown",
          count: row.count,
        })),
      }
    },

    async prune(input) {
      const nowMs = input.nowMs ?? Date.now()
      const cutoff = new Date(nowMs - input.retentionDays * DAY_MS)
      const deleted = await db.delete(incidents).where(lt(incidents.createdAt, cutoff)).returning()
      return deleted.length
    },
  }
}
