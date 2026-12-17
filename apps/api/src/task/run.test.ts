import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createProcedureStore, createRuntimeStore, createTaskStore } from "@butler/persistence"
import { runs } from "@butler/persistence/schema.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { createOwnerRoutes } from "../http/owner-routes.js"
import {
  advanceProcedureAfterApproval,
  isSuccessfulTaskSettlement,
  reconcileProcedureTasks,
  runTaskGoal,
} from "./run.js"
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import { registerTaskLayerPort, resetTaskLayerPortForTests } from "./layer.js"

describe("task / procedure owner + run", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring
  let app: Hono

  beforeEach(async () => {
    db = await makeTestDb()
    const bridge = new EventBridge({ db: db.db, workerId: "w-task" })
    const runtimeStore = createRuntimeStore(db.db)
    wiring = makeWiring({
      bridge,
      workerId: "w-task",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      procedureStore: createProcedureStore(db.db),
      taskStore: createTaskStore(db.db),
      backfillConversation: async () => undefined,
    })
    app = new Hono()
    createOwnerRoutes(app, wiring)
  })

  afterEach(async () => {
    resetTaskLayerPortForTests()
    await db.close()
  })

  it("does not treat a cancelled idle task as a successful settlement", () => {
    const base: ButlerTaskRef = {
      taskId: "t1",
      projectId: "task",
      status: "idle",
      lastReply: "已取消当前轮次，可继续。",
    }
    expect(isSuccessfulTaskSettlement({ ...base, outcome: "dropped" })).toBe(false)
    expect(isSuccessfulTaskSettlement({ ...base, outcome: "ready" })).toBe(true)
    expect(
      isSuccessfulTaskSettlement({ ...base, outcome: "ready", approvalOutcome: "expired" }),
    ).toBe(false)
  })

  it("creates procedure/task and runs via the task layer", async () => {
    const procRes = await app.request("/v1/owner/procedures", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "巡检",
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
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "今日巡检",
        goal: "只读巡检",
        procedureId: procBody.item.id,
        procedureStepIndex: 0,
      }),
    })
    const taskBody = (await taskRes.json()) as { ok: boolean; item: { id: string } }
    expect(taskBody.ok).toBe(true)

    const starts: { taskId?: string; goal: string; conversationId?: string }[] = []
    registerTaskLayerPort(async () => ({
      async start(input) {
        starts.push(input)
        return {
          taskId: input.taskId ?? "generated",
          projectId: input.projectId,
          status: "idle",
          lastReply: "pi 执行完成",
          ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        }
      },
      async status() {
        return null
      },
      async list() {
        return []
      },
    }))

    const result = await runTaskGoal({
      wiring,
      taskId: taskBody.item.id,
      env: {},
    })
    expect(result.goal).toBe("只读巡检")
    expect(result.task.procedureStepIndex).toBe(1)
    expect(result.task.goal).toBe("写摘要")
    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({
      projectId: "task",
      goal: "只读巡检",
      conversationId: `task-${taskBody.item.id}`,
    })

    // M5: no legacy task run row is created.
    const legacyRuns = await db
      .select()
      .from(runs)
      .where(eq(runs.conversationId, `task-${taskBody.item.id}`))
    expect(legacyRuns).toHaveLength(0)
  })

  it("advance:false runs the step without advancing the task index", async () => {
    const procRes = await app.request("/v1/owner/procedures", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "两步",
        steps: [
          { key: "a", title: "A", goal: "干 A" },
          { key: "b", title: "B", goal: "干 B" },
        ],
      }),
    })
    const procBody = (await procRes.json()) as { ok: boolean; item: { id: string } }
    const taskRes = await app.request("/v1/owner/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "t",
        goal: "干 A",
        procedureId: procBody.item.id,
        procedureStepIndex: 0,
      }),
    })
    const taskBody = (await taskRes.json()) as { ok: boolean; item: { id: string } }
    let procedureAdvance: unknown = "not-called"

    registerTaskLayerPort(async () => ({
      async start(input) {
        procedureAdvance = input.procedureAdvance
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

    const result = await runTaskGoal({
      wiring,
      taskId: taskBody.item.id,
      advance: false,
      env: {},
    })
    expect(result.goal).toBe("干 A")
    // advance:false → step index stays put, goal unchanged
    expect(result.task.procedureStepIndex).toBe(0)
    expect(result.task.goal).toBe("干 A")
    expect(procedureAdvance).toBeUndefined()
  })

  it("M2: registered task port executes the step and maps the ref", async () => {
    const procRes = await app.request("/v1/owner/procedures", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "两步",
        steps: [
          { key: "a", title: "A", goal: "干 A" },
          { key: "b", title: "B", goal: "干 B" },
        ],
      }),
    })
    const procBody = (await procRes.json()) as { ok: boolean; item: { id: string } }
    const taskRes = await app.request("/v1/owner/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "t",
        goal: "干 A",
        procedureId: procBody.item.id,
        procedureStepIndex: 0,
      }),
    })
    const taskBody = (await taskRes.json()) as { ok: boolean; item: { id: string } }
    const starts: {
      taskId?: string
      goal: string
      conversationId?: string
      userId?: string
      procedureAdvance?: { procedureId: string; stepIndex: number; taskUpdatedAt: number }
    }[] = []
    const initialTask = await wiring.taskStore?.get(taskBody.item.id)
    const procedureAdvance = {
      procedureId: procBody.item.id,
      stepIndex: 0,
      taskUpdatedAt: initialTask?.updatedAt ?? 0,
    }
    const approvedRef: ButlerTaskRef = {
      taskId: taskBody.item.id,
      projectId: "task",
      status: "idle",
      lastReply: "pi 执行完成",
      procedureAdvance,
    }
    registerTaskLayerPort(async () => ({
      async start(input) {
        starts.push(input)
        return {
          taskId: input.taskId ?? "generated",
          projectId: input.projectId,
          status: "paused",
          lastReply: "等待确认",
          pending: { toolName: "write", reason: "需要确认" },
          procedureAdvance: input.procedureAdvance,
          ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        }
      },
      async status() {
        return null
      },
      async list() {
        return []
      },
    }))

    const result = await runTaskGoal({ wiring, taskId: taskBody.item.id, env: {} })

    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({
      taskId: taskBody.item.id,
      goal: "干 A",
      conversationId: `task-${taskBody.item.id}`,
      procedureAdvance,
    })
    expect(starts[0]?.userId).toBe("owner")
    expect(result.loop.finalDecision).toBe("WaitForApproval")
    expect(result.task.procedureStepIndex).toBe(0)
    expect(
      await advanceProcedureAfterApproval({
        wiring,
        ref: { ...approvedRef, status: "failed", error: "timeout" },
      }),
    ).toBe(false)
    expect(result.task.procedureStepIndex).toBe(0)
    expect(await advanceProcedureAfterApproval({ wiring, ref: approvedRef })).toBe(true)
    expect(await advanceProcedureAfterApproval({ wiring, ref: approvedRef })).toBe(false)
    const advanced = await wiring.taskStore?.get(taskBody.item.id)
    expect(advanced).toMatchObject({ status: "open", procedureStepIndex: 1, goal: "干 B" })

    // Simulate the crash window with a second run whose session is already
    // idle while the relational pointer still identifies step 1.
    const beforeSecond = await wiring.taskStore?.get(taskBody.item.id)
    const secondPointer = {
      procedureId: procBody.item.id,
      stepIndex: 1,
      taskUpdatedAt: beforeSecond?.updatedAt ?? 0,
    }
    const sessionRecord = {
      taskId: taskBody.item.id,
      projectId: "task",
      cwd: "/tmp",
      status: "idle" as const,
      snapshot: {
        version: 1 as const,
        systemPrompt: "test",
        procedureAdvance: secondPointer,
        lastTurn: "completed" as const,
      },
      pendingStep: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }
    await reconcileProcedureTasks({
      wiring,
      records: [
        {
          ...sessionRecord,
          snapshot: { ...sessionRecord.snapshot, lastTurn: "not-executed" },
        },
      ],
    })
    expect(await wiring.taskStore?.get(taskBody.item.id)).toMatchObject({
      status: "open",
      procedureStepIndex: 1,
    })
    await reconcileProcedureTasks({ wiring, records: [sessionRecord] })
    expect(await wiring.taskStore?.get(taskBody.item.id)).toMatchObject({
      status: "done",
      procedureStepIndex: 1,
    })
    await reconcileProcedureTasks({ wiring, records: [sessionRecord] })
    expect(await wiring.taskStore?.get(taskBody.item.id)).toMatchObject({ status: "done" })
    // pi 路径不再创建 legacy 的 task run 行
    const legacyRuns = await db
      .select()
      .from(runs)
      .where(eq(runs.conversationId, `task-${taskBody.item.id}`))
    expect(legacyRuns).toHaveLength(0)
  })
})
