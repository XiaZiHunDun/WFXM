import { describe, expect, it } from "vitest"
import { createCalendarStore, type CalendarEventRecord } from "./calendar-store.js"
import { makeTestDb } from "./testing.js"

const HOUR = 60 * 60 * 1000
const BASE = Date.UTC(2026, 11, 18, 1, 0) // 2026-12-18 09:00 +08:00

function event(overrides: Partial<CalendarEventRecord> = {}): CalendarEventRecord {
  return {
    id: crypto.randomUUID(),
    subject: "u-owner",
    title: "周会",
    startsAtMs: BASE,
    endsAtMs: BASE + HOUR,
    location: "",
    notes: "",
    status: "confirmed",
    source: "local",
    createdAtMs: BASE,
    updatedAtMs: BASE,
    ...overrides,
  }
}

describe("calendar store", () => {
  it("lists a range by overlap and hides cancelled events", async () => {
    const db = await makeTestDb()
    try {
      const store = createCalendarStore(db.db)
      const morning = await store.create(event())
      await store.create(
        event({ title: "午餐", startsAtMs: BASE + 3 * HOUR, endsAtMs: BASE + 4 * HOUR }),
      )
      await store.create(event({ title: "已取消", status: "cancelled" }))

      const range = await store.listRange({
        subject: "u-owner",
        fromMs: BASE - HOUR,
        toMs: BASE + 5 * HOUR,
      })
      expect(range.map((row) => row.title)).toEqual(["周会", "午餐"])

      await store.cancel({ id: morning.id, subject: "u-owner" })
      expect(
        await store.listRange({ subject: "u-owner", fromMs: BASE, toMs: BASE + 5 * HOUR }),
      ).toHaveLength(1)
      expect(
        await store.listRange({
          subject: "u-owner",
          fromMs: BASE,
          toMs: BASE + 5 * HOUR,
          includeCancelled: true,
        }),
      ).toHaveLength(3)
    } finally {
      await db.close()
    }
  })

  it("detects overlaps and respects subject ownership", async () => {
    const db = await makeTestDb()
    try {
      const store = createCalendarStore(db.db)
      const created = await store.create(event())
      await store.create(
        event({ title: "相邻不冲突", startsAtMs: BASE + HOUR, endsAtMs: BASE + 2 * HOUR }),
      )

      const conflicts = await store.listOverlapping({
        subject: "u-owner",
        fromMs: BASE + 30 * 60 * 1000,
        toMs: BASE + 50 * 60 * 1000,
      })
      expect(conflicts.map((row) => row.title)).toEqual(["周会"])

      const excluding = await store.listOverlapping({
        subject: "u-owner",
        fromMs: BASE + 30 * 60 * 1000,
        toMs: BASE + 50 * 60 * 1000,
        excludeId: created.id,
      })
      expect(excluding).toEqual([])

      expect(
        await store.update({ id: created.id, subject: "other", patch: { title: "x" } }),
      ).toBeNull()
    } finally {
      await db.close()
    }
  })
})
