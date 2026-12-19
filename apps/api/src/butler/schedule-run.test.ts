import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { ButlerRuntime, type ButlerTurnInput } from "@butler/runtime/butler/index.js"
import type { ButlerModelPort } from "@butler/runtime/butler/index.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { runScheduleJob, type ScheduleRuntimeProvider } from "./schedule-run.js"
import { runScheduleTick } from "./schedule-worker.js"
import type { ScheduleJobSpec } from "@butler/domain/runtime.js"
import { SCHEDULE_SAFE_TOOL_NAMES, SCHEDULE_SUBJECT } from "@butler/domain/runtime.js"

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

function fakeModel(reply: string): ButlerModelPort {
  return {
    async complete() {
      return { content: reply }
    },
  }
}

/** 记录 handle 入参的假装配，避免真实模型与装配依赖。 */
function fakeProvider(
  reply: string,
  seen: ButlerTurnInput[] = [],
): ScheduleRuntimeProvider & { readonly seen: ButlerTurnInput[] } {
  const butler = new ButlerRuntime({ model: fakeModel(reply) })
  const original = butler.handle.bind(butler)
  butler.handle = async (input) => {
    seen.push(input)
    return original(input)
  }
  return {
    seen,
    async assembly() {
      return { butler }
    },
  }
}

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

  it("runs the job through the butler with the read-only allowlist", async () => {
    const provider = fakeProvider("无事")
    const result = await runScheduleJob({
      wiring,
      job: job(),
      conversationId: "schedule-heartbeat",
      idempotencyKey: "schedule:heartbeat:120000",
      deadline: new Date("2026-08-21T12:02:00Z"),
      env: {},
      provider,
    })

    expect(provider.seen).toHaveLength(1)
    expect(provider.seen[0]).toMatchObject({
      conversationId: "schedule-heartbeat",
      userId: SCHEDULE_SUBJECT,
      projectId: "schedule",
      content: "只读巡检，无事回复无事",
      messageId: "schedule:heartbeat:120000",
      allowedTools: SCHEDULE_SAFE_TOOL_NAMES,
    })
    expect(result.reply).toBe("无事")
    expect(result.route).toBe("agent")
    expect(result.quiet).toBe(true)
  })

  it("reports a non-quiet reply when the job did more than a silent check", async () => {
    const provider = fakeProvider("发现 2 个超时任务")
    const result = await runScheduleJob({
      wiring,
      job: job({ quietSuccess: false }),
      conversationId: "schedule-heartbeat",
      idempotencyKey: "schedule:heartbeat:120000",
      deadline: null,
      env: {},
      provider,
    })
    expect(result.quiet).toBe(false)
    expect(result.reply).toContain("2 个超时任务")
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
    expect(SCHEDULE_SAFE_TOOL_NAMES).toContain("session_search")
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
        provider: fakeProvider("无事"),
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
})
