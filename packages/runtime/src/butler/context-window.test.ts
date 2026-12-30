import { describe, expect, it } from "vitest"
import type { ButlerMessage, ButlerSessionRecord } from "@butler/ports/core/butler-session.js"
import { compactSession, foldTurnsForBudget, mergeSummary, truncateTail } from "./context-window.js"

const NOW = "2026-12-16T10:00:00.000Z"

function session(messages: readonly ButlerMessage[], summary?: string): ButlerSessionRecord {
  return {
    conversationId: "c1",
    userId: "u1",
    projectId: "WFXM",
    messages,
    ...(summary === undefined ? {} : { summary }),
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function turns(count: number): ButlerMessage[] {
  return Array.from({ length: count }, (_, index) => [
    { role: "user" as const, content: `问题 ${index}` },
    { role: "assistant" as const, content: `回答 ${index}` },
  ]).flat()
}

describe("context window (P19-E1/E2)", () => {
  it("folds only the turns outside the verbatim window", () => {
    const input = session(turns(10))
    const compacted = compactSession(input, { windowTurns: 4 }, NOW)

    expect(compacted.messages).toHaveLength(6)
    expect(compacted.messages[0]?.content).toBe("问题 7")
    expect(compacted.summary).toContain("问题 0")
    expect(compacted.summary).toContain("回答 6")
    expect(compacted.summary).not.toContain("问题 7")
  })

  it("keeps the newest summary content when the summary budget overflows", () => {
    const summary = mergeSummary(`${"旧".repeat(100)}`, turns(1), 20)

    expect(summary?.startsWith("…")).toBe(true)
    expect(summary).toContain("问题 0")
    expect(summary?.length).toBeLessThanOrEqual(20)
  })

  it("truncates from the tail when folding many turns", () => {
    let summary: string | undefined
    for (let index = 0; index < 50; index += 1) {
      summary = mergeSummary(summary, [{ role: "user", content: `第 ${index} 条` }], 80)
    }

    expect(summary).toContain("第 49 条")
    expect((summary ?? "").length).toBeLessThanOrEqual(80)
  })

  it("folds oldest turns until the prompt fits the hard cap", () => {
    const input = session(turns(20))
    // 摘要本身也有预算；折叠的兜底能力受 system + 摘要上限约束。
    const bounded = foldTurnsForBudget(
      input,
      { maxPromptChars: 200, maxSummaryChars: 60 },
      50,
      20,
      NOW,
    )

    const chars =
      bounded.messages.reduce((total, message) => total + message.content.length, 0) +
      50 +
      20 +
      (bounded.summary?.length ?? 0)
    expect(chars).toBeLessThanOrEqual(200)
    // 最近一轮必须保留。
    expect(bounded.messages.at(-1)?.content).toBe("回答 19")
  })

  it("returns the same record when already inside the budget", () => {
    const input = session(turns(2))
    expect(foldTurnsForBudget(input, { maxPromptChars: 10_000 }, 100, 10, NOW)).toBe(input)
  })

  it("truncateTail keeps the last characters", () => {
    expect(truncateTail("abcdef", 3)).toBe("…ef")
    expect(truncateTail("abc", 3)).toBe("abc")
  })

  it("keeps 100-turn window and summary invariants stable", () => {
    let current = session([])
    for (let index = 0; index < 100; index += 1) {
      current = {
        ...current,
        messages: [
          ...current.messages,
          { role: "user" as const, content: `第 ${index} 轮问题，带一些上下文描述` },
          { role: "assistant" as const, content: `第 ${index} 轮回答，继续推进当前话题` },
        ],
      }
      current = compactSession(
        current,
        { windowTurns: 12, maxSummaryChars: 2_000, maxPromptChars: 24_000 },
        NOW,
      )
      const userTurns = current.messages.filter((message) => message.role === "user").length
      expect(userTurns).toBeLessThanOrEqual(12)
      expect(current.messages.at(-2)?.content).toContain(`第 ${index} 轮问题`)
      expect(current.messages.at(-1)?.content).toContain(`第 ${index} 轮回答`)
      expect((current.summary ?? "").length).toBeLessThanOrEqual(2_000)
    }
    const bounded = foldTurnsForBudget(
      current,
      { maxPromptChars: 2_000, maxSummaryChars: 200 },
      120,
      80,
      NOW,
    )
    expect(bounded.messages.at(-1)?.content).toContain("第 99 轮回答")
    expect(
      bounded.messages.reduce((total, message) => total + message.content.length, 0) +
        120 +
        80 +
        (bounded.summary?.length ?? 0),
    ).toBeLessThanOrEqual(2_000)
  })
})
