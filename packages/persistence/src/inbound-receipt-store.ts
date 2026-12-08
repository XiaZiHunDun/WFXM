import { and, eq, sql } from "drizzle-orm"
import { createHash } from "node:crypto"
import type { ButlerDb } from "./db.js"
import { inboundReceipts } from "./schema.js"

export type InboundReceiptStatus = "processing" | "completed" | "failed"

/** JSON values accepted by the receipt store; HTTP bodies are JSON objects. */
export type InboundResponseBody = Readonly<Record<string, unknown>>

export interface CompletedInboundResponse {
  readonly requestHash: string | null
  readonly status: number
  readonly body: InboundResponseBody
  readonly responseHash: string | null
  readonly route: string | null
  readonly completedAt: Date | null
}

export type ClaimInboundReceiptResult =
  | { readonly _tag: "claimed"; readonly owner: string; readonly attempt: number }
  | { readonly _tag: "completed"; readonly response: CompletedInboundResponse }
  | { readonly _tag: "processing"; readonly leaseUntil: Date | null }
  | { readonly _tag: "conflict"; readonly requestHash: string | null }

export interface ClaimInboundReceiptInput {
  readonly channel: string
  readonly messageId: string
  readonly conversationId: string
  readonly requestHash: string
  readonly owner: string
  readonly leaseMs: number
  readonly now?: Date
}

export interface CompleteInboundReceiptInput {
  readonly channel: string
  readonly messageId: string
  readonly owner: string
  readonly responseStatus: number
  readonly responseBody: InboundResponseBody
  readonly route?: string
  readonly now?: Date
}

export interface InboundReceiptStore {
  /** Fast completed-response lookup after the per-process dedupe cache hits. */
  readonly findCompleted: (input: {
    readonly channel: string
    readonly messageId: string
  }) => Promise<CompletedInboundResponse | null>
  /** Atomically insert or reclaim a failed/expired receipt. */
  readonly claim: (input: ClaimInboundReceiptInput) => Promise<ClaimInboundReceiptResult>
  /** Extend a live lease. Returns false if ownership was already lost. */
  readonly heartbeat: (input: {
    readonly channel: string
    readonly messageId: string
    readonly owner: string
    readonly leaseMs: number
    readonly now?: Date
  }) => Promise<boolean>
  /** Persist the exact JSON response. Only the current owner may complete. */
  readonly complete: (input: CompleteInboundReceiptInput) => Promise<boolean>
  /** Release a failed attempt for immediate retry. */
  readonly fail: (input: {
    readonly channel: string
    readonly messageId: string
    readonly owner: string
    readonly now?: Date
  }) => Promise<boolean>
}

export function hashInboundReceiptPart(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function toCompletedResponse(
  row: typeof inboundReceipts.$inferSelect,
): CompletedInboundResponse | null {
  if (
    row.status !== "completed" ||
    row.responseStatus === null ||
    row.responseJson === null ||
    typeof row.responseJson !== "object" ||
    Array.isArray(row.responseJson)
  ) {
    return null
  }
  return {
    requestHash: row.requestHash,
    status: row.responseStatus,
    body: row.responseJson as InboundResponseBody,
    responseHash: row.responseHash,
    route: row.route,
    completedAt: row.completedAt,
  }
}

export function createInboundReceiptStore(db: ButlerDb): InboundReceiptStore {
  return {
    async findCompleted(input) {
      const rows = await db
        .select()
        .from(inboundReceipts)
        .where(
          and(
            eq(inboundReceipts.channel, input.channel),
            eq(inboundReceipts.messageId, input.messageId),
            eq(inboundReceipts.status, "completed"),
          ),
        )
        .limit(1)
      return rows[0] === undefined ? null : toCompletedResponse(rows[0])
    },

    async claim(input) {
      const now = input.now ?? new Date()
      const leaseUntil = new Date(now.getTime() + input.leaseMs)
      const common = {
        channel: input.channel,
        messageId: input.messageId,
      } as const

      const inserted = await db
        .insert(inboundReceipts)
        .values({
          ...common,
          conversationId: input.conversationId,
          status: "processing",
          requestHash: input.requestHash,
          responseStatus: null,
          responseJson: null,
          responseHash: null,
          route: null,
          leaseOwner: input.owner,
          leaseUntil,
          attemptCount: 1,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        })
        .onConflictDoNothing()
        .returning()
      if (inserted[0] !== undefined) {
        return { _tag: "claimed", owner: input.owner, attempt: 1 }
      }

      const reclaimed = await db
        .update(inboundReceipts)
        .set({
          conversationId: input.conversationId,
          status: "processing",
          responseStatus: null,
          responseJson: null,
          responseHash: null,
          route: null,
          leaseOwner: input.owner,
          leaseUntil,
          attemptCount: sql`${inboundReceipts.attemptCount} + 1`,
          updatedAt: now,
          completedAt: null,
        })
        .where(
          and(
            eq(inboundReceipts.channel, input.channel),
            eq(inboundReceipts.messageId, input.messageId),
            eq(inboundReceipts.requestHash, input.requestHash),
            sql`(
              ${inboundReceipts.status} = 'failed'
              OR (
                ${inboundReceipts.status} = 'processing'
                AND (${inboundReceipts.leaseUntil} IS NULL OR ${inboundReceipts.leaseUntil} <= ${now})
              )
              OR (
                ${inboundReceipts.status} = 'completed'
                AND (${inboundReceipts.responseJson} IS NULL OR ${inboundReceipts.responseStatus} IS NULL)
              )
            )`,
          ),
        )
        .returning()
      const claimed = reclaimed[0]
      if (claimed !== undefined) {
        return { _tag: "claimed", owner: input.owner, attempt: claimed.attemptCount }
      }

      const rows = await db
        .select()
        .from(inboundReceipts)
        .where(
          and(
            eq(inboundReceipts.channel, input.channel),
            eq(inboundReceipts.messageId, input.messageId),
          ),
        )
        .limit(1)
      const row = rows[0]
      if (row === undefined) throw new Error("inbound receipt disappeared during claim")
      if (row.requestHash !== input.requestHash) {
        return { _tag: "conflict", requestHash: row.requestHash }
      }
      const completed = toCompletedResponse(row)
      if (completed !== null) return { _tag: "completed", response: completed }
      return { _tag: "processing", leaseUntil: row.leaseUntil }
    },

    async heartbeat(input) {
      const now = input.now ?? new Date()
      const leaseUntil = new Date(now.getTime() + input.leaseMs)
      const rows = await db
        .update(inboundReceipts)
        .set({ leaseUntil, updatedAt: now })
        .where(
          and(
            eq(inboundReceipts.channel, input.channel),
            eq(inboundReceipts.messageId, input.messageId),
            eq(inboundReceipts.status, "processing"),
            eq(inboundReceipts.leaseOwner, input.owner),
          ),
        )
        .returning()
      return rows.length > 0
    },

    async complete(input) {
      const now = input.now ?? new Date()
      const responseHash = hashInboundReceiptPart(input.responseBody)
      const rows = await db
        .update(inboundReceipts)
        .set({
          status: "completed",
          responseStatus: input.responseStatus,
          responseJson: input.responseBody,
          responseHash,
          route: input.route ?? null,
          leaseOwner: null,
          leaseUntil: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(
          and(
            eq(inboundReceipts.channel, input.channel),
            eq(inboundReceipts.messageId, input.messageId),
            eq(inboundReceipts.status, "processing"),
            eq(inboundReceipts.leaseOwner, input.owner),
          ),
        )
        .returning()
      return rows.length > 0
    },

    async fail(input) {
      const now = input.now ?? new Date()
      const rows = await db
        .update(inboundReceipts)
        .set({
          status: "failed",
          leaseOwner: null,
          leaseUntil: null,
          updatedAt: now,
          completedAt: null,
        })
        .where(
          and(
            eq(inboundReceipts.channel, input.channel),
            eq(inboundReceipts.messageId, input.messageId),
            eq(inboundReceipts.status, "processing"),
            eq(inboundReceipts.leaseOwner, input.owner),
          ),
        )
        .returning()
      return rows.length > 0
    },
  }
}
