import { describe, expect, it } from "vitest"
import { createReminderStore, type ReminderRecord } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import type { Wiring } from "../bootstrap/wiring.js"
import {
  formatReminderMessage,
  runReminderTick,
  startReminderWorkerIfEnabled,
} from "./reminder-worker.js"

function record(overrides: Partial<ReminderRecord> = {}): ReminderRecord {
  const now = 1_000_000
  return {
    id: crypto.randomUUID(),
    subject: "u-owner",
    wechatUserId: "u-owner",
    conversationId: "c1",
    content: "喝水",
    fireAtMs: now - 1_000,
    repeat: "once",
    dayOfMonth: null,
    monthOfYear: null,
    advanceDays: 0,
    intervalMinutes: null,
    status: "active",
    attemptCount: 0,
    lastAttemptAtMs: null,
    lastError: null,
    firedAtMs: null,
    createdAtMs: now - 10_000,
    updatedAtMs: now - 10_000,
    ...overrides,
  }
}

async function setup() {
  const db = await makeTestDb()
  const store = createReminderStore(db.db)
  const wiring = { reminderStore: store, channels: new Map() } as unknown as Wiring
  return { db, store, wiring }
}

describe("runReminderTick", () => {
  it("sends due reminders and marks once reminders done", async () => {
    const { db, store, wiring } = await setup()
    try {
      const reminder = record()
      await store.create(reminder)
      const sent: { to: string; text: string }[] = []
      const stats = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => 1_000_000,
        send: async (args) => {
          sent.push({ to: args.to, text: args.text })
          return { ok: true }
        },
      })
      expect(stats).toEqual({ fired: 1, failed: 0 })
      expect(sent).toEqual([{ to: "u-owner", text: "【提醒】喝水" }])
      expect(await store.get(reminder.id)).toMatchObject({ status: "done", firedAtMs: 1_000_000 })
    } finally {
      await db.close()
    }
  })

  it("advances fixed interval reminders by intervalMinutes", async () => {
    const { db, store, wiring } = await setup()
    try {
      const reminder = record({
        repeat: "interval",
        intervalMinutes: 120,
        fireAtMs: 1_000_000 - 1_000,
      })
      await store.create(reminder)
      const stats = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => 1_000_000,
        send: async () => ({ ok: true }),
      })
      expect(stats).toEqual({ fired: 1, failed: 0 })
      expect((await store.get(reminder.id))?.fireAtMs).toBe(1_000_000 - 1_000 + 7_200_000)
    } finally {
      await db.close()
    }
  })

  it("resets missed interval reminders from now to avoid burst catch-up", async () => {
    const { db, store, wiring } = await setup()
    try {
      const reminder = record({
        repeat: "interval",
        intervalMinutes: 120,
        fireAtMs: 1_000_000 - 10_800_000,
      })
      await store.create(reminder)
      await runReminderTick({
        wiring,
        env: {},
        nowMs: () => 1_000_000,
        send: async () => ({ ok: true }),
      })
      expect((await store.get(reminder.id))?.fireAtMs).toBe(1_000_000 + 7_200_000)
    } finally {
      await db.close()
    }
  })

  it("advances daily reminders to the next day", async () => {
    const { db, store, wiring } = await setup()
    try {
      const reminder = record({ repeat: "daily" })
      await store.create(reminder)
      await runReminderTick({
        wiring,
        env: {},
        nowMs: () => 1_000_000,
        send: async () => ({ ok: true }),
      })
      expect(await store.get(reminder.id)).toMatchObject({
        status: "active",
        fireAtMs: reminder.fireAtMs + 86_400_000,
      })
    } finally {
      await db.close()
    }
  })

  it("skips weekends for workday reminders", async () => {
    const { db, store, wiring } = await setup()
    try {
      // 2026-01-02 是周五 09:00（Asia/Shanghai）。
      const friday = Date.UTC(2026, 0, 2, 1, 0)
      const reminder = record({ repeat: "weekdays", fireAtMs: friday })
      await store.create(reminder)
      const stats = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => friday + 60_000,
        send: async () => ({ ok: true }),
      })
      expect(stats).toEqual({ fired: 1, failed: 0 })
      expect(await store.get(reminder.id)).toMatchObject({
        status: "active",
        fireAtMs: Date.UTC(2026, 0, 5, 1, 0),
      })
    } finally {
      await db.close()
    }
  })

  it("clamps monthly reminders to the last day and restores the intended day", async () => {
    const { db, store, wiring } = await setup()
    try {
      // 2026-01-31 09:00（Asia/Shanghai），每月 31 号。
      const jan31 = Date.UTC(2026, 0, 31, 1, 0)
      const reminder = record({ repeat: "monthly", dayOfMonth: 31, fireAtMs: jan31 })
      await store.create(reminder)

      await runReminderTick({
        wiring,
        env: {},
        nowMs: () => jan31 + 60_000,
        send: async () => ({ ok: true }),
      })
      const feb = await store.get(reminder.id)
      expect(feb).toMatchObject({ status: "active", fireAtMs: Date.UTC(2026, 1, 28, 1, 0) })
      expect(feb?.dayOfMonth).toBe(31)

      // 2 月 28 号触发后应回到 3 月 31 号，而不是继续漂移。
      await runReminderTick({
        wiring,
        env: {},
        nowMs: () => Date.UTC(2026, 1, 28, 1, 0) + 60_000,
        send: async () => ({ ok: true }),
      })
      expect(await store.get(reminder.id)).toMatchObject({
        status: "active",
        fireAtMs: Date.UTC(2026, 2, 31, 1, 0),
      })
    } finally {
      await db.close()
    }
  })

  it("advances yearly reminders and restores leap day", async () => {
    const { db, store, wiring } = await setup()
    try {
      // 2026-02-28 09:00（Asia/Shanghai）触发 2 月 29 日年度提醒。
      const feb28 = Date.UTC(2026, 1, 28, 1, 0)
      const reminder = record({
        repeat: "yearly",
        dayOfMonth: 29,
        monthOfYear: 2,
        advanceDays: 0,
        fireAtMs: feb28,
      })
      await store.create(reminder)

      await runReminderTick({
        wiring,
        env: {},
        nowMs: () => feb28 + 60_000,
        send: async () => ({ ok: true }),
      })
      const next = await store.get(reminder.id)
      expect(next).toMatchObject({ status: "active", fireAtMs: Date.UTC(2027, 1, 28, 1, 0) })
      expect(next).toMatchObject({ dayOfMonth: 29, monthOfYear: 2 })

      const feb27 = Date.UTC(2027, 1, 28, 1, 0)
      await runReminderTick({
        wiring,
        env: {},
        nowMs: () => feb27 + 60_000,
        send: async () => ({ ok: true }),
      })
      expect(await store.get(reminder.id)).toMatchObject({
        status: "active",
        fireAtMs: Date.UTC(2028, 1, 29, 1, 0),
      })
    } finally {
      await db.close()
    }
  })

  it("keeps active reminders on send failure and retries after the cooldown", async () => {
    const { db, store, wiring } = await setup()
    try {
      const reminder = record()
      await store.create(reminder)
      const stats = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => 1_000_000,
        send: async () => ({ ok: false, reason: "network" }),
      })
      expect(stats).toEqual({ fired: 0, failed: 1 })
      expect(await store.get(reminder.id)).toMatchObject({
        status: "active",
        attemptCount: 1,
        lastError: "network",
      })

      const second = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => 1_000_500,
        send: async () => ({ ok: true }),
      })
      expect(second).toEqual({ fired: 0, failed: 0 })
    } finally {
      await db.close()
    }
  })

  it("marks late deliveries in the message", () => {
    const reminder = record({ fireAtMs: 1_000_000 - 10 * 60_000 })
    const text = formatReminderMessage(reminder, 1_000_000)
    expect(text).toContain("【提醒】喝水")
    expect(text).toContain("补发")
  })

  it("does not start the worker when disabled", async () => {
    const { db, wiring } = await setup()
    try {
      expect(
        startReminderWorkerIfEnabled({ wiring, env: { BUTLER_V5_REMINDERS_ENABLED: "0" } }),
      ).toBeNull()
    } finally {
      await db.close()
    }
  })

  it("does not start when reminder storage is unavailable", () => {
    const wiring = { channels: new Map() } as unknown as Wiring
    expect(
      startReminderWorkerIfEnabled({ wiring, env: { BUTLER_V5_REMINDERS_ENABLED: "1" } }),
    ).toBeNull()
  })
})
