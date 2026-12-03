import { describe, expect, it } from "vitest"
import type { CreateTraceEventInput } from "@butler/domain/observability/local-trace.js"
import { createMediaBudget } from "./media-budget.js"

function captureTracer(): {
  readonly tracer: { record(input: CreateTraceEventInput): null }
  readonly events: CreateTraceEventInput[]
} {
  const events: CreateTraceEventInput[] = []
  return {
    events,
    tracer: {
      record(input) {
        events.push(input)
        return null
      },
    },
  }
}

describe("createMediaBudget", () => {
  it("未配置预算时不限制并记录用量", () => {
    const { tracer, events } = captureTracer()
    const budget = createMediaBudget({ env: {}, tracer })
    const decision = budget.check({ scopeId: "t1", kind: "image", model: "image-01", units: 1 })
    expect(decision.ok).toBe(true)

    budget.record({ scopeId: "t1", kind: "image", model: "image-01", units: 1 })

    expect(budget.spent("t1")).toBeCloseTo(0.004)
    expect(events).toHaveLength(1)
    expect(events[0]?.name).toBe("media_call")
    expect(events[0]?.costUsd).toBeCloseTo(0.004)
    expect((events[0]?.detail as Record<string, unknown>)["mediaKind"]).toBe("image")
  })

  it("超过单任务预算时拒绝", () => {
    const { tracer } = captureTracer()
    const budget = createMediaBudget({
      env: { BUTLER_V5_MEDIA_BUDGET_USD_PER_RUN: "0.005" },
      tracer,
    })
    budget.record({ scopeId: "t1", kind: "image", model: "image-01", units: 1 })
    const decision = budget.check({ scopeId: "t1", kind: "image", model: "image-01", units: 1 })
    expect(decision.ok).toBe(false)
    if (decision.ok) return
    expect(decision.reason).toContain("单任务媒体预算")
  })

  it("超过单日预算时拒绝", () => {
    const { tracer } = captureTracer()
    const budget = createMediaBudget({
      env: { BUTLER_V5_MEDIA_BUDGET_USD_PER_DAY: "0.005" },
      tracer,
    })
    budget.record({ scopeId: "t1", kind: "image", model: "image-01", units: 1 })
    const decision = budget.check({ scopeId: "t2", kind: "image", model: "image-01", units: 1 })
    expect(decision.ok).toBe(false)
    if (decision.ok) return
    expect(decision.reason).toContain("今日媒体预算")
  })

  it("未知模型不参与预算", () => {
    const { tracer } = captureTracer()
    const budget = createMediaBudget({
      env: { BUTLER_V5_MEDIA_BUDGET_USD_PER_RUN: "0.001" },
      tracer,
    })
    const decision = budget.check({ scopeId: "t1", kind: "video", model: "unknown", units: 100 })
    expect(decision.ok).toBe(true)
    budget.record({ scopeId: "t1", kind: "video", model: "unknown", units: 100 })
    expect(budget.spent("t1")).toBe(0)
  })
})
