import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm"
import type {
  DurableMemoryKind,
  DurableMemoryPayload,
  DurableMemoryPromotedBy,
  DurableMemoryProvenance,
  DurableMemoryRecord,
  DurableMemorySourceKind,
  DurableMemoryStatus,
} from "@butler/domain/knowledge/durable-memory.js"
import type { CandidateForPromote } from "@butler/domain/knowledge/auto-promote.js"
import { isSqliteDb, type ButlerDb } from "./db.js"
import { durableMemories } from "./schema.js"

export interface DurableMemoryStore {
  readonly create: (record: DurableMemoryRecord) => Promise<DurableMemoryRecord>
  readonly get: (memoryId: string) => Promise<DurableMemoryRecord | null>
  readonly update: (record: DurableMemoryRecord) => Promise<DurableMemoryRecord>
  readonly delete: (memoryId: string) => Promise<boolean>
  readonly listBySubject: (input: {
    readonly subject: string
    readonly status?: DurableMemoryStatus
    readonly limit?: number
    readonly offset?: number
  }) => Promise<readonly DurableMemoryRecord[]>
  readonly countBySubject: (input: {
    readonly subject: string
    readonly status?: DurableMemoryStatus
  }) => Promise<number>
  /** G1: list candidates older than threshold (for expires cleanup). */
  readonly listExpiredCandidates: (input: {
    readonly olderThanMs: number
    readonly limit?: number
  }) => Promise<readonly { id: string; createdAt: Date }[]>
  /** G1: batch mark status='expired'; idempotent (no-op if not status='candidate'). */
  readonly markExpired: (
    ids: readonly string[],
  ) => Promise<readonly { id: string; updated: boolean }[]>
  /** G2: load recent memories for dedup candidate comparison (90d window by default). */
  readonly findCandidatesForDedup: (input: {
    readonly subject: string
    readonly statuses: readonly DurableMemoryStatus[]
    readonly recentMs: number
    readonly limit: number
  }) => Promise<readonly { id: string; content: string; status: DurableMemoryStatus }[]>
  /** G4: list candidates older than threshold for auto-promote sweep. */
  readonly findAutoPromoteCandidates: (input: {
    readonly now: Date
    readonly windowMs: number
    readonly limit: number
  }) => Promise<readonly CandidateForPromote[]>
  /** G4: batch mark status='confirmed' + promoted_by='sweeper' + promoted_at=now; idempotent (WHERE status='candidate'). */
  readonly markAutoPromoted: (input: {
    readonly ids: readonly string[]
    readonly now: Date
  }) => Promise<number>
  /** G4: rollback auto-promoted record to candidate. Returns null if not sweeper-promoted or not confirmed. */
  readonly rollbackAutoPromoted: (input: {
    readonly id: string
    readonly ownerId: string
    readonly reason: string | undefined
    readonly now: Date
  }) => Promise<{
    readonly id: string
    readonly status: "candidate"
    readonly updatedAt: number
    readonly rolledBackBy: string
    readonly rolledBackAt: number
    readonly rollbackReason: string | null
  } | null>
  /** Soft cascade helper when a source message is deleted. */
  readonly deleteBySourceMessageId: (messageId: string) => Promise<number>
  /** Cascade when a source document is deleted. */
  readonly deleteBySourceDocumentId: (documentId: string) => Promise<number>
  /** M7: subjects that still have mergeable confirmed rows. */
  readonly listConsolidationSubjects: (input: {
    readonly limit: number
  }) => Promise<readonly string[]>
  /** M7: atomically insert consolidation candidate + archive sources. */
  readonly applyConsolidation: (input: {
    readonly proposal: DurableMemoryRecord
    readonly archiveIds: readonly string[]
  }) => Promise<{ readonly archived: number }>
}

function toRecord(row: typeof durableMemories.$inferSelect): DurableMemoryRecord {
  return {
    id: row.memoryId,
    subject: row.subject,
    content: row.content,
    sourceKind: row.sourceKind as DurableMemorySourceKind,
    status: row.status as DurableMemoryStatus,
    confidence: row.confidence,
    provenance: (row.provenance ?? {}) as DurableMemoryProvenance,
    expiresAt: row.expiresAt ? row.expiresAt.getTime() : null,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
    confirmedAt: row.confirmedAt ? row.confirmedAt.getTime() : null,
    promotedBy: row.promotedBy as DurableMemoryPromotedBy | null,
    promotedAt: row.promotedAt ? row.promotedAt.getTime() : null,
    rolledBackBy: row.rolledBackBy,
    rolledBackAt: row.rolledBackAt ? row.rolledBackAt.getTime() : null,
    rollbackReason: row.rollbackReason,
    memoryKind: (row.memoryKind ?? "legacy") as DurableMemoryKind,
    canonicalKey: row.canonicalKey ?? null,
    payload: (row.payload ?? null) as DurableMemoryPayload | null,
    supersedesMemoryId: row.supersedesMemoryId ?? null,
    consolidatedIntoMemoryId: row.consolidatedIntoMemoryId ?? null,
  }
}

