import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"

vi.mock("../project/knowledge-sources-config.js", () => ({
  loadProjectKnowledgeSourcesFromEnv: () => ({
    kind: "loaded",
    manifest: { version: 1, projects: { p: { globs: ["README.md"] } } },
  }),
  isProjectKnowledgeWatchEnabled: () => false,
}))
vi.mock("../project/knowledge-sync.js", () => ({
  syncProjectKnowledgeFromManifest: vi.fn(async () => ({
    created: 1,
    updated: 0,
    skipped: 0,
    failed: 0,
  })),
}))

import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { createDurableMemoryStore } from "@butler/persistence/durable-memory-store.js"
import { createDocumentStore } from "@butler/persistence/document-store.js"
import { createProjectKnowledgeStore } from "@butler/persistence/project-knowledge-store.js"
import { createProcedureStore, createTaskStore } from "@butler/persistence/task-procedure-store.js"
import { createReminderStore } from "@butler/persistence/reminder-store.js"
import { createTraceStore } from "@butler/persistence/trace-store.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { resetSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import { resetOwnerRateLimitForTests } from "../lib/owner-rate-limit.js"
import { createOwnerRoutes } from "./owner-routes.js"
import { makeWiring } from "../bootstrap/wiring.js"

interface BuiltApp {
  readonly app: Hono
  readonly stores: {
    readonly runtimeStore: ReturnType<typeof createRuntimeStore>
    readonly durableMemoryStore: ReturnType<typeof createDurableMemoryStore>
    readonly documentStore: ReturnType<typeof createDocumentStore>
    readonly projectKnowledgeStore: ReturnType<typeof createProjectKnowledgeStore>
    readonly procedureStore: ReturnType<typeof createProcedureStore>
    readonly taskStore: ReturnType<typeof createTaskStore>
    readonly reminderStore: ReturnType<typeof createReminderStore>
  }
}

function buildApp(db: Awaited<ReturnType<typeof makeTestDb>>): BuiltApp {
  const runtimeStore = createRuntimeStore(db.db)
  const durableMemoryStore = createDurableMemoryStore(db.db)
  const documentStore = createDocumentStore(db.db)
  const projectKnowledgeStore = createProjectKnowledgeStore(db.db)
  const procedureStore = createProcedureStore(db.db)
  const taskStore = createTaskStore(db.db)
  const reminderStore = createReminderStore(db.db)
  const traceStore = createTraceStore(db.db)
  const wiring = makeWiring({
    bridge: new EventBridge({ db: db.db, workerId: "w-guard" }),
    workerId: "w-guard",
    runtimeStore,
    runEngine: new RunEngine(runtimeStore),
    db: db.db,
    backfillConversation: async () => undefined,
    durableMemoryStore,
    documentStore,
    projectKnowledgeStore,
    procedureStore,
    taskStore,
    reminderStore,
    traceStore,
  })
  const app = new Hono()
  createOwnerRoutes(app, wiring)
  return {
    app,
    stores: {
      runtimeStore,
      durableMemoryStore,
      documentStore,
      projectKnowledgeStore,
      procedureStore,
      taskStore,
      reminderStore,
    },
  }
}

const READ_ONLY_ENDPOINTS = [
  "/v1/owner/conversations?projectId=p",
  "/v1/owner/conversations/c/messages",
  "/v1/owner/approvals",
  "/v1/owner/tasks?subject=owner",
  "/v1/owner/procedures",
  "/v1/owner/documents",
  "/v1/owner/project-knowledge?projectId=p",
  "/v1/owner/memories?subject=owner",
  "/v1/owner/reminders",
  "/v1/owner/traces",
  "/v1/owner/usage",
  "/v1/owner/diagnostics",
  "/v1/owner/audit/fatigue",
  "/v1/owner/mcp/status",
] as const

describe("E4: owner read-only endpoints never write business state", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>

  beforeEach(async () => {
    resetOwnerRateLimitForTests()
    resetSharedLocalTracer({ BUTLER_V5_TRACE: "1", BUTLER_V5_OTEL_EXPORTER: "off" })
    db = await makeTestDb()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await db.close()
  })

  it("keeps every GET list/detail endpoint free of store mutations and audit writes", async () => {
    const { app, stores } = buildApp(db)
    const {
      runtimeStore,
      durableMemoryStore,
      documentStore,
      projectKnowledgeStore,
      procedureStore,
      taskStore,
      reminderStore,
    } = stores

    const writeSpies = [
      vi.spyOn(runtimeStore, "appendAuditEvent"),
      vi.spyOn(runtimeStore, "appendAuditEventInTx"),
      vi.spyOn(durableMemoryStore, "create"),
      vi.spyOn(durableMemoryStore, "update"),
      vi.spyOn(durableMemoryStore, "delete"),
      vi.spyOn(documentStore, "create"),
      vi.spyOn(documentStore, "delete"),
      vi.spyOn(projectKnowledgeStore, "create"),
      vi.spyOn(projectKnowledgeStore, "update"),
      vi.spyOn(projectKnowledgeStore, "delete"),
      vi.spyOn(procedureStore, "create"),
      vi.spyOn(taskStore, "create"),
      vi.spyOn(taskStore, "update"),
      vi.spyOn(reminderStore, "create"),
      vi.spyOn(reminderStore, "cancel"),
    ]
    for (const spy of writeSpies) spy.mockRejectedValue(new Error("write detected"))

    for (const path of READ_ONLY_ENDPOINTS) {
      const res = await app.request(path)
      expect(res.status, `${path} should stay read-only`).toBe(200)
    }
    for (const spy of writeSpies) {
      expect(spy).not.toHaveBeenCalled()
    }
  })
})

describe("E6: owner mutations write audit", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>

  beforeEach(async () => {
    resetOwnerRateLimitForTests()
    resetSharedLocalTracer({ BUTLER_V5_TRACE: "1", BUTLER_V5_OTEL_EXPORTER: "off" })
    db = await makeTestDb()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await db.close()
  })

  function captureAudit(built: BuiltApp): string[] {
    const actions: string[] = []
    vi.spyOn(built.stores.runtimeStore, "appendAuditEvent").mockImplementation(async (input) => {
      actions.push(input.action)
    })
    return actions
  }

  it("POST /v1/owner/traces/clear writes trace.cleared", async () => {
    const built = buildApp(db)
    const actions = captureAudit(built)
    const res = await built.app.request("/v1/owner/traces/clear", { method: "POST" })
    expect(res.status).toBe(200)
    expect(actions).toContain("trace.cleared")
  })

  it("POST /v1/owner/project-knowledge/sync writes project_knowledge.synced", async () => {
    const built = buildApp(db)
    const actions = captureAudit(built)
    const res = await built.app.request("/v1/owner/project-knowledge/sync", { method: "POST" })
    expect(res.status).toBe(200)
    expect(actions).toContain("project_knowledge.synced")
  })
})
