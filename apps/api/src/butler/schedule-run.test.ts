import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { eq } from "drizzle-orm"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { runs } from "@butler/persistence/schema.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { runScheduleJob } from "./schedule-run.js"
import { runScheduleTick } from "./schedule-worker.js"
import type { ScheduleJobSpec } from "@butler/domain/runtime.js"
import { SCHEDULE_SAFE_TOOL_NAMES } from "@butler/domain/runtime.js"

const job = (over: Partial<ScheduleJobSpec> = {}): ScheduleJobSpec => ({
  id: "heartbeat",
  everyMs: 60_000,
  goal: "只读巡检，无事回复无事",
  cooldownMs: 1_000,
  maxSteps: 3,
  deadlineMs: 120_000,
  quietSuccess: true,
  enabled: true,
  ...over,
})

describe("schedule run + tick", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring

  beforeEach(async () => {
    db = await makeTestDb()
    const bridge = new EventBridge({ db: db.db, workerId: "w-sched" })
    const runtimeStore = createRuntimeStore(db.db)
    wiring = makeWiring({
      bridge,
      workerId: "w-sched",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
    })
  })

  afterEach(async () => {
    await db.close()
  })

  it("persists schedule RunTrigger and deadline", async () => {
    const conversationId = "schedule-heartbeat"
    await runScheduleJob({
      wiring,
      job: job(),
      conversationId,
      idempotencyKey: "schedule:heartbeat:120000",
      deadline: new Date("2026-08-21T12:02:00Z"),
      env: {},
    })
    const [run] = await db.select().from(runs).where(eq(runs.conversationId, conversationId))
    expect(run?.triggerSource).toBe("schedule")
    expect(run?.subject).toBe("system:scheduler")
    expect(run?.budget).toMatchObject({
      maxSteps: 3,
      trustLevel: "trusted",
      triggerPayload: expect.objectContaining({ jobId: "heartbeat" }),
    })
    expect(run?.deadline?.toISOString()).toBe("2026-08-21T12:02:00.000Z")
  })

  it("defers when conversation already has an active main Run", async () => {
    const conversationId = "schedule-heartbeat"
    const createdAt = new Date("2026-08-21T00:00:00Z")
    await wiring.runtimeStore.createConversationWithUserMessage({
      conversationId,
      messageId: crypto.randomUUID(),
      subject: "system:scheduler",
      content: { text: "busy" },
      triggerSource: "schedule",
      idempotencyKey: "seed-busy",
      createdAt,
    })
    const run = await wiring.runtimeStore.createRun({
      id: crypto.randomUUID(),
      conversationId,
      parentRunId: null,
      triggerSource: "schedule",
      idempotencyKey: "seed-busy:run",
      subject: "system:scheduler",
      goal: "hold",
      budget: { maxSteps: 3 },
      deadline: null,
      createdAt,
    })
    await wiring.runtimeStore.transitionRunStatus(run.id, run.version, "running", new Date())

    const stats = await runScheduleTick({
      wiring,
      jobs: [job({ conversationId })],
      nowMs: () => 125_000,
      lastAttemptByJob: new Map(),
      scheduleInFlight: { value: false },
      isMainQueueBusy: () => false,
      env: {},
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    })
    expect(stats.deferred).toBe(1)
    expect(stats.fired).toBe(0)
  })

  it("defers when the injected main-queue-busy signal is set (P4 seam)", async () => {
    const stats = await runScheduleTick({
      wiring,
      jobs: [job()],
      nowMs: () => 125_000,
      lastAttemptByJob: new Map(),
      scheduleInFlight: { value: false },
      isMainQueueBusy: async () => true,
      env: {},
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    })
    expect(stats.deferred).toBe(1)
    expect(stats.fired).toBe(0)
  })

  it("defers when a schedule job is already executing in-process", async () => {
    const stats = await runScheduleTick({
      wiring,
      jobs: [job()],
      nowMs: () => 125_000,
      lastAttemptByJob: new Map(),
      scheduleInFlight: { value: true },
      isMainQueueBusy: () => false,
      env: {},
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    })
    expect(stats.deferred).toBe(1)
    expect(stats.fired).toBe(0)
  })

  it("schedule allowlist is read-only by default (no escalation)", () => {
    // Encode P4 acceptance: first-cut Schedule jobs cannot reach any side-effect
    // tool; even in Policy Ask flow they must stop, never expand capability.
    const execLike = SCHEDULE_SAFE_TOOL_NAMES.filter(
      (n) =>
        n.includes("write") ||
        n.includes("command") ||
        n.includes("delegate") ||
        n.includes("outbound") ||
        n.includes("mcp_") ||
        n.includes("submit") ||
        n.includes("approve") ||
        n.includes("grant"),
    )
    expect(execLike).toEqual([])
    expect(SCHEDULE_SAFE_TOOL_NAMES).toContain("read_file")
    expect(SCHEDULE_SAFE_TOOL_NAMES).toContain("recall_history")
  })

  it("fires at most once per window and only the current window after a restart", async () => {
    const tickAt = (nowMs: number, lastAttemptByJob: Map<string, number>) =>
      runScheduleTick({
        wiring,
        jobs: [job({ cooldownMs: 0 })],
        nowMs: () => nowMs,
        lastAttemptByJob,
        scheduleInFlight: { value: false },
        isMainQueueBusy: () => false,
        env: {},
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      })

    const lastAttemptByJob = new Map<string, number>()
    const first = await tickAt(125_000, lastAttemptByJob)
    expect(first.fired).toBe(1)
    expect(first.firedJobIds).toEqual(["heartbeat"])

    // 同一窗口内的后续 tick 被 lastAttempt 挡住。
    const second = await tickAt(130_000, lastAttemptByJob)
    expect(second.fired).toBe(0)
    expect(second.skipped).toBe(1)

    // 重启后内存状态丢失：只对当前窗口产生一次 Trigger，不补跑历史窗口。
    const restarted = await tickAt(10_000_000, new Map())
    expect(restarted.fired).toBe(1)
    expect(restarted.firedJobIds).toEqual(["heartbeat"])
  })

  it("replays an already-completed window instead of re-executing after restart", async () => {
    const input = {
      wiring,
      job: job(),
      conversationId: "schedule-heartbeat",
      idempotencyKey: "schedule:heartbeat:120000",
      deadline: null,
      env: {},
    }
    await runScheduleJob(input)
    const replay = await runScheduleJob(input)
    // 重启后同一窗口重放：Run 幂等返回旧记录，不得产生第二条 Run / 重复执行。
    const rows = await db.select().from(runs).where(eq(runs.conversationId, "schedule-heartbeat"))
    expect(rows).toHaveLength(1)
    expect(replay.loop.iterations).toBe(0)
  })
})
