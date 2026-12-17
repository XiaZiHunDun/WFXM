import { describe, expect, it } from "vitest"
import { createHealthStore, type HealthStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeHealthTools, type HealthToolContext } from "./health-tools.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00（周三）

function context(store: HealthStore): HealthToolContext {
  return {
    conversationId: "c1",
    wechatUserId: "u-owner",
    healthStore: store,
    nowMs: () => NOW,
  }
}

function tool(store: HealthStore, name: string) {
  const found = makeHealthTools(context(store)).find((item) => item.name === name)
  if (!found) throw new Error(`tool not found: ${name}`)
  return found
}

async function run(
  store: HealthStore,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: boolean; output?: string; reason?: string; meta?: Record<string, unknown> }> {
  return (await tool(store, name).run(args)) as {
    ok: boolean
    output?: string
    reason?: string
    meta?: Record<string, unknown>
  }
}

describe("health tools", () => {
  it("logs water records and summarizes them locally", async () => {
    const db = await makeTestDb()
    try {
      const store = createHealthStore(db.db)
      const result = await run(store, "health_log", { kind: "water", value: 8 })
      expect(result.ok).toBe(true)
      expect(result.output).toContain("已记录健康档案")
      expect(result.output).toContain("饮水 8杯")

      const summary = await run(store, "health_summary", { period: "this_week" })
      expect(summary.ok).toBe(true)
      expect(summary.output).toContain("仅来自本地手工录入")
      expect(summary.output).toContain("未接入运动设备")
      expect(summary.output).toContain("饮水")
      expect(summary.output).toContain("8杯")
    } finally {
      await db.close()
    }
  })

  it("records blood pressure from a slash string or value + value2", async () => {
    const db = await makeTestDb()
    try {
      const store = createHealthStore(db.db)
      const fromString = await run(store, "health_log", {
        kind: "blood_pressure",
        value: "120/80",
      })
      expect(fromString.ok).toBe(true)
      expect(fromString.output).toContain("血压 120/80mmHg")

      const fromPair = await run(store, "health_log", {
        kind: "blood_pressure",
        value: 118,
        value2: 76,
        note: "午后",
      })
      expect(fromPair.ok).toBe(true)
      expect(fromPair.output).toContain("血压 118/76mmHg")
      expect(fromPair.output).toContain("午后")

      const missing = await run(store, "health_log", { kind: "blood_pressure", value: 120 })
      expect(missing.ok).toBe(false)
      const invalid = await run(store, "health_log", {
        kind: "blood_pressure",
        value: "80/120",
      })
      expect(invalid.ok).toBe(false)
    } finally {
      await db.close()
    }
  })

  it("aggregates weight, sleep and exercise in this week", async () => {
    const db = await makeTestDb()
    try {
      const store = createHealthStore(db.db)
      await run(store, "health_log", {
        kind: "weight",
        value: 66,
        occurredAt: "2026-12-14 08:00",
      })
      await run(store, "health_log", {
        kind: "weight",
        value: 65,
        occurredAt: "2026-12-15 08:00",
      })
      await run(store, "health_log", {
        kind: "sleep",
        value: 7,
        occurredAt: "2026-12-15 07:00",
      })
      await run(store, "health_log", {
        kind: "sleep",
        value: 6.5,
        occurredAt: "2026-12-16 07:00",
      })
      await run(store, "health_log", {
        kind: "exercise",
        value: 30,
        occurredAt: "2026-12-15 19:00",
      })
      await run(store, "health_log", {
        kind: "exercise",
        value: 5,
        unit: "公里",
        occurredAt: "2026-12-16 19:00",
      })
      // 上周记录不应进入本周汇总。
      await run(store, "health_log", {
        kind: "exercise",
        value: 60,
        occurredAt: "2026-12-08 19:00",
      })

      const summary = await run(store, "health_summary", { period: "this_week" })
      expect(summary.ok).toBe(true)
      expect(summary.output).toContain("体重：2 条，最新 65kg")
      expect(summary.output).toContain("范围 65-66kg")
      expect(summary.output).toContain("睡眠：合计 13.5小时（2 条，平均 6.75小时）")
      expect(summary.output).toContain("运动：5公里；30分钟")

      const exerciseOnly = await run(store, "health_summary", {
        period: "this_week",
        kind: "exercise",
      })
      expect(exerciseOnly.ok).toBe(true)
      expect(exerciseOnly.output).toContain("运动：")
      expect(exerciseOnly.output).not.toContain("体重：")
      expect(exerciseOnly.output).toContain("5公里")

      const lastWeek = await run(store, "health_summary", {
        period: "last_week",
        kind: "exercise",
      })
      expect(lastWeek.ok).toBe(true)
      expect(lastWeek.output).toContain("上周")
      expect(lastWeek.output).toContain("60分钟")
      expect(lastWeek.output).not.toContain("5公里")
    } finally {
      await db.close()
    }
  })

  it("accepts unit-based bounds for water and sleep", async () => {
    const db = await makeTestDb()
    try {
      const store = createHealthStore(db.db)
      const water = await run(store, "health_log", { kind: "water", value: 300, unit: "ml" })
      expect(water.ok).toBe(true)
      expect(water.output).toContain("饮水 300ml")

      const sleep = await run(store, "health_log", { kind: "sleep", value: 480, unit: "分钟" })
      expect(sleep.ok).toBe(true)
      expect(sleep.output).toContain("睡眠 480分钟")

      // 小时单位下超过 24 仍拒绝；杯单位下超过 100 仍拒绝。
      expect((await run(store, "health_log", { kind: "sleep", value: 25 })).ok).toBe(false)
      expect((await run(store, "health_log", { kind: "water", value: 101 })).ok).toBe(false)
    } finally {
      await db.close()
    }
  })

  it("reports empty summary and validates inputs", async () => {
    const db = await makeTestDb()
    try {
      const store = createHealthStore(db.db)
      const empty = await run(store, "health_summary", { period: "this_week" })
      expect(empty.ok).toBe(true)
      expect(empty.output).toContain("还没有手工健康记录")
      expect(empty.output).toContain("未接入运动设备")

      expect((await run(store, "health_log", { kind: "sleep", value: 25 })).ok).toBe(false)
      expect((await run(store, "health_log", { kind: "unknown", value: 1 })).ok).toBe(false)
      expect(
        (await run(store, "health_log", { kind: "water", value: 8, note: "x".repeat(201) })).ok,
      ).toBe(false)
      expect((await run(store, "health_summary", { kind: "unknown" })).ok).toBe(false)
    } finally {
      await db.close()
    }
  })
})
