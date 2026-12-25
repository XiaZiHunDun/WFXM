import type { MigrationFileName } from "../migrations/run-migrations.js"

/** PG-only migrations skipped on fresh SQLite embedded databases. */
export const SQLITE_EMBEDDED_SKIP_MIGRATIONS: ReadonlySet<MigrationFileName> = new Set([
  "0008_conversation_id_text.sql",
  "0019_session_search.sql",
])

/**
 * Best-effort PG migration → SQLite DDL/DML (Phase S embedded full db).
 */
export function adaptPostgresMigrationSqlToSqlite(
  migrationFileName: MigrationFileName,
  sql: string,
): string | null {
  if (SQLITE_EMBEDDED_SKIP_MIGRATIONS.has(migrationFileName)) return null
  let out = sql
  out = out.replace(/\bdouble precision\b/gi, "REAL")
  out = out.replace(/\btimestamptz\b/gi, "TEXT")
  out = out.replace(/\buuid\b/gi, "TEXT")
  out = out.replace(/\bjsonb\b/gi, "TEXT")
  out = out.replace(/\bboolean\b/gi, "INTEGER")
  out = out.replace(/DEFAULT\s+'\{\}'::jsonb/gi, "DEFAULT '{}'")
  out = out.replace(/NOT NULL DEFAULT '\{\}'::jsonb/gi, "NOT NULL DEFAULT '{}'")
  out = out.replace(/::jsonb/gi, "")
  out = out.replace(/::text/gi, "")
  out = out.replace(/\bDESC NULLS LAST\b/gi, "DESC")
  return out
}