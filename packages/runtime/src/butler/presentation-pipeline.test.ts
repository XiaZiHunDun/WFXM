import { describe, expect, it } from "vitest"
import {
  DEMO_PROFILE,
  present,
  presentAsync,
  type OutboundSummarizer,
} from "./presentation-pipeline.js"
import { FALLBACK_REPLY, MAX_WECHAT_MESSAGE_CHARS } from "./presentation.js"

const LONG_RESULT = "任务已经完成，结论如下。\n" + "细节".repeat(400)

describe("present templates", () => {
  it("renders structured facts before the free-form body", () => {
    const message = present({
      kind: "result",
      title: "【任务完成】t1",
      body: "已修复登录超时",
      correlationId: "t1",
      facts: {
        changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
        tests: { passed: 12, failed: 0 },
        durationMs: 65_000,
        errorCode: "E_LOGIN",
        nextAction: "观察 10 分钟",
      },
    })

    const text = message.parts.join("\n")
    expect(text).toContain("【任务完成】t1")
    expect(text).toContain("已修复登录超时")
    expect(text).toContain("改了 4 个文件")
    expect(text).toContain("测试 12 通过 / 0 失败")
    expect(text).toContain("用时 1 分 5 秒")
    expect(text).toContain("错误码：E_LOGIN")
    expect(text).toContain("建议：观察 10 分钟")
  })

  it("renders progress as a single readable line", () => {
    const message = present({
      kind: "progress",
      title: "修复登录",
      body: "正在跑测试",
      correlationId: "t2",
    })
    expect(message.parts).toEqual(["【进行中】修复登录 · 正在跑测试"])
  })

  it("never compresses a confirm message away", () => {
    const body = `选项A：${"甲".repeat(500)}`
    const message = present({
      kind: "confirm",
      title: "需要确认",
      body,
      correlationId: "t3",
    })
    expect(message.parts.join("\n")).toContain("甲".repeat(500))
  })

  it("keeps the reminder heading on the first line", () => {
    const message = present({
      kind: "reminder",
      title: "【提醒】",
      body: "交周报",
      correlationId: "r1",
    })
    expect(message.parts).toEqual(["【提醒】交周报"])
  })
})

describe("present safety", () => {
  it("redacts secret-looking values", () => {
    const message = present({
      kind: "chat",
      body: "api_key=abcdefghijklmnop",
      correlationId: "c1",
    })
    expect(message.parts.join("")).not.toContain("abcdefghijklmnop")
    expect(message.parts.join("")).toContain("[已隐藏]")
  })

  it("falls back to a readable reply for blank content", () => {
    const message = present({ kind: "chat", body: "   ", correlationId: "c2" })
    expect(message.parts).toEqual([FALLBACK_REPLY])
    expect(message.degraded).toBe("fallback")
  })

  it("splits a long chat into channel-sized parts without losing content", () => {
    const body = "行".repeat(MAX_WECHAT_MESSAGE_CHARS + 700)
    const message = present({ kind: "chat", body, correlationId: "c3" })
    expect(message.parts.length).toBeGreaterThan(1)
    for (const part of message.parts) {
      expect(part.length).toBeLessThanOrEqual(MAX_WECHAT_MESSAGE_CHARS)
    }
    expect(message.parts.join("")).toBe(body)
  })

  it("keeps markdown for the demo profile", () => {
    const message = present(
      { kind: "chat", body: "**加粗** 和 `code`", correlationId: "c4" },
      { profile: DEMO_PROFILE },
    )
    expect(message.parts.join("")).toContain("**加粗**")
    expect(message.parts.join("")).toContain("`code`")
  })
})

describe("present metadata", () => {
  it("builds a stable delivery key with the revision", () => {
    const message = present({
      kind: "result",
      body: "完成",
      correlationId: "task-1",
      revision: 2,
    })
    expect(message.deliveryKey).toBe("task-1:result:2")
  })

  it("observes once and swallows observer failures", () => {
    let observed = 0
    const message = present(
      { kind: "chat", body: "收到", correlationId: "c5" },
      {
        observer: {
          observe() {
            observed += 1
            throw new Error("metrics down")
          },
        },
      },
    )
    expect(observed).toBe(1)
    expect(message.parts).toEqual(["收到"])
  })
})

describe("presentAsync", () => {
  it("uses the summarizer for an over-budget result", async () => {
    const summarizer: OutboundSummarizer = {
      id: "llm",
      async summarize() {
        return "任务已完成，测试通过。"
      },
    }
    const message = await presentAsync(
      { kind: "result", body: LONG_RESULT, correlationId: "t4" },
      { summarizer },
    )
    expect(message.parts.join("")).toContain("任务已完成，测试通过。")
  })

  it("falls back when the summarizer times out", async () => {
    const summarizer: OutboundSummarizer = {
      id: "llm",
      summarize() {
        return new Promise<string>(() => {})
      },
    }
    const message = await presentAsync(
      { kind: "result", body: LONG_RESULT, correlationId: "t5" },
      { summarizer, summaryTimeoutMs: 5 },
    )
    expect(message.parts.length).toBeGreaterThan(0)
    expect(message.parts.join("")).not.toContain("任务已完成，测试通过。")
  })

  it("falls back when the summarizer throws", async () => {
    const summarizer: OutboundSummarizer = {
      id: "llm",
      async summarize() {
        throw new Error("upstream down")
      },
    }
    const message = await presentAsync(
      { kind: "result", body: LONG_RESULT, correlationId: "t6" },
      { summarizer },
    )
    expect(message.parts.length).toBeGreaterThan(0)
  })

  it("does not summarize chat messages", async () => {
    let called = false
    const summarizer: OutboundSummarizer = {
      id: "llm",
      async summarize() {
        called = true
        return "摘要"
      },
    }
    const message = await presentAsync(
      { kind: "chat", body: LONG_RESULT, correlationId: "c6" },
      { summarizer },
    )
    expect(called).toBe(false)
    expect(message.parts.join("")).toContain("任务已经完成")
  })
})
