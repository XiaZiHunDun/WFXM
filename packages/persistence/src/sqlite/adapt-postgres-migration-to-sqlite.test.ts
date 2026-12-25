import { describe, expect, it } from "vitest"
import { readMigrationSql } from "../migrations/run-migrations.js"
import {
  SQLITE_EMBEDDED_SKIP_MIGRATIONS,
  adaptPostgresMigrationSqlToSqlite,
} from "./adapt-postgres-migration-to-sqlite.js"

describe("adaptPostgresMigrationSqlToSqlite", () => {
  it("skips PG-only legacy migrations", () => {
    expect(adaptPostgresMigrationSqlToSqlite("0019_session_search.sql", "ALTER")).toBeNull()
    expect(SQLITE_EMBEDDED_SKIP_MIGRATIONS.has("0008_conversation_id_text.sql")).toBe(true)
  })

  it("maps uuid/jsonb/timestamptz for durable_memories", () => {
    const raw = readMigrationSql("0004_durable_memory.sql")
    const adapted = adaptPostgresMigrationSqlToSqlite("0004_durable_memory.sql", raw)
    expect(adapted).not.toBeNull()
    if (adapted === null) return
    expect(adapted).toMatch(/memory_id TEXT/)
    expect(adapted).toMatch(/provenance TEXT/)
    expect(adapted).not.toMatch(/jsonb/)
    expect(adapted).not.toMatch(/uuid/)
  })

  it("maps event_store baseline", () => {
    const raw = readMigrationSql("0001_initial.sql")
    const adapted = adaptPostgresMigrationSqlToSqlite("0001_initial.sql", raw)
    expect(adapted).toMatch(/payload TEXT/)
  })
})