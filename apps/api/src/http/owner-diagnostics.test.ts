import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createRuntimeStore } from "@butler/persistence"
import { createTaskStore } from "@butler/persistence/task-procedure-store.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import {
  resetSharedLocalTracer,
  getSharedLocalTracer,
} from "@butler/runtime/observability/local-tracer.js"
import { createTaskRecord } from "@butler/domain/knowledge/task-procedure.js"
import { makeWiring } from "../bootstrap/wiring.js"
import { registerTracesProceduresTasksRoutes } from "./owner-routes/traces-procedures-tasks.js"

describe("GET /v1/owner/diagnostics", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let app: Hono
  let taskStore: ReturnType<typeof createTaskStore>

  beforeEach(async () => {
    resetSharedLocalTracer({ BUTLER_V5_TRACE: "1", BUTLER_V5_OTEL_EXPORTER: "off" })
    db = await makeTestDb()
    const runtimeStore = createRuntimeStore(db.db)
    taskStore = createTaskStore(db.db)
    const wiring = makeWiring({
      bridge: new EventBridge({ db: db.db, workerId: "w-owner-diag" }),
      workerId: "w-owner-diag",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      taskStore,
    })
    app = new Hono()
    registerTracesProceduresTasksRoutes(app, wiring)
  })

  afterEach(async () => {
    await db.close()
  })

  it("returns checks and trace config for the loopback owner", async () => {
    const res = await app.request("/v1/owner/diagnostics")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      status: string
      wiring: string
      checks: Record<string, unknown>
      trace: { retention_days: number; max_rows: number; enabled: boolean }
    }
    expect(body.status).toBe("ok")
    expect(body.wiring).toBe("v5")
    expect(body.checks["db"]).toBeDefined()
    expect(body.checks["outbox"]).toBeDefined()
    expect(body.trace.enabled).toBe(true)
    expect(body.trace.retention_days).toBe(30)
    expect(body.trace.max_rows).toBe(200000)
  })

  it("rejects requests arriving through a proxy header", async () => {
    const res = await app.request("/v1/owner/diagnostics", {
      headers: { "x-forwarded-for": "203.0.113.9" },
    })
    expect(res.status).toBe(401)
  })

  it("scopes failure clusters by conversation and task", async () => {
    const now = Date.now()
    const tracer = getSharedLocalTracer()
    tracer.record({
      kind: "run",
      name: "failure",
      status: "error",
      conversationId: "conv-diag-a",
      detail: { code: "E_A", tool: "bash" },
      nowMs: now,
    })
    tracer.record({
      kind: "run",
      name: "failure",
      status: "error",
      conversationId: "conv-diag-b",
      detail: { code: "E_B", tool: "write" },
      nowMs: now,
    })
    const made = createTaskRecord({
      subject: "owner",
      title: "diag-task",
      goal: "g",
      conversationId: "conv-diag-b",
    })
    if (!made.ok) throw new Error(made.reason)
    const task = await taskStore.create(made.value)

    const byConversation = await app.request("/v1/owner/diagnostics?conversationId=conv-diag-a")
    expect(byConversation.status).toBe(200)
    const a = (await byConversation.json()) as {
      checks: { failures: { total: number; clusters: { key: string }[] } }
    }
    expect(a.checks.failures.total).toBe(1)
    expect(a.checks.failures.clusters.map((c) => c.key)).toEqual(["E_A × bash"])

    const byTask = await app.request(`/v1/owner/diagnostics?taskId=${task.id}`)
    expect(byTask.status).toBe(200)
    const b = (await byTask.json()) as {
      checks: { failures: { total: number; clusters: { key: string }[] } }
    }
    expect(b.checks.failures.total).toBe(1)
    expect(b.checks.failures.clusters.map((c) => c.key)).toEqual(["E_B × write"])

    const missingTask = await app.request("/v1/owner/diagnostics?taskId=missing-task")
    expect(missingTask.status).toBe(404)
  })
})
