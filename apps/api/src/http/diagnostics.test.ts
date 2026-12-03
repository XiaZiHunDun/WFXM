import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createTraceEvent } from "@butler/domain/observability/local-trace.js"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { resetSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import {
  conversations,
  createRuntimeStore,
  createTraceStore,
  outbox,
  runs,
  steps,
} from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { makeWiring } from "../bootstrap/wiring.js"
import { collectDiagnostics } from "./diagnostics.js"

function makeWiringForTest(db: Awaited<ReturnType<typeof makeTestDb>>): Wiring {
  const bridge = new EventBridge({ db: db.db, workerId: "w-diag" })
  const runtimeStore = createRuntimeStore(db.db)
  return makeWiring({
    bridge,
    workerId: "w-diag",
    runtimeStore,
    runEngine: new RunEngine(runtimeStore),
    db: db.db,
    backfillConversation: async () => undefined,
  })
}

describe("collectDiagnostics", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring

  beforeEach(async () => {
    resetSharedLocalTracer({ BUTLER_V5_TRACE: "0" })
    db = await makeTestDb()
    wiring = makeWiringForTest(db)
  })

  afterEach(async () => {
    await db.close()
  })

  it("reports ok with zero counts on an empty database", async () => {
    const report = await collectDiagnostics(wiring, {}, 1_700_000_000_000)
    expect(report.status).toBe("ok")
    expect(report.wiring).toBe("v5")
    expect(report.checks.db.status).toBe("up")
    expect(report.checks.outbox).toEqual({
      pending: 0,
      failed: 0,
      oldest_pending_age_ms: null,
    })
    expect(report.checks.approvals.waiting).toBe(0)
    expect(report.checks.runs.last_succeeded_at).toBeNull()
    expect(report.checks.runs.oldest_running_age_ms).toBeNull()
    expect(report.checks.runs.oldest_running_run_id).toBeNull()
    expect(report.trace.retention_days).toBe(30)
    expect(report.trace.max_rows).toBe(200000)
  })

  it("aggregates outbox, approvals and last successful run", async () => {
    const now = 1_700_000_000_000
    const conversationId = "c-diag-1"
    const runId = crypto.randomUUID()
    await db.db.insert(conversations).values({
      conversationId,
      projectId: "p1",
      subject: "owner",
      createdAt: new Date(now - 10_000),
      updatedAt: new Date(now),
    })
    await db.db.insert(runs).values([
      {
        runId,
        conversationId,
        triggerSource: "wechat",
        idempotencyKey: "diag-run-1",
        subject: "owner",
        goal: "test",
        status: "succeeded",
        budget: {},
        version: 2,
        createdAt: new Date(now - 5_000),
        updatedAt: new Date(now - 1_000),
      },
      {
        runId: crypto.randomUUID(),
        conversationId,
        triggerSource: "wechat",
        idempotencyKey: "diag-run-running",
        subject: "owner",
        goal: "long task",
        status: "running",
        budget: {},
        version: 1,
        createdAt: new Date(now - 120_000),
        updatedAt: new Date(now - 60_000),
      },
    ])
    await db.db.insert(steps).values({
      stepId: crypto.randomUUID(),
      runId,
      kind: "approval",
      status: "waiting",
      input: {},
      createdAt: new Date(now - 4_000),
      updatedAt: new Date(now - 4_000),
    })
    await db.db.insert(outbox).values([
      {
        messageId: crypto.randomUUID(),
        streamId: conversationId,
        aggregateType: "run",
        payload: {},
        status: "pending",
        attemptCount: 0,
        nextAttemptAt: new Date(now),
        createdAt: new Date(now - 30_000),
      },
      {
        messageId: crypto.randomUUID(),
        streamId: conversationId,
        aggregateType: "run",
        payload: {},
        status: "failed",
        attemptCount: 3,
        nextAttemptAt: new Date(now),
        createdAt: new Date(now - 20_000),
      },
    ])

    const report = await collectDiagnostics(wiring, {}, now)
    expect(report.status).toBe("ok")
    expect(report.checks.outbox.pending).toBe(1)
    expect(report.checks.outbox.failed).toBe(1)
    expect(report.checks.outbox.oldest_pending_age_ms).toBe(30_000)
    expect(report.checks.approvals.waiting).toBe(1)
    expect(report.checks.runs.last_succeeded_at).toBe(new Date(now - 1_000).toISOString())
    expect(report.checks.runs.oldest_running_age_ms).toBe(60_000)
    expect(report.checks.runs.oldest_running_run_id).not.toBeNull()
  })

  it("degrades to ok for a wiring stub without db", async () => {
    const report = await collectDiagnostics({ version: "v5" } as never, {}, 1)
    expect(report.status).toBe("ok")
    expect(report.checks.db.status).toBe("up")
    expect(report.checks.outbox.pending).toBe(0)
    expect(report.checks.traces.persisted).toBeNull()
  })

  it("clusters trailing-week failures and reports baseline freshness", async () => {
    const now = 1_700_000_000_000
    const traceStore = createTraceStore(db.db)
    await traceStore.append([
      createTraceEvent({
        kind: "run",
        name: "finish",
        status: "error",
        detail: { code: "E-LLM-01", tool: "write_file" },
        nowMs: now - 60_000,
      }),
      createTraceEvent({
        kind: "run",
        name: "failure",
        status: "error",
        detail: { code: "E-LLM-01", tool: "write_file" },
        nowMs: now - 30_000,
      }),
      createTraceEvent({ kind: "run", name: "finish", status: "ok", nowMs: now - 20_000 }),
    ])
    const env = {
      BUTLER_V5_EVAL_RECORDINGS_DIR: join(tmpdir(), "wfxm-no-recordings"),
    } as NodeJS.ProcessEnv

    const report = await collectDiagnostics(
      { ...wiring, traceStore } as unknown as Wiring,
      env,
      now,
    )
    expect(report.checks.failures.total).toBe(2)
    expect(report.checks.failures.clusters).toEqual([{ key: "E-LLM-01 × write_file", count: 2 }])
    expect(report.eval_baseline.count).toBe(0)
    expect(report.eval_baseline.stale).toBe(true)
  })
})
