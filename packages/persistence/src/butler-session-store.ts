import { eq, sql } from "drizzle-orm"
import {
  buildSessionSearchSnippet,
  type ButlerMessage,
  type ButlerSessionRecord,
  type ButlerSessionSearchHit,
  type ButlerSessionSearchInput,
  type ButlerSessionStore,
} from "@butler/ports/core/butler-session.js"
import type { ButlerDb } from "./db.js"
import { butlerSessions } from "./schema.js"

const DEFAULT_SEARCH_LIMIT = 5
const MAX_SEARCH_LIMIT = 20

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SEARCH_LIMIT
  return Math.min(Math.max(Math.floor(limit), 1), MAX_SEARCH_LIMIT)
}

/** LIKE/ILIKE 里的 % / _ / \ 必须转义，否则用户输入会被当成通配符。 */
export function escapeLike(query: string): string {
  return query.replace(/[\\%_]/g, "\\$&")
}

/** PGlite 与 node-postgres 都返回 `{ rows }`；兼容直接返回数组的驱动。 */
function rowsOf(result: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(result)) return result as readonly Record<string, unknown>[]
  const rows = (result as { rows?: unknown } | null)?.rows
  return Array.isArray(rows) ? (rows as readonly Record<string, unknown>[]) : []
}

function parseMessages(value: unknown): readonly ButlerMessage[] {
  return Array.isArray(value) ? (value as readonly ButlerMessage[]) : []
}

function toSearchHit(
  row: Readonly<Record<string, unknown>>,
  query: string,
): ButlerSessionSearchHit {
  const summary = typeof row["summary"] === "string" ? row["summary"] : null
  const updatedAt = row["updated_at"]
  return {
    conversationId: String(row["conversation_id"] ?? ""),
    projectId: typeof row["project_id"] === "string" ? row["project_id"] : null,
    summary,
    snippet: buildSessionSearchSnippet(parseMessages(row["messages"]), summary, query),
    updatedAt:
      updatedAt instanceof Date
        ? updatedAt.toISOString()
        : typeof updatedAt === "string"
          ? updatedAt
          : "",
  }
}

function toRecord(row: typeof butlerSessions.$inferSelect): ButlerSessionRecord {
  return {
    conversationId: row.conversationId,
    userId: row.userId,
    ...(row.projectId === null ? {} : { projectId: row.projectId }),
    messages: row.messages as readonly ButlerMessage[],
    ...(row.summary === null ? {} : { summary: row.summary }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** Durable store for butler transcripts; agent-rag never reads these rows. */
export class DrizzleButlerSessionStore implements ButlerSessionStore {
  constructor(private readonly db: ButlerDb) {}

  async load(conversationId: string): Promise<ButlerSessionRecord | null> {
    const rows = await this.db
      .select()
      .from(butlerSessions)
      .where(eq(butlerSessions.conversationId, conversationId))
      .limit(1)
    const row = rows[0]
    return row ? toRecord(row) : null
  }

  async save(record: ButlerSessionRecord): Promise<void> {
    const values = {
      conversationId: record.conversationId,
      userId: record.userId,
      projectId: record.projectId ?? null,
      messages: record.messages,
      summary: record.summary ?? null,
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
    }
    await this.db
      .insert(butlerSessions)
      .values(values)
      .onConflictDoUpdate({
        target: butlerSessions.conversationId,
        set: {
          userId: values.userId,
          projectId: values.projectId,
          messages: values.messages,
          summary: values.summary,
          updatedAt: values.updatedAt,
        },
      })
  }

  /**
   * P14-B：跨会话检索。优先走 GIN + tsvector；旧库缺少 search_vector 或
   * 驱动不支持时回退 ILIKE。检索失败由调用方降级，不阻塞对话。
   */
  async search(input: ButlerSessionSearchInput): Promise<readonly ButlerSessionSearchHit[]> {
    const query = input.query.trim()
    if (query.length === 0) return []
    const limit = clampLimit(input.limit)
    try {
      return await this.searchWithFts(input, query, limit)
    } catch {
      return this.searchWithLike(input, query, limit)
    }
  }

  private async searchWithFts(
    input: ButlerSessionSearchInput,
    query: string,
    limit: number,
  ): Promise<readonly ButlerSessionSearchHit[]> {
    const like = `%${escapeLike(query)}%`
    const filters = [sql`user_id = ${input.userId}`]
    if (input.projectId !== undefined) filters.push(sql`project_id = ${input.projectId}`)
    if (input.conversationId !== undefined) {
      filters.push(sql`conversation_id = ${input.conversationId}`)
    }
    const result = await this.db.execute(sql`
      SELECT conversation_id, project_id, summary, messages, updated_at
      FROM butler_sessions
      WHERE ${sql.join(filters, sql` AND `)}
        AND (
          search_vector @@ plainto_tsquery('simple', ${query})
          OR messages::text ILIKE ${like}
          OR coalesce(summary, '') ILIKE ${like}
        )
      ORDER BY ts_rank(search_vector, plainto_tsquery('simple', ${query})) DESC,
               updated_at DESC
      LIMIT ${limit}
    `)
    return rowsOf(result).map((row) => toSearchHit(row, query))
  }

  private async searchWithLike(
    input: ButlerSessionSearchInput,
    query: string,
    limit: number,
  ): Promise<readonly ButlerSessionSearchHit[]> {
    const like = `%${escapeLike(query)}%`
    const filters = [
      sql`user_id = ${input.userId}`,
      sql`(messages::text ILIKE ${like} OR coalesce(summary, '') ILIKE ${like})`,
    ]
    if (input.projectId !== undefined) filters.push(sql`project_id = ${input.projectId}`)
    if (input.conversationId !== undefined) {
      filters.push(sql`conversation_id = ${input.conversationId}`)
    }
    const result = await this.db.execute(sql`
      SELECT conversation_id, project_id, summary, messages, updated_at
      FROM butler_sessions
      WHERE ${sql.join(filters, sql` AND `)}
      ORDER BY updated_at DESC
      LIMIT ${limit}
    `)
    return rowsOf(result).map((row) => toSearchHit(row, query))
  }

  async delete(conversationId: string): Promise<void> {
    await this.db.delete(butlerSessions).where(eq(butlerSessions.conversationId, conversationId))
  }
}
