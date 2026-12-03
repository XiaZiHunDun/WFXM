import type { Hono } from "hono"
import {
  getSharedLocalTracer,
  resetSharedLocalTracer,
} from "@butler/runtime/observability/local-tracer.js"
import { createProcedureRecord, createTaskRecord } from "@butler/domain/knowledge/task-procedure.js"
import type { TraceKind } from "@butler/domain/observability/local-trace.js"
import type { Wiring } from "../../bootstrap/wiring.js"
import { ownerAuthorized } from "../owner-auth.js"
import { handleTaskRun } from "./tasks-run.js"
import { isAllowedSubject, safeOwnerErrorString, unauthorizedForOwner } from "../owner-jargon.js"
import { collectDiagnostics } from "../diagnostics.js"
import { parseOwnerPage } from "./pagination.js"

/**
 * E7：task 视图经任务记录映射到 conversationId。
 * UUID 列的非法 id 在 PG 上会抛语法错误，这里统一折算为「未找到」，
 * 与 memories-rollback 的 404 语义一致。
 */
async function lookupTaskConversation(
  wiring: Wiring,
  taskId: string,
): Promise<
  | { readonly ok: true; readonly conversationId: string | null }
  | { readonly ok: false; readonly status: 404 | 503; readonly reason: string }
> {
  const store = wiring.taskStore
  if (!store) return { ok: false, status: 503, reason: "任务存储暂不可用" }
  try {
    const task = await store.get(taskId)
    if (!task) return { ok: false, status: 404, reason: "未找到对应记录" }
    return { ok: true, conversationId: task.conversationId }
  } catch {
    return { ok: false, status: 404, reason: "未找到对应记录" }
  }
}

/**
 * Owner control-surface routes for traces, procedures and tasks.
 * Split from owner-routes.ts (file-size gate) — behavior unchanged.
 */
