import { createRequire } from "node:module"
import type Database from "better-sqlite3"

const require = createRequire(import.meta.url)
import type {
  ButlerMessage,
  ButlerSessionRecord,
  ButlerSessionSearchHit,
  ButlerSessionSearchInput,
  ButlerSessionStore,
} from "@butler/ports/core/butler-session.js"
import { applySqliteSessionMigrations } from "./apply-sqlite-migrations.js"
import { isSqliteNativeAvailable } from "./probe-sqlite-native.js"
import { resolveSqlitePath } from "./resolve-sqlite-path.js"
import { clampSessionSearchLimit, escapeLike, toSessionSearchHit } from "../session-search-util.js"
import { searchButlerSessionsSqlite } from "./session-search-sqlite.js"

function messagesJson(messages: readonly ButlerMessage[]): string {
  return JSON.stringify(messages)
}

function parseMessages(text: string): readonly ButlerMessage[] {
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? (parsed as readonly ButlerMessage[]) : []
  } catch {
    return []
  }
}

function sessionBody(messages: readonly ButlerMessage[], summary: string | undefined): string {
  return `${messagesJson(messages)} ${summary ?? ""}`.trim()
}

export type OpenSqliteSessionStoreResult =
  | {
      readonly ok: true
      readonly value: {
        readonly store: SqliteButlerSessionStore
        readonly path: string
        readonly close: () => void
      }
    }
  | { readonly ok: false; readonly reason: string }

export function openSqliteSessionStore(
  env: NodeJS.ProcessEnv = process.env,
): OpenSqliteSessionStoreResult {
  if (!isSqliteNativeAvailable()) {
    return {
      ok: false,
      reason: "better-sqlite3 native module probe failed (rebuild or use Drizzle session store)",
    }
  }
  try {
    const path = resolveSqlitePath(env)
    type BetterSqlite3Ctor = new (filename: string) => Database.Database
    const BetterSqlite3 = require("better-sqlite3") as BetterSqlite3Ctor
    const native = new BetterSqlite3(path)
    applySqliteSessionMigrations(native)
    const store = new SqliteButlerSessionStore(native)
    return {
      ok: true,
      value: {
        store,
        path,
        close: () => native.close(),
      },
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `sqlite session open failed: ${reason}` }
  }
}

/** Native SQLite + FTS5 implementation of `ButlerSessionStore` (Phase S). */
export class SqliteButlerSessionStore implements ButlerSessionStore {
  constructor(private readonly db: Database.Database) {}

  private syncFts(record: ButlerSessionRecord): void {
    const body = sessionBody(record.messages, record.summary)
    this.db
      .prepare(`DELETE FROM butler_sessions_fts WHERE conversation_id = ?`)
      .run(record.conversationId)
    this.db
      .prepare(
        `INSERT INTO butler_sessions_fts (conversation_id, user_id, project_id, body)
         VALUES (?, ?, ?, ?)`,
      )
      .run(record.conversationId, record.userId, record.projectId ?? "", body)
  }

  async load(conversationId: string): Promise<ButlerSessionRecord | null> {
    const row = this.db
      .prepare(
        `SELECT conversation_id, user_id, project_id, messages, summary, created_at, updated_at
         FROM butler_sessions WHERE conversation_id = ?`,
      )
      .get(conversationId) as
      | {
          conversation_id: string
          user_id: string
          project_id: string | null
          messages: string
          summary: string | null
          created_at: string
          updated_at: string
        }
      | undefined
    if (!row) return null
    return {
      conversationId: row.conversation_id,
      userId: row.user_id,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      messages: parseMessages(row.messages),
      ...(row.summary ? { summary: row.summary } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  async save(record: ButlerSessionRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO butler_sessions
         (conversation_id, user_id, project_id, messages, summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           user_id = excluded.user_id,
           project_id = excluded.project_id,
           messages = excluded.messages,
           summary = excluded.summary,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.conversationId,
        record.userId,
        record.projectId ?? null,
        messagesJson(record.messages),
        record.summary ?? null,
        record.createdAt,
        record.updatedAt,
      )
    this.syncFts(record)
  }

  async search(input: ButlerSessionSearchInput): Promise<readonly ButlerSessionSearchHit[]> {
    return searchButlerSessionsSqlite(this.db, input)
  }

  async delete(conversationId: string): Promise<void> {
    this.db.prepare(`DELETE FROM butler_sessions WHERE conversation_id = ?`).run(conversationId)
    this.db.prepare(`DELETE FROM butler_sessions_fts WHERE conversation_id = ?`).run(conversationId)
  }

  /** LIKE-only profile for cross-impl parity tests on SQLite. */
  async searchLikeOnly(
    input: ButlerSessionSearchInput,
  ): Promise<readonly ButlerSessionSearchHit[]> {
    const query = input.query.trim()
    if (query.length === 0) return []
    const limit = clampSessionSearchLimit(input.limit)
    const like = `%${escapeLike(query)}%`
    const whereParts = ["user_id = ?"]
    const sqlParams: unknown[] = [input.userId]
    if (input.projectId !== undefined) {
      whereParts.push("project_id = ?")
      sqlParams.push(input.projectId)
    }
    if (input.conversationId !== undefined) {
      whereParts.push("conversation_id = ?")
      sqlParams.push(input.conversationId)
    }
    const rows = this.db
      .prepare(
        `SELECT conversation_id, project_id, summary, messages, updated_at
         FROM butler_sessions
         WHERE ${whereParts.join(" AND ")}
           AND (messages LIKE ? ESCAPE '\\' OR coalesce(summary, '') LIKE ? ESCAPE '\\')
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(...sqlParams, like, like, limit) as Record<string, unknown>[]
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

  /** M7 transcript TTL — batch delete stale sessions + FTS rows. */
  async pruneUpdatedBefore(input: {
    readonly cutoffIso: string
    readonly limit: number
  }): Promise<number> {
    const rows = this.db
      .prepare(
        `SELECT conversation_id FROM butler_sessions
         WHERE updated_at < ?
         ORDER BY updated_at ASC
         LIMIT ?`,
      )
      .all(input.cutoffIso, input.limit) as { conversation_id: string }[]
    if (rows.length === 0) return 0
    const delFts = this.db.prepare(`DELETE FROM butler_sessions_fts WHERE conversation_id = ?`)
    const delRow = this.db.prepare(`DELETE FROM butler_sessions WHERE conversation_id = ?`)
    for (const row of rows) {
      delFts.run(row.conversation_id)
      delRow.run(row.conversation_id)
    }
    return rows.length
  }
}
