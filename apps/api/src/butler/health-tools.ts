/**
 * 本地健康档案工具（P20 P1）：纯本地状态，没有外部副作用。
 *
 * 两个工具：`health_log`（手工记录饮水/体重/血压/睡眠/运动等）与
 * `health_summary`（按区间与类型汇总）。只使用用户手工录入的数据，
 * 不接入外部运动设备或健康平台；汇总输出会明确标注数据来源。
 */
import type { LLMTool } from "@butler/adapters"
import type { HealthEntryRecord, HealthKind, HealthStore } from "@butler/persistence"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { formatReminderTime, parseShanghaiDateTime } from "./reminder-time.js"

export const HEALTH_TOOL_NAMES = ["health_log", "health_summary"] as const

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_NOTE_CHARS = 200
const MAX_UNIT_CHARS = 16
const SUMMARY_LIMIT = 500

const HEALTH_KINDS: readonly HealthKind[] = [
  "water",
  "weight",
  "blood_pressure",
  "sleep",
  "exercise",
  "other",
]

const KIND_LABEL: Readonly<Record<HealthKind, string>> = {
  water: "饮水",
  weight: "体重",
  blood_pressure: "血压",
  sleep: "睡眠",
  exercise: "运动",
  other: "其他",
}

const DEFAULT_UNIT: Readonly<Record<HealthKind, string>> = {
  water: "杯",
  weight: "kg",
  blood_pressure: "mmHg",
  sleep: "小时",
  exercise: "分钟",
  other: "",
}

export const HEALTH_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "health_log",
    description:
      '手工记录一条本地健康数据（饮水、体重、血压、睡眠、运动等）。只保存在本地健康档案，不接入外部运动设备或健康平台。用户说「记一下今天喝水 8 杯」「把今天的体重和血压记录到健康档案」时使用。kind 必填；血压可用 value="120/80"，或 value=收缩压 + value2=舒张压；occurredAt 不传默认现在。',
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [...HEALTH_KINDS],
          description:
            "类型：water 饮水 / weight 体重 / blood_pressure 血压 / sleep 睡眠 / exercise 运动 / other 其他。",
        },
        value: {
          type: ["number", "string"],
          description: '主数值；血压为收缩压，也可直接传 "120/80" 这样的字符串。',
        },
        value2: {
          type: "number",
          description: '血压舒张压（血压必填，或把血压写成 value="120/80"）。',
        },
        unit: {
          type: "string",
          description:
            "单位，可选；默认 water 杯、weight kg、blood_pressure mmHg、sleep 小时、exercise 分钟。",
        },
        occurredAt: {
          type: "string",
          description: "发生时间 YYYY-MM-DD HH:mm（Asia/Shanghai），默认现在。",
        },
        note: { type: "string", description: "备注，可选。" },
      },
      required: ["kind", "value"],
    },
  },
  {
    name: "health_summary",
    description:
      "汇总本地健康档案：按周/月等区间和类型统计条数、合计、平均、最新值。仅基于用户手工录入的本地记录，不接入外部运动设备或健康平台。用户问「根据我本周运动记录」「总结这周睡眠」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        period: {
          type: "string",
          enum: ["this_week", "last_week", "this_month", "last_month", "last_7_days", "all"],
          description: "汇总区间，默认 this_week。",
        },
        from: { type: "string", description: "自定义起始时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm。" },
        to: { type: "string", description: "自定义结束时间，日期表示当天结束。" },
        kind: {
          type: "string",
          enum: [...HEALTH_KINDS],
          description: "只看某一类，可选。",
        },
      },
    },
  },
]

export interface HealthToolContext {
  readonly wechatUserId?: string
  readonly conversationId: string
  readonly healthStore?: HealthStore
  /** 测试注入固定时钟。 */
  readonly nowMs?: () => number
}

function subjectOf(ctx: HealthToolContext): string {
  return ctx.wechatUserId?.trim() || "owner"
}

function now(ctx: HealthToolContext): number {
  return ctx.nowMs?.() ?? Date.now()
}

function requireStore(ctx: HealthToolContext): HealthStore | null {
  return ctx.healthStore ?? null
}

function kindOf(raw: unknown): HealthKind | null {
  if (typeof raw !== "string") return null
  const text = raw.trim()
  return HEALTH_KINDS.find((kind) => kind === text) ?? null
}

