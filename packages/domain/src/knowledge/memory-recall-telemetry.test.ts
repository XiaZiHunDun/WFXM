import { describe, expect, it } from "vitest"
import {
  EMPTY_MEMORY_RECALL_TELEMETRY,
  formatRecallTelemetrySummary,
  recallMissRate,
  recordRecallSample,
} from "./memory-recall-telemetry.js"

describe("memory recall telemetry", () => {
  it("counts miss only when query present and zero hits", () => {
    let state = EMPTY_MEMORY_RECALL_TELEMETRY
    state = recordRecallSample(state, { channel: "durable", hadQuery: true, hitCount: 0 })
    state = recordRecallSample(state, { channel: "durable", hadQuery: true, hitCount: 2 })
    expect(state.durableMisses).toBe(1)
    expect(state.durableHits).toBe(1)
    expect(recallMissRate(state)).toBe(0.5)
    expect(formatRecallTelemetrySummary(state)).toContain("memory.recall_miss_rate=0.500")
  })
})
