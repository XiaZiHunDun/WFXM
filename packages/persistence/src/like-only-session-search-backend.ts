import { sql } from "drizzle-orm"
import type {
  ButlerSessionSearchHit,
  ButlerSessionSearchInput,
} from "@butler/ports/core/butler-session.js"
import type { ButlerDb } from "./db.js"
import type { SessionSearchBackend } from "./session-search-backend.js"
import {
  clampSessionSearchLimit,
  escapeLike,
  rowsOf,
  toSessionSearchHit,
} from "./session-search-util.js"

/**
 * SQLite Phase S parity profile: substring match on messages + summary only,
 * `updated_at DESC` sort. Uses ILIKE on PGlite/PG during cross-impl tests.
 */
export class LikeOnlySessionSearchBackend implements SessionSearchBackend {
  constructor(private readonly db: ButlerDb) {}

  async search(input: ButlerSessionSearchInput): Promise<readonly ButlerSessionSearchHit[]> {
    const query = input.query.trim()
    if (query.length === 0) return []
    const limit = clampSessionSearchLimit(input.limit)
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
    return rowsOf(result).map((row) => toSessionSearchHit(row, query))
  }
}
