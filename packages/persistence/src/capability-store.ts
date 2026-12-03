/**
 * Phase 15: Drizzle-backed CapabilityStore.
 *
 * jsonb columns are narrowed at this boundary only; the rest of the codebase
 * works with the domain records.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm"
import type {
  CapabilityInstallRequestRecord,
  CapabilityRecord,
  CapabilityRequestStatus,
} from "@butler/domain/capability.js"
import type { CapabilityStore } from "@butler/ports/core/capability-store.js"
import type { ButlerDb } from "./db.js"
import { capabilityInstalls, capabilityRequests } from "./schema.js"

function projectIdOf(
  scope: CapabilityRecord["scope"] | CapabilityInstallRequestRecord["scope"],
): string {
  return scope.kind === "project" ? scope.projectId : ""
}

function toRecord(row: typeof capabilityInstalls.$inferSelect): CapabilityRecord {
  const scope =
    row.scopeKind === "project"
      ? ({ kind: "project", projectId: row.projectId } as const)
      : ({ kind: "global" } as const)
  return {
    id: row.id,
    kind: row.kind as CapabilityRecord["kind"],
    name: row.name,
    version: row.version,
    description: (row.manifest as { description?: string }).description ?? "",
    source: row.source as CapabilityRecord["source"],
    scope,
    status: row.status as CapabilityRecord["status"],
    exposure: row.exposure as CapabilityRecord["exposure"],
    manifest: row.manifest as CapabilityRecord["manifest"],
    digest: row.digest,
    installedAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    installedBy: row.installedBy,
    ...(row.lastError === null ? {} : { lastError: row.lastError }),
    ...(row.previousManifest === null
      ? {}
      : {
          previousManifest: row.previousManifest as CapabilityRecord["manifest"],
          ...(row.previousDigest === null ? {} : { previousDigest: row.previousDigest }),
          ...(row.previousContent === null ? {} : { previousContent: row.previousContent }),
        }),
  }
}

function toRequest(row: typeof capabilityRequests.$inferSelect): CapabilityInstallRequestRecord {
  const scope =
    row.scopeKind === "project"
      ? ({ kind: "project", projectId: row.projectId } as const)
      : ({ kind: "global" } as const)
  return {
    requestId: row.requestId,
    action: row.action as CapabilityInstallRequestRecord["action"],
    capabilityId: row.capabilityId,
    kind: row.kind as CapabilityInstallRequestRecord["kind"],
    name: row.name,
    scope,
    payload: row.payload,
    status: row.status as CapabilityRequestStatus,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    ...(row.decidedAt === null ? {} : { decidedAt: row.decidedAt.toISOString() }),
    ...(row.decidedBy === null ? {} : { decidedBy: row.decidedBy }),
    ...(row.reason === null ? {} : { reason: row.reason }),
  }
}

export function createCapabilityStore(db: ButlerDb): CapabilityStore {
  return {
    async list(filter = {}) {
      const conditions = []
      if (filter.kind !== undefined) conditions.push(eq(capabilityInstalls.kind, filter.kind))
      if (filter.status !== undefined) conditions.push(eq(capabilityInstalls.status, filter.status))
      if (filter.projectId !== undefined) {
        conditions.push(inArray(capabilityInstalls.projectId, [filter.projectId, ""]))
      }
      const base = db.select().from(capabilityInstalls)
      const filtered = conditions.length === 0 ? base : base.where(and(...conditions))
      const rows = await filtered.orderBy(
        asc(capabilityInstalls.kind),
        asc(capabilityInstalls.name),
      )
      return rows.map(toRecord)
    },

    async get(id) {
      const rows = await db
        .select()
        .from(capabilityInstalls)
        .where(eq(capabilityInstalls.id, id))
        .limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async upsert(record) {
      const values = {
        id: record.id,
        kind: record.kind,
        name: record.name,
        version: record.version,
        scopeKind: record.scope.kind,
        projectId: projectIdOf(record.scope),
        source: record.source,
        manifest: record.manifest,
        digest: record.digest,
        status: record.status,
        exposure: record.exposure,
        installedBy: record.installedBy,
        createdAt: new Date(record.installedAt),
        updatedAt: new Date(record.updatedAt),
        lastError: record.lastError ?? null,
        previousManifest: record.previousManifest ?? null,
        previousDigest: record.previousDigest ?? null,
        previousContent: record.previousContent ?? null,
      }
      await db
        .insert(capabilityInstalls)
        .values(values)
        .onConflictDoUpdate({
          target: [
            capabilityInstalls.kind,
            capabilityInstalls.name,
            capabilityInstalls.scopeKind,
            capabilityInstalls.projectId,
          ],
          set: {
            version: values.version,
            source: values.source,
            manifest: values.manifest,
            digest: values.digest,
            status: values.status,
            exposure: values.exposure,
            installedBy: values.installedBy,
            updatedAt: values.updatedAt,
            lastError: values.lastError,
            previousManifest: values.previousManifest,
            previousDigest: values.previousDigest,
            previousContent: values.previousContent,
          },
        })
    },

    async delete(id) {
      await db.delete(capabilityInstalls).where(eq(capabilityInstalls.id, id))
    },

    async createRequest(request) {
      await db.insert(capabilityRequests).values({
        requestId: request.requestId,
        action: request.action,
        capabilityId: request.capabilityId,
        kind: request.kind,
        name: request.name,
        scopeKind: request.scope.kind,
        projectId: projectIdOf(request.scope),
        payload: request.payload,
        status: request.status,
        requestedBy: request.requestedBy,
        createdAt: new Date(request.createdAt),
        expiresAt: new Date(request.expiresAt),
        decidedAt: request.decidedAt === undefined ? null : new Date(request.decidedAt),
        decidedBy: request.decidedBy ?? null,
        reason: request.reason ?? null,
      })
    },

    async getRequest(requestId) {
      const rows = await db
        .select()
        .from(capabilityRequests)
        .where(eq(capabilityRequests.requestId, requestId))
        .limit(1)
      const row = rows[0]
      return row ? toRequest(row) : null
    },

    async listRequests(status) {
      const base = db.select().from(capabilityRequests)
      const filtered =
        status === undefined ? base : base.where(eq(capabilityRequests.status, status))
      const rows = await filtered.orderBy(desc(capabilityRequests.createdAt))
      return rows.map(toRequest)
    },

    async decideRequest(input) {
      await db
        .update(capabilityRequests)
        .set({
          status: input.status,
          decidedAt: input.now,
          decidedBy: input.decidedBy,
          reason: input.reason ?? null,
        })
        .where(
          and(
            eq(capabilityRequests.requestId, input.requestId),
            eq(capabilityRequests.status, "pending"),
          ),
        )
    },
  }
}
