import { describe, expect, it } from "vitest"
import { createDurableMemoryRecord } from "./durable-memory.js"
import {
  planRetrievalBudget,
  selectDurableForOrchestrator,
  formatDurableInjectPrefix,
} from "./retrieval-orchestrator.js"

describe("retrieval orchestrator (M8)", () => {
  it("boosts document limit for doc-oriented queries", () => {
    const plan = planRetrievalBudget({ query: "查一下 README 文档" })
    expect(plan.document.limit).toBeGreaterThan(5)
    expect(plan.hints).toContain("boost:document")
  })

  it("boosts session_search limit for history-oriented queries", () => {
    const plan = planRetrievalBudget({ query: "上次会话里说过什么" })
    expect(plan.sessionSearch.limit).toBeGreaterThan(5)
    expect(plan.hints).toContain("boost:session_search")
  })

  it("selects durable memories under plan ceiling", () => {
    const now = 1000
    const records = Array.from({ length: 12 }, (_, i) => {
      const made = createDurableMemoryRecord({
        id: `m${i}`,
        subject: "owner",
        content: `fact-${i}`,
        sourceKind: "owner",
        status: "confirmed",
        nowMs: now - i,
      })
      if (!made.ok) throw new Error(made.reason)
      return made.value
    })
    const plan = planRetrievalBudget({ query: "fact" })
    const selected = selectDurableForOrchestrator({
      records,
      query: "fact",
      nowMs: now,
      plan,
      requestedLimit: 20,
    })
    expect(selected.length).toBe(plan.durable.limit)
  })

  it("clips inject prefix to durable maxChars", () => {
    const made = createDurableMemoryRecord({
      subject: "o",
      content: "x".repeat(500),
      sourceKind: "owner",
      status: "confirmed",
    })
    if (!made.ok) throw new Error(made.reason)
    const plan = planRetrievalBudget({})
    const prefix = formatDurableInjectPrefix({
      selected: [made.value],
      plan: { ...plan, durable: { limit: 4, maxChars: 80 } },
    })
    expect(prefix).not.toBeNull()
    if (prefix === null) throw new Error("expected prefix")
    expect(prefix.length).toBeLessThanOrEqual(80)
  })
})
