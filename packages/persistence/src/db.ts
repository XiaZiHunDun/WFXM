import type Database from "better-sqlite3"
import type { PgliteDatabase } from "drizzle-orm/pglite"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"

const SQLITE_NATIVE = Symbol.for("butler.persistence.sqliteNative")

/**
 * Drizzle handle used by event_store / outbox. PGlite for tests and
 * local defaults; node-postgres for the durable production path.
 *
 * Phase S SQLite opens `better-sqlite3` + the same table layout; the handle is
 * cast to this type at the boundary so stores stay single-sourced on pg-core schema.
 */
export type ButlerDb = PgliteDatabase<Record<string, never>> | NodePgDatabase<Record<string, never>>

export function attachSqliteNative(db: ButlerDb, native: Database.Database): void {
  Object.defineProperty(db, SQLITE_NATIVE, { value: native, enumerable: false, writable: false })
}

export function getSqliteNative(db: ButlerDb): Database.Database | undefined {
  const bag = db as unknown as Record<symbol, Database.Database | undefined>
  return bag[SQLITE_NATIVE]
}

export function isSqliteDb(db: ButlerDb): boolean {
  return getSqliteNative(db) !== undefined
}
