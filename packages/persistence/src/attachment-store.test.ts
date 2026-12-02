import { describe, expect, it } from "vitest"
import type { AttachmentRecord } from "@butler/domain/knowledge/attachment.js"
import { createAttachmentStore } from "./attachment-store.js"
import { makeTestDb } from "./testing.js"

function record(id: string, createdAt: number, filename = "a.txt"): AttachmentRecord {
  return {
    id,
    subject: "owner",
    filename,
    mimeType: "text/plain",
    byteSize: 3,
    kind: "document",
    storagePath: `${id}/${filename}`,
    extractedText: "abc",
    parseStatus: "parsed",
    parseError: null,
    provenance: { channel: "wechat" },
    createdAt,
    updatedAt: createdAt,
  }
}

describe("attachmentStore", () => {
  it("round-trips create/get/list/delete", async () => {
    const db = await makeTestDb()
    try {
      const store = createAttachmentStore(db.db)
      const first = record("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", 1_000)
      const later = record("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", 2_000, "b.txt")
      await store.create(first)
      await store.create(later)

      expect(await store.get(first.id)).toMatchObject({
        filename: "a.txt",
        parseStatus: "parsed",
        extractedText: "abc",
        provenance: { channel: "wechat" },
      })
      expect(await store.get("ffffffff-ffff-ffff-ffff-ffffffffffff")).toBeNull()

      const listed = await store.listBySubject({ subject: "owner" })
      expect(listed.map((item) => item.id)).toEqual([later.id, first.id])

      const limited = await store.listBySubject({ subject: "owner", limit: 1 })
      expect(limited.map((item) => item.id)).toEqual([later.id])

      expect(await store.delete("ffffffff-ffff-ffff-ffff-ffffffffffff")).toBe(false)
      expect(await store.delete(first.id)).toBe(true)
      expect(await store.listBySubject({ subject: "owner" })).toHaveLength(1)
    } finally {
      await db.close()
    }
  })
})
