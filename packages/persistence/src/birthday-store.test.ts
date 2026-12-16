import { describe, expect, it } from "vitest"
import { createBirthdayStore, type BirthdayRecord } from "./birthday-store.js"
import { makeTestDb } from "./testing.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00

function birthday(overrides: Partial<BirthdayRecord> = {}): BirthdayRecord {
  return {
    id: crypto.randomUUID(),
    subject: "owner",
    name: "小王",
    month: 3,
    day: 1,
    birthYear: 1990,
    advanceDays: 3,
    notes: "",
    reminderId: null,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...overrides,
  }
}

describe("birthday store", () => {
  it("creates, gets and lists by subject ordered by month and day", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      const march = birthday({ name: "小王", month: 3, day: 1 })
      const january = birthday({ name: "妈妈", month: 1, day: 5 })
      await store.create(march)
      await store.create(january)
      await store.create(birthday({ subject: "other", name: "别人", month: 6, day: 1 }))

      expect(await store.get(march.id)).toMatchObject({
        name: "小王",
        month: 3,
        day: 1,
        birthYear: 1990,
        advanceDays: 3,
      })
      const rows = await store.listBySubject({ subject: "owner" })
      expect(rows.map((row) => row.name)).toEqual(["妈妈", "小王"])
      expect(await store.listBySubject({ subject: "other" })).toHaveLength(1)
    } finally {
      await db.close()
    }
  })

  it("updates and removes only within the owning subject", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      const record = birthday()
      await store.create(record)

      const updated = await store.update({
        id: record.id,
        subject: "owner",
        patch: { notes: "爱吃草莓蛋糕", reminderId: crypto.randomUUID() },
      })
      expect(updated).toMatchObject({ notes: "爱吃草莓蛋糕" })
      expect(updated?.reminderId).toBeTruthy()

      expect(
        await store.update({ id: record.id, subject: "other", patch: { notes: "x" } }),
      ).toBeNull()
      expect(await store.remove({ id: record.id, subject: "other" })).toBe(false)
      expect(await store.remove({ id: record.id, subject: "owner" })).toBe(true)
      expect(await store.get(record.id)).toBeNull()
    } finally {
      await db.close()
    }
  })
})
