import { describe, expect, it } from "vitest"
import { createIncidentStore, type IncidentRecordInput } from "./incident-store.js"
import { makeTestDb } from "./testing.js"

function input(overrides: Partial<IncidentRecordInput> = {}): IncidentRecordInput {
  const now = new Date("2026-12-04T06:00:00.000Z")
  return {
    incidentId: "IN-7K3F9Q",
    stage: "llm",
    errorCode: "E-LLM-01",
    createdAt: now,
    lastSeenAt: now,
    turnId: "turn-1723456789",
    conversationId: "conv-1",
    subject: "owner",
    summary: "模型调用失败",
    detail: { model: "gpt-4o-mini" },
    ...overrides,
  }
}

describe("incidentStore", () => {
  it("dedupes by (turnId, stage, errorCode) and accumulates the count", async () => {
    const db = await makeTestDb()
    try {
      const store = createIncidentStore(db.db)
      const first = await store.record(input())
      const second = await store.record(
        input({ incidentId: "IN-OTHER1", summary: "again" }),
      )
      expect(second.incidentId).toBe(first.incidentId)
      expect(second.occurrenceCount).toBe(2)
      expect(await store.getById("IN-7K3F9Q")).toMatchObject({
        occurrenceCount: 2,
        stage: "llm",
        errorCode: "E-LLM-01",
        turnId: "turn-1723456789",
        summary: "again",
      })
    } finally {
      await db.close()
    }
  })

  it("creates a new row for a different stage or turn", async () => {
    const db = await makeTestDb()
    try {
      const store = createIncidentStore(db.db)
      await store.record(input())
      const otherStage = await store.record(input({ incidentId: "IN-STAGE1", stage: "tool" }))
      const otherTurn = await store.record(
        input({ incidentId: "IN-TURN01", turnId: "turn-other" }),
      )
      expect(otherStage.incidentId).toBe("IN-STAGE1")
      expect(otherTurn.incidentId).toBe("IN-TURN01")
      expect(await store.list({ subject: "owner" })).toHaveLength(3)
    } finally {
      await db.close()
    }
  })

  it("dedupes notification-style failures by (messageId, stage, errorCode)", async () => {
    const db = await makeTestDb()
    try {
      const store = createIncidentStore(db.db)
      const base = input({ turnId: null, messageId: "msg-1", stage: "task" })
      const a = await store.record({ ...base, incidentId: "IN-MSG001" })
      const b = await store.record({ ...base, incidentId: "IN-MSG002" })
      expect(b.incidentId).toBe(a.incidentId)
      expect(b.occurrenceCount).toBe(2)
    } finally {
      await db.close()
    }
  })

  it("finds the most recent open incident for a subject", async () => {
    const db = await makeTestDb()
    try {
      const store = createIncidentStore(db.db)
      await store.record(
        input({
          incidentId: "IN-OLD001",
          createdAt: new Date("2026-12-01T00:00:00.000Z"),
          lastSeenAt: new Date("2026-12-01T00:00:00.000Z"),
        }),
      )
      const latest = await store.record(
        input({
          incidentId: "IN-NEW001",
          turnId: "turn-new",
          createdAt: new Date("2026-12-04T00:00:00.000Z"),
          lastSeenAt: new Date("2026-12-04T00:00:00.000Z"),
        }),
      )
      const found = await store.findLastOpen("owner", Date.parse("2026-12-03T00:00:00.000Z"))
      expect(found?.incidentId).toBe(latest.incidentId)

      const none = await store.findLastOpen("someone-else", 0)
      expect(none).toBeNull()
    } finally {
      await db.close()
    }
  })

  it("prunes rows older than the retention window", async () => {
    const db = await makeTestDb()
    try {
      const store = createIncidentStore(db.db)
      await store.record(
        input({
          incidentId: "IN-AGED01",
          turnId: "turn-aged",
          createdAt: new Date("2026-10-01T00:00:00.000Z"),
          lastSeenAt: new Date("2026-10-01T00:00:00.000Z"),
        }),
      )
      await store.record(input({ incidentId: "IN-FRESH1", turnId: "turn-fresh" }))
      const deleted = await store.prune({
        retentionDays: 30,
        nowMs: Date.parse("2026-12-04T00:00:00.000Z"),
      })
      expect(deleted).toBe(1)
      expect(await store.getById("IN-AGED01")).toBeNull()
      expect(await store.getById("IN-FRESH1")).not.toBeNull()
    } finally {
      await db.close()
    }
  })

  it("aggregates occurrence counts by error code, stage and app version", async () => {
    const db = await makeTestDb()
    try {
      const store = createIncidentStore(db.db)
      // 同一轮同类失败累加 occurrence_count。
      await store.record(
        input({ incidentId: "IN-STAT01", turnId: "turn-stat", appVersion: "v1" }),
      )
      await store.record(
        input({ incidentId: "IN-STAT01", turnId: "turn-stat", appVersion: "v1" }),
      )
      await store.record(
        input({
          incidentId: "IN-STAT02",
          turnId: "turn-tool",
          stage: "tool",
          errorCode: "E-TOOL-01",
          appVersion: "v2",
        }),
      )

      const stats = await store.stats()
      expect(stats.total).toBe(3)
      expect(stats.byErrorCode).toEqual([
        { key: "E-LLM-01", count: 2 },
        { key: "E-TOOL-01", count: 1 },
      ])
      expect(stats.byStage).toEqual([
        { key: "llm", count: 2 },
        { key: "tool", count: 1 },
      ])
      expect(stats.byAppVersion).toEqual([
        { key: "v1", count: 2 },
        { key: "v2", count: 1 },
      ])

      const future = await store.stats({ sinceMs: Date.parse("2026-12-05T00:00:00.000Z") })
      expect(future.total).toBe(0)
    } finally {
      await db.close()
    }
  })
})
