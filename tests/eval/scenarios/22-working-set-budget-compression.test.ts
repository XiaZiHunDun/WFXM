/**
 * Scenario 22: context-window-compression — runtime regression check for
 * §20 #14. Verifies that a long butler transcript is folded into a rolling
 * summary instead of being sent whole, and that the turn still completes.
 *
 * Flow:
 *   1. Pre-seed 15 轮（30 条）历史消息到管家会话存储，超过默认
 *      `DEFAULT_WINDOW_TURNS=12` 的窗口。
 *   2. Owner 请管家总结；脚本模型先调用 `summarize_today`，再收口。
 *   3. 模型请求的消息数必须落在窗口内，且会话里留下摘要（旧轮次被折叠，
 *      不是静默丢弃）。
 */
import { describe, expect, it } from "vitest"
import { makeEvalHarness, closeEvalHarness, runEvalScenario, formatMetricLine } from "../harness.js"
import { makeScriptedAdapter, toolCallResponse, decisionResponse } from "../mock-llm-scripted.js"

const SEEDED_TURNS = 15
const SEEDED_MESSAGE_COUNT = SEEDED_TURNS * 2

describe("eval/22 context-window-compression (§20 #14 runtime check)", () => {
  it("30 pre-seeded messages → 窗口内发送 + 摘要保留 + 回合完成", { timeout: 30_000 }, async () => {
    const conversationId = "c-eval-22-budget"
    const fromUserId = "owner-budget"
    const projectId = "p-budget"
    const harness = await makeEvalHarness()
    const now = new Date("2026-12-16T09:00:00.000Z").toISOString()
    const seeded = Array.from({ length: SEEDED_MESSAGE_COUNT }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `message #${i} content with some text to pad the prompt budget`,
    }))
    await harness.store.save({
      conversationId,
      userId: fromUserId,
      projectId,
      messages: seeded,
      createdAt: now,
      updatedAt: now,
    })

    const adapter = makeScriptedAdapter({
      responses: [
        toolCallResponse([{ id: "tc-22-sum", name: "summarize_today", args: {} }]),
        decisionResponse({ _tag: "Respond", content: "已压缩总结" }),
      ],
    })
    const result = await runEvalScenario({
      name: "22-context-window-compression",
      content: "请总结一下",
      fromUserId,
      projectId,
      conversationId,
      adapter,
      harness,
    })
    const stored = await harness.store.load(conversationId)
    await closeEvalHarness(harness)

    // eslint-disable-next-line no-console -- eval scenarios log metrics to stdout for pnpm test runs
    console.log(formatMetricLine(result.metrics))

    expect(result.metrics.success).toBe(true)
    // Two turns: summarize_today tool → Respond decision.
    expect(result.metrics.iterations).toBeGreaterThanOrEqual(2)
    expect(result.metrics.llmCalls).toBeGreaterThanOrEqual(2)
    expect(result.metrics.finalDecision).toBe("Respond")
    expect(result.metrics.capabilityCalls).toContain("summarize_today")
    expect(result.metrics.capabilitiesByName["summarize_today"] ?? 0).toBe(1)

    // 提示词只带窗口内的消息：系统提示 + 保留的轮次 + 本轮用户消息。
    const maxMessages = Math.max(...adapter.getCalls().map((call) => call.messagesCount))
    expect(maxMessages).toBeLessThan(SEEDED_MESSAGE_COUNT)
    expect(maxMessages).toBeLessThanOrEqual(26)

    // 旧轮次折叠进摘要，而不是从会话里消失。
    expect(stored?.summary ?? "").not.toBe("")
    expect(stored?.messages.length ?? 0).toBeLessThan(SEEDED_MESSAGE_COUNT)
    expect(stored?.messages.length ?? 0).toBeGreaterThan(0)

    // No pain points: a long-history turn is in scope and the loop
    // must not surface it as an issue.
    expect(result.painPoints.some((p) => p.severity === "issue")).toBe(false)
  })
})
