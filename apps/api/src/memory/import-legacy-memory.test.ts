import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createDurableMemoryStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { importLegacyMemoryFile } from "./import-legacy-memory.js"

let db: TestDb
let store: ReturnType<typeof createDurableMemoryStore>
let root: string

beforeEach(async () => {
  db = await makeTestDb()
  store = createDurableMemoryStore(db)
  root = mkdtempSync(join(tmpdir(), "legacy-mem-import-"))
})

afterEach(async () => {
  rmSync(root, { recursive: true, force: true })
  await db.close()
})

describe("importLegacyMemoryFile", () => {
  it("imports records as candidates by default", async () => {
    const path = join(root, "memory.json")
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        records: [
          {
            ownerId: "owner",
            scope: "user",
            kind: "note",
            title: "偏好",
            text: "默认中文回复",
            client: "wfxm-local",
            occurredAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8",
    )
    const result = await importLegacyMemoryFile(store, { path })
    expect(result).toMatchObject({ scanned: 1, imported: 1, skipped: 0 })
    const rows = await store.listBySubject({ subject: "owner", status: "candidate" })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.content).toContain("默认中文回复")
  })

  it("remaps legacy owner subject when subjectOverrides is given", async () => {
    const path = join(root, "memory.json")
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        records: [
          {
            ownerId: "owner",
            scope: "user",
            kind: "note",
            title: "偏好",
            text: "默认中文回复",
            client: "wfxm-local",
            occurredAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8",
    )
    const result = await importLegacyMemoryFile(store, {
      path,
      defaultSubject: "wx-owner",
      subjectOverrides: { owner: "wx-owner" },
      projectId: "wechat",
    })
    expect(result).toMatchObject({ scanned: 1, imported: 1, skipped: 0 })
    const rows = await store.listBySubject({ subject: "wx-owner", status: "candidate" })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.provenance.note).toContain("project:wechat")
    expect(await store.listBySubject({ subject: "owner" })).toHaveLength(0)
  })

  it("honours legacy confirmed kind", async () => {
    const path = join(root, "memory.json")
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        records: [
          {
            ownerId: "owner",
            scope: "user",
            kind: "confirmed",
            title: "t",
            text: "长期事实",
            client: "wfxm-local",
            occurredAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8",
    )
    await importLegacyMemoryFile(store, { path })
    const confirmed = await store.listBySubject({ subject: "owner", status: "confirmed" })
    expect(confirmed).toHaveLength(1)
  })
})