export function registerTracesProceduresTasksRoutes(app: Hono, wiring: Wiring): void {
  app.get("/v1/owner/diagnostics", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    // E7（P13-E）：诊断可按 conversation / run / task 收窄失败聚类。
    const runId = c.req.query("runId")?.trim() || undefined
    let conversationId = c.req.query("conversationId")?.trim() || undefined
    const taskId = c.req.query("taskId")?.trim()
    if (taskId) {
      const task = await lookupTaskConversation(wiring, taskId)
      if (!task.ok) return c.json({ ok: false, reason: task.reason }, task.status)
      conversationId = task.conversationId ?? conversationId
    }
    return c.json(
      await collectDiagnostics(wiring, process.env, Date.now(), {
        ...(runId ? { runId } : {}),
        ...(conversationId ? { conversationId } : {}),
      }),
    )
  })

  app.get("/v1/owner/traces", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const tracer = getSharedLocalTracer()
    const runId = c.req.query("runId")?.trim()
    let conversationId = c.req.query("conversationId")?.trim()
    const turnId = c.req.query("turnId")?.trim()
    const taskId = c.req.query("taskId")?.trim()
    // E7：task 视图经任务记录映射到 conversationId，复用同一 trace 查询。
    if (taskId) {
      const task = await lookupTaskConversation(wiring, taskId)
      if (!task.ok) return c.json({ ok: false, reason: task.reason }, task.status)
      conversationId = task.conversationId ?? conversationId
    }
    const kindRaw = c.req.query("kind")?.trim()
    const kind: TraceKind | undefined =
      kindRaw === "run" ||
      kindRaw === "step" ||
      kindRaw === "capability" ||
      kindRaw === "policy" ||
      kindRaw === "grant" ||
      kindRaw === "approval"
        ? kindRaw
        : undefined
    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 1000 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const filter = {
      ...(runId ? { runId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(kind ? { kind } : {}),
      limit: parsed.page.limit,
      offset: parsed.page.offset,
    }
    // Prefer the durable store (survives restarts); fall back to the
    // in-process ring buffer when dual-write is disabled.
    const items = wiring.traceStore ? await wiring.traceStore.list(filter) : tracer.list(filter)
    return c.json({
      enabled: tracer.config.enabled,
      exporter: tracer.config.exporter,
      size: tracer.size(),
      items,
    })
  })

  app.post("/v1/owner/traces/clear", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    resetSharedLocalTracer(process.env)
    // E6（P13-E）：控制面变更必须留审计（清空进程内 trace 也是变更）。
    try {
      await wiring.runtimeStore.appendAuditEvent({
        auditId: crypto.randomUUID(),
        runId: null,
        conversationId: null,
        correlationId: null,
        action: "trace.cleared",
        actor: "owner-direct",
        subject: "owner",
        detail: {},
        createdAt: new Date(),
      })
    } catch (err) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[traces-procedures-tasks] appendAuditEvent (trace.cleared) failed:", err)
    }
    return c.json({ ok: true })
  })

  app.get("/v1/owner/procedures", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.procedureStore
    if (!store) return c.json({ ok: false, reason: "流程存储暂不可用" }, 503)
    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    return c.json({ items: await store.list(parsed.page.limit, parsed.page.offset) })
  })

  app.post("/v1/owner/procedures", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.procedureStore
    if (!store) return c.json({ ok: false, reason: "流程存储暂不可用" }, 503)
    const body = (await c.req.json().catch(() => ({}))) as {
      readonly name?: string
      readonly version?: number
      readonly steps?: unknown
    }
    const created = createProcedureRecord({
      name: body.name ?? "",
      ...(typeof body.version === "number" ? { version: body.version } : {}),
      steps: Array.isArray(body.steps)
        ? body.steps.map((s) => {
            const rec = s as Record<string, unknown>
            return {
              key: String(rec["key"] ?? ""),
              title: String(rec["title"] ?? ""),
              goal: String(rec["goal"] ?? ""),
              ...(typeof rec["when"] === "string" ? { when: rec["when"] } : {}),
            }
          })
        : [],
    })
    if (!created.ok) return c.json({ ok: false, reason: safeOwnerErrorString(created.reason) }, 400)
    const saved = await store.create(created.value)
    // D59 T1 (audit #1 F-26 procedures): §13 audit completeness.
    // D63 T1 (audit #9 F-11): runtimeStore?. optional chaining silently
    // skipped audit emit when store was undefined. Mirror D62 T1 F-12
    // pattern (memories.ts:137-154) — non-optional with try/catch so a
    // failed audit write logs to stderr instead of vanishing.
    try {
      await wiring.runtimeStore.appendAuditEvent({
        auditId: crypto.randomUUID(),
        runId: null,
        conversationId: null,
        // D66 T1b-apps-api: thread request-scoped correlation. Owner
        // direct API call; no inbound run — pass null.
        correlationId: null,
        action: "procedure.created",
        // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
        actor: "owner-direct",
        subject: "owner",
        detail: { procedureId: saved.id, name: saved.name },
        createdAt: new Date(),
      })
    } catch (err) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[traces-procedures-tasks] appendAuditEvent (procedure.created) failed:", err)
    }
    return c.json({ ok: true, item: saved })
  })

  app.get("/v1/owner/tasks", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.taskStore
    if (!store) return c.json({ ok: false, reason: "任务存储暂不可用" }, 503)
    const subject = (c.req.query("subject") ?? "owner").trim() || "owner"
    const statusRaw = (c.req.query("status") ?? "").trim()
    const status =
      statusRaw === "open" || statusRaw === "done" || statusRaw === "cancelled"
        ? statusRaw
        : undefined
    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const items = await store.listBySubject({
      subject,
      ...(status ? { status } : {}),
      limit: parsed.page.limit,
      offset: parsed.page.offset,
    })
    return c.json({ items })
  })

  app.post("/v1/owner/tasks", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.taskStore
    if (!store) return c.json({ ok: false, reason: "任务存储暂不可用" }, 503)
    const body = (await c.req.json().catch(() => ({}))) as {
      readonly subject?: string
      readonly title?: string
      readonly goal?: string
      readonly conversationId?: string
      readonly procedureId?: string
      readonly procedureStepIndex?: number
    }
    const created = createTaskRecord({
      subject: body.subject ?? "owner",
      title: body.title ?? "",
      goal: body.goal ?? "",
      ...(typeof body.conversationId === "string" ? { conversationId: body.conversationId } : {}),
      ...(typeof body.procedureId === "string" ? { procedureId: body.procedureId } : {}),
      ...(typeof body.procedureStepIndex === "number"
        ? { procedureStepIndex: body.procedureStepIndex }
        : {}),
    })
    if (!created.ok) return c.json({ ok: false, reason: safeOwnerErrorString(created.reason) }, 400)
    const saved = await store.create(created.value)
    // D59 T1 (audit #1 F-26 task): §13 audit completeness.
    // D63 T1 (audit #9 F-11): mirror D62 T1 F-12 pattern (memories.ts:137-154)
    // — non-optional with try/catch so a failed audit write logs to stderr
    // instead of silently skipping when runtimeStore is undefined.
    try {
      await wiring.runtimeStore.appendAuditEvent({
        auditId: crypto.randomUUID(),
        runId: null,
        conversationId: null,
        // D66 T1b-apps-api: thread request-scoped correlation. Owner
        // direct API call; no inbound run — pass null.
        correlationId: null,
        action: "task.created",
        // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
        actor: "owner-direct",
        // D74 T1 (audit #20 SO-007): subject allowlist — audit emit must
        // reject attacker-controllable subjects at the boundary. Defaults
        // to "owner" rather than echoing body.subject if disallowed.
        subject: body.subject && isAllowedSubject(body.subject) ? body.subject : "owner",
        detail: { taskId: saved.id, title: saved.title },
        createdAt: new Date(),
      })
    } catch (err) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[traces-procedures-tasks] appendAuditEvent (task.created) failed:", err)
    }
    return c.json({ ok: true, item: saved })
  })

  app.post("/v1/owner/tasks/:taskId/run", (c) => handleTaskRun(c, wiring))

  app.post("/v1/owner/tasks/:taskId/done", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.taskStore
    if (!store) return c.json({ ok: false, reason: "任务存储暂不可用" }, 503)
    const existing = await store.get(c.req.param("taskId"))
    if (!existing) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    const updated = await store.update({
      ...existing,
      status: "done",
      updatedAt: Date.now(),
    })
    // D59 T1 (audit #1 F-27): §13 audit completeness — task status
    // transition writes audit_event.
    // D63 T1 (audit #9 F-11): mirror D62 T1 F-12 pattern (memories.ts:137-154)
    // — non-optional with try/catch so a failed audit write logs to stderr
    // instead of silently skipping when runtimeStore is undefined.
    try {
      await wiring.runtimeStore.appendAuditEvent({
        auditId: crypto.randomUUID(),
        runId: null,
        conversationId: null,
        // D66 T1b-apps-api: thread request-scoped correlation. Owner
        // direct API call; no inbound run — pass null.
        correlationId: null,
        action: "task.done",
        // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
        actor: "owner-direct",
        subject: existing.subject,
        detail: { taskId: existing.id, fromStatus: existing.status },
        createdAt: new Date(),
      })
    } catch (err) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[traces-procedures-tasks] appendAuditEvent (task.done) failed:", err)
    }
    return c.json({ ok: true, item: updated })
  })
}
