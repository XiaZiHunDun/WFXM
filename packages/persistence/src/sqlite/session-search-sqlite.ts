import type Database from "better-sqlite3"
import type {
  ButlerMessage,
  ButlerSessionSearchHit,
  ButlerSessionSearchInput,
} from "@butler/ports/core/butler-session.js"
import { clampSessionSearchLimit, escapeLike, toSessionSearchHit } from "../session-search-util.js"

function parseMessages(text: string): readonly ButlerMessage[] {
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? (parsed as readonly ButlerMessage[]) : []
  } catch {
    return []
  }
}

function ftsMatchQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
  if (tokens.length === 0) return ""
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ")
}

/** Native SQLite FTS + LIKE session search (shared by store + Drizzle backend). */
export function searchButlerSessionsSqlite(
  db: Database.Database,
  input: ButlerSessionSearchInput,
): readonly ButlerSessionSearchHit[] {
  const query = input.query.trim()
  if (query.length === 0) return []
  const limit = clampSessionSearchLimit(input.limit)
  const like = `%${escapeLike(query)}%`
  const fts = ftsMatchQuery(query)
  const sqlParams: unknown[] = [input.userId]
  const whereParts = ["s.user_id = ?"]
  if (input.projectId !== undefined) {
    whereParts.push("s.project_id = ?")
    sqlParams.push(input.projectId)
  }
  if (input.conversationId !== undefined) {
    whereParts.push("s.conversation_id = ?")
    sqlParams.push(input.conversationId)
  }
  const matchParts: string[] = []
  if (fts.length > 0) {
    matchParts.push(`s.conversation_id IN (
        SELECT conversation_id FROM butler_sessions_fts
        WHERE user_id = ? AND butler_sessions_fts MATCH ?
      )`)
    sqlParams.push(input.userId, fts)
  }
  matchParts.push(`(s.messages LIKE ? ESCAPE '\\' OR coalesce(s.summary, '') LIKE ? ESCAPE '\\')`)
  sqlParams.push(like, like, limit)
  const rows = db
    .prepare(
      `SELECT s.conversation_id, s.project_id, s.summary, s.messages, s.updated_at
         FROM butler_sessions s
         WHERE ${whereParts.join(" AND ")} AND (${matchParts.join(" OR ")})
         ORDER BY s.updated_at DESC
         LIMIT ?`,
    )
    .all(...sqlParams) as Record<string, unknown>[]
  return rows.map((row) => {
    const messagesRaw = row["messages"]
    const messagesText = typeof messagesRaw === "string" ? messagesRaw : "[]"
    return toSessionSearchHit(
      {
        conversation_id: row["conversation_id"],
        project_id: row["project_id"],
        summary: row["summary"],
        messages: parseMessages(messagesText),
        updated_at: row["updated_at"],
      },
      query,
    )
  })
}
