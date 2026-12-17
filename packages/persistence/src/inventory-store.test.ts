import { describe, expect, it } from "vitest"
import { createInventoryStore, type InventoryItemRecord } from "./inventory-store.js"
import { makeTestDb } from "./testing.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00

function item(overrides: Partial<InventoryItemRecord> = {}): InventoryItemRecord {
  return {
    id: crypto.randomUUID(),
    subject: "owner",
    name: "牛奶",
    quantity: 2,
    unit: "盒",
    category: "乳制品",
    expiresAtMs: NOW + 2 * 86_400_000,
    note: "",
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...overrides,
  }
}

describe("inventory store", () => {
  it("lists by subject ordered by expiry and supports keyword search", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      const later = item({ name: "鸡蛋", category: "蛋类", expiresAtMs: NOW + 5 * 86_400_000 })
      const sooner = item({ name: "牛奶", note: "早餐喝" })
      const none = item({ name: "大米", category: "主食", expiresAtMs: null })
      await store.create(later)
      await store.create(sooner)
      await store.create(none)
      await store.create(item({ subject: "other", name: "牛奶" }))

      const rows = await store.listBySubject({ subject: "owner" })
      expect(rows.map((row) => row.name)).toEqual(["牛奶", "鸡蛋", "大米"])
      expect(rows[0]).toMatchObject({ quantity: 2, unit: "盒", category: "乳制品" })

      expect(
        (await store.listBySubject({ subject: "owner", keyword: "早餐" })).map((r) => r.name),
      ).toEqual(["牛奶"])
      expect(
        (await store.listBySubject({ subject: "owner", keyword: "蛋" })).map((r) => r.name),
      ).toEqual(["鸡蛋"])
      expect(await store.listBySubject({ subject: "owner", keyword: "不存在" })).toEqual([])
    } finally {
      await db.close()
    }
  })

  it("treats LIKE wildcards in keywords as literals", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      await store.create(item({ name: "100%果汁" }))
      await store.create(item({ name: "牛奶" }))

      // % 与 _ 应按字面匹配，而不是通配全部。
      expect(
        (await store.listBySubject({ subject: "owner", keyword: "%" })).map((r) => r.name),
      ).toEqual(["100%果汁"])
      expect(
        (await store.listBySubject({ subject: "owner", keyword: "_" })).map((r) => r.name),
      ).toEqual([])
      expect(
        (await store.listBySubject({ subject: "owner", keyword: "100%" })).map((r) => r.name),
      ).toEqual(["100%果汁"])
    } finally {
      await db.close()
    }
  })

  it("updates and removes only within the owning subject", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      const record = item()
      await store.create(record)

      const updated = await store.update({
        id: record.id,
        subject: "owner",
        patch: { quantity: 1, expiresAtMs: null, note: "还剩一盒" },
      })
      expect(updated).toMatchObject({ quantity: 1, expiresAtMs: null, note: "还剩一盒" })

      expect(
        await store.update({ id: record.id, subject: "other", patch: { quantity: 9 } }),
      ).toBeNull()
      expect(await store.remove({ id: record.id, subject: "other" })).toBe(false)
      expect(await store.remove({ id: record.id, subject: "owner" })).toBe(true)
      expect(await store.get(record.id)).toBeNull()
    } finally {
      await db.close()
    }
  })
})
