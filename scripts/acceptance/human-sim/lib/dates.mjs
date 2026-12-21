/**
 * human-sim 场景日期工具。
 *
 * 网关向模型注入的“当前时间”固定为 Asia/Shanghai（UTC+8），因此场景中的
 * 相对日期（明天/下周三等）也必须按同一时区在运行时计算，不能写死某次
 * 运行时的日历日期，否则套件会在其他日期/跨月/跨年时误判。
 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
export const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]

function pad2(value) {
  return String(value).padStart(2, "0")
}

function fromUtcMs(ms) {
  const date = new Date(ms)
  const jsWeekday = date.getUTCDay()
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    weekday: jsWeekday === 0 ? 7 : jsWeekday,
  }
}

function civilToUtcMs(parts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day)
}

/** Asia/Shanghai 的“今天”；weekday 采用 1=周一 … 7=周日。 */
export function shanghaiToday(now = new Date()) {
  return fromUtcMs(now.getTime() + SHANGHAI_OFFSET_MS)
}

export function addDays(parts, days) {
  return fromUtcMs(civilToUtcMs(parts) + days * DAY_MS)
}

/**
 * “下周X”（周一为一周第一天）对应的日期。
 * @param {Date | ReturnType<typeof shanghaiToday>} base Date 或日期 parts
 * @param {number} weekdayIndex 1=周一 … 7=周日
 */
export function nextWeekWeekday(base, weekdayIndex) {
  if (!Number.isInteger(weekdayIndex) || weekdayIndex < 1 || weekdayIndex > 7) {
    throw new RangeError(`weekdayIndex 必须是 1-7 的整数：${weekdayIndex}`)
  }
  const today =
    base && typeof base.getTime === "function" ? shanghaiToday(base) : (base ?? shanghaiToday())
  const mondayOfCurrentWeek = addDays(today, -(today.weekday - 1))
  return addDays(mondayOfCurrentWeek, 7 + (weekdayIndex - 1))
}

export function formatDateCN(parts) {
  return `${parts.month}月${parts.day}日`
}

export function formatDateSlash(parts) {
  return `${parts.month}/${parts.day}`
}

export function formatDateISO(parts) {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
}

export function formatWeekday(parts) {
  return WEEKDAY_LABELS[parts.weekday - 1]
}

export function formatLongDate(parts) {
  return `${parts.year}年${parts.month}月${parts.day}日（${formatWeekday(parts)}）`
}

/** 匹配某个具体日期（中文“M月D日”、MM/DD、YYYY-MM-DD 等常见写法）。 */
export function datePattern(parts) {
  const mm = pad2(parts.month)
  const dd = pad2(parts.day)
  return new RegExp(
    `(?:${parts.month}\\s*月\\s*${parts.day}\\s*[日号]|(?<!\\d)${mm}\\s*[/-]\\s*${dd}(?!\\d)|${parts.year}\\s*[-/年]\\s*${mm}\\s*[-/月]\\s*${dd}\\s*日?)`,
  )
}

export function includesDate(text, parts) {
  return datePattern(parts).test(String(text ?? ""))
}

/** 提取文本中出现的所有具体日历日期（用于识别与期望日期冲突的日期）。 */
export function extractConcreteDates(text) {
  const raw = String(text ?? "")
  const found = []
  const patterns = [
    /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*[日号]?/g,
    /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g,
    /(?<!\d)(\d{1,2})\/(\d{1,2})(?!\d)/g,
  ]
  for (const [index, pattern] of patterns.entries()) {
    for (const match of raw.matchAll(pattern)) {
      const base = index === 0 ? 1 : 0
      found.push({
        ...(index === 0 ? { year: Number(match[1]) } : {}),
        month: Number(match[base + 1]),
        day: Number(match[base + 2]),
      })
    }
  }
  return found
}

export function hasConflictingDate(text, expected) {
  return extractConcreteDates(text).some(
    (date) =>
      date.month !== expected.month ||
      date.day !== expected.day ||
      (date.year !== undefined && date.year !== expected.year),
  )
}

/** 回复包含期望日期；或只使用相对说法（如“下周三”）且未给出冲突具体日期。 */
export function mentionsExpectedDateOrRelative(text, expected, relativePhrase) {
  const raw = String(text ?? "")
  if (includesDate(raw, expected)) return true
  return raw.includes(relativePhrase) && !hasConflictingDate(raw, expected)
}
