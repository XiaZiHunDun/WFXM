import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type Database from "better-sqlite3"

const MIGRATION_FILES = ["001_butler_sessions_fts.sql"] as const

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations")

export function applySqliteSessionMigrations(db: Database.Database): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    );`,
  )
  for (const name of MIGRATION_FILES) {
    const existing = db.prepare(`SELECT name FROM schema_migrations WHERE name = ?`).get(name)
    if (existing) continue
    const sql = readFileSync(join(migrationsDir, name), "utf8")
    db.exec(sql)
    db.prepare(`INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)`).run(
      name,
      new Date().toISOString(),
    )
  }
}
