import { describe, expect, it } from "vitest"
import { createCalendarStore, createReminderStore, type ReminderRecord } from "@butler/persistence"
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
    delayIfBusyMinutes: null,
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
  const calendarStore = createCalendarStore(db.db)
  const wiring = {
    reminderStore: store,
    calendarStore,
    channels: new Map(),
  } as unknown as Wiring
  return { db, store, calendarStore, wiring }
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

  it("defers busy reminders until the calendar is free and re-checks each time", async () => {
    const { db, store, calendarStore } = await setup()
    try {
      const fireAtMs = 1_000_000 - 1_000
      const reminder = record({ delayIfBusyMinutes: 30, fireAtMs })
      await store.create(reminder)
      await calendarStore.create({
        id: crypto.randomUUID(),
        subject: "u-owner",
        title: "周会",
        startsAtMs: 1_000_000 - 60_000,
        endsAtMs: 1_000_000 + 60_000,
        location: "",
        notes: "",
        status: "confirmed",
        source: "local",
        createdAtMs: 0,
        updatedAtMs: 0,
      })
      const audits: { action: string; detail: Record<string, unknown> }[] = []
      const wiring = {
        reminderStore: store,
        calendarStore,
        channels: new Map(),
        runtimeStore: {
          async appendAuditEvent(event: {
            action: string
            detail?: Record<string, unknown>
          }): Promise<void> {
            audits.push({ action: event.action, detail: event.detail ?? {} })
          },
        },
      } as unknown as Wiring

      const sent: string[] = []
      const send = async (args: { text: string }) => {
        sent.push(args.text)
        return { ok: true as const }
      }

      const first = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => 1_000_000,
        send,
      })
      expect(first).toEqual({ fired: 0, failed: 0 })
      expect(sent).toEqual([])
      const deferredFireAt = fireAtMs + 30 * 60_000
      expect(await store.get(reminder.id)).toMatchObject({
        status: "active",
        fireAtMs: deferredFireAt,
        delayIfBusyMinutes: 30,
      })
      expect(audits).toEqual([
        {
          action: "reminder.deferred",
          detail: expect.objectContaining({
            reminderId: reminder.id,
            delayMinutes: 30,
            reason: "calendar_busy",
            nextFireAt: new Date(deferredFireAt).toISOString(),
          }),
        },
      ])

      // 顺延后的时刻仍在开会，应再次顺延。
      await calendarStore.create({
        id: crypto.randomUUID(),
        subject: "u-owner",
        title: "评审会",
        startsAtMs: deferredFireAt - 60_000,
        endsAtMs: deferredFireAt + 60_000,
        location: "",
        notes: "",
        status: "confirmed",
        source: "local",
        createdAtMs: 0,
        updatedAtMs: 0,
      })
      const second = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => deferredFireAt,
        send,
      })
      expect(second).toEqual({ fired: 0, failed: 0 })
      const secondFireAt = deferredFireAt + 30 * 60_000
      expect((await store.get(reminder.id))?.fireAtMs).toBe(secondFireAt)
      expect(sent).toEqual([])

      // 会议结束后恢复触发。
      const third = await runReminderTick({
        wiring,
        env: {},
        nowMs: () => secondFireAt,
        send,
      })
      expect(third).toEqual({ fired: 1, failed: 0 })
      expect(sent).toEqual(["【提醒】喝水"])
      expect((await store.get(reminder.id))?.status).toBe("done")
    } finally {
      await db.close()
    }
  })

  it("fires reminders normally when calendar is free, delay is unset, or store is missing", async () => {
    const { db, store, calendarStore, wiring } = await setup()
    try {
      const busyEvent = {
        id: crypto.randomUUID(),
        subject: "u-owner",
        title: "周会",
        startsAtMs: 1_000_000 - 60_000,
        endsAtMs: 1_000_000 + 60_000,
        location: "",
        notes: "",
        status: "confirmed" as const,
        source: "local",
        createdAtMs: 0,
        updatedAtMs: 0,
      }
      await calendarStore.create(busyEvent)
      const send = async () => ({ ok: true as const })

      // 未配置 delayIfBusyMinutes：即使有冲突也正常触发。
      const plain = record({ delayIfBusyMinutes: null })
      await store.create(plain)
      expect(await runReminderTick({ wiring, env: {}, nowMs: () => 1_000_000, send })).toEqual({
        fired: 1,
        failed: 0,
      })
      expect((await store.get(plain.id))?.status).toBe("done")

      // 取消冲突日程后，配置了顺延的提醒在空闲时正常触发。
      await calendarStore.cancel({ id: busyEvent.id, subject: "u-owner" })
      const noConflict = record({ delayIfBusyMinutes: 30 })
      await store.create(noConflict)
      expect(await runReminderTick({ wiring, env: {}, nowMs: () => 1_000_000, send })).toEqual({
        fired: 1,
        failed: 0,
      })
      expect((await store.get(noConflict.id))?.status).toBe("done")

      // 没有 calendarStore：降级为正常触发。
      const noStore = record({ delayIfBusyMinutes: 30 })
      await store.create(noStore)
      const wiringWithoutCalendar = {
        reminderStore: store,
        channels: new Map(),
      } as unknown as Wiring
      expect(
        await runReminderTick({
          wiring: wiringWithoutCalendar,
          env: {},
          nowMs: () => 1_000_000,
          send,
        }),
      ).toEqual({ fired: 1, failed: 0 })
      expect((await store.get(noStore.id))?.status).toBe("done")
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
