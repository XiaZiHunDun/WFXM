import { describe, expect, it } from "vitest"
import {
  firstYearlyReminderFireAtMs,
  formatReminderSchedule,
  formatReminderTime,
  nextReminderFireAtMs,
  parseReminderTime,
} from "./reminder-time.js"

// 2026-11-23 12:00 Asia/Shanghai.
const NOW = Date.UTC(2026, 10, 23, 4, 0)
const TOMORROW_0930 = Date.UTC(2026, 10, 24, 1, 30)

describe("parseReminderTime", () => {
  it("parses Asia/Shanghai local time", () => {
    const result = parseReminderTime({
      text: "2026-11-24 09:30",
      repeat: "once",
      nowMs: NOW,
    })
    expect(result).toEqual({ ok: true, fireAtMs: TOMORROW_0930 })
  })

  it("accepts T separator, seconds and explicit offsets", () => {
    for (const text of [
      "2026-11-24T09:30",
      "2026-11-24 09:30:00",
      "2026-11-24T09:30:00+08:00",
      "2026-11-24T01:30:00Z",
    ]) {
      expect(parseReminderTime({ text, repeat: "once", nowMs: NOW })).toEqual({
        ok: true,
        fireAtMs: TOMORROW_0930,
      })
    }
  })

  it("rejects impossible dates instead of silently normalizing", () => {
    expect(parseReminderTime({ text: "2026-02-30 09:00", repeat: "once", nowMs: NOW }).ok).toBe(
      false,
    )
    expect(parseReminderTime({ text: "2026-11-24 25:00", repeat: "once", nowMs: NOW }).ok).toBe(
      false,
    )
    expect(parseReminderTime({ text: "明天早上", repeat: "once", nowMs: NOW }).ok).toBe(false)
  })

  it("rejects past once reminders", () => {
    const result = parseReminderTime({
      text: "2026-11-23 08:00",
      repeat: "once",
      nowMs: NOW,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("已过去")
  })

  it("rolls past daily/weekly times forward", () => {
    const daily = parseReminderTime({
      text: "2026-11-23 08:00",
      repeat: "daily",
      nowMs: NOW,
    })
    expect(daily).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 10, 24, 0, 0) })

    const weekly = parseReminderTime({
      text: "2026-11-16 08:00",
      repeat: "weekly",
      nowMs: NOW,
    })
    expect(weekly).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 10, 30, 0, 0) })
  })

  it("skips weekends for workday reminders", () => {
    // 2026-11-23 是周一；周六 08:00 应顺延到周一 08:00。
    const future = parseReminderTime({
      text: "2026-11-28 08:00",
      repeat: "weekdays",
      nowMs: NOW,
    })
    expect(future).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 10, 30, 0, 0) })

    // 周六且已过去：先补到周一 08:00（已过去），再顺延到周二 08:00。
    const past = parseReminderTime({
      text: "2026-11-21 08:00",
      repeat: "weekdays",
      nowMs: NOW,
    })
    expect(past).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 10, 24, 0, 0) })

    const workday = parseReminderTime({
      text: "2026-11-24 08:00",
      repeat: "weekdays",
      nowMs: NOW,
    })
    expect(workday).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 10, 24, 0, 0) })
  })

  it("rolls past monthly times to the next month and keeps the day", () => {
    const result = parseReminderTime({
      text: "2026-11-05 09:00",
      repeat: "monthly",
      nowMs: NOW,
    })
    expect(result).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 11, 5, 1, 0), dayOfMonth: 5 })
  })

  it("clamps monthly reminders in short months without losing the day", () => {
    // 2026-02-10 12:00 Asia/Shanghai；每月 31 号 → 2 月 28 号。
    const febNow = Date.UTC(2026, 1, 10, 4, 0)
    const result = parseReminderTime({
      text: "2026-01-31 09:00",
      repeat: "monthly",
      nowMs: febNow,
    })
    expect(result).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 1, 28, 1, 0), dayOfMonth: 31 })
  })
})

