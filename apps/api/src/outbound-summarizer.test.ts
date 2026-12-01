import { describe, expect, it } from "vitest"
import { Effect } from "effect"
import type { LLMAdapter } from "@butler/adapters"
import {
  OUTBOUND_SUMMARY_ENV,
  createLlmOutboundSummarizer,
  isLlmOutboundSummaryEnabled,
} from "./outbound-summarizer.js"

function adapterReturning(content: string): LLMAdapter {
  return {
    complete: () =>
      Effect.succeed({ content, toolCalls: [], stopReason: "end_turn" as const }),
  }
}

const input = { kind: "result" as const, text: "很长的通知正文", maxChars: 600 }

describe("outbound-summarizer（P3）", () => {
  it("默认关闭：未设置开关时不创建摘要器", () => {
    expect(isLlmOutboundSummaryEnabled({})).toBe(false)
    expect(createLlmOutboundSummarizer({ env: {} })).toBeUndefined()
  })

  it("开关打开且有模型时返回摘要", async () => {
    const summarizer = createLlmOutboundSummarizer({
      env: { [OUTBOUND_SUMMARY_ENV]: "1" },
      adapter: adapterReturning("  测试 18 通过 / 0 失败  "),
    })
    expect(summarizer?.id).toBe("llm")
    expect(await summarizer?.summarize(input)).toBe("测试 18 通过 / 0 失败")
  })

  it("模型返回空文本时放弃（null），由管线回退", async () => {
    const summarizer = createLlmOutboundSummarizer({
      env: { [OUTBOUND_SUMMARY_ENV]: "1" },
      adapter: adapterReturning("   "),
    })
    expect(await summarizer?.summarize(input)).toBeNull()
  })

  it("模型调用抛错时吞错并返回 null", async () => {
    const summarizer = createLlmOutboundSummarizer({
      env: { [OUTBOUND_SUMMARY_ENV]: "1" },
      adapter: { complete: () => Effect.fail(new Error("upstream down")) },
    })
    expect(await summarizer?.summarize(input)).toBeNull()
  })
})
