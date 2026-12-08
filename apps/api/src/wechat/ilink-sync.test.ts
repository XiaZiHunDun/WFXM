import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { loadSyncBuf, saveSyncBuf } from "./ilink-sync.js"

describe("ilink sync buf persistence", () => {
  it("round-trips get_updates_buf", () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-sync-"))
    const path = join(dir, "ilink-sync.json")
    expect(loadSyncBuf(path)).toBe("")
    saveSyncBuf(path, "cursor-9")
    expect(loadSyncBuf(path)).toBe("cursor-9")
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ get_updates_buf: "cursor-9" })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
  })

  it("does not silently treat a corrupt cursor as first run", () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-sync-corrupt-"))
    const path = join(dir, "ilink-sync.json")
    writeFileSync(path, "{not-json")
    const errors: unknown[][] = []
    expect(loadSyncBuf(path, { error: (...args: unknown[]) => errors.push(args) })).toBe("")
    expect(errors).toHaveLength(1)
    expect(String(errors[0]?.[0])).toContain("parse error")
  })
})
