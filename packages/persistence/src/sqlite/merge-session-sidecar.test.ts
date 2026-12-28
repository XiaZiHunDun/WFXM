import { createRequire } from "node:module"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import type Database from "better-sqlite3"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { applySqliteSessionMigrations } from "./apply-sqlite-migrations.js"
import { applySqliteEmbeddedMigrations } from "./apply-sqlite-embedded-migrations.js"
import {
  mergeButlerSessionRowsIntoTarget,
  readButlerSessionsSqliteFile,
} from "./merge-session-sidecar.js"
import { isSqliteNativeAvailable } from "./probe-sqlite-native.js"

const require = createRequire(import.meta.url)
const nativeIt = isSqliteNativeAvailable() ? it : it.skip

describe("merge session sidecar", () => {
  nativeIt("prefers newer updated_at when merging into embedded butler_sessions", () => {
    const root = mkdtempSync(join(tmpdir(), "sidecar-merge-"))
    const sidecar = join(root, "side.sqlite")
    const target = join(root, "main.sqlite")
    try {
      type Ctor = new (p: string) => Database.Database
      const BetterSqlite3 = require("better-sqlite3") as Ctor
      const side = new BetterSqlite3(sidecar)
      applySqliteSessionMigrations(side)
      side
        .prepare(`INSERT INTO butler_sessions VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(
          "c1",
          "u1",
          "p1",
          '[{"role":"user","content":"from-sidecar"}]',
          null,
          "2026-01-01T00:00:00.000Z",
          "2026-12-25T00:00:00.000Z",
        )
      side.close()

      const main = new BetterSqlite3(target)
      applySqliteEmbeddedMigrations(main)
      main
        .prepare(`INSERT INTO butler_sessions VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(
          "c1",
          "u1",
          "p1",
          '[{"role":"user","content":"from-pglite"}]',
          null,
          "2026-01-01T00:00:00.000Z",
          "2026-01-02T00:00:00.000Z",
        )

      const rows = readButlerSessionsSqliteFile(sidecar)
      const merged = mergeButlerSessionRowsIntoTarget(main, rows)
      expect(merged).toBe(1)
      const stored = main
        .prepare(`SELECT messages FROM butler_sessions WHERE conversation_id = ?`)
        .get("c1") as { messages: string }
      expect(stored.messages).toContain("from-sidecar")
      main.close()
      expect(existsSync(sidecar)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
