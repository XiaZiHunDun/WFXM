import {
  buildSessionSearchSnippet,
  type ButlerMessage,
  type ButlerSessionSearchHit,
} from "@butler/ports/core/butler-session.js"

export const DEFAULT_SESSION_SEARCH_LIMIT = 5
export const MAX_SESSION_SEARCH_LIMIT = 20

export function clampSessionSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SESSION_SEARCH_LIMIT
  return Math.min(Math.max(Math.floor(limit), 1), MAX_SESSION_SEARCH_LIMIT)
}

/** LIKE/ILIKE 里的 % / _ / \ 必须转义，否则用户输入会被当成通配符。 */
export function escapeLike(query: string): string {
  return query.replace(/[\\%_]/g, "\\$&")
}

/** PGlite 与 node-postgres 都返回 `{ rows }`；兼容直接返回数组的驱动。 */
export function rowsOf(result: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(result)) return result as readonly Record<string, unknown>[]
  const rows = (result as { rows?: unknown } | null)?.rows
  return Array.isArray(rows) ? (rows as readonly Record<string, unknown>[]) : []
}

function parseMessages(value: unknown): readonly ButlerMessage[] {
  return Array.isArray(value) ? (value as readonly ButlerMessage[]) : []
}

export function toSessionSearchHit(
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