/** 保留最多两位小数并去掉多余的 0。 */
export function formatHealthNumber(value: number): string {
  return String(Math.round(value * 100) / 100)
}

function parsePositiveNumber(raw: unknown): number | null {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : ""
  if (text.length === 0) return null
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) return null
  return value
}

interface ShanghaiParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly weekday: number
}

function shanghaiParts(ms: number): ShanghaiParts {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  }
}

function shanghaiMs(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute) - SHANGHAI_OFFSET_MS
}

interface Range {
  readonly fromMs: number
  readonly toMs: number
  readonly label: string
}

function monthRange(year: number, month: number): Range {
  return {
    fromMs: shanghaiMs(year, month, 1),
    toMs: shanghaiMs(year, month + 1, 1) - 1,
    label: `${year}-${String(month).padStart(2, "0")}`,
  }
}

function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const index = year * 12 + (month - 1) + delta
  return { year: Math.floor(index / 12), month: (index % 12) + 1 }
}

/** 本周一 00:00 起，周一为一周第一天（与 `ledger_*` / 提醒口径一致）。 */
function weekRange(nowMs: number, weeksAgo: number): Range {
  const p = shanghaiParts(nowMs)
  const mondayOffset = (p.weekday + 6) % 7
  const mondayMs = shanghaiMs(p.year, p.month, p.day - mondayOffset) - weeksAgo * 7 * DAY_MS
  return {
    fromMs: mondayMs,
    toMs: mondayMs + 7 * DAY_MS - 1,
    label: weeksAgo === 0 ? "本周" : "上周",
  }
}

function parseDateish(text: string): ReturnType<typeof parseShanghaiDateTime> {
  return /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? parseShanghaiDateTime(`${text} 00:00`)
    : parseShanghaiDateTime(text)
}

type ResolvedRange =
  { readonly ok: true; readonly range: Range } | { readonly ok: false; readonly reason: string }

function resolveRange(args: Readonly<Record<string, unknown>>, nowMs: number): ResolvedRange {
  const fromRaw = typeof args["from"] === "string" ? args["from"].trim() : ""
  const toRaw = typeof args["to"] === "string" ? args["to"].trim() : ""
  if (fromRaw.length > 0 || toRaw.length > 0) {
    if (fromRaw.length === 0 || toRaw.length === 0) {
      return { ok: false, reason: "自定义区间需要同时给出 from 与 to。" }
    }
    const from = parseDateish(fromRaw)
    if (!from.ok) return { ok: false, reason: from.reason }
    const to = parseDateish(toRaw)
    if (!to.ok) return { ok: false, reason: to.reason }
    const toMs = toRaw.length === 10 ? to.fireAtMs + DAY_MS - 1 : to.fireAtMs
    if (toMs < from.fireAtMs) {
      return { ok: false, reason: "结束时间早于起始时间。" }
    }
    return {
      ok: true,
      range: { fromMs: from.fireAtMs, toMs, label: `${fromRaw} ~ ${toRaw}` },
    }
  }

  const period = typeof args["period"] === "string" ? args["period"] : "this_week"
  const p = shanghaiParts(nowMs)
  if (period === "this_week") return { ok: true, range: weekRange(nowMs, 0) }
  if (period === "last_week") return { ok: true, range: weekRange(nowMs, 1) }
  if (period === "this_month") return { ok: true, range: monthRange(p.year, p.month) }
  if (period === "last_month") {
    const previous = shiftMonth(p.year, p.month, -1)
    return { ok: true, range: monthRange(previous.year, previous.month) }
  }
  if (period === "last_7_days") {
    const start = shanghaiMs(p.year, p.month, p.day - 6)
    return { ok: true, range: { fromMs: start, toMs: nowMs, label: "最近 7 天" } }
  }
  if (period === "all") {
    return { ok: true, range: { fromMs: 0, toMs: nowMs, label: "全部" } }
  }
  return {
    ok: false,
    reason: "period 只支持 this_week、last_week、this_month、last_month、last_7_days 或 all。",
  }
}

function shortTime(ms: number): string {
  return formatReminderTime(ms).slice(5)
}

function valueBound(kind: HealthKind, unit: string): number {
  if (kind === "water") return /ml|毫升|升/i.test(unit) ? 10_000 : 100
  if (kind === "weight") {
    return /kg|千克|公斤|斤/i.test(unit) || unit.length === 0 ? 1000 : 100_000
  }
  if (kind === "sleep") return /分|min/i.test(unit) ? 1440 : 24
  if (kind === "exercise") return 100_000
  return 1_000_000_000
}