describe("formatReminderTime / schedule", () => {
  it("formats in Asia/Shanghai", () => {
    expect(formatReminderTime(TOMORROW_0930)).toBe("2026-11-24 09:30")
    expect(formatReminderSchedule(TOMORROW_0930, "once")).toBe("2026-11-24 09:30")
    expect(formatReminderSchedule(TOMORROW_0930, "daily")).toBe("每天 09:30")
    expect(formatReminderSchedule(TOMORROW_0930, "weekly")).toMatch(/^每周[一二三四五六日] 09:30$/)
    expect(formatReminderSchedule(TOMORROW_0930, "weekdays")).toBe("每个工作日 09:30")
    // 2 月夹到 28 号，展示仍用用户说的 31 号。
    expect(formatReminderSchedule(Date.UTC(2026, 1, 28, 1, 30), "monthly", 31)).toBe(
      "每月 31 号 09:30",
    )
  })

  it("advances recurring reminders", () => {
    expect(nextReminderFireAtMs(TOMORROW_0930, "once")).toBeUndefined()
    expect(nextReminderFireAtMs(TOMORROW_0930, "daily")).toBe(TOMORROW_0930 + 86_400_000)
    expect(nextReminderFireAtMs(TOMORROW_0930, "weekly")).toBe(TOMORROW_0930 + 7 * 86_400_000)
  })

  it("handles fixed interval reminders", () => {
    expect(formatReminderSchedule(TOMORROW_0930, "interval", null, null, null, 120)).toBe(
      "每 2 小时（首次 2026-11-24 09:30）",
    )
    expect(formatReminderSchedule(TOMORROW_0930, "interval", null, null, null, 90)).toBe(
      "每 90 分钟（首次 2026-11-24 09:30）",
    )
    expect(nextReminderFireAtMs(TOMORROW_0930, "interval", null, null, 0, 120)).toBe(
      TOMORROW_0930 + 2 * 60 * 60 * 1000,
    )
    // 2026-11-23 08:00 已过去，按 2 小时步进到 14:00（Asia/Shanghai）。
    const rolled = parseReminderTime({
      text: "2026-11-23 08:00",
      repeat: "interval",
      nowMs: NOW,
      intervalMinutes: 120,
    })
    expect(rolled).toEqual({ ok: true, fireAtMs: Date.UTC(2026, 10, 23, 6, 0) })
  })

  it("advances workday reminders across the weekend", () => {
    const friday = Date.UTC(2026, 0, 2, 1, 0)
    expect(nextReminderFireAtMs(friday, "weekdays")).toBe(Date.UTC(2026, 0, 5, 1, 0))
  })

  it("advances monthly reminders and restores the intended day", () => {
    const jan31 = Date.UTC(2026, 0, 31, 1, 0)
    const feb28 = nextReminderFireAtMs(jan31, "monthly", 31)
    expect(feb28).toBe(Date.UTC(2026, 1, 28, 1, 0))
    expect(nextReminderFireAtMs(feb28 as number, "monthly", 31)).toBe(Date.UTC(2026, 2, 31, 1, 0))
  })

  it("parses yearly reminders and preserves month/day across short months", () => {
    const future = parseReminderTime({
      text: "2026-12-01 09:00",
      repeat: "yearly",
      nowMs: NOW,
    })
    expect(future).toEqual({
      ok: true,
      fireAtMs: Date.UTC(2026, 11, 1, 1, 0),
      dayOfMonth: 1,
      monthOfYear: 12,
    })

    // 2026-02-10 12:00 Asia/Shanghai；2024-02-29 的年度提醒在 2026 年夹到 2 月 28 号。
    const febNow = Date.UTC(2026, 1, 10, 4, 0)
    const leap = parseReminderTime({
      text: "2024-02-29 09:00",
      repeat: "yearly",
      nowMs: febNow,
    })
    expect(leap).toEqual({
      ok: true,
      fireAtMs: Date.UTC(2026, 1, 28, 1, 0),
      dayOfMonth: 29,
      monthOfYear: 2,
    })
  })

  it("formats and advances yearly reminders, restoring leap day", () => {
    const feb28 = Date.UTC(2026, 1, 28, 1, 0)
    expect(formatReminderSchedule(feb28, "yearly", 28, 2, 0)).toBe("每年 2 月 28 号 09:00")
    expect(formatReminderSchedule(feb28, "yearly", 29, 2, 3)).toBe(
      "每年 2 月 29 号 09:00（提前 3 天）",
    )

    const next2027 = nextReminderFireAtMs(feb28, "yearly", 29, 2, 0)
    expect(next2027).toBe(Date.UTC(2027, 1, 28, 1, 0))
    const leap2028 = nextReminderFireAtMs(next2027 as number, "yearly", 29, 2, 0)
    expect(leap2028).toBe(Date.UTC(2028, 1, 29, 1, 0))
  })

  it("advances yearly reminders with advance days across year boundaries", () => {
    const dec29 = Date.UTC(2025, 11, 29, 1, 0)
    expect(nextReminderFireAtMs(dec29, "yearly", 1, 1, 3)).toBe(Date.UTC(2026, 11, 29, 1, 0))
  })

  it("computes the first yearly fire time with advance days", () => {
    // 2026-12-16 10:00 Asia/Shanghai；3 月 1 日生日提前 3 天 → 2027-02-26 09:00。
    const now = Date.UTC(2026, 11, 16, 2, 0)
    expect(
      firstYearlyReminderFireAtMs({
        nowMs: now,
        month: 3,
        day: 1,
        hour: 9,
        minute: 0,
        advanceDays: 3,
      }),
    ).toBe(Date.UTC(2027, 1, 26, 1, 0))
    // 已过今年提前提醒窗口时滚到下一年。
    expect(
      firstYearlyReminderFireAtMs({
        nowMs: Date.UTC(2026, 11, 20, 2, 0),
        month: 12,
        day: 22,
        hour: 9,
        minute: 0,
        advanceDays: 3,
      }),
    ).toBe(Date.UTC(2027, 11, 19, 1, 0))
  })
})
