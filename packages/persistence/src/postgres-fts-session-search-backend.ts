import { sql } from "drizzle-orm"
import type {
  ButlerSessionSearchHit,
  ButlerSessionSearchInput,
} from "@butler/ports/core/butler-session.js"
import type { ButlerDb } from "./db.js"
import { LikeOnlySessionSearchBackend } from "./like-only-session-search-backend.js"
import type { SessionSearchBackend } from "./session-search-backend.js"
import {
  clampSessionSearchLimit,
  escapeLike,
  rowsOf,
  toSessionSearchHit,
} from "./session-search-util.js"

/** PGlite / PostgreSQL: tsvector + ILIKE fallback inside `search()`. */
export class PostgresFtsSessionSearchBackend implements SessionSearchBackend {
  constructor(private readonly db: ButlerDb) {}

  async search(input: ButlerSessionSearchInput): Promise<readonly ButlerSessionSearchHit[]> {
    const query = input.query.trim()
    if (query.length === 0) return []
    const limit = clampSessionSearchLimit(input.limit)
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
    return rowsOf(result).map((row) => toSessionSearchHit(row, query))
  }

  private async searchWithLike(
    input: ButlerSessionSearchInput,
    query: string,
    limit: number,
  ): Promise<readonly ButlerSessionSearchHit[]> {
    return new LikeOnlySessionSearchBackend(this.db).search({ ...input, query, limit })
  }
}
