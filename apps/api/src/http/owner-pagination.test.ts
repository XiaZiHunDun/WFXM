import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { createDocumentStore } from "@butler/persistence/document-store.js"
import { createProjectKnowledgeStore } from "@butler/persistence/project-knowledge-store.js"
import { createProcedureStore, createTaskStore } from "@butler/persistence/task-procedure-store.js"
import { createReminderStore } from "@butler/persistence/reminder-store.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createWaitingApprovalStep } from "@butler/runtime/approval-runtime.js"
import { createProcedureRecord, createTaskRecord } from "@butler/domain/knowledge/task-procedure.js"
import { ingestDocumentRecord } from "@butler/domain/knowledge/document-ingest.js"
import { createProjectKnowledgeRecord } from "@butler/domain/knowledge/project-knowledge.js"
import { resetOwnerRateLimitForTests } from "../lib/owner-rate-limit.js"
import { createOwnerRoutes } from "./owner-routes.js"
import { makeWiring } from "../bootstrap/wiring.js"

const BASE_MS = Date.parse("2026-12-01T00:00:00Z")

describe("owner list pagination (E3)", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let app: Hono
  let runtimeStore: ReturnType<typeof createRuntimeStore>
  let taskStore: ReturnType<typeof createTaskStore>
  let procedureStore: ReturnType<typeof createProcedureStore>
  let documentStore: ReturnType<typeof createDocumentStore>
  let projectKnowledgeStore: ReturnType<typeof createProjectKnowledgeStore>
  let reminderStore: ReturnType<typeof createReminderStore>

  beforeEach(async () => {
    resetOwnerRateLimitForTests()
    db = await makeTestDb()
    runtimeStore = createRuntimeStore(db.db)
    taskStore = createTaskStore(db.db)
    procedureStore = createProcedureStore(db.db)
    documentStore = createDocumentStore(db.db)
    projectKnowledgeStore = createProjectKnowledgeStore(db.db)
    reminderStore = createReminderStore(db.db)
    const wiring = makeWiring({
      bridge: new EventBridge({ db: db.db, workerId: "w-page" }),
      workerId: "w-page",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      taskStore,
      procedureStore,
      documentStore,
      projectKnowledgeStore,
      reminderStore,
    })
    app = new Hono()
    createOwnerRoutes(app, wiring)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(BASE_MS))
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await db.close()
  })

  async function requestPage(path: string): Promise<Record<string, unknown>> {
    const res = await app.request(path)
    expect(res.status).toBe(200)
    return (await res.json()) as Record<string, unknown>
  }

  it("paginates conversations by limit/offset", async () => {
    for (let i = 0; i < 3; i++) {
      await runtimeStore.createConversationWithUserMessage({
        conversationId: `c-page-${i}`,
        messageId: crypto.randomUUID(),
        subject: "owner",
        content: { text: `hi ${i}` },
        triggerSource: "channel",
        idempotencyKey: `conv-page-${i}`,
        createdAt: new Date(BASE_MS + i * 1000),
        projectId: "proj-page",
      })
    }
    const body = await requestPage("/v1/owner/conversations?projectId=proj-page&limit=2&offset=1")
    const items = body["items"] as { id: string }[]
    expect(items.map((i) => i.id)).toEqual(["c-page-1", "c-page-0"])
  })

  it("paginates conversation messages by limit/offset", async () => {
    await runtimeStore.createConversationWithUserMessage({
      conversationId: "c-page-msgs",
      messageId: crypto.randomUUID(),
      subject: "owner",
      content: { text: "m0" },
      triggerSource: "channel",
      idempotencyKey: "msgs-0",
      createdAt: new Date(BASE_MS),
      projectId: "proj-page",
    })
    for (let i = 1; i < 4; i++) {
      await runtimeStore.appendMessage({
        messageId: crypto.randomUUID(),
        conversationId: "c-page-msgs",
        role: "assistant",
        content: { text: `m${i}` },
        triggerSource: "channel",
        idempotencyKey: null,
        createdAt: new Date(BASE_MS + i * 1000),
      })
    }
    const body = await requestPage("/v1/owner/conversations/c-page-msgs/messages?limit=2&offset=1")
    const items = body["items"] as { content: { text: string } }[]
    expect(items.map((m) => m.content.text)).toEqual(["m1", "m2"])
  })

  it("paginates tasks by limit/offset", async () => {
    for (let i = 0; i < 3; i++) {
      const made = createTaskRecord({ subject: "owner", title: `t${i}`, goal: "g" })
      if (!made.ok) throw new Error(made.reason)
      await taskStore.create(made.value)
      vi.setSystemTime(new Date(BASE_MS + (i + 1) * 1000))
    }
    const body = await requestPage("/v1/owner/tasks?subject=owner&limit=2&offset=1")
    const items = body["items"] as { title: string }[]
    expect(items.map((t) => t.title)).toEqual(["t1", "t0"])
  })

  it("paginates procedures by limit/offset", async () => {
    for (let i = 0; i < 3; i++) {
      const made = createProcedureRecord({
        name: `p${i}`,
        steps: [{ key: "s", title: "t", goal: "g" }],
      })
      if (!made.ok) throw new Error(made.reason)
      await procedureStore.create(made.value)
      vi.setSystemTime(new Date(BASE_MS + (i + 1) * 1000))
    }
    const body = await requestPage("/v1/owner/procedures?limit=2&offset=1")
    const items = body["items"] as { name: string }[]
    expect(items.map((p) => p.name)).toEqual(["p1", "p0"])
  })

  it("paginates documents by limit/offset", async () => {
    for (let i = 0; i < 3; i++) {
      const made = ingestDocumentRecord({
        subject: "owner",
        title: `d${i}`,
        format: "plaintext",
        text: "body",
      })
      if (!made.ok) throw new Error(made.reason)
      await documentStore.create(made.value)
      vi.setSystemTime(new Date(BASE_MS + (i + 1) * 1000))
    }
    const body = await requestPage("/v1/owner/documents?limit=2&offset=1")
    const items = body["items"] as { title: string }[]
    expect(items.map((d) => d.title)).toEqual(["d1", "d0"])
  })

  it("paginates project knowledge by limit/offset", async () => {
    for (let i = 0; i < 3; i++) {
      const made = createProjectKnowledgeRecord({
        projectId: "proj-page",
        title: `k${i}`,
        kind: "manual_note",
        body: "note",
      })
      if (!made.ok) throw new Error(made.reason)
      await projectKnowledgeStore.create(made.value)
      vi.setSystemTime(new Date(BASE_MS + (i + 1) * 1000))
    }
    const body = await requestPage(
      "/v1/owner/project-knowledge?projectId=proj-page&limit=2&offset=1",
    )
    const items = body["items"] as { title: string }[]
    expect(items.map((k) => k.title)).toEqual(["k1", "k0"])
  })

  it("paginates reminders by limit/offset", async () => {
    for (let i = 0; i < 3; i++) {
      const fireAtMs = BASE_MS + i * 1000
      await reminderStore.create({
        id: crypto.randomUUID(),
        subject: "owner",
        wechatUserId: "wx-owner",
        conversationId: "c-reminder",
        content: `r${i}`,
        fireAtMs,
        repeat: "once",
        dayOfMonth: null,
        monthOfYear: null,
        advanceDays: 0,
        intervalMinutes: null,
        delayIfBusyMinutes: null,
        status: "active",
        attemptCount: 0,
        lastAttemptAtMs: null,
        lastError: null,
        firedAtMs: null,
        createdAtMs: BASE_MS,
        updatedAtMs: BASE_MS,
      })
    }
    const body = await requestPage("/v1/owner/reminders?limit=1&offset=1")
    const items = body["items"] as { content: string }[]
    expect(items.map((r) => r.content)).toEqual(["r1"])
  })

  it("paginates waiting approvals by limit/offset", async () => {
    for (let i = 0; i < 2; i++) {
      const inbound = await runtimeStore.createConversationWithUserMessage({
        conversationId: `c-approval-${i}`,
        messageId: crypto.randomUUID(),
        subject: "owner",
        content: { text: "go" },
        triggerSource: "channel",
        idempotencyKey: `approval-page-${i}`,
        createdAt: new Date(BASE_MS + i * 1000),
      })
      const run = await runtimeStore.createRun({
        id: crypto.randomUUID(),
        conversationId: inbound.conversationId,
        parentRunId: null,
        triggerSource: "channel",
        idempotencyKey: `approval-page-run-${i}`,
        subject: "owner",
        goal: "g",
        budget: { maxSteps: 5 },
        deadline: null,
        createdAt: new Date(BASE_MS + i * 1000),
      })
      await runtimeStore.transitionRunStatus(
        run.id,
        run.version,
        "running",
        new Date(BASE_MS + i * 1000),
      )
      await createWaitingApprovalStep(runtimeStore, {
        runId: run.id,
        conversationId: inbound.conversationId,
        subject: "owner",
        capability: "get_current_time",
        resource: "r",
        args: {},
        question: "q",
        expiresAtMs: BASE_MS + 60_000,
        digest: `digest-${i}`,
        kind: "read",
        risk: "low",
      })
    }
    const first = await requestPage("/v1/owner/approvals?limit=1&offset=0")
    const second = await requestPage("/v1/owner/approvals?limit=1&offset=1")
    expect((first["items"] as unknown[]).length).toBe(1)
    expect((second["items"] as unknown[]).length).toBe(1)
    expect((first["items"] as { id: string }[])[0]?.id).not.toBe(
      (second["items"] as { id: string }[])[0]?.id,
    )
  })

  it("rejects invalid limit/offset with 400", async () => {
    for (const query of ["limit=0", "limit=201", "offset=-1"]) {
      const res = await app.request(`/v1/owner/documents?${query}`)
      expect(res.status).toBe(400)
    }
  })
})
