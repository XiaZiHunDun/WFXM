/**
 * 本地生日档案（P20）：纯本地状态，没有外部副作用。
 *
 * `birthday_add` 保存生日并按 `advanceDays` 创建年度提醒（复用 reminders 的
 * `yearly` + `advanceDays`）；`birthday_list` 列出近期生日；`birthday_delete`
 * 删除档案并取消关联的年度提醒。
 */
import type { LLMTool } from "@butler/adapters"
import type {
  BirthdayRecord,
  BirthdayStore,
  ReminderRecord,
  ReminderStore,
} from "@butler/persistence"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { parseReminderConfig } from "./reminder-config.js"
import { firstYearlyReminderFireAtMs, formatReminderTime } from "./reminder-time.js"

export const BIRTHDAY_TOOL_NAMES = ["birthday_add", "birthday_list", "birthday_delete"] as const

export const BIRTHDAY_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "birthday_add",
    description:
      "把一位亲友的生日记入本地生日档案，并按提前天数自动创建年度提醒。用户说「记住小王的生日，提前3天提醒」时使用。birthday 支持 YYYY-MM-DD 或 MM-DD（如 1990-03-01 / 03-01）；advanceDays 默认 3，time 默认 09:00（Asia/Shanghai）。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "亲友姓名或称呼。" },
        birthday: {
          type: "string",
          description: "生日日期：YYYY-MM-DD 或 MM-DD，如 1990-03-01 / 03-01。",
        },
        advanceDays: {
          type: "number",
          description: "提前多少天提醒，0-30，默认 3。",
        },
        time: { type: "string", description: "提醒时间 HH:mm（Asia/Shanghai），默认 09:00。" },
        notes: { type: "string", description: "备注，可选。" },
      },
      required: ["name", "birthday"],
    },
  },
  {
    name: "birthday_list",
    description:
      "列出本地生日档案，按距离下一次生日的天数排序。用户问「最近谁过生日」「小王的生日是哪天」时使用；withinDays 可只看 N 天内要过生日的人。只读。",
    parameters: {
      type: "object",
      properties: {
        withinDays: { type: "number", description: "只看未来 N 天内过生日的人，可选。" },
      },
    },
  },
  {
    name: "birthday_delete",
    description:
      "删除一条生日档案，并取消关联的年度提醒。id 与 query 二选一；query 命中多条时返回候选，先反问用户。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "生日档案 id（已知时优先）。" },
        query: { type: "string", description: "姓名关键词。" },
      },
    },
  },
]

export interface BirthdayToolContext {
  readonly wechatUserId?: string
  readonly conversationId: string
  readonly birthdayStore?: BirthdayStore
  readonly reminderStore?: ReminderStore | null
  readonly env?: NodeJS.ProcessEnv
  /** 测试注入固定时钟。 */
  readonly nowMs?: () => number
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_NAME_CHARS = 60
const MAX_NOTES_CHARS = 300
const DEFAULT_ADVANCE_DAYS = 3
const MAX_ADVANCE_DAYS = 30
/** 列表展示上限，与存储层默认对齐；超出时明确提示截断。 */
const LIST_LIMIT = 200

function subjectOf(ctx: BirthdayToolContext): string {
  return ctx.wechatUserId?.trim() || "owner"
}

function now(ctx: BirthdayToolContext): number {
  return ctx.nowMs?.() ?? Date.now()
}

function requireStore(ctx: BirthdayToolContext): BirthdayStore | null {
  return ctx.birthdayStore ?? null
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

interface ShanghaiDateParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
}

function shanghaiParts(ms: number): ShanghaiDateParts {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  }
}

type ParsedBirthdayDate =
  | {
      readonly ok: true
      readonly month: number
      readonly day: number
      readonly birthYear: number | null
    }
  | { readonly ok: false; readonly reason: string }

