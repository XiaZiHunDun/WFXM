/**
 * P4 real-path acceptance (no iLink, no Web UI).
 * 覆盖 Schedule fire（管家运行时）+ Task/Procedure Owner API。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { ButlerRuntime } from "@butler/runtime/butler/index.js"
import { resetSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import {
  createProcedureStore,
  createRuntimeStore,
  createTaskStore,
  listMigrationFiles,
} from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { createRoutes } from "../http/routes.js"
import { createOwnerRoutes } from "../http/owner-routes.js"
import { runScheduleJob } from "../butler/schedule-run.js"
import { registerTaskLayerPort, resetTaskLayerPortForTests } from "./layer.js"
import type { ScheduleJobSpec } from "@butler/domain/runtime.js"

describe("P4 acceptance harness", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring
  let app: Hono

  beforeEach(async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "")
    vi.stubEnv("DEEPSEEK_API_KEY", "")
    vi.stubEnv("MINIMAX_API_KEY", "")
    vi.stubEnv("DASHSCOPE_API_KEY", "")
    // D63 T4 (audit #9 F-03) post-fix: seed the inbound shared secrets
    // so the FAIL-CLOSED auth checks pass.
    vi.stubEnv("BUTLER_V5_INBOUND_SHARED_SECRET", "test-inbound-secret-9c2f")
    vi.stubEnv("BUTLER_V5_CHANNEL_INBOUND_SECRET", "test-channel-secret-7a8b")
    resetSharedLocalTracer({
      BUTLER_V5_TRACE: "1",
      BUTLER_V5_TRACE_REDACT: "1",
      BUTLER_V5_OTEL_EXPORTER: "off",
    })
    db = await makeTestDb()
    const bridge = new EventBridge({ db: db.db, workerId: "w-p4-accept" })
    const runtimeStore = createRuntimeStore(db.db)
    wiring = makeWiring({
      bridge,
      workerId: "w-p4-accept",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      procedureStore: createProcedureStore(db.db),
      taskStore: createTaskStore(db.db),
      backfillConversation: async () => undefined,
    })
    app = new Hono()
    createRoutes(app, wiring)
    createOwnerRoutes(app, wiring)
    // M5: task steps execute through the task layer; stub it here.
    registerTaskLayerPort(async () => ({
      async start(input) {
        return {
          taskId: input.taskId ?? "generated",
          projectId: input.projectId,
          status: "closed",
          lastReply: "pi 执行完成",
        }
      },
      async status() {
        return null
      },
      async list() {
        return []
      },
    }))
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    resetTaskLayerPortForTests()
    await db.close()
  })

  it("migrations 0004–0006 and 0010 are registered", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0004_durable_memory.sql")
    expect(files).toContain("0005_documents.sql")
    expect(files).toContain("0006_task_procedure.sql")
    expect(files).toContain("0010_project_knowledge.sql")
  })

  it("wechat inbound → schedule → task step → owner traces", async () => {
    const ownerHeaders = {
      "content-type": "application/json",
    }

    // 1) Schedule fire：走管家运行时 + 只读白名单
    const job: ScheduleJobSpec = {
      id: "p4-heartbeat",
      everyMs: 60_000,
      goal: "只读巡检，无事回复无事",
      cooldownMs: 1_000,
      maxSteps: 3,
      deadlineMs: 120_000,
      quietSuccess: true,
      enabled: true,
    }
    const scheduleConversationId = "schedule-p4-heartbeat"
    const fired = await runScheduleJob({
      wiring,
      job,
      conversationId: scheduleConversationId,
      idempotencyKey: "schedule:p4-heartbeat:accept",
      deadline: new Date("2026-08-21T12:02:00Z"),
      env: {},
      provider: {
        async assembly() {
          return {
            butler: new ButlerRuntime({ model: { complete: async () => ({ content: "无事" }) } }),
          }
        },
      },
    })
    expect(fired.reply).toBe("无事")
    expect(fired.quiet).toBe(true)

    // 2) Task + Procedure step via Owner API
    const procRes = await app.request("/v1/owner/procedures", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "p4-巡检手册",
        steps: [
          { key: "check", title: "检查", goal: "只读巡检" },
          { key: "report", title: "汇报", goal: "写摘要" },
        ],
      }),
    })
    expect(procRes.status).toBe(200)
    const procBody = (await procRes.json()) as { ok: boolean; item: { id: string } }
    expect(procBody.ok).toBe(true)

    const taskRes = await app.request("/v1/owner/tasks", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        subject: "owner",
        title: "今日巡检",
        goal: "只读巡检",
        procedureId: procBody.item.id,
        procedureStepIndex: 0,
      }),
    })
    const taskBody = (await taskRes.json()) as { ok: boolean; item: { id: string } }
    expect(taskBody.ok).toBe(true)

    const runRes = await app.request(`/v1/owner/tasks/${taskBody.item.id}/run`, {
      method: "POST",
      headers: ownerHeaders,
      body: "{}",
    })
    expect(runRes.status).toBe(200)
    const runBody = (await runRes.json()) as {
      ok: boolean
      goal: string
      stepKey: string | null
      task: { procedureStepIndex: number | null; goal: string }
    }
    expect(runBody.ok).toBe(true)
    expect(runBody.goal).toBe("只读巡检")
    expect(runBody.stepKey).toBe("check")
    expect(runBody.task.procedureStepIndex).toBe(1)
    expect(runBody.task.goal).toBe("写摘要")
  })
})
