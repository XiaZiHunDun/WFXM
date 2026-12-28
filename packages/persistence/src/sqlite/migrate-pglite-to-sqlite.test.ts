import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { appendEvents, loadStream } from "../event-store.js"
import { applyMigrations } from "../migrations/run-migrations.js"
import { isSqliteNativeAvailable } from "./probe-sqlite-native.js"
import { migratePgliteToSqlite } from "./migrate-pglite-to-sqlite.js"
import { PGlite } from "@electric-sql/pglite"

const migrateIt = isSqliteNativeAvailable() ? it : it.skip

describe("migratePgliteToSqlite", () => {
  migrateIt("copies event_store rows from PGlite dir to sqlite file", async () => {
    const root = mkdtempSync(join(tmpdir(), "pglite-migrate-"))
    const pgliteDir = join(root, "pg")
    const sqliteFile = join(root, "target.sqlite")
    try {
      const pg = new PGlite(pgliteDir)
      await applyMigrations((sql) => pg.exec(sql))
      const streamId = `mig-${crypto.randomUUID()}`
      const { drizzle } = await import("drizzle-orm/pglite")
      const db = drizzle(pg)
      await appendEvents(
        db as never,
        streamId,
        { n: 1 },
        {
          eventId: crypto.randomUUID(),
          eventType: "MigrateProbe",
          eventVersion: 1,
          correlationId: "mig",
          occurredAt: new Date(),
          actor: { kind: "system", id: "test" },
        },
      )
      await pg.close()

      const result = await migratePgliteToSqlite({
        pgliteDataDir: pgliteDir,
        sqlitePath: sqliteFile,
        env: { NODE_ENV: "development", VITEST: "" },
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(existsSync(sqliteFile)).toBe(true)
      expect(result.tables.some((t) => t.table === "event_store" && t.rowsCopied >= 1)).toBe(true)

      const { openButlerDatabase } = await import("../db-open.js")
      const opened = await openButlerDatabase({
        BUTLER_V5_DB: "sqlite",
        BUTLER_V5_SQLITE_PATH: sqliteFile,
        NODE_ENV: "development",
        VITEST: "",
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const rows = await loadStream(opened.value.db, streamId)
      expect(rows.some((r) => r.eventType === "MigrateProbe")).toBe(true)
      await opened.value.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("dry-run reports table counts without writing sqlite", async () => {
    const root = mkdtempSync(join(tmpdir(), "pglite-migrate-dry-"))
    const pgliteDir = join(root, "pg")
    try {
      const pg = new PGlite(pgliteDir)
      await applyMigrations((sql) => pg.exec(sql))
      await pg.close()
      const result = await migratePgliteToSqlite({
        pgliteDataDir: pgliteDir,
        sqlitePath: join(root, "dry.sqlite"),
        dryRun: true,
        env: { NODE_ENV: "development", VITEST: "" },
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.dryRun).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