function parseBirthdayDate(raw: string, nowMs: number): ParsedBirthdayDate {
  const normalized = raw
    .trim()
    .replace(/年/g, "-")
    .replace(/月/g, "-")
    .replace(/日/g, "")
    .replace(/[/.]/g, "-")
  if (normalized.length === 0)
    return { ok: false, reason: "请给出具体生日日期（如 1990-03-01 或 03-01）。" }
  const full = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(normalized)
  const monthDay = /^(\d{1,2})-(\d{1,2})$/.exec(normalized)
  let month: number
  let day: number
  let birthYear: number | null = null
  if (full !== null) {
    birthYear = Number(full[1])
    month = Number(full[2])
    day = Number(full[3])
    const currentYear = shanghaiParts(nowMs).year
    if (birthYear < 1900 || birthYear > currentYear) {
      return { ok: false, reason: "出生年份不合法，请检查后再试。" }
    }
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(birthYear, month)) {
      return { ok: false, reason: "生日日期不合法，请给出真实存在的日期。" }
    }
  } else if (monthDay !== null) {
    month = Number(monthDay[1])
    day = Number(monthDay[2])
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(2024, month)) {
      return { ok: false, reason: "生日日期不合法，请给出真实存在的日期（如 03-01）。" }
    }
  } else {
    return {
      ok: false,
      reason: "生日格式不正确，请用 YYYY-MM-DD 或 MM-DD（如 1990-03-01 / 03-01）。",
    }
  }
  return { ok: true, month, day, birthYear }
}

type ParsedTimeOfDay =
  | { readonly ok: true; readonly hour: number; readonly minute: number }
  | {
      readonly ok: false
      readonly reason: string
    }

function parseTimeOfDay(raw: string): ParsedTimeOfDay {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: true, hour: 9, minute: 0 }
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(trimmed)
  if (match === null) return { ok: false, reason: "提醒时间格式应为 HH:mm（如 09:00）。" }
  return { ok: true, hour: Number(match[1]), minute: Number(match[2]) }
}

function nextBirthdayInfo(
  month: number,
  day: number,
  nowMs: number,
): { readonly days: number; readonly year: number } {
  const p = shanghaiParts(nowMs)
  const todayUtc = Date.UTC(p.year, p.month - 1, p.day)
  for (let year = p.year; year <= p.year + 1; year += 1) {
    const clampedDay = Math.min(day, daysInMonth(year, month))
    const occurrenceUtc = Date.UTC(year, month - 1, clampedDay)
    if (occurrenceUtc >= todayUtc) {
      return {
        days: Math.round((occurrenceUtc - todayUtc) / DAY_MS),
        year,
      }
    }
  }
  return { days: 0, year: p.year + 1 }
}

/** 人类可读的生日行，例如 `小王 3 月 1 日（还有 12 天）｜提前 3 天提醒`。 */
export function formatBirthdayLine(record: BirthdayRecord, nowMs: number): string {
  const info = nextBirthdayInfo(record.month, record.day, nowMs)
  const when = info.days === 0 ? "今天" : `还有 ${info.days} 天`
  const age =
    record.birthYear === null || record.birthYear > info.year
      ? ""
      : `，${info.year - record.birthYear} 岁`
  const parts = [`${record.name} ${record.month} 月 ${record.day} 日（${when}${age}）`]
  if (record.advanceDays > 0) parts.push(`提前 ${record.advanceDays} 天提醒`)
  if (record.notes.length > 0) parts.push(`备注 ${record.notes}`)
  return parts.join("｜")
}

function numbered(rows: readonly BirthdayRecord[], nowMs: number): string {
  return rows
    .map((record, index) => `${index + 1}. ${formatBirthdayLine(record, nowMs)}`)
    .join("\n")
}

type TargetResult =
  | { readonly kind: "found"; readonly birthday: BirthdayRecord }
  | { readonly kind: "candidates"; readonly rows: readonly BirthdayRecord[] }
  | { readonly kind: "missing"; readonly reason: string }

async function resolveTarget(
  store: BirthdayStore,
  subject: string,
  args: Readonly<Record<string, unknown>>,
): Promise<TargetResult> {
  const id = typeof args["id"] === "string" ? args["id"].trim() : ""
  if (id.length > 0) {
    const record = await store.get(id)
    if (!record || record.subject !== subject) {
      return { kind: "missing", reason: "未找到这条生日档案，可能已被删除。" }
    }
    return { kind: "found", birthday: record }
  }
  const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : ""
  if (query.length === 0) return { kind: "missing", reason: "请给出要删除的生日姓名或 id。" }
  const rows = await store.listBySubject({ subject })
  const matches = rows.filter((record) => record.name.toLowerCase().includes(query))
  if (matches.length === 0) return { kind: "missing", reason: "未找到匹配的生日档案。" }
  if (matches.length === 1) {
    const only = matches[0]
    if (!only) return { kind: "missing", reason: "未找到匹配的生日档案。" }
    return { kind: "found", birthday: only }
  }
  return { kind: "candidates", rows: matches.slice(0, 10) }
}

