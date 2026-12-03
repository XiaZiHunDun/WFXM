import { describe, expect, it } from "vitest"
import type { ArtifactRecord } from "@butler/domain/knowledge/artifact.js"
import { createArtifactStore } from "./artifact-store.js"
import { makeTestDb } from "./testing.js"

function record(
  id: string,
  createdAt: number,
  overrides: Partial<ArtifactRecord> = {},
): ArtifactRecord {
  return {
    id,
    source: "upload",
    subject: "owner",
    conversationId: null,
    runId: null,
    projectId: null,
    filename: "a.txt",
    mimeType: "text/plain",
    byteSize: 3,
    sha256: "abc",
    storagePath: `upload/${id}/a.txt`,
    metadata: { kind: "attachment" },
    createdAt,
    expiresAt: null,
    ...overrides,
  }
}

describe("artifactStore", () => {
  it("round-trips create/get/list/delete", async () => {
    const db = await makeTestDb()
    try {
      const store = createArtifactStore(db.db)
      const first = record("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", 1_000)
      const later = record("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", 2_000, {
        filename: "b.png",
        source: "generated",
        subject: "other",
      })
      await store.create(first)
      await store.create(later)

      expect(await store.get(first.id)).toMatchObject({
        filename: "a.txt",
        source: "upload",
        metadata: { kind: "attachment" },
      })
      expect(await store.get("ffffffff-ffff-ffff-ffff-ffffffffffff")).toBeNull()

      expect((await store.list()).map((item) => item.id)).toEqual([later.id, first.id])
      expect(
        (await store.list({ subject: "owner" })).map((item) => item.id),
      ).toEqual([first.id])
      expect(
        (await store.list({ source: "generated" })).map((item) => item.id),
      ).toEqual([later.id])
      expect((await store.list({ limit: 1 })).map((item) => item.id)).toEqual([later.id])

      expect(await store.delete("ffffffff-ffff-ffff-ffff-ffffffffffff")).toBe(false)
      expect(await store.delete(first.id)).toBe(true)
      expect(await store.list({ subject: "owner" })).toHaveLength(0)
    } finally {
      await db.close()
    }
  })

  it("filters by sha256 and aggregates stats by source", async () => {
    const db = await makeTestDb()
    try {
      const store = createArtifactStore(db.db)
      await store.create(record("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", 1_000, { sha256: "same" }))
      await store.create(
        record("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", 2_000, {
          source: "generated",
          sha256: "same",
          byteSize: 7,
        }),
      )
      await store.create(
        record("cccccccc-cccc-cccc-cccc-cccccccccccc", 3_000, {
          source: "cache",
          sha256: "other",
        }),
      )

      expect((await store.list({ sha256: "same" })).map((item) => item.id)).toEqual([
        "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      ])

      const stats = await store.stats()
      expect(stats).toHaveLength(3)
      expect(stats).toEqual(
        expect.arrayContaining([
          { source: "upload", count: 1, bytes: 3 },
          { source: "generated", count: 1, bytes: 7 },
          { source: "cache", count: 1, bytes: 3 },
        ]),
      )
    } finally {
      await db.close()
    }
  })

  it("lists expired records only", async () => {
    const db = await makeTestDb()
    try {
      const store = createArtifactStore(db.db)
      const expired = record("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", 1_000, {
        source: "cache",
        expiresAt: 2_000,
      })
      const alive = record("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", 1_500, {
        expiresAt: 9_000,
      })
      const forever = record("cccccccc-cccc-cccc-cccc-cccccccccccc", 1_600)
      await store.create(expired)
      await store.create(alive)
      await store.create(forever)

      expect((await store.listExpired(3_000)).map((item) => item.id)).toEqual([expired.id])
      expect(await store.listExpired(1_500)).toHaveLength(0)
    } finally {
      await db.close()
    }
  })
})
