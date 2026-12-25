import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import type Database from "better-sqlite3"
import { resolveButlerSessionStoreKind } from "../resolve-butler-session-store.js"
import { resolveSqlitePath } from "./resolve-sqlite-path.js"

const require = createRequire(import.meta.url)

export type ButlerSessionSqliteRow = {
  readonly conversation_id: string
  readonly user_id: string
  readonly project_id: string | null
  readonly messages: string
  readonly summary: string | null
  readonly created_at: string
  readonly updated_at: string
}

export function resolveHybridSessionSidecarPath(
  env: NodeJS.ProcessEnv,
  explicitPath?: string,
): string | null {
  const trimmed = (explicitPath ?? "").trim()
  if (trimmed) return trimmed
  if (resolveButlerSessionStoreKind(env) !== "sqlite") return null
  const path = resolveSqlitePath(env)
  return path === ":memory:" ? null : path
}

export function readButlerSessionsSqliteFile(path: string): readonly ButlerSessionSqliteRow[] {
  if (!existsSync(path)) return []
  type BetterSqlite3Ctor = new (
    filename: string,
    options?: { readonly readonly?: boolean },
  ) => Database.Database
  const BetterSqlite3 = require("better-sqlite3") as BetterSqlite3Ctor
  const db = new BetterSqlite3(path, { readonly: true })
  try {
    const table = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name='butler_sessions'`,
      )
      .get()
    if (!table) return []
    return db
      .prepare(
        `SELECT conversation_id, user_id, project_id, messages, summary, created_at, updated_at
         FROM butler_sessions`,
      )
      .all() as ButlerSessionSqliteRow[]
  } finally {
    db.close()
  }
}

/** Upsert sidecar rows into target; keep row with newer `updated_at`. Returns rows written. */
export function mergeButlerSessionRowsIntoTarget(
  target: Database.Database,
  rows: readonly ButlerSessionSqliteRow[],
): number {
  const upsert = target.prepare(
    `INSERT INTO butler_sessions
     (conversation_id, user_id, project_id, messages, summary, created_at, updated_at)
     VALUES (@conversation_id, @user_id, @project_id, @messages, @summary, @created_at, @updated_at)
     ON CONFLICT(conversation_id) DO UPDATE SET
       user_id = excluded.user_id,
       project_id = excluded.project_id,
       messages = excluded.messages,
       summary = excluded.summary,
       updated_at = excluded.updated_at`,
  )
  let merged = 0
  const runMany = target.transaction((batch: readonly ButlerSessionSqliteRow[]) => {
    for (const row of batch) {
      const existing = target
        .prepare(`SELECT updated_at FROM butler_sessions WHERE conversation_id = ?`)
        .get(row.conversation_id) as { readonly updated_at: string } | undefined
      if (existing !== undefined && existing.updated_at >= row.updated_at) continue
      upsert.run(row)
      merged += 1
    }
  })
  if (rows.length > 0) runMany(rows)
  return merged
}