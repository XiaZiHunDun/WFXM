/**
 * Reminder time parsing / formatting. Reminders always use Asia/Shanghai
 * (UTC+8, no DST), matching the rest of the butler surface.
 */
import type { ReminderRepeat } from "@butler/persistence"

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const

const LOCAL_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/
const ISO_WITH_ZONE_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/

export type ReminderTimeParseResult =
  | {
      readonly ok: true
      readonly fireAtMs: number
      readonly dayOfMonth?: number
      readonly monthOfYear?: number
    }
  | { readonly ok: false; readonly reason: string }

interface ShanghaiParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly weekday: number
}

function shanghaiParts(ms: number): ShanghaiParts {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: shifted.getUTCDay(),
  }
}

function pad(n: number): string {
  return n.toString().padStart(2, "0")
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** Asia/Shanghai 周一至周五（无调休），周六/周日不算工作日。 */
function isWorkday(weekday: number): boolean {
  return weekday >= 1 && weekday <= 5
}

/** 同一个墙上时间（Asia/Shanghai，无夏令时）的下一天。 */
function dayAfterMs(ms: number): number {
  const p = shanghaiParts(ms)
  return Date.UTC(p.year, p.month - 1, p.day + 1, p.hour, p.minute, p.second) - SHANGHAI_OFFSET_MS
}

/** 下一个工作日（严格晚于当前时刻），跳过周六/周日。 */
function nextWorkdayFireAtMs(ms: number): number {
  let next = dayAfterMs(ms)
  for (let i = 0; i < 7 && !isWorkday(shanghaiParts(next).weekday); i += 1) {
    next = dayAfterMs(next)
  }
  return next
}

/**
 * 平移 N 个月并把日期夹到当月最后一天（`每月 31 号` 在 2 月落到 28/29 号），
 * 墙上时间保持不变。dayOfMonth 由调用方保留，所以 3 月会回到 31 号。
 */
function monthShiftedMs(ms: number, months: number, dayOfMonth: number): number {
  const p = shanghaiParts(ms)
  const index = p.year * 12 + (p.month - 1) + months
  const year = Math.floor(index / 12)
  const month = (index % 12) + 1
  const day = Math.min(Math.max(dayOfMonth, 1), daysInMonth(year, month))
  return Date.UTC(year, month - 1, day, p.hour, p.minute, p.second) - SHANGHAI_OFFSET_MS
}

/** 严格晚于 `ms` 的下一次「每月 dayOfMonth 号」时刻。 */
function nextMonthlyFireAtMs(ms: number, dayOfMonth: number): number {
  const sameMonth = monthShiftedMs(ms, 0, dayOfMonth)
  return sameMonth > ms ? sameMonth : monthShiftedMs(ms, 1, dayOfMonth)
}

/**
 * 年度锚点（month/day）在指定年份的提醒时刻：先夹到该年当月天数，
 * 再提前 `advanceDays` 天，墙上时间保持不变。
 */
function yearlyReminderMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  advanceDays: number,
): number {
  const clampedDay = Math.min(Math.max(day, 1), daysInMonth(year, month))
  return (
    Date.UTC(year, month - 1, clampedDay - advanceDays, hour, minute, second) - SHANGHAI_OFFSET_MS
  )
}

/** 严格晚于给定时刻的下一次年度锚点提醒（用于重复提醒推进）。 */
function nextYearlyFireAtMs(ms: number, month: number, day: number, advanceDays: number): number {
  const p = shanghaiParts(ms)
  for (let offset = 0; offset < 4; offset += 1) {
    const candidate = yearlyReminderMs(
      p.year + offset,
      month,
      day,
      p.hour,
      p.minute,
      p.second,
      advanceDays,
    )
    if (candidate > ms) return candidate
  }
  return yearlyReminderMs(p.year + 4, month, day, p.hour, p.minute, p.second, advanceDays)
}