export function makeBirthdayAddTool(ctx: BirthdayToolContext): ToolDefinition {
  return {
    name: makeToolName("birthday_add"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "生日档案功能暂不可用，请联系管理员。" }
        const name = typeof args["name"] === "string" ? args["name"].trim() : ""
        if (name.length === 0) return { ok: false, reason: "请给出亲友姓名或称呼。" }
        if (name.length > MAX_NAME_CHARS)
          return { ok: false, reason: "姓名过长，请控制在 60 字以内。" }
        const nowMs = now(ctx)
        const birthdayRaw = typeof args["birthday"] === "string" ? args["birthday"] : ""
        const parsedDate = parseBirthdayDate(birthdayRaw, nowMs)
        if (!parsedDate.ok) return { ok: false, reason: parsedDate.reason }

        let advanceDays = DEFAULT_ADVANCE_DAYS
        const advanceRaw = args["advanceDays"]
        if (advanceRaw !== undefined && advanceRaw !== null && advanceRaw !== "") {
          if (typeof advanceRaw !== "number" || !Number.isFinite(advanceRaw)) {
            return { ok: false, reason: "advanceDays 需要是 0-30 之间的整数。" }
          }
          advanceDays = Math.floor(advanceRaw)
          if (advanceDays < 0 || advanceDays > MAX_ADVANCE_DAYS) {
            return { ok: false, reason: `advanceDays 需要在 0-${MAX_ADVANCE_DAYS} 之间。` }
          }
        }
        const parsedTime = parseTimeOfDay(typeof args["time"] === "string" ? args["time"] : "")
        if (!parsedTime.ok) return { ok: false, reason: parsedTime.reason }
        const notes = typeof args["notes"] === "string" ? args["notes"].trim() : ""
        if (notes.length > MAX_NOTES_CHARS)
          return { ok: false, reason: "备注过长，请控制在 300 字以内。" }

        const subject = subjectOf(ctx)
        let record: BirthdayRecord = {
          id: crypto.randomUUID(),
          subject,
          name,
          month: parsedDate.month,
          day: parsedDate.day,
          birthYear: parsedDate.birthYear,
          advanceDays,
          notes,
          reminderId: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        }
        await store.create(record)

        const reminderStore = ctx.reminderStore ?? null
        const wechatUserId = ctx.wechatUserId?.trim()
        let reminderNote = "\n当前环境未启用提醒，仅保存生日档案。"
        let reminderId: string | null = null
        let fireAtMs: number | null = null
        if (reminderStore !== null && reminderStore !== undefined && wechatUserId) {
          try {
            const config = parseReminderConfig(ctx.env ?? process.env)
            if (!config.enabled) {
              reminderNote = "\n当前环境未启用提醒，仅保存生日档案。"
            } else if ((await reminderStore.countActiveBySubject(subject)) >= config.maxPerOwner) {
              reminderNote = `\n提醒数量已达上限（${config.maxPerOwner} 条），未创建年度提醒。`
            } else {
              fireAtMs = firstYearlyReminderFireAtMs({
                nowMs,
                month: record.month,
                day: record.day,
                hour: parsedTime.hour,
                minute: parsedTime.minute,
                advanceDays,
              })
              const reminder: ReminderRecord = {
                id: crypto.randomUUID(),
                subject,
                wechatUserId,
                conversationId: ctx.conversationId,
                content: `${name}生日（${record.month}月${record.day}日）`,
                fireAtMs,
                repeat: "yearly",
                dayOfMonth: record.day,
                monthOfYear: record.month,
                advanceDays,
                intervalMinutes: null,
                delayIfBusyMinutes: null,
                status: "active",
                attemptCount: 0,
                lastAttemptAtMs: null,
                lastError: null,
                firedAtMs: null,
                createdAtMs: nowMs,
                updatedAtMs: nowMs,
              }
              await reminderStore.create(reminder)
              reminderId = reminder.id
              const updated = await store.update({
                id: record.id,
                subject,
                patch: { reminderId },
              })
              if (updated !== null) record = updated
              reminderNote = `\n已设置年度提醒：${formatReminderTime(fireAtMs)}（提前 ${advanceDays} 天）`
            }
          } catch (err) {
            reminderNote = `\n年度提醒创建失败：${err instanceof Error ? err.message : String(err)}`
          }
        }
        return {
          ok: true,
          output: `已记住生日：${formatBirthdayLine(record, nowMs)}${reminderNote}`,
          meta: {
            birthdayId: record.id,
            reminderId,
            ...(fireAtMs === null ? {} : { fireAtMs }),
          },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeBirthdayListTool(ctx: BirthdayToolContext): ToolDefinition {
  return {
    name: makeToolName("birthday_list"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "生日档案功能暂不可用，请联系管理员。" }
        const subject = subjectOf(ctx)
        const nowMs = now(ctx)
        let withinDays: number | null = null
        const withinRaw = args["withinDays"]
        if (withinRaw !== undefined && withinRaw !== null && withinRaw !== "") {
          if (typeof withinRaw !== "number" || !Number.isFinite(withinRaw) || withinRaw < 0) {
            return { ok: false, reason: "withinDays 需要是大于等于 0 的数字。" }
          }
          withinDays = Math.floor(withinRaw)
        }
        const rows = await store.listBySubject({ subject, limit: LIST_LIMIT + 1 })
        if (rows.length === 0) return { ok: true, output: "还没有记录生日。" }
        const truncated = rows.length > LIST_LIMIT
        const visible = truncated ? rows.slice(0, LIST_LIMIT) : rows
        const withDays = visible.map((record) => ({
          record,
          info: nextBirthdayInfo(record.month, record.day, nowMs),
        }))
        const filtered =
          withinDays === null ? withDays : withDays.filter((item) => item.info.days <= withinDays)
        if (filtered.length === 0) {
          return { ok: true, output: `未来 ${withinDays ?? 0} 天内没有生日。` }
        }
        filtered.sort((left, right) => {
          if (left.info.days !== right.info.days) return left.info.days - right.info.days
          if (left.record.month !== right.record.month)
            return left.record.month - right.record.month
          return left.record.day - right.record.day
        })
        const header =
          withinDays === null
            ? `生日档案（${filtered.length} 条）：`
            : `${withinDays} 天内的生日（${filtered.length} 条）：`
        return {
          ok: true,
          output: `${header}${truncated ? "\n（仅显示最近 200 条）" : ""}\n${numbered(
            filtered.map((item) => item.record),
            nowMs,
          )}`,
          meta: { birthdayIds: filtered.map((item) => item.record.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeBirthdayDeleteTool(ctx: BirthdayToolContext): ToolDefinition {
  return {
    name: makeToolName("birthday_delete"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "生日档案功能暂不可用，请联系管理员。" }
        const subject = subjectOf(ctx)
        const nowMs = now(ctx)
        const target = await resolveTarget(store, subject, args)
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return {
            ok: true,
            output: `找到多条匹配的生日档案，请先确认要删除哪一条：\n${target.rows
              .map(
                (record, index) =>
                  `${index + 1}. ${formatBirthdayLine(record, nowMs)}（id=${record.id}）`,
              )
              .join("\n")}`,
            meta: { birthdayIds: target.rows.map((row) => row.id) },
          }
        }
        const record = target.birthday
        const removed = await store.remove({ id: record.id, subject })
        if (!removed) return { ok: false, reason: "删除失败，请稍后重试。" }
        let reminderNote = ""
        if (
          record.reminderId !== null &&
          ctx.reminderStore !== null &&
          ctx.reminderStore !== undefined
        ) {
          try {
            const cancelled = await ctx.reminderStore.cancel({
              id: record.reminderId,
              subject,
            })
            if (cancelled) reminderNote = "，并已取消年度提醒"
          } catch {
            reminderNote = "，但年度提醒取消失败"
          }
        }
        return {
          ok: true,
          output: `已删除生日档案：${formatBirthdayLine(record, nowMs)}${reminderNote}`,
          meta: { birthdayId: record.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeBirthdayTools(ctx: BirthdayToolContext): readonly ToolDefinition[] {
  return [makeBirthdayAddTool(ctx), makeBirthdayListTool(ctx), makeBirthdayDeleteTool(ctx)]
}