export function createDurableMemoryStore(db: ButlerDb): DurableMemoryStore {
  const sqlite = isSqliteDb(db)
  return {
    async create(record) {
      await db.insert(durableMemories).values({
        memoryId: record.id,
        subject: record.subject,
        content: record.content,
        sourceKind: record.sourceKind,
        status: record.status,
        confidence: record.confidence,
        provenance: record.provenance,
        expiresAt: record.expiresAt !== null ? new Date(record.expiresAt) : null,
        createdAt: new Date(record.createdAt),
        updatedAt: new Date(record.updatedAt),
        confirmedAt: record.confirmedAt !== null ? new Date(record.confirmedAt) : null,
        memoryKind: record.memoryKind,
        canonicalKey: record.canonicalKey,
        payload: record.payload,
        supersedesMemoryId: record.supersedesMemoryId,
        consolidatedIntoMemoryId: record.consolidatedIntoMemoryId,
      })
      return record
    },

    async get(memoryId) {
      const rows = await db
        .select()
        .from(durableMemories)
        .where(eq(durableMemories.memoryId, memoryId))
        .limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async update(record) {
      await db
        .update(durableMemories)
        .set({
          content: record.content,
          status: record.status,
          confidence: record.confidence,
          provenance: record.provenance,
          expiresAt: record.expiresAt !== null ? new Date(record.expiresAt) : null,
          updatedAt: new Date(record.updatedAt),
          confirmedAt: record.confirmedAt !== null ? new Date(record.confirmedAt) : null,
          memoryKind: record.memoryKind,
          canonicalKey: record.canonicalKey,
          payload: record.payload,
          supersedesMemoryId: record.supersedesMemoryId,
          consolidatedIntoMemoryId: record.consolidatedIntoMemoryId,
        })
        .where(eq(durableMemories.memoryId, record.id))
      return record
    },

    async delete(memoryId) {
      const deleted = await db
        .delete(durableMemories)
        .where(eq(durableMemories.memoryId, memoryId))
        .returning()
      return deleted.length > 0
    },

    async listBySubject(input) {
      const limit = input.limit ?? 50
      const offset = input.offset ?? 0
      const rows = input.status
        ? await db
            .select()
            .from(durableMemories)
            .where(
              and(
                eq(durableMemories.subject, input.subject),
                eq(durableMemories.status, input.status),
              ),
            )
            .orderBy(desc(durableMemories.updatedAt))
            .limit(limit)
            .offset(offset)
        : await db
            .select()
            .from(durableMemories)
            .where(eq(durableMemories.subject, input.subject))
            .orderBy(desc(durableMemories.updatedAt))
            .limit(limit)
            .offset(offset)
      return rows.map(toRecord)
    },

    async countBySubject(input) {
      const rows = input.status
        ? await db
            .select({ count: sql<number>`cast(count(*) as integer)` })
            .from(durableMemories)
            .where(
              and(
                eq(durableMemories.subject, input.subject),
                eq(durableMemories.status, input.status),
              ),
            )
        : await db
            .select({ count: sql<number>`cast(count(*) as integer)` })
            .from(durableMemories)
            .where(eq(durableMemories.subject, input.subject))
      return rows[0]?.count ?? 0
    },

    async listExpiredCandidates(input) {
      const limit = input.limit ?? 1000
      const rows = await db
        .select({
          memoryId: durableMemories.memoryId,
          createdAt: durableMemories.createdAt,
        })
        .from(durableMemories)
        .where(
          and(
            eq(durableMemories.status, "candidate"),
            lt(durableMemories.createdAt, new Date(input.olderThanMs)),
          ),
        )
        .orderBy(durableMemories.createdAt)
        .limit(limit)
      return rows.map((r) => ({ id: r.memoryId, createdAt: r.createdAt }))
    },

    async markExpired(ids) {
      const results: { id: string; updated: boolean }[] = []
      for (const id of ids) {
        const updated = await db
          .update(durableMemories)
          .set({ status: "expired", updatedAt: new Date() })
          .where(and(eq(durableMemories.memoryId, id), eq(durableMemories.status, "candidate")))
          .returning()
        results.push({ id, updated: updated.length > 0 })
      }
      return results
    },

    async findCandidatesForDedup(input) {
      const rows = await db
        .select({
          memoryId: durableMemories.memoryId,
          content: durableMemories.content,
          status: durableMemories.status,
        })
        .from(durableMemories)
        .where(
          and(
            eq(durableMemories.subject, input.subject),
            inArray(durableMemories.status, [...input.statuses]),
            gte(durableMemories.createdAt, new Date(Date.now() - input.recentMs)),
          ),
        )
        .orderBy(desc(durableMemories.createdAt))
        .limit(input.limit)
      return rows.map((r) => ({
        id: r.memoryId,
        content: r.content,
        status: r.status as DurableMemoryStatus,
      }))
    },

    async findAutoPromoteCandidates(input) {
      const cutoff = new Date(input.now.getTime() - input.windowMs)
      const rows = await db
        .select({
          id: durableMemories.memoryId,
          subject: durableMemories.subject,
          content: durableMemories.content,
          createdAt: durableMemories.createdAt,
          sourceKind: durableMemories.sourceKind,
          provenance: durableMemories.provenance,
        })
        .from(durableMemories)
        .where(and(eq(durableMemories.status, "candidate"), lt(durableMemories.createdAt, cutoff)))
        .orderBy(asc(durableMemories.createdAt))
        .limit(input.limit)
      return rows.map((row) => {
        const prov = (row.provenance ?? {}) as { note?: string }
        return {
          id: row.id,
          subject: row.subject,
          content: row.content,
          createdAt: row.createdAt,
          sourceKind: row.sourceKind as DurableMemorySourceKind,
          ...(typeof prov.note === "string" ? { provenanceNote: prov.note } : {}),
        }
      })
    },

    async markAutoPromoted(input) {
      if (input.ids.length === 0) return 0
      const updated = await db
        .update(durableMemories)
        .set({
          status: "confirmed",
          updatedAt: input.now,
          promotedBy: "sweeper",
          promotedAt: input.now,
          confirmedAt: input.now,
        })
        .where(
          and(
            inArray(durableMemories.memoryId, input.ids as string[]),
            eq(durableMemories.status, "candidate"),
          ),
        )
        .returning()
      return updated.length
    },

    async rollbackAutoPromoted(input) {
      const updated = await db
        .update(durableMemories)
        .set({
          status: "candidate",
          updatedAt: input.now,
          rolledBackBy: input.ownerId,
          rolledBackAt: input.now,
          rollbackReason: input.reason ?? null,
        })
        .where(
          and(
            eq(durableMemories.memoryId, input.id),
            eq(durableMemories.status, "confirmed"),
            eq(durableMemories.promotedBy, "sweeper"),
          ),
        )
        .returning()
      const row = updated[0]
      if (!row) return null
      return {
        id: row.memoryId,
        status: "candidate" as const,
        updatedAt: row.updatedAt.getTime(),
        rolledBackBy: row.rolledBackBy ?? input.ownerId,
        rolledBackAt: row.rolledBackAt?.getTime() ?? input.now.getTime(),
        rollbackReason: row.rollbackReason,
      }
    },

    async deleteBySourceMessageId(messageId) {
      const deleted = await db
        .delete(durableMemories)
        .where(
          sqlite
            ? sql`json_extract(${durableMemories.provenance}, '$.messageId') = ${messageId}`
            : sql`${durableMemories.provenance}->>'messageId' = ${messageId}`,
        )
        .returning()
      return deleted.length
    },

    async deleteBySourceDocumentId(documentId) {
      const deleted = await db
        .delete(durableMemories)
        .where(
          sqlite
            ? sql`json_extract(${durableMemories.provenance}, '$.documentId') = ${documentId}`
            : sql`${durableMemories.provenance}->>'documentId' = ${documentId}`,
        )
        .returning()
      return deleted.length
    },

    async listConsolidationSubjects(input) {
      const rows = await db
        .selectDistinct({ subject: durableMemories.subject })
        .from(durableMemories)
        .where(
          and(
            eq(durableMemories.status, "confirmed"),
            isNull(durableMemories.consolidatedIntoMemoryId),
            ne(durableMemories.memoryKind, "profile_slot"),
          ),
        )
        .limit(input.limit)
      return rows.map((row) => row.subject)
    },

    async applyConsolidation(input) {
      const { proposal, archiveIds } = input
      if (archiveIds.length === 0) return { archived: 0 }
      let archived = 0
      await db.transaction(async (tx) => {
        await tx.insert(durableMemories).values({
          memoryId: proposal.id,
          subject: proposal.subject,
          content: proposal.content,
          sourceKind: proposal.sourceKind,
          status: proposal.status,
          confidence: proposal.confidence,
          provenance: proposal.provenance,
          expiresAt: proposal.expiresAt !== null ? new Date(proposal.expiresAt) : null,
          createdAt: new Date(proposal.createdAt),
          updatedAt: new Date(proposal.updatedAt),
          confirmedAt: null,
          memoryKind: proposal.memoryKind,
          canonicalKey: proposal.canonicalKey,
          payload: proposal.payload,
          supersedesMemoryId: proposal.supersedesMemoryId,
          consolidatedIntoMemoryId: null,
        })
        const updated = await tx
          .update(durableMemories)
          .set({
            status: "consolidated",
            consolidatedIntoMemoryId: proposal.id,
            updatedAt: new Date(proposal.updatedAt),
          })
          .where(
            and(
              inArray(durableMemories.memoryId, [...archiveIds]),
              eq(durableMemories.status, "confirmed"),
              isNull(durableMemories.consolidatedIntoMemoryId),
            ),
          )
          .returning()
        archived = updated.length
      })
      return { archived }
    },
  }
}