export function makeHealthLogTool(ctx: HealthToolContext): ToolDefinition {
  return {
    name: makeToolName("health_log"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "健康档案功能暂不可用，请联系管理员。" }
        const kind = kindOf(args["kind"])
        if (kind === null) {
          return {
            ok: false,
            reason: "kind 只支持 water、weight、blood_pressure、sleep、exercise 或 other。",
          }
        }

        const unitRaw = typeof args["unit"] === "string" ? args["unit"].trim() : ""
        if (unitRaw.length > MAX_UNIT_CHARS) {
          return { ok: false, reason: `单位过长，请控制在 ${MAX_UNIT_CHARS} 字以内。` }
        }
        const unit = unitRaw.length > 0 ? unitRaw : DEFAULT_UNIT[kind]

        let value1: number | null
        let value2: number | null = null
        if (kind === "blood_pressure") {
          const rawValue = args["value"]
          const pair =
            typeof rawValue === "string"
              ? /^(\d{1,3})\s*\/\s*(\d{1,3})$/.exec(rawValue.trim())
              : null
          if (pair !== null) {
            value1 = Number(pair[1])
            value2 = Number(pair[2])
          } else {
            value1 = parsePositiveNumber(rawValue)
            value2 = parsePositiveNumber(args["value2"])
          }
          if (value1 === null || value2 === null) {
            return {
              ok: false,
              reason: '血压需要同时给出收缩压与舒张压（如 "120/80" 或 value + value2）。',
            }
          }
          if (value1 < 50 || value1 > 300 || value2 < 30 || value2 > 200 || value1 <= value2) {
            return {
              ok: false,
              reason: "血压数值不合理（收缩压 50-300、舒张压 30-200，且收缩压高于舒张压）。",
            }
          }
        } else {
          value1 = parsePositiveNumber(args["value"])
          if (value1 === null) return { ok: false, reason: "请给出大于 0 的数值。" }
          const bound = valueBound(kind, unit)
          if (value1 > bound) {
            return { ok: false, reason: `数值超出合理范围（最大 ${bound}${unit}）。` }
          }
        }
        const note = typeof args["note"] === "string" ? args["note"].trim() : ""
        if (note.length > MAX_NOTE_CHARS) {
          return { ok: false, reason: `备注过长，请控制在 ${MAX_NOTE_CHARS} 字以内。` }
        }

        const nowMs = now(ctx)
        let occurredAtMs = nowMs
        const occurredRaw = typeof args["occurredAt"] === "string" ? args["occurredAt"].trim() : ""
        if (occurredRaw.length > 0) {
          const parsed = parseShanghaiDateTime(occurredRaw)
          if (!parsed.ok) return { ok: false, reason: parsed.reason }
          occurredAtMs = parsed.fireAtMs
        }

        const record: HealthEntryRecord = {
          id: crypto.randomUUID(),
          subject: subjectOf(ctx),
          kind,
          value1,
          value2,
          unit,
          note,
          occurredAtMs,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        }
        await store.create(record)

        const valueText =
          kind === "blood_pressure"
            ? `${formatHealthNumber(value1)}/${formatHealthNumber(value2 ?? 0)}${unit}`
            : `${formatHealthNumber(value1)}${unit}`
        const suffix = note.length > 0 ? `（${note}）` : ""
        return {
          ok: true,
          output: `已记录健康档案：${shortTime(occurredAtMs)} ${KIND_LABEL[kind]} ${valueText}${suffix}`,
          meta: { entryId: record.id, kind },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

interface UnitGroup {
  readonly unit: string
  readonly sum: number
  readonly count: number
  readonly average: number
}

function groupByUnit(rows: readonly HealthEntryRecord[]): readonly UnitGroup[] {
  const groups = new Map<string, { sum: number; count: number }>()
  for (const row of rows) {
    const current = groups.get(row.unit) ?? { sum: 0, count: 0 }
    current.sum += row.value1
    current.count += 1
    groups.set(row.unit, current)
  }
  return [...groups.entries()].map(([unit, group]) => ({
    unit,
    sum: group.sum,
    count: group.count,
    average: group.sum / group.count,
  }))
}

function summarizeKind(kind: HealthKind, rows: readonly HealthEntryRecord[]): string {
  const latest = rows[0]
  if (latest === undefined) return ""
  const label = KIND_LABEL[kind]
  const latestTime = shortTime(latest.occurredAtMs)

  if (kind === "weight") {
    const stats = groupByUnit(rows)
      .map((group) => {
        const values = rows.filter((row) => row.unit === group.unit).map((row) => row.value1)
        const min = Math.min(...values)
        const max = Math.max(...values)
        return `范围 ${formatHealthNumber(min)}-${formatHealthNumber(max)}${group.unit}，平均 ${formatHealthNumber(group.average)}${group.unit}`
      })
      .join("；")
    return `${label}：${rows.length} 条，最新 ${formatHealthNumber(latest.value1)}${latest.unit}（${latestTime}），${stats}`
  }

  if (kind === "blood_pressure") {
    const units = [...new Set(rows.map((row) => row.unit))]
    const averages = units
      .map((unit) => {
        const unitRows = rows.filter((row) => row.unit === unit)
        const avgSys = unitRows.reduce((sum, row) => sum + row.value1, 0) / unitRows.length
        const avgDia = unitRows.reduce((sum, row) => sum + (row.value2 ?? 0), 0) / unitRows.length
        return `平均 ${formatHealthNumber(avgSys)}/${formatHealthNumber(avgDia)}${unit}`
      })
      .join("；")
    return `${label}：${rows.length} 条，最新 ${formatHealthNumber(latest.value1)}/${formatHealthNumber(latest.value2 ?? 0)}${latest.unit}（${latestTime}），${averages}`
  }

  if (kind === "other") {
    const recent = rows
      .slice(0, 3)
      .map(
        (row) =>
          `${formatHealthNumber(row.value1)}${row.unit}${row.note.length > 0 ? `（${row.note}）` : ""} ${shortTime(row.occurredAtMs)}`,
      )
      .join("；")
    return `${label}：${rows.length} 条；最近 ${recent}`
  }

  const groups = groupByUnit(rows)
  const totals = groups
    .map((group) =>
      group.count === 1
        ? `${formatHealthNumber(group.sum)}${group.unit}`
        : `合计 ${formatHealthNumber(group.sum)}${group.unit}（${group.count} 条，平均 ${formatHealthNumber(group.average)}${group.unit}）`,
    )
    .join("；")
  return `${label}：${totals}；最近 ${formatHealthNumber(latest.value1)}${latest.unit}（${latestTime}）`
}

export function makeHealthSummaryTool(ctx: HealthToolContext): ToolDefinition {
  return {
    name: makeToolName("health_summary"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "健康档案功能暂不可用，请联系管理员。" }
        const range = resolveRange(args, now(ctx))
        if (!range.ok) return { ok: false, reason: range.reason }
        const rawKind = args["kind"]
        let kind: HealthKind | undefined
        if (rawKind !== undefined && rawKind !== null && rawKind !== "") {
          const parsed = kindOf(rawKind)
          if (parsed === null) {
            return {
              ok: false,
              reason: "kind 只支持 water、weight、blood_pressure、sleep、exercise 或 other。",
            }
          }
          kind = parsed
        }

        const entries = await store.listBySubject({
          subject: subjectOf(ctx),
          fromMs: range.range.fromMs,
          toMs: range.range.toMs,
          ...(kind === undefined ? {} : { kind }),
          limit: SUMMARY_LIMIT,
        })
        if (entries.length === 0) {
          return {
            ok: true,
            output: `${range.range.label}还没有手工健康记录。当前只支持本地手工录入（如「记一下今天喝水 8 杯」），未接入运动设备或健康平台。`,
            meta: { count: 0 },
          }
        }

        const lines: string[] = [
          `${range.range.label}健康记录汇总（共 ${entries.length} 条，仅来自本地手工录入，未接入运动设备/健康平台）：`,
        ]
        for (const current of HEALTH_KINDS) {
          const rows = entries.filter((entry) => entry.kind === current)
          if (rows.length === 0) continue
          const line = summarizeKind(current, rows)
          if (line.length > 0) lines.push(`- ${line}`)
        }
        const kinds = [...new Set(entries.map((entry) => entry.kind))]
        return {
          ok: true,
          output: lines.join("\n"),
          meta: { count: entries.length, kinds },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeHealthTools(ctx: HealthToolContext): readonly ToolDefinition[] {
  return [makeHealthLogTool(ctx), makeHealthSummaryTool(ctx)]
}
