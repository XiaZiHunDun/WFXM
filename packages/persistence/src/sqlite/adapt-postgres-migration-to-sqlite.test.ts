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

  it("splits multi-column ALTER TABLE ADD COLUMN and drops IF NOT EXISTS", () => {
    const raw = readMigrationSql("0012_add_auto_promote_columns.sql")
    const adapted = adaptPostgresMigrationSqlToSqlite("0012_add_auto_promote_columns.sql", raw)
    expect(adapted).not.toBeNull()
    if (adapted === null) return
    expect(adapted).not.toMatch(/ADD COLUMN IF NOT EXISTS/i)
    expect(adapted.match(/ALTER TABLE durable_memories ADD COLUMN/g)).toHaveLength(5)
  })

  it("drops ALTER COLUMN SET NOT NULL and rewrites PG JSON backfill", () => {
    const actorSql = adaptPostgresMigrationSqlToSqlite(
      "0014_audit_actor_column.sql",
      readMigrationSql("0014_audit_actor_column.sql"),
    )
    expect(actorSql).not.toBeNull()
    expect(actorSql).not.toMatch(/SET NOT NULL/i)

    const capabilitySql = adaptPostgresMigrationSqlToSqlite(
      "0011_scoped_grant_capability_column.sql",
      readMigrationSql("0011_scoped_grant_capability_column.sql"),
    )
    expect(capabilitySql).not.toBeNull()
    if (capabilitySql === null) return
    expect(capabilitySql).not.toMatch(/jsonb_typeof|jsonb_array_length|->>/)
    expect(capabilitySql).toMatch(/json_extract\(scope, '\$\.capabilities\[0\]'\)/)
    expect(capabilitySql).toMatch(/json_type\(scope, '\$\.capabilities'\)/)
  })
})
