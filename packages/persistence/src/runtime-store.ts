import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, isNotNull, sql } from "drizzle-orm"
import type { ScopedGrantRecord } from "@butler/domain/governance/types.js"
import { grantMatchesAction, type ActionRequest } from "@butler/domain/governance/types.js"
import { scopedGrantScopeTargetsMcpServer } from "@butler/domain/governance/mcp-tool-capability.js"
import {
  ACTIVE_MAIN_RUN_STATUSES,
  inferProjectIdFromConversationId,
  type AuditEventRecord,
  type RunStatus,
  type RuntimeStore,
  type StepKind,
  type StepStatus,
  type StoredConversation,
  type StoredMessage,
  type StoredRun,
  type StoredStep,
  type TriggerSource,
} from "@butler/domain/runtime.js"
import { isSqliteDb, type ButlerDb } from "./db.js"
import { auditEvents, conversations, messages, runs, scopedGrants, steps } from "./schema.js"
import { redactTraceValue } from "@butler/domain/observability/local-trace.js"

/**
 * Durable context artifact (transcript) — P2 secret scan.
 * Message content is always scanned+redacted before persisting so secrets never
 * land in the durable transcript; the live loop still reads raw in-memory output.
 */
function redactStoredContent(
  content: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return redactTraceValue(content, 0) as Readonly<Record<string, unknown>>
}

export class RuntimeVersionConflictError extends Error {
  constructor(
    public readonly runId: string,
    public readonly expectedVersion: number,
  ) {
    super(`runtime version conflict on run ${runId} at expected version ${expectedVersion}`)
  }
}

function toStoredRun(row: typeof runs.$inferSelect): StoredRun {
  return {
    id: row.runId,
    conversationId: row.conversationId,
    parentRunId: row.parentRunId,
    triggerSource: row.triggerSource as TriggerSource,
    idempotencyKey: row.idempotencyKey,
    subject: row.subject,
    goal: row.goal,
    budget: row.budget as Readonly<Record<string, unknown>>,
    deadline: row.deadline,
    status: row.status as RunStatus,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function toStoredStep(row: typeof steps.$inferSelect): StoredStep {
  return {
    id: row.stepId,
    runId: row.runId,
    kind: row.kind as StepKind,
    status: row.status as StepStatus,
    input: row.input as Readonly<Record<string, unknown>>,
    output: (row.output as Readonly<Record<string, unknown>> | null) ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function toScopedGrant(row: typeof scopedGrants.$inferSelect): ScopedGrantRecord {
  const scope = row.scope as {
    readonly paths?: readonly string[]
    readonly network?: "deny" | "allow"
    readonly networkHosts?: readonly string[]
    readonly maxUses?: number
    readonly digest?: string
    readonly mcp?: { readonly serverId: string; readonly toolName: string }
    /** Legacy backfill fallback only; new rows never set this. */
    readonly capabilities?: readonly string[]
  }
  // D2.2: capability column is source-of-truth; legacy rows (pre-migration) may still have
  // scope.capabilities as a string array — fall back to index 0 if column is NULL.
  const legacyCapability =
    Array.isArray(scope.capabilities) && scope.capabilities.length > 0 ? scope.capabilities[0] : ""
  return {
    id: row.grantId,
    capability: row.capability ?? legacyCapability,
    runId: row.runId,
    subject: row.subject,
    scope: {
      ...(scope.paths ? { paths: scope.paths } : {}),
      ...(scope.network ? { network: scope.network } : {}),
      ...(scope.networkHosts ? { networkHosts: scope.networkHosts } : {}),
      ...(scope.maxUses !== undefined ? { maxUses: scope.maxUses } : {}),
      ...(scope.digest ? { digest: scope.digest } : {}),
      ...(scope.mcp ? { mcp: scope.mcp } : {}),
    },
    remainingUses: row.remainingUses,
    expiresAtMs: row.expiresAt.getTime(),
    createdAtMs: row.createdAt.getTime(),
    delegable: row.delegable ?? false,
    approvalId: row.approvalId ?? null,
    sandboxProfile: row.sandboxProfile ?? null,
    networkAllowlist: Array.isArray(row.networkAllowlist) ? row.networkAllowlist : null,
  }
}

function toStoredMessage(row: typeof messages.$inferSelect): StoredMessage {
  return {
    id: row.messageId,
    conversationId: row.conversationId,
    role: row.role as StoredMessage["role"],
    content: row.content as Readonly<Record<string, unknown>>,
    triggerSource: (row.triggerSource as TriggerSource | null) ?? null,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt,
  }
}

function toAuditEventRecord(row: typeof auditEvents.$inferSelect): AuditEventRecord {
  return {
    auditId: row.auditId,
    runId: row.runId,
    conversationId: row.conversationId,
    action: row.action,
    subject: row.subject,
    detail: row.detail as Readonly<Record<string, unknown>>,
    createdAt: row.createdAt,
    correlationId: row.correlationId ?? null,
    // D71 T1 (audit #12 CQ-009): actor column replaces the overloaded
    // subject='owner' sentinel pattern. Defaults to 'owner' per the
    // migration backfill when column was added.
    actor: row.actor,
  }
}

export function createRuntimeStore(db: ButlerDb): RuntimeStore {
  // D60 T3.3 (audit #2 F-07): single local type alias for Drizzle's tx
  // parameter. Used at all `*InTx` adapter sites below; previously
  // duplicated as a bespoke conditional type at 2 sites.
  type DbTx = Parameters<typeof db.transaction>[0] extends (tx: infer T) => unknown ? T : never
  const sqlite = isSqliteDb(db)
  return {
    async createConversationWithUserMessage(input) {
      const existing = await db
        .select()
        .from(messages)
        .where(eq(messages.idempotencyKey, input.idempotencyKey))
        .limit(1)
      const hit = existing[0]
      if (hit) {
        return { conversationId: hit.conversationId, messageId: hit.messageId }
      }

      // D56 F9 (audit-driven fix): conversation upsert + message insert must be
      // atomic. Without the transaction wrapper, a message insert failure (PK
      // collision, FK violation, race) leaves an orphan conversation row that
      // idempotency replay returns forever without recreating the message.
      await db.transaction(async (tx) => {
        const existingConv = await tx
          .select()
          .from(conversations)
          .where(eq(conversations.conversationId, input.conversationId))
          .limit(1)
        if (!existingConv[0]) {
          const projectId =
            input.projectId ?? inferProjectIdFromConversationId(input.conversationId)
          await tx.insert(conversations).values({
            conversationId: input.conversationId,
            projectId,
            subject: input.subject,
            createdAt: input.createdAt,
            updatedAt: input.createdAt,
          })
        } else {
          const projectId =
            input.projectId ??
            existingConv[0].projectId ??
            inferProjectIdFromConversationId(input.conversationId)
          await tx
            .update(conversations)
            .set({ updatedAt: input.createdAt, subject: input.subject, projectId })
            .where(eq(conversations.conversationId, input.conversationId))
        }
        await tx.insert(messages).values({
          messageId: input.messageId,
          conversationId: input.conversationId,
          role: "user",
          content: redactStoredContent(input.content),
          triggerSource: input.triggerSource,
          idempotencyKey: input.idempotencyKey,
          createdAt: input.createdAt,
        })
      })
      return { conversationId: input.conversationId, messageId: input.messageId }
    },

    async createRun(input) {
      const existing = await db
        .select()
        .from(runs)
        .where(eq(runs.idempotencyKey, input.idempotencyKey))
        .limit(1)
      const hit = existing[0]
      if (hit) {
        return toStoredRun(hit)
      }

      const [row] = await db
        .insert(runs)
        .values({
          runId: input.id,
          conversationId: input.conversationId,
          parentRunId: input.parentRunId,
          triggerSource: input.triggerSource,
          idempotencyKey: input.idempotencyKey,
          subject: input.subject,
          goal: input.goal,
          status: "queued",
          budget: input.budget,
          deadline: input.deadline,
          version: 1,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        })
        .returning()
      if (!row) {
        throw new Error("failed to create run")
      }
      return toStoredRun(row)
    },

    async transitionRunStatus(runId, expectedVersion, status, updatedAt) {
      const updated = await db
        .update(runs)
        .set({ status, version: expectedVersion + 1, updatedAt })
        .where(and(eq(runs.runId, runId), eq(runs.version, expectedVersion)))
        .returning()
      const row = updated[0]
      if (!row) {
        throw new RuntimeVersionConflictError(runId, expectedVersion)
      }
      return toStoredRun(row)
    },

    async createStep(input) {
      const [row] = await db
        .insert(steps)
        .values({
          stepId: input.id,
          runId: input.runId,
          kind: input.kind,
          status: input.status,
          input: input.input,
          output: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        })
        .returning()
      if (!row) {
        throw new Error("failed to create step")
      }
      return toStoredStep(row)
    },

    async listMessages(conversationId) {
      const rows = await db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, conversationId))
        .orderBy(asc(messages.createdAt))
      return rows.map(toStoredMessage)
    },

    async listConversationsByProject(input) {
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200)
      const offset = Math.max(input.offset ?? 0, 0)
      const rows = await db
        .select()
        .from(conversations)
        .where(eq(conversations.projectId, input.projectId.trim()))
        .orderBy(desc(conversations.updatedAt))
        .limit(limit)
        .offset(offset)
      return rows.map((row): StoredConversation => ({
        id: row.conversationId,
        projectId: row.projectId,
        subject: row.subject,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }))
    },

    async appendMessage(input) {
      if (input.idempotencyKey) {
        const existing = await db
          .select()
          .from(messages)
          .where(eq(messages.idempotencyKey, input.idempotencyKey))
          .limit(1)
        const hit = existing[0]
        if (hit) return toStoredMessage(hit)
      }
      await db.insert(messages).values({
        messageId: input.messageId,
        conversationId: input.conversationId,
        role: input.role,
        content: redactStoredContent(input.content),
        triggerSource: input.triggerSource,
        idempotencyKey: input.idempotencyKey,
        createdAt: input.createdAt,
      })
      const rows = await db
        .select()
        .from(messages)
        .where(eq(messages.messageId, input.messageId))
        .limit(1)
      const row = rows[0]
      if (!row) throw new Error("failed to append message")
      return toStoredMessage(row)
    },

    async getRun(runId) {
      const rows = await db.select().from(runs).where(eq(runs.runId, runId)).limit(1)
      const row = rows[0]
      return row ? toStoredRun(row) : null
    },

    async findActiveMainRun(conversationId) {
      const rows = await db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.conversationId, conversationId),
            isNull(runs.parentRunId),
            inArray(runs.status, [...ACTIVE_MAIN_RUN_STATUSES]),
          ),
        )
        .limit(1)
      const row = rows[0]
      return row ? toStoredRun(row) : null
    },

    async getStep(stepId) {
      const rows = await db.select().from(steps).where(eq(steps.stepId, stepId)).limit(1)
      const row = rows[0]
      return row ? toStoredStep(row) : null
    },

    async claimApprovalStep(stepId, subject) {
      const now = new Date()
      const claim = JSON.stringify({ claimedAt: now.toISOString(), claimedBy: subject })
      const claimed = await db
        .update(steps)
        .set({
          output: (sqlite
            ? sql`json_patch(coalesce(${steps.output}, '{}'), ${claim})`
            : sql`coalesce(${steps.output}, '{}'::jsonb) || ${claim}::jsonb`) as unknown as Record<
            string,
            unknown
          >,
          updatedAt: now,
        })
        .where(
          and(
            eq(steps.stepId, stepId),
            eq(steps.kind, "approval"),
            eq(steps.status, "waiting"),
            sqlite
              ? sql`json_extract(${steps.output}, '$.claimedAt') IS NULL`
              : sql`(${steps.output}->>'claimedAt') IS NULL`,
          ),
        )
        .returning()
      const row = claimed[0]
      return row ? toStoredStep(row) : null
    },

    async updateStep(input) {
      const patch: {
        status?: StepStatus
        output?: Record<string, unknown> | null
        updatedAt: Date
      } = { updatedAt: input.updatedAt }
      if (input.status !== undefined) patch.status = input.status
      if (input.output !== undefined) patch.output = input.output as Record<string, unknown> | null
      const updated = await db
        .update(steps)
        .set(patch)
        .where(eq(steps.stepId, input.stepId))
        .returning()
      const row = updated[0]
      if (!row) throw new Error(`step not found: ${input.stepId}`)
      return toStoredStep(row)
    },

    async listWaitingApprovalSteps() {
      const rows = await db
        .select()
        .from(steps)
        .where(and(eq(steps.kind, "approval"), eq(steps.status, "waiting")))
        .orderBy(asc(steps.createdAt))
      return rows.map(toStoredStep)
    },

    async listWaitingApprovalStepsForConversation(conversationId) {
      const rows = await db
        .select({ step: steps })
        .from(steps)
        .innerJoin(runs, eq(steps.runId, runs.runId))
        .where(
          and(
            eq(runs.conversationId, conversationId),
            eq(steps.kind, "approval"),
            eq(steps.status, "waiting"),
          ),
        )
        .orderBy(asc(steps.createdAt))
      return rows.map((row) => toStoredStep(row.step))
    },

    async createScopedGrant(input) {
      await db.insert(scopedGrants).values({
        grantId: input.grantId,
        runId: input.runId,
        subject: input.subject,
        capability: input.capability,
        scope: input.scope,
        remainingUses: input.remainingUses,
        expiresAt: input.expiresAt,
        createdAt: input.createdAt,
        delegable: input.delegable ?? false,
        approvalId: input.approvalId ?? null,
        sandboxProfile: input.sandboxProfile ?? null,
        networkAllowlist: input.networkAllowlist ?? null,
      })
      const rows = await db
        .select()
        .from(scopedGrants)
        .where(eq(scopedGrants.grantId, input.grantId))
        .limit(1)
      const row = rows[0]
      if (!row) throw new Error("failed to create scoped grant")
      return toScopedGrant(row)
    },

    async findActiveGrant(input) {
      const rows = await db
        .select()
        .from(scopedGrants)
        .where(
          and(
            eq(scopedGrants.runId, input.runId),
            eq(scopedGrants.subject, input.subject),
            eq(scopedGrants.capability, input.capability),
            gt(scopedGrants.expiresAt, input.now),
          ),
        )
        .orderBy(asc(scopedGrants.createdAt))
      for (const row of rows) {
        const grant = toScopedGrant(row)
        if (grant.remainingUses !== null && grant.remainingUses <= 0) continue
        if (input.resource !== undefined || input.digest !== undefined) {
          const probe: ActionRequest = {
            kind: "read",
            capability: input.capability,
            subject: input.subject,
            resource: input.resource ?? "",
            risk: "low",
            digest: input.digest ?? "",
            payload: {},
          }
          if (!grantMatchesAction(grant, probe)) continue
        }
        return grant
      }
      return null
    },

    async appendAuditEvent(input) {
      await db.insert(auditEvents).values({
        auditId: input.auditId,
        runId: input.runId,
        conversationId: input.conversationId,
        action: input.action,
        subject: input.subject,
        detail: redactTraceValue(input.detail, 0),
        createdAt: input.createdAt,
        // D63 T3 (audit #9 F-04): pass correlationId through. Nullable
        // for callers that don't thread it yet (existing emit sites);
        // the migration makes the column optional.
        correlationId: input.correlationId ?? null,
        // D71 T1 (audit #12 CQ-009): actor column. Defaults to 'owner'
        // for callers that don't thread it yet; preserves D70 T3 sentinel
        // behavior. Migration 0014 sets NOT NULL + backfills existing rows.
        actor: input.actor ?? "owner",
      })
    },

    async appendAuditEventInTx(tx, input) {
      // tx is a Drizzle tx (Pglite or NodePg). The `tx` parameter type is
      // `RuntimeTx = unknown` in the contract; we trust callers to pass a
      // Drizzle-compatible tx and cast locally via the DbTx alias above.
      // D69 T2 (audit #10 F-08): runtime guard — a non-Drizzle tx would
      // previously surface as a confusing Drizzle internal error. Throw a
      // typed diagnostic at the seam instead.
      if (
        tx === null ||
        typeof tx !== "object" ||
        typeof (tx as { insert?: unknown }).insert !== "function"
      ) {
        throw new TypeError("appendAuditEventInTx: tx must be a Drizzle-compatible transaction")
      }
      const t = tx as unknown as DbTx
      await t.insert(auditEvents).values({
        auditId: input.auditId,
        runId: input.runId,
        conversationId: input.conversationId,
        action: input.action,
        subject: input.subject,
        detail: redactTraceValue(input.detail, 0),
        createdAt: input.createdAt,
        // D63 T3 (audit #9 F-04): see appendAuditEvent above.
        correlationId: input.correlationId ?? null,
        // D71 T1 (audit #12 CQ-009): see appendAuditEvent above.
        actor: input.actor ?? "owner",
      })
    },

    async transitionRunStatusInTx(tx, runId, expectedVersion, to, updatedAt) {
      // D69 T2 (audit #10 F-08): same runtime guard as appendAuditEventInTx.
      if (
        tx === null ||
        typeof tx !== "object" ||
        typeof (tx as { update?: unknown }).update !== "function"
      ) {
        throw new TypeError("transitionRunStatusInTx: tx must be a Drizzle-compatible transaction")
      }
      const t = tx as unknown as DbTx
      const updated = await t
        .update(runs)
        .set({ status: to, version: expectedVersion + 1, updatedAt })
        .where(and(eq(runs.runId, runId), eq(runs.version, expectedVersion)))
        .returning()
      const row = updated[0]
      if (!row) {
        throw new RuntimeVersionConflictError(runId, expectedVersion)
      }
      return toStoredRun(row)
    },

    async withTransaction(fn) {
      return db.transaction(async (tx) => fn(tx))
    },

    async updateScopedGrantRemainingUses(grantId, remainingUses) {
      await db.update(scopedGrants).set({ remainingUses }).where(eq(scopedGrants.grantId, grantId))
    },

    async revokeScopedGrantsForMcpServer(serverId, now) {
      const rows = await db.select().from(scopedGrants).where(gt(scopedGrants.expiresAt, now))
      let revoked = 0
      for (const row of rows) {
        const grant = toScopedGrant(row)
        if (grant.remainingUses !== null && grant.remainingUses <= 0) {
          continue
        }
        if (!scopedGrantScopeTargetsMcpServer(grant.scope, serverId)) {
          continue
        }
        await db
          .update(scopedGrants)
          .set({ remainingUses: 0 })
          .where(eq(scopedGrants.grantId, row.grantId))
        revoked += 1
      }
      return revoked
    },

    async countActiveScopedGrantsForMcpServer(serverId, now) {
      const rows = await db.select().from(scopedGrants).where(gt(scopedGrants.expiresAt, now))
      let count = 0
      for (const row of rows) {
        const grant = toScopedGrant(row)
        if (grant.remainingUses !== null && grant.remainingUses <= 0) {
          continue
        }
        if (scopedGrantScopeTargetsMcpServer(grant.scope, serverId)) {
          count += 1
        }
      }
      return count
    },

    async revokeScopedGrantsForCapability(capability, now) {
      const rows = await db
        .select()
        .from(scopedGrants)
        .where(and(gt(scopedGrants.expiresAt, now), eq(scopedGrants.capability, capability)))
      let revoked = 0
      for (const row of rows) {
        if (row.remainingUses !== null && row.remainingUses <= 0) {
          continue
        }
        await db
          .update(scopedGrants)
          .set({ remainingUses: 0 })
          .where(eq(scopedGrants.grantId, row.grantId))
        revoked += 1
      }
      return revoked
    },

    async listRunsPastDeadline(now) {
      const rows = await db
        .select()
        .from(runs)
        .where(
          and(
            isNotNull(runs.deadline),
            lt(runs.deadline, now),
            inArray(runs.status, [...ACTIVE_MAIN_RUN_STATUSES]),
          ),
        )
        .orderBy(asc(runs.deadline))
      return rows.map(toStoredRun)
    },

    async findChildRuns(parentRunId) {
      // D4-arch-align: child Runs of `parentRunId` regardless of status. Used by
      // cancelRun cascade. Returns ordered by createdAt desc (most recent first)
      // so a downstream caller can process in stable order.
      const rows = await db
        .select()
        .from(runs)
        .where(eq(runs.parentRunId, parentRunId))
        .orderBy(desc(runs.createdAt))
      return rows.map(toStoredRun)
    },

    async listRecentAuditEvents({ actor, subject, windowMs, conversationId, limit }) {
      // D66 T1a: read-side audit query for replay + acceptance verification.
      // Filters compose with AND semantics: optional actor (matches the
      // `actor` column per D71 T1 — pre-D71 the actor was overloaded into
      // the `subject` column), optional conversationId, recency window
      // (windowMs back from now), and an optional result cap. Newest first.
      // D71 T1: query planner may use `audit_events_actor_idx` (schema.ts:194
      // on `(actor, createdAt)`) when actor is provided; closes the pre-D71
      // sequential-scan bottleneck flagged in D58 T1.
      const cutoff = new Date(Date.now() - windowMs)
      const conditions = [gte(auditEvents.createdAt, cutoff)]
      if (actor !== undefined) {
        conditions.push(eq(auditEvents.actor, actor))
      }
      if (subject !== undefined) {
        conditions.push(eq(auditEvents.subject, subject))
      }
      if (conversationId !== undefined) {
        conditions.push(eq(auditEvents.conversationId, conversationId))
      }
      const baseQuery = db
        .select()
        .from(auditEvents)
        .where(and(...conditions))
        .orderBy(desc(auditEvents.createdAt))
      const rows = limit !== undefined ? await baseQuery.limit(limit) : await baseQuery
      return rows.map(toAuditEventRecord)
    },
  }
}
