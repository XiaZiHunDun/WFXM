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

  it("filters by filename query across all rows, treating wildcards as literals", async () => {
    const db = await makeTestDb()
    try {
      const store = createAttachmentStore(db.db)
      const a1 = "00000000-0000-4000-8000-000000000001"
      const a2 = "00000000-0000-4000-8000-000000000002"
      const a3 = "00000000-0000-4000-8000-000000000003"
      await store.create(record(a1, 1_000, "周报-v1.docx"))
      await store.create(record(a2, 2_000, "周报-v2.docx"))
      await store.create(record(a3, 3_000, "100%进度.pdf"))
      await store.create(record("00000000-0000-4000-8000-000000000004", 4_000, "笔记.txt"))

      expect(
        (await store.listBySubject({ subject: "owner", query: "周报" })).map((r) => r.id),
      ).toEqual([a2, a1])
      // 大小写不敏感
      expect(
        (await store.listBySubject({ subject: "owner", query: "DOCX" })).map((r) => r.id),
      ).toEqual([a2, a1])
      // % 按字面处理，不匹配所有
      expect(
        (await store.listBySubject({ subject: "owner", query: "%" })).map((r) => r.id),
      ).toEqual([a3])
      expect(await store.listBySubject({ subject: "owner", query: "不存在" })).toEqual([])
    } finally {
      await db.close()
    }
  })
})
