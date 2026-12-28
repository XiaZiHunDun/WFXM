import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type Database from "better-sqlite3"
import { listMigrationFiles, readMigrationSql } from "../migrations/run-migrations.js"
import { adaptPostgresMigrationSqlToSqlite } from "./adapt-postgres-migration-to-sqlite.js"

const EMBEDDED_EXTRA = ["002_embedded_butler_sessions_fts.sql"] as const
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations")

function ensureSchemaMigrations(db: Database.Database): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    );`,
  )
}

function applyOne(db: Database.Database, name: string, sql: string): void {
  const existing = db.prepare(`SELECT name FROM schema_migrations WHERE name = ?`).get(name)
  if (existing) return
  db.exec(sql)
  db.prepare(`INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)`).run(
    name,
    new Date().toISOString(),
  )
}

/** Apply PG-derived embedded schema + SQLite FTS hooks to a native database. */
export function applySqliteEmbeddedMigrations(db: Database.Database): void {
  ensureSchemaMigrations(db)
  for (const name of listMigrationFiles()) {
    const adapted = adaptPostgresMigrationSqlToSqlite(name, readMigrationSql(name))
    if (adapted === null) continue
    applyOne(db, name, adapted)
  }
  for (const name of EMBEDDED_EXTRA) {
    const sql = readFileSync(join(migrationsDir, name), "utf8")
    applyOne(db, `sqlite/${name}`, sql)
  }
}