/** 从 `nowMs` 起计算下一次年度锚点提醒（含提前天数），用于创建生日提醒。 */
export function firstYearlyReminderFireAtMs(input: {
  readonly nowMs: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly advanceDays?: number
}): number {
  const advanceDays = input.advanceDays ?? 0
  const nowParts = shanghaiParts(input.nowMs)
  for (let offset = 0; offset < 3; offset += 1) {
    const candidate = yearlyReminderMs(
      nowParts.year + offset,
      input.month,
      input.day,
      input.hour,
      input.minute,
      0,
      advanceDays,
    )
    if (candidate > input.nowMs) return candidate
  }
  return yearlyReminderMs(
    nowParts.year + 3,
    input.month,
    input.day,
    input.hour,
    input.minute,
    0,
    advanceDays,
  )
}

/** `2026-11-24 09:30` in Asia/Shanghai. */
export function formatReminderTime(ms: number): string {
  const p = shanghaiParts(ms)
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

/** `每 2 小时` / `每 90 分钟`。 */
export function formatIntervalLabel(intervalMinutes: number): string {
  const minutes = Math.max(1, Math.round(intervalMinutes))
  return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`
}

/** Owner-facing fire description, e.g. `每天 08:00` / `每周一 09:00` / `每月 5 号 09:00` / `每 2 小时`. */
export function formatReminderSchedule(
  ms: number,
  repeat: ReminderRepeat,
  dayOfMonth?: number | null,
  monthOfYear?: number | null,
  advanceDays?: number | null,
  intervalMinutes?: number | null,
): string {
  const p = shanghaiParts(ms)
  const time = `${pad(p.hour)}:${pad(p.minute)}`
  if (repeat === "daily") return `每天 ${time}`
  if (repeat === "weekly") return `每${WEEKDAY_LABELS[p.weekday] ?? "周"} ${time}`
  if (repeat === "weekdays") return `每个工作日 ${time}`
  if (repeat === "monthly") return `每月 ${dayOfMonth ?? p.day} 号 ${time}`
  if (repeat === "yearly") {
    const month = monthOfYear ?? p.month
    const day = dayOfMonth ?? p.day
    const advance =
      advanceDays !== undefined && advanceDays !== null && advanceDays > 0
        ? `（提前 ${advanceDays} 天）`
        : ""
    return `每年 ${month} 月 ${day} 号 ${time}${advance}`
  }
  if (repeat === "interval") {
    const minutes = intervalMinutes ?? 60
    return `${formatIntervalLabel(minutes)}（首次 ${formatReminderTime(ms)}）`
  }
  return formatReminderTime(ms)
}

function parseLocalMatch(match: RegExpExecArray): ReminderTimeParseResult {
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, reason: "日期不合法，请给出具体时间（如 2026-11-24 09:30）" }
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, reason: "时间不合法，请给出 24 小时制时间（如 09:30）" }
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(utc)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return { ok: false, reason: "日期不合法，请给出真实存在的日期（如 2026-11-24 09:30）" }
  }
  return { ok: true, fireAtMs: utc - SHANGHAI_OFFSET_MS }
}

/**
 * 解析绝对时间（Asia/Shanghai），接受 `YYYY-MM-DD HH:mm` 或带时区的 ISO。
 * 不判断过去/未来，由调用方决定（提醒拒绝过去，待办允许逾期）。
 */
export function parseShanghaiDateTime(text: string): ReminderTimeParseResult {
  const trimmed = text.trim()
  if (!trimmed) {
    return { ok: false, reason: "请给出具体时间（如 2026-11-24 09:30）" }
  }
  const local = LOCAL_PATTERN.exec(trimmed)
  if (local) return parseLocalMatch(local)
  if (ISO_WITH_ZONE_PATTERN.test(trimmed)) {
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms)
      ? { ok: true, fireAtMs: ms }
      : { ok: false, reason: "时间格式不正确，请给出具体时间（如 2026-11-24 09:30）" }
  }
  return { ok: false, reason: "时间格式不正确，请给出具体时间（如 2026-11-24 09:30）" }
}

/**
 * Parses owner/LLM supplied absolute time. Accepts `YYYY-MM-DD HH:mm`
 * (Asia/Shanghai) or a full ISO timestamp with an explicit offset.
 * Past times are rejected for `once` and rolled forward for every repeat kind;
 * `weekdays` also skips weekends, `monthly` keeps the day-of-month.
 */
export function parseReminderTime(input: {
  readonly text: string
  readonly repeat: ReminderRepeat
  readonly nowMs: number
  readonly intervalMinutes?: number
}): ReminderTimeParseResult {
  const parsed = parseShanghaiDateTime(input.text)
  if (!parsed.ok) return parsed

  let fireAtMs = parsed.fireAtMs

  if (input.repeat === "interval") {
    const step = Math.max(1, input.intervalMinutes ?? 60) * 60_000
    if (fireAtMs <= input.nowMs) {
      const steps = Math.floor((input.nowMs - fireAtMs) / step) + 1
      fireAtMs += steps * step
    }
    return { ok: true, fireAtMs }
  }

  if (input.repeat === "weekdays") {
    // 最多推进两周：跨越最长周末 + 过去时间。
    for (
      let i = 0;
      i < 14 && (fireAtMs <= input.nowMs || !isWorkday(shanghaiParts(fireAtMs).weekday));
      i += 1
    ) {
      fireAtMs = dayAfterMs(fireAtMs)
    }
    if (fireAtMs <= input.nowMs || !isWorkday(shanghaiParts(fireAtMs).weekday)) {
      return { ok: false, reason: "提醒时间已过去，请给出未来时间" }
    }
    return { ok: true, fireAtMs }
  }

  if (input.repeat === "monthly") {
    const dayOfMonth = shanghaiParts(parsed.fireAtMs).day
    for (let i = 0; i < 2 && fireAtMs <= input.nowMs; i += 1) {
      fireAtMs = nextMonthlyFireAtMs(fireAtMs, dayOfMonth)
    }
    if (fireAtMs <= input.nowMs) {
      return { ok: false, reason: "提醒时间已过去，请给出未来时间" }
    }
    return { ok: true, fireAtMs, dayOfMonth }
  }

  if (input.repeat === "yearly") {
    const parsedParts = shanghaiParts(parsed.fireAtMs)
    if (fireAtMs <= input.nowMs) {
      const nowParts = shanghaiParts(input.nowMs)
      let found = false
      for (let offset = 0; offset < 3; offset += 1) {
        const candidate = yearlyReminderMs(
          nowParts.year + offset,
          parsedParts.month,
          parsedParts.day,
          parsedParts.hour,
          parsedParts.minute,
          parsedParts.second,
          0,
        )
        if (candidate > input.nowMs) {
          fireAtMs = candidate
          found = true
          break
        }
      }
      if (!found) return { ok: false, reason: "提醒时间已过去，请给出未来时间" }
    }
    return {
      ok: true,
      fireAtMs,
      dayOfMonth: parsedParts.day,
      monthOfYear: parsedParts.month,
    }
  }

  if (fireAtMs > input.nowMs) return { ok: true, fireAtMs }

  if (input.repeat === "once") {
    return { ok: false, reason: "提醒时间已过去，请给出未来时间" }
  }
  const step = input.repeat === "daily" ? DAY_MS : WEEK_MS
  // Roll forward until strictly in the future; at most a couple of steps.
  for (let i = 0; i < 2 && fireAtMs <= input.nowMs; i += 1) {
    fireAtMs += step
  }
  if (fireAtMs <= input.nowMs) {
    return { ok: false, reason: "提醒时间已过去，请给出未来时间" }
  }
  return { ok: true, fireAtMs }
}

/** Next occurrence for recurring reminders; undefined for `once`. */
export function nextReminderFireAtMs(
  fireAtMs: number,
  repeat: ReminderRepeat,
  dayOfMonth?: number | null,
  monthOfYear?: number | null,
  advanceDays?: number,
  intervalMinutes?: number | null,
): number | undefined {
  if (repeat === "daily") return fireAtMs + DAY_MS
  if (repeat === "weekly") return fireAtMs + WEEK_MS
  if (repeat === "weekdays") return nextWorkdayFireAtMs(fireAtMs)
  if (repeat === "monthly") {
    return nextMonthlyFireAtMs(fireAtMs, dayOfMonth ?? shanghaiParts(fireAtMs).day)
  }
  if (repeat === "yearly") {
    const p = shanghaiParts(fireAtMs)
    return nextYearlyFireAtMs(
      fireAtMs,
      monthOfYear ?? p.month,
      dayOfMonth ?? p.day,
      advanceDays ?? 0,
    )
  }
  if (repeat === "interval") {
    return fireAtMs + Math.max(1, intervalMinutes ?? 60) * 60_000
  }
  return undefined
}
