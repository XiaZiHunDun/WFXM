import type { Context, Hono } from "hono"
import type { IncidentStage, IncidentStatus } from "@butler/persistence"
import type { Wiring } from "../../bootstrap/wiring.js"
import { ownerAuthorized } from "../owner-auth.js"
import { unauthorizedForOwner } from "../owner-jargon.js"
import { parseOwnerPage } from "./pagination.js"

/**
 * Phase 2/3 手机端异常定位：owner 侧按编号反查、列表与聚合。
 *
 * 鉴权与限流已由 owner-routes 入口统一处理；这里只做参数校验与响应。
 * 详情只回传已脱敏的 incident 字段与 trace 查询提示，不返回堆栈或原始异常。
 */

const INCIDENT_ID_PATTERN = /^IN-[0-9A-Z]{6}$/
const STAGES: ReadonlySet<IncidentStage> = new Set([
  "inbound",
  "llm",
  "tool",
  "task",
  "media",
  "notification",
  "request",
  "startup",
])
const STATUSES: ReadonlySet<IncidentStatus> = new Set(["open", "reported", "resolved"])

export type SinceParseResult =
  { readonly ok: true; readonly sinceMs: number | undefined } | { readonly ok: false }

/**
 * `since` 接受 epoch 毫秒、ISO 时间或相对时长（如 `24h`、`30m`、`7d`）。
 * 非法值返回 `ok: false`，避免静默回退到"全部时间"。
 */
export function parseSinceQuery(
  raw: string | undefined,
  nowMs: number = Date.now(),
): SinceParseResult {
  if (raw === undefined || raw.trim() === "") return { ok: true, sinceMs: undefined }
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) {
    const epoch = Number.parseInt(trimmed, 10)
    return Number.isFinite(epoch) ? { ok: true, sinceMs: epoch } : { ok: false }
  }
  const relative = /^(\d+)(m|h|d)$/i.exec(trimmed)
  if (relative) {
    const amount = Number.parseInt(relative[1] ?? "0", 10)
    const unit = (relative[2] ?? "d").toLowerCase()
    const unitMs = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
    return { ok: true, sinceMs: nowMs - amount * unitMs }
  }
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed) ? { ok: false } : { ok: true, sinceMs: parsed }
}

function parseStage(c: Context): IncidentStage | undefined | "invalid" {
  const raw = (c.req.query("stage") ?? "").trim()
  if (raw === "") return undefined
  return STAGES.has(raw as IncidentStage) ? (raw as IncidentStage) : "invalid"
}

function parseStatus(c: Context): IncidentStatus | undefined | "invalid" {
  const raw = (c.req.query("status") ?? "").trim()
  if (raw === "") return undefined
  return STATUSES.has(raw as IncidentStatus) ? (raw as IncidentStatus) : "invalid"
}

export function registerIncidentRoutes(app: Hono, wiring: Wiring): void {
  // 必须先于 `/:id` 注册，避免 "stats" 被当成编号。
  app.get("/v1/owner/incidents/stats", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.incidentService
    if (!service) return c.json({ ok: false, reason: "问题记录暂不可用" }, 503)

    const since = parseSinceQuery(c.req.query("since"))
    if (!since.ok) return c.json({ ok: false, reason: "since 参数无效" }, 400)
    const stage = parseStage(c)
    if (stage === "invalid") return c.json({ ok: false, reason: "stage 参数无效" }, 400)

    const subject = (c.req.query("subject") ?? "").trim()
    const topRaw = Number.parseInt((c.req.query("top") ?? "").trim(), 10)
    const topLimit = Number.isFinite(topRaw) && topRaw > 0 ? Math.min(topRaw, 50) : 10

    const stats = await service.stats({
      ...(subject === "" ? {} : { subject }),
      ...(stage === undefined ? {} : { stage }),
      ...(since.sinceMs === undefined ? {} : { sinceMs: since.sinceMs }),
      topLimit,
    })
    if (stats === null) return c.json({ ok: false, reason: "问题记录暂不可用" }, 503)
    return c.json({ ok: true, stats })
  })

  app.get("/v1/owner/incidents", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.incidentService
    if (!service) return c.json({ ok: false, reason: "问题记录暂不可用" }, 503)

    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 500 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const since = parseSinceQuery(c.req.query("since"))
    if (!since.ok) return c.json({ ok: false, reason: "since 参数无效" }, 400)
    const stage = parseStage(c)
    if (stage === "invalid") return c.json({ ok: false, reason: "stage 参数无效" }, 400)
    const status = parseStatus(c)
    if (status === "invalid") return c.json({ ok: false, reason: "status 参数无效" }, 400)

    const subject = (c.req.query("subject") ?? "").trim()
    const items = await service.listIncidents({
      ...(subject === "" ? {} : { subject }),
      ...(stage === undefined ? {} : { stage }),
      ...(status === undefined ? {} : { status }),
      ...(since.sinceMs === undefined ? {} : { sinceMs: since.sinceMs }),
      limit: parsed.page.limit,
    })
    return c.json({ items })
  })

  app.get("/v1/owner/incidents/:id", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.incidentService
    if (!service) return c.json({ ok: false, reason: "问题记录暂不可用" }, 503)

    const id = (c.req.param("id") ?? "").trim().toUpperCase()
    if (!INCIDENT_ID_PATTERN.test(id)) {
      return c.json({ ok: false, reason: "问题编号格式无效" }, 400)
    }
    const incident = await service.findIncident(id)
    if (incident === null) return c.json({ ok: false, reason: "未找到对应记录" }, 404)

    // Phase 3：给出 trace / 日志的下一步查询入口，避免运营手工拼参数。
    const traces =
      incident.turnId !== null
        ? `/v1/owner/traces?turnId=${encodeURIComponent(incident.turnId)}`
        : incident.runId !== null
          ? `/v1/owner/traces?runId=${encodeURIComponent(incident.runId)}`
          : null
    return c.json({
      ok: true,
      incident,
      trace: {
        turnId: incident.turnId,
        runId: incident.runId,
        stepId: incident.stepId,
        conversationId: incident.conversationId,
        taskId: incident.taskId,
        ...(traces === null ? {} : { traces }),
      },
    })
  })
}
