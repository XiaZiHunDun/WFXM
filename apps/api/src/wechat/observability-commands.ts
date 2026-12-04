/**
 * Phase 5 P1: owner-only WeChat observability commands.
 *
 * `/诊断` (alias `/diag`) renders the same aggregate as
 * `GET /v1/owner/diagnostics`; `/日志 [n]` (alias `/logs`) lists the most
 * recent trace events. Both are read-only, owner-gated and never echo raw
 * exception text — only stable error codes and short turn ids.
 *
 * `/状态` is already taken by the project surface (`wechat-project-surface.ts`),
 * so the system diagnostics command intentionally uses a distinct name.
 */
import type { TraceEvent } from "@butler/domain/observability/local-trace.js"
import {
  ERROR_CODES,
  turnIdShort,
  type TraceErrorCode,
} from "@butler/domain/observability/error-codes.js"
import { getSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import type { IncidentRecord } from "@butler/persistence"
import { collectDiagnostics, type DiagnosticsReport } from "../http/diagnostics.js"
import { parseCsvIds } from "./ilink-config.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import type { ButlerLoopResult } from "./inbound-butler.js"
import type { Wiring } from "../bootstrap/wiring.js"

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

export const DEFAULT_LOG_LINES = 10
export const MAX_LOG_LINES = 50

export type WechatObservabilityCommand =
  | { readonly kind: "diagnostics" }
  | { readonly kind: "logs"; readonly limit: number }
  | { readonly kind: "incident"; readonly incidentId: string }

function pad(n: number): string {
  return n.toString().padStart(2, "0")
}

/** `MM-DD HH:mm:ss` in Asia/Shanghai (UTC+8, no DST). */
export function formatClock(ms: number): string {
  const d = new Date(ms + SHANGHAI_OFFSET_MS)
  return [
    `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
  ].join(" ")
}

function formatAge(ms: number): string {
  if (ms < MINUTE_MS) return "不到 1 分钟"
  const minutes = Math.floor(ms / MINUTE_MS)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

/**
 * `/诊断`, `/diag`, `/日志`, `/日志 20`, `/logs 5`.
 * Unknown shapes return null so the message falls through to normal intake.
 */
export function parseWechatObservabilityCommand(
  content: string,
): WechatObservabilityCommand | null {
  const trimmed = content.trim()
  if (trimmed === "/诊断" || trimmed === "/diag") return { kind: "diagnostics" }
  // Phase 2：`/诊断 <编号>` 反查单条问题的脱敏详情。
  const incident = /^\/(?:诊断|diag)\s+(IN-[0-9A-Z]{6})$/i.exec(trimmed)
  const incidentId = incident?.[1]
  if (incidentId !== undefined) {
    return { kind: "incident", incidentId: incidentId.toUpperCase() }
  }
  const match = /^\/(?:日志|logs)(?:\s+(\S+))?$/.exec(trimmed)
  if (!match) return null
  const raw = match[1]
  const parsed = raw === undefined ? DEFAULT_LOG_LINES : Number.parseInt(raw, 10)
  const limit =
    Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, MAX_LOG_LINES) : DEFAULT_LOG_LINES
  return { kind: "logs", limit }
}

/**
 * Fail-closed owner gate: requires `BUTLER_OWNER_WECHAT_ID` to be configured
 * and to contain the sender. Non-owners fall through to normal intake rather
 * than getting a reply that confirms the command exists.
 */
export function isWechatObservabilityOwner(fromUserId: string, env: NodeJS.ProcessEnv): boolean {
  const id = fromUserId.trim()
  if (!id) return false
  const owner = resolveOwnerSubject(env, "")
  if (owner !== "" && owner === id) return true
  return parseCsvIds(env["BUTLER_OWNER_WECHAT_ID"]).includes(id)
}

function done(reply: string, traces: readonly string[]): ButlerLoopResult {
  return {
    reply,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: [...traces],
  }
}

export function formatDiagnosticsReply(report: DiagnosticsReport): string {
  const checks = report.checks
  const lastSucceeded = checks.runs.last_succeeded_at
    ? formatClock(Date.parse(checks.runs.last_succeeded_at))
    : "—"
  const lines = [
    `【系统诊断】${report.status === "ok" ? "正常" : "降级"}`,
    `数据库：${checks.db.status === "up" ? `正常（${checks.db.latency_ms}ms）` : "异常"}`,
    `待发消息：${checks.outbox.pending} 条（失败 ${checks.outbox.failed}）`,
    `待审批：${checks.approvals.waiting} 条`,
    `最近成功运行：${lastSucceeded}`,
    `轨迹：内存 ${checks.traces.memory} · 待写 ${checks.traces.pending_write} · 已存 ${
      checks.traces.persisted ?? "?"
    }`,
  ]
  if (checks.outbox.pending > 0 && checks.outbox.oldest_pending_age_ms !== null) {
    lines.push(`最久待发：${formatAge(checks.outbox.oldest_pending_age_ms)}`)
  }
  // Phase 6 P1: the analysis stage needs "失败在哪里", not just a count.
  if (checks.failures.total > 0) {
    const parts = checks.failures.clusters.map((cluster) => `${cluster.key}（${cluster.count}）`)
    lines.push(`失败（近 7 天）：${checks.failures.total} 次 · ${parts.join("、")}`)
  } else {
    lines.push("失败（近 7 天）：0 次")
  }
  lines.push(formatIncidentSummaryLine(checks.incidents))
  lines.push(formatBaselineLine(report.eval_baseline))
  lines.push(`保留：${report.trace.retention_days} 天 / ${report.trace.max_rows} 条`)
  if (!report.trace.enabled) lines.push("轨迹总开关：已关闭")
  return lines.join("\n")
}

/** Phase 3：`/诊断` 展示近 24 小时用户可见问题与 Top 错误码。 */
function formatIncidentSummaryLine(incidents: DiagnosticsReport["checks"]["incidents"]): string {
  if (incidents.total === 0) return "问题（近 24 小时）：0 次"
  const stages = incidents.by_stage
    .map((bucket) => `${bucket.key}（${bucket.count}）`)
    .join("、")
  const lines = [`问题（近 24 小时）：${incidents.total} 次${stages === "" ? "" : ` · ${stages}`}`]
  if (incidents.top_error_codes.length > 0) {
    lines.push(
      `Top 错误码：${incidents.top_error_codes
        .map((bucket) => `${bucket.key}（${bucket.count}）`)
        .join("、")}`,
    )
  }
  return lines.join("\n")
}

function errorTitle(code: string): string {
  return ERROR_CODES[code as TraceErrorCode]?.title ?? "内部错误"
}

function formatDetailValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => String(item)).join(",")
  return String(value)
}

/** Phase 2：`/诊断 <编号>` 的脱敏详情；不展示堆栈、路径或原始异常。 */
export function formatIncidentDetailReply(record: IncidentRecord): string {
  const lines = [
    `【问题 ${record.incidentId}】`,
    `错误码：${record.errorCode}（${errorTitle(record.errorCode)}）`,
    `阶段：${record.stage} · 状态：${record.status}`,
    `发生：${formatClock(record.createdAt.getTime())} · 最近：${formatClock(
      record.lastSeenAt.getTime(),
    )} · ${record.occurrenceCount} 次`,
  ]
  if (record.summary !== "") lines.push(`摘要：${record.summary}`)
  if (record.toolName !== null) lines.push(`工具：${record.toolName}`)

  const refs: string[] = []
  if (record.turnId !== null) refs.push(`turn ${record.turnId}`)
  if (record.runId !== null) refs.push(`run ${record.runId}`)
  if (refs.length > 0) lines.push(`关联：${refs.join(" · ")}`)

  const detailKeys = Object.keys(record.detail).slice(0, 8)
  if (detailKeys.length > 0) {
    lines.push(
      `上下文：${detailKeys
        .map((key) => `${key}=${formatDetailValue(record.detail[key])}`)
        .join(" · ")}`,
    )
  }

  if (record.turnId !== null) {
    lines.push(`轨迹：GET /v1/owner/traces?turnId=${record.turnId}`)
  } else if (record.runId !== null) {
    lines.push(`轨迹：GET /v1/owner/traces?runId=${record.runId}`)
  } else {
    lines.push("轨迹：/日志")
  }
  lines.push(`接口：GET /v1/owner/incidents/${record.incidentId}`)
  return lines.join("\n")
}

/** Phase 6 P1: baseline freshness line for `/诊断`. */
function formatBaselineLine(baseline: DiagnosticsReport["eval_baseline"]): string {
  if (baseline.count === 0 || baseline.age_days === null) {
    return "基线：无录音（应先采集 tests/acceptance/scenarios/recordings）"
  }
  const age = baseline.age_days === 0 ? "今天" : `${baseline.age_days} 天前`
  const state = baseline.stale ? `已过期（阈值 ${baseline.max_age_days} 天）` : "新鲜"
  return `基线：${age}（${baseline.count} 条）· ${state}`
}

function traceErrorCode(event: TraceEvent): string | null {
  const raw = event.detail["code"]
  return typeof raw === "string" && raw.length > 0 ? raw : null
}

function formatTraceLine(event: TraceEvent): string {
  const parts = [formatClock(event.createdAt), `${event.kind}/${event.name}`, event.status]
  const short = turnIdShort(event.turnId)
  if (short !== "") parts.push(`[${short}]`)
  const code = traceErrorCode(event)
  if (code !== null) parts.push(code)
  if (event.durationMs !== null && event.durationMs >= 1000) {
    parts.push(`${(event.durationMs / 1000).toFixed(1)}s`)
  }
  return `· ${parts.join(" ")}`
}

export function formatTraceLogReply(
  events: readonly TraceEvent[],
  opts: { readonly source: "store" | "memory" | "none"; readonly limit: number },
): string {
  if (opts.source === "none") return "轨迹功能未启用（BUTLER_V5_TRACE=0），看不到日志。"
  if (events.length === 0) return "暂无轨迹记录。"
  const visible = events.slice(-opts.limit)
  return [`最近 ${visible.length} 条轨迹：`, ...visible.map(formatTraceLine)].join("\n")
}

async function readRecentTraces(
  wiring: Wiring,
  limit: number,
): Promise<{
  readonly events: readonly TraceEvent[]
  readonly source: "store" | "memory" | "none"
}> {
  if (wiring.traceStore) {
    const events = await wiring.traceStore.list({ limit }).catch(() => null)
    if (events !== null) return { events, source: "store" }
  }
  const tracer = getSharedLocalTracer()
  if (!tracer.config.enabled) return { events: [], source: "none" }
  return { events: tracer.list({ limit }), source: "memory" }
}

export async function tryWechatObservabilityCommand(args: {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<ButlerLoopResult | null> {
  const command = parseWechatObservabilityCommand(args.content)
  if (!command) return null
  const env = args.env ?? process.env
  if (!isWechatObservabilityOwner(args.fromUserId, env)) return null

  if (command.kind === "diagnostics") {
    const report = await collectDiagnostics(args.wiring, env)
    return done(formatDiagnosticsReply(report), [`wechat-diag: ${report.status}`])
  }

  if (command.kind === "incident") {
    const record = await args.wiring.incidentService?.findIncident(command.incidentId)
    if (record === null || record === undefined) {
      return done(`没有找到问题编号 ${command.incidentId}。`, [
        `wechat-diag incident: ${command.incidentId}`,
      ])
    }
    return done(formatIncidentDetailReply(record), [`wechat-diag incident: ${record.incidentId}`])
  }

  const { events, source } = await readRecentTraces(args.wiring, command.limit)
  return done(formatTraceLogReply(events, { source, limit: command.limit }), [
    `wechat-logs: ${source} ${events.length}`,
  ])
}
