import { createRequire } from "node:module"
import type Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import type { ButlerDb } from "../db.js"
import { attachSqliteNative } from "../db.js"
import type { OpenButlerResult, OpenedButlerDb } from "../db-open.js" // type-only
import { applySqliteEmbeddedMigrations } from "./apply-sqlite-embedded-migrations.js"
import { resolveSqlitePath } from "./resolve-sqlite-path.js"

const require = createRequire(import.meta.url)

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function openSqliteButlerDatabase(env: NodeJS.ProcessEnv): OpenButlerResult {
  try {
    const path = resolveSqlitePath(env)
    type BetterSqlite3Ctor = new (filename: string) => Database.Database
    const BetterSqlite3 = require("better-sqlite3") as BetterSqlite3Ctor
    const native = new BetterSqlite3(path)
    native.pragma("journal_mode = WAL")
    applySqliteEmbeddedMigrations(native)
    const db = drizzle(native) as unknown as ButlerDb
    attachSqliteNative(db, native)
    const opened: OpenedButlerDb = {
      kind: "sqlite",
      db,
      close: async () => {
        native.close()
      },
    }
    return { ok: true, value: opened }
  } catch (err) {
    return { ok: false, reason: `sqlite open failed: ${errorReason(err)}` }
  }
}