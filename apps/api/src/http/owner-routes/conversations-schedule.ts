import type { Hono } from "hono"
import type { Wiring } from "../../bootstrap/wiring.js"
import { ownerAuthorized } from "../owner-auth.js"
import { parseScheduleWorkerConfig } from "../../butler/schedule-config.js"
import { runScheduleTick } from "../../butler/schedule-worker.js"
import { safeOwnerError } from "../safe-owner-error.js"
import { unauthorizedForOwner } from "../owner-jargon.js"
import { parseOwnerPage } from "./pagination.js"

/**
 * Owner control-surface routes for conversations and the schedule tick.
 * Split from owner-routes.ts (file-size gate) — behavior unchanged.
 */
export function registerConversationsScheduleRoutes(app: Hono, wiring: Wiring): void {
  app.get("/v1/owner/conversations", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const projectId = (c.req.query("projectId") ?? "").trim()
    if (!projectId) return c.text("缺少 projectId 参数", 400)
    const parsed = parseOwnerPage(c, { defaultLimit: 50, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const items = await wiring.runtimeStore.listConversationsByProject({
      projectId,
      limit: parsed.page.limit,
      offset: parsed.page.offset,
    })
    return c.json({ items })
  })

  app.get("/v1/owner/conversations/:conversationId/messages", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const conversationId = c.req.param("conversationId").trim()
    if (!conversationId) return c.text("缺少 conversationId 参数", 400)
    const parsed = parseOwnerPage(c, { defaultLimit: 50, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const rows = await wiring.runtimeStore.listMessages(conversationId)
    // 列表按时间升序；offset 表示跳过最新的 N 条消息。
    const end = rows.length - parsed.page.offset
    const selected = end <= 0 ? [] : rows.slice(Math.max(0, end - parsed.page.limit), end)
    const items = selected.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt.toISOString(),
    }))
    return c.json({ conversationId, items })
  })

  app.post("/v1/owner/schedule/tick", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const env = process.env
    const config = parseScheduleWorkerConfig(env)
    if (!config.enabled) {
      return c.json(
        {
          ok: false,
          reason: safeOwnerError(
            new Error("config.enabled=false"),
            "定时任务未启用，请联系管理员配置。",
            { operation: "schedule-tick", knob: "定时任务开关" },
          ),
        },
        400,
      )
    }
    if (config.jobs.length === 0) {
      return c.json({ ok: false, reason: "未配置定时任务" }, 400)
    }
    const lastAttemptByJob = new Map<string, number>()
    const scheduleInFlight = { value: false }
    const stats = await runScheduleTick({
      wiring,
      jobs: config.jobs,
      nowMs: () => Date.now(),
      lastAttemptByJob,
      scheduleInFlight,
      isMainQueueBusy: () => false,
      env,
    })
    // D63 T3 (audit #9 F-03): write a `schedule.fired` audit row when
    // the tick actually fired any jobs. Owner can query audit_events by
    // action='schedule.fired' to answer "why did this run happen at
    // 03:00 UTC?". The downstream run.* audit rows are still emitted
    // by runButlerLoop → transitionRunToTerminal; this row is the
    // upstream scheduling intent.
    if (stats.fired > 0) {
      try {
        await wiring.runtimeStore.appendAuditEvent({
          auditId: crypto.randomUUID(),
          runId: null,
          conversationId: null,
          // D66 T1b-apps-api: thread request-scoped correlation. Schedule
          // worker tick has no inbound run — pass null.
          correlationId: null,
          action: "schedule.fired",
          // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
          actor: "owner-direct",
          subject: "schedule-worker",
          detail: {
            fired: stats.fired,
            deferred: stats.deferred,
            skipped: stats.skipped,
            firedJobIds: stats.firedJobIds,
          },
          createdAt: new Date(),
        })
      } catch (err) {
        // eslint-disable-next-line no-console -- operator log when no logger injected
        console.error("[conversations-schedule] appendAuditEvent (schedule.fired) failed:", err)
      }
    }
    return c.json({ ok: true, stats, jobs: config.jobs.map((j) => j.id) })
  })
}
