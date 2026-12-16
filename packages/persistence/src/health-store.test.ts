import { describe, expect, it } from "vitest"
import { createHealthStore, type HealthEntryRecord } from "./health-store.js"
import { makeTestDb } from "./testing.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00

function entry(overrides: Partial<HealthEntryRecord> = {}): HealthEntryRecord {
  return {
    id: crypto.randomUUID(),
    subject: "owner",
    kind: "water",
    value1: 8,
    value2: null,
    unit: "杯",
    note: "",
    occurredAtMs: NOW - 60_000,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...overrides,
  }
}

describe("health store", () => {
  it("lists entries by subject, kind and range in descending order", async () => {
    const db = await makeTestDb()
    try {
      const store = createHealthStore(db.db)
      await store.create(entry({ kind: "water", value1: 8, occurredAtMs: NOW - 60_000 }))
      await store.create(
        entry({ kind: "weight", value1: 65.5, unit: "kg", occurredAtMs: NOW - 30_000 }),
      )
      await store.create(entry({ kind: "water", value1: 6, occurredAtMs: NOW - 8 * 86_400_000 }))
      await store.create(entry({ subject: "other", kind: "water", value1: 3 }))

      const recent = await store.listBySubject({
        subject: "owner",
        fromMs: NOW - 86_400_000,
        toMs: NOW,
      })
      expect(recent).toHaveLength(2)
      expect(recent.map((row) => row.kind)).toEqual(["weight", "water"])

      const water = await store.listBySubject({ subject: "owner", kind: "water" })
      expect(water.map((row) => row.value1)).toEqual([8, 6])

      const ranged = await store.listBySubject({
        subject: "owner",
        kind: "water",
        fromMs: NOW - 86_400_000,
        toMs: NOW,
      })
      expect(ranged).toHaveLength(1)
      expect(ranged[0]?.value1).toBe(8)
    } finally {
      await db.close()
    }
  })

  it("persists blood pressure secondary value and notes", async () => {
    const db = await makeTestDb()
    try {
      const store = createHealthStore(db.db)
      const record = await store.create(
        entry({
          kind: "blood_pressure",
          value1: 120,
          value2: 80,
          unit: "mmHg",
          note: "早起测量",
        }),
      )
      const rows = await store.listBySubject({ subject: "owner", kind: "blood_pressure" })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        id: record.id,
        value1: 120,
        value2: 80,
        unit: "mmHg",
        note: "早起测量",
      })
    } finally {
      await db.close()
    }
  })
})
