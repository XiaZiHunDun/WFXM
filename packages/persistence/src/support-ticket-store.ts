import { and, desc, eq, gte, isNull, lt, or } from "drizzle-orm"
import type { ButlerDb } from "./db.js"
import { supportTickets } from "./schema.js"

/** 用户反馈状态：open 待处理，closed 已关闭。 */
export type SupportTicketStatus = "open" | "closed"

export interface SupportTicket {
  readonly ticketId: string
  readonly incidentId: string | null
  readonly subject: string
  readonly note: string
  readonly status: SupportTicketStatus
  readonly createdAt: Date
  readonly closedAt: Date | null
}

export interface SupportTicketInput {
  readonly ticketId: string
  readonly incidentId?: string | null
  readonly subject?: string
  readonly note?: string
  readonly createdAt: Date
}

export interface SupportTicketListFilter {
  readonly subject?: string
  readonly incidentId?: string
  readonly status?: SupportTicketStatus
  /** Inclusive lower bound on `createdAt` (epoch ms). */
  readonly sinceMs?: number
  readonly limit?: number
}

export interface SupportTicketStore {
  readonly create: (input: SupportTicketInput) => Promise<SupportTicket>
  readonly getById: (ticketId: string) => Promise<SupportTicket | null>
  /** 同一 incident（可再按 owner 收窄）最近一条未关闭反馈。 */
  readonly findOpenByIncident: (
    incidentId: string,
    subject?: string,
  ) => Promise<SupportTicket | null>
  readonly list: (filter?: SupportTicketListFilter) => Promise<readonly SupportTicket[]>
  /** 清理超过保留期的已关闭反馈；返回删除条数。 */
  readonly pruneClosed: (input: {
    readonly retentionDays: number
    readonly nowMs?: number
  }) => Promise<number>
}

const DAY_MS = 24 * 60 * 60 * 1000

function toRecord(row: typeof supportTickets.$inferSelect): SupportTicket {
  return {
    ticketId: row.ticketId,
    incidentId: row.incidentId,
    subject: row.subject,
    note: row.note,
    status: row.status as SupportTicketStatus,
    createdAt: row.createdAt,
    closedAt: row.closedAt,
  }
}

export function createSupportTicketStore(db: ButlerDb): SupportTicketStore {
  return {
    async create(input) {
      const inserted = await db
        .insert(supportTickets)
        .values({
          ticketId: input.ticketId,
          incidentId: input.incidentId?.trim() || null,
          subject: input.subject?.trim() ?? "",
          note: input.note ?? "",
          status: "open",
          createdAt: input.createdAt,
        })
        .returning()
      const row = inserted[0]
      if (row === undefined) throw new Error("support ticket insert returned no row")
      return toRecord(row)
    },

    async getById(ticketId) {
      const rows = await db
        .select()
        .from(supportTickets)
        .where(eq(supportTickets.ticketId, ticketId))
        .limit(1)
      return rows[0] === undefined ? null : toRecord(rows[0])
    },

    async findOpenByIncident(incidentId, subject) {
      const conditions = [
        eq(supportTickets.incidentId, incidentId),
        eq(supportTickets.status, "open"),
        subject === undefined ? undefined : eq(supportTickets.subject, subject),
      ].filter((value): value is NonNullable<typeof value> => value !== undefined)
      const rows = await db
        .select()
        .from(supportTickets)
        .where(and(...conditions))
        .orderBy(desc(supportTickets.createdAt))
        .limit(1)
      return rows[0] === undefined ? null : toRecord(rows[0])
    },

    async list(filter = {}) {
      const limit = filter.limit ?? 50
      if (limit <= 0) return []
      const conditions = [
        filter.subject ? eq(supportTickets.subject, filter.subject) : undefined,
        filter.incidentId ? eq(supportTickets.incidentId, filter.incidentId) : undefined,
        filter.status ? eq(supportTickets.status, filter.status) : undefined,
        filter.sinceMs === undefined
          ? undefined
          : gte(supportTickets.createdAt, new Date(filter.sinceMs)),
      ].filter((value): value is NonNullable<typeof value> => value !== undefined)
      const rows = await db
        .select()
        .from(supportTickets)
        .where(conditions.length === 0 ? undefined : and(...conditions))
        .orderBy(desc(supportTickets.createdAt))
        .limit(limit)
      return rows.map(toRecord)
    },

    async pruneClosed(input) {
      const nowMs = input.nowMs ?? Date.now()
      const cutoff = new Date(nowMs - input.retentionDays * DAY_MS)
      const deleted = await db
        .delete(supportTickets)
        .where(
          and(
            eq(supportTickets.status, "closed"),
            or(
              lt(supportTickets.closedAt, cutoff),
              and(isNull(supportTickets.closedAt), lt(supportTickets.createdAt, cutoff)),
            ),
          ),
        )
        .returning()
      return deleted.length
    },
  }
}
