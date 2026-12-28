import { PGlite } from "@electric-sql/pglite"
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite"
import type { ButlerDb } from "./db.js"
import { applyMigrations } from "./migrations/run-migrations.js"
import { isSqliteNativeAvailable } from "./sqlite/probe-sqlite-native.js"
import { openSqliteButlerDatabase } from "./sqlite/open-sqlite-butler-database.js"
import * as schema from "./schema.js"

export type TestDb = PgliteDatabase<Record<string, never>> & {
  readonly pg: PGlite
  readonly close: () => Promise<void>
  readonly db: PgliteDatabase<Record<string, never>>
}

/**
 * pglite-backed Drizzle client for in-process unit tests.
 * Each test gets a fresh in-memory Postgres — no container required.
 */
export async function makeTestDb(): Promise<TestDb> {
  const pg = new PGlite()
  await applyMigrations((sql) => pg.exec(sql))
  const drizzleDb = drizzle(pg, { schema })
  return Object.create(drizzleDb, {
    pg: { value: pg, enumerable: true },
    db: { value: drizzleDb, enumerable: true },
    close: { value: () => pg.close(), enumerable: true },
  }) as TestDb
}

export type TestSqliteDb = {
  readonly db: ButlerDb
  readonly close: () => Promise<void>
}

/** Phase S embedded SQLite (skipped when better-sqlite3 native probe fails). */
export function makeTestSqliteDb(): TestSqliteDb {
  if (!isSqliteNativeAvailable()) {
    throw new Error("better-sqlite3 native probe failed")
  }
  const opened = openSqliteButlerDatabase({
    BUTLER_V5_DB: "sqlite",
    NODE_ENV: "test",
    VITEST: "true",
    BUTLER_V5_SQLITE_PATH: ":memory:",
  })
  if (!opened.ok) throw new Error(opened.reason)
  return { db: opened.value.db, close: opened.value.close }
}
