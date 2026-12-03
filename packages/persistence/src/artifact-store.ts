import { and, asc, count, desc, eq, isNotNull, lte, sum, type SQL } from "drizzle-orm"
import type { ArtifactRecord, ArtifactSource } from "@butler/domain/knowledge/artifact.js"
import type { ButlerDb } from "./db.js"
import { artifacts } from "./schema.js"

export interface ArtifactListInput {
  readonly subject?: string
  readonly source?: ArtifactSource
  readonly sha256?: string
  readonly limit?: number
  readonly offset?: number
}

export interface ArtifactSourceStat {
  readonly source: ArtifactSource
  readonly count: number
  readonly bytes: number
}

export interface ArtifactStore {
  readonly create: (record: ArtifactRecord) => Promise<ArtifactRecord>
  readonly get: (artifactId: string) => Promise<ArtifactRecord | null>
  readonly list: (input?: ArtifactListInput) => Promise<readonly ArtifactRecord[]>
  readonly delete: (artifactId: string) => Promise<boolean>
  /** 取已过期记录（`expires_at <= now`），用于清理。 */
  readonly listExpired: (now: number, limit?: number) => Promise<readonly ArtifactRecord[]>
  /** 按来源聚合数量与字节数，用于 Owner 统计与配额判断。 */
  readonly stats: () => Promise<readonly ArtifactSourceStat[]>
}

function toRecord(row: typeof artifacts.$inferSelect): ArtifactRecord {
  return {
    id: row.artifactId,
    source: row.source as ArtifactSource,
    subject: row.subject,
    conversationId: row.conversationId,
    runId: row.runId,
    projectId: row.projectId,
    filename: row.filename,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    storagePath: row.storagePath,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt.getTime(),
    expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime(),
  }
}

export function createArtifactStore(db: ButlerDb): ArtifactStore {
  return {
    async create(record) {
      await db.insert(artifacts).values({
        artifactId: record.id,
        source: record.source,
        subject: record.subject,
        conversationId: record.conversationId,
        runId: record.runId,
        projectId: record.projectId,
        filename: record.filename,
        mimeType: record.mimeType,
        byteSize: record.byteSize,
        sha256: record.sha256,
        storagePath: record.storagePath,
        metadata: record.metadata,
        createdAt: new Date(record.createdAt),
        expiresAt: record.expiresAt === null ? null : new Date(record.expiresAt),
      })
      return record
    },

    async get(artifactId) {
      const rows = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.artifactId, artifactId))
        .limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async list(input = {}) {
      const filters: SQL[] = []
      if (input.subject !== undefined) filters.push(eq(artifacts.subject, input.subject))
      if (input.source !== undefined) filters.push(eq(artifacts.source, input.source))
      if (input.sha256 !== undefined) filters.push(eq(artifacts.sha256, input.sha256))
      const limit = input.limit ?? 50
      const offset = Math.max(input.offset ?? 0, 0)
      const rows = await db
        .select()
        .from(artifacts)
        .where(and(...filters))
        .orderBy(desc(artifacts.createdAt))
        .limit(limit)
        .offset(offset)
      return rows.map(toRecord)
    },

    async delete(artifactId) {
      const deleted = await db
        .delete(artifacts)
        .where(eq(artifacts.artifactId, artifactId))
        .returning()
      return deleted.length > 0
    },

    async listExpired(now, limit) {
      const rows = await db
        .select()
        .from(artifacts)
        .where(and(isNotNull(artifacts.expiresAt), lte(artifacts.expiresAt, new Date(now))))
        .orderBy(asc(artifacts.expiresAt))
        .limit(limit ?? 200)
      return rows.map(toRecord)
    },

    async stats() {
      const rows = await db
        .select({
          source: artifacts.source,
          count: count(),
          bytes: sum(artifacts.byteSize),
        })
        .from(artifacts)
        .groupBy(artifacts.source)
      return rows.map((row) => ({
        source: row.source as ArtifactSource,
        count: Number(row.count),
        bytes: Number(row.bytes ?? 0),
      }))
    },
  }
}
