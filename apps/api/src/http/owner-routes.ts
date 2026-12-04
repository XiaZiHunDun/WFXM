import type { Hono } from "hono"
import type { Wiring } from "../bootstrap/wiring.js"
import { registerConversationsScheduleRoutes } from "./owner-routes/conversations-schedule.js"
import { registerApprovalsRunsRoutes } from "./owner-routes/approvals-runs.js"
import { registerMemoriesRoutes } from "./owner-routes/memories.js"
import { registerDocumentsRoutes } from "./owner-routes/documents.js"
import { registerAttachmentRoutes } from "./owner-routes/attachments.js"
import { registerArtifactRoutes } from "./owner-routes/artifacts.js"
import { registerProjectKnowledgeRoutes } from "./owner-routes/project-knowledge.js"
import { registerTracesProceduresTasksRoutes } from "./owner-routes/traces-procedures-tasks.js"
import { registerUsageRoutes } from "./owner-routes/usage.js"
import { registerMcpRoutes } from "./owner-routes/mcp.js"
import { registerAuditFatigueRoutes } from "./owner-routes/audit-fatigue.js"
import { registerReminderRoutes } from "./owner-routes/reminders.js"
import { registerIncidentRoutes } from "./owner-routes/incidents.js"
import { registerCapabilityRoutes } from "./capability-routes.js"
import { ownerRateLimitRetryAfterSeconds, tryAcquireOwnerSlot } from "../lib/owner-rate-limit.js"
import { ownerAuthorized } from "./owner-auth.js"
import { unauthorizedForOwner } from "./owner-jargon.js"

/**
 * Owner control-surface routes — aggregation entry.
 * Route implementations live in ./owner-routes/ submodules (split to stay
 * under the file-size gate); behavior unchanged.
 *
 * E1（P13-E）：控制面统一鉴权。所有 `/v1/owner/*` 请求先经过同一条
 * 鉴权中间件，即使未来新增子路由忘记在 handler 内调用 `ownerAuthorized`，
 * 也不会绕过 owner 边界；未鉴权请求在任何存储查询之前返回 401，
 * 因此不会泄露资源是否存在。
 *
 * D70 T4 (audit #11 SEC-002): in-memory sliding-window throttle on every
 * /v1/owner/* path. Constant 120/min by default (env-tunable). Closes
 * the per-IP/per-subject burst-amplification gap on expensive endpoints
 * (audit/fatigue/replay caps batch at 1000 ids; documents/memories have
 * no batch cap at all). The throttle key defaults to "owner"; callers may
 * pass `x-owner-id` to keep multiple owner identities isolated (E2).
 */
export function createOwnerRoutes(app: Hono, wiring: Wiring): void {
  // E1：统一鉴权放在限流之前，未授权请求不消耗限流额度。
  app.use("/v1/owner/*", async (c, next) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    await next()
  })

  // E2：按 owner 身份（x-owner-id，缺省 owner）+ 时间窗限流。
  app.use("/v1/owner/*", async (c, next) => {
    const ownerKey = c.req.header("x-owner-id")?.trim() || "owner"
    if (!tryAcquireOwnerSlot(ownerKey, process.env)) {
      // D71 T4 (audit #12 SO-005): owner-jargon Chinese message.
      const retryAfter = ownerRateLimitRetryAfterSeconds(process.env)
      return c.text("请求过于频繁，请稍后再试", 429, {
        "Retry-After": String(retryAfter),
      })
    }
    await next()
  })
  registerConversationsScheduleRoutes(app, wiring)
  registerApprovalsRunsRoutes(app, wiring)
  registerMemoriesRoutes(app, wiring)
  registerDocumentsRoutes(app, wiring)
  registerAttachmentRoutes(app, wiring)
  registerArtifactRoutes(app, wiring)
  registerProjectKnowledgeRoutes(app, wiring)
  registerTracesProceduresTasksRoutes(app, wiring)
  registerUsageRoutes(app, wiring)
  registerMcpRoutes(app, wiring)
  registerAuditFatigueRoutes(app, wiring)
  registerReminderRoutes(app, wiring)
  registerIncidentRoutes(app, wiring)
  registerCapabilityRoutes(app, wiring)
}
