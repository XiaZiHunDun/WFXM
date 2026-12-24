import { describe, expect, it } from "vitest"
import type { AgentMessage } from "@butler/pi-agent"
import { compactTaskMessages, DEFAULT_TASK_CONTEXT_MAX_CHARS } from "./task-context.js"

function system(text: string): AgentMessage {
  return { role: "system", content: text, timestamp: 1 } as AgentMessage
}

function user(text: string): AgentMessage {
  return { role: "user", content: text, timestamp: 1 } as AgentMessage
}

function assistant(text: string, toolCallId?: string): AgentMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text },
      ...(toolCallId === undefined
        ? []
        : [{ type: "toolCall", id: toolCallId, name: "bash", arguments: {} }]),
    ],
    timestamp: 1,
  } as unknown as AgentMessage
}

function toolCallAssistant(
  text: string,
  id: string,
  name: string,
  args: Record<string, unknown>,
): AgentMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "toolCall", id, name, arguments: args },
    ],
    timestamp: 1,
  } as unknown as AgentMessage
}

function toolResult(id: string, text: string, isError = false): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "bash",
    content: [{ type: "text", text }],
    isError,
    timestamp: 1,
  } as AgentMessage
}

function textOf(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
}

describe("compactTaskMessages", () => {
  it("keeps messages untouched when the budget is sufficient", () => {
    const messages = [system("system"), user("hello"), assistant("world")]
    const result = compactTaskMessages(messages, { maxChars: 10_000 })
    expect(result.compacted).toBe(false)
    expect(result.dropped).toBe(0)
    expect(result.messages).toEqual(messages)
  })

  it("folds old messages into a summary and keeps the recent tail", () => {
    const messages: AgentMessage[] = [system("task system")]
    for (let index = 0; index < 30; index += 1) {
      messages.push(user(`question ${index} ${"x".repeat(200)}`))
      messages.push(assistant(`answer ${index} ${"y".repeat(200)}`))
    }
    const result = compactTaskMessages(messages, { maxChars: 5_000 })
    expect(result.compacted).toBe(true)
    expect(result.dropped).toBeGreaterThan(0)
    expect(result.messages[0]?.role).toBe("system")
    const first = result.messages[0]
    if (!first) throw new Error("missing system prefix")
    expect(textOf(first)).toBe("task system")
    expect(result.messages.some((message) => textOf(message).includes("[历史摘要]"))).toBe(true)
    expect(result.messages.at(-1)).toEqual(messages.at(-1))
    expect(result.messages.length).toBeLessThan(messages.length)
  })

  it("does not split a tool result from its assistant call", () => {
    const messages: AgentMessage[] = [system("task system")]
    for (let index = 0; index < 8; index += 1) {
      messages.push(user(`step ${index} ${"z".repeat(300)}`))
      messages.push(assistant(`ok ${index}`))
    }
    messages.push(assistant("running", "call-1"))
    messages.push(toolResult("call-1", "command output"))
    messages.push(user("continue"))

    const result = compactTaskMessages(messages, { maxChars: 2_000 })
    expect(result.compacted).toBe(true)
    const toolIndex = result.messages.findIndex((message) => message.role === "toolResult")
    expect(toolIndex).toBeGreaterThan(0)
    expect(result.messages[toolIndex - 1]?.role).toBe("assistant")
  })

  it("uses the default budget when maxChars is omitted", () => {
    const messages = [system("system"), user("short")]
    const result = compactTaskMessages(messages)
    expect(result.compacted).toBe(false)
    expect(DEFAULT_TASK_CONTEXT_MAX_CHARS).toBe(96_000)
  })

  it("keeps a 48k–96k transcript uncompacted under the default budget", () => {
    // 30 条约 2k 字的消息：总量约 62k，旧默认 48k 会压缩，新默认不应。
    const messages: AgentMessage[] = [system("system")]
    for (let index = 0; index < 30; index += 1) {
      messages.push(user(`question ${index} ${"q".repeat(2_000)}`))
    }
    const result = compactTaskMessages(messages)
    expect(result.compacted).toBe(false)
    expect(result.dropped).toBe(0)
  })

  it("can disable compaction with a non-positive budget", () => {
    const messages: AgentMessage[] = [system("system")]
    for (let index = 0; index < 40; index += 1) {
      messages.push(user(`question ${index} ${"q".repeat(500)}`))
      messages.push(assistant(`answer ${index} ${"a".repeat(500)}`))
    }
    const result = compactTaskMessages(messages, { maxChars: 0 })
    expect(result.compacted).toBe(false)
    expect(result.messages).toEqual(messages)
  })

  it("keeps the original task goal and user follow-ups after many compactions", () => {
    const goal = `实现删除单条版本快照：1) repo 2) API 3) UI 4) tests 5) docs；保留标记 REQ-TAIL-END ${"需".repeat(250)}`
    const followUp = "补充要求：不要修改 README，保留标记 USER-FOLLOW-UP"
    const messages: AgentMessage[] = [system("task system"), user(goal), user(followUp)]
    for (let index = 0; index < 40; index += 1) {
      messages.push(assistant(`过程 ${index} ${"y".repeat(300)}`))
      messages.push(toolResult(`call-${index}`, `输出 ${index} ${"z".repeat(300)}`))
    }
    const result = compactTaskMessages(messages, { maxChars: 4_000 })
    expect(result.compacted).toBe(true)
    expect(result.dropped).toBeGreaterThan(24)
    const summary = result.messages
      .filter((message) => message.role === "system" && textOf(message).includes("[历史摘要]"))
      .map(textOf)
      .join("\n")
    expect(summary).toContain("任务目标")
    expect(summary).toContain("REQ-TAIL-END")
    expect(summary).toContain("USER-FOLLOW-UP")
  })

  it("carries forward progress from a previous summary message", () => {
    const previousSummary = system(
      "[历史摘要]\n已省略 2 条较早消息。\n- 任务目标：旧目标 OLD-GOAL\n- 已涉及文件：src/old.ts（已改）",
    )
    const messages: AgentMessage[] = [
      system("task system"),
      previousSummary,
      user("当前任务 CURRENT-GOAL"),
    ]
    for (let index = 0; index < 40; index += 1) {
      messages.push(assistant(`过程 ${index} ${"y".repeat(300)}`))
      messages.push(toolResult(`call-${index}`, `输出 ${index} ${"z".repeat(300)}`))
    }
    const result = compactTaskMessages(messages, { maxChars: 4_000 })
    expect(result.compacted).toBe(true)
    const summary = result.messages
      .filter((message) => message.role === "system" && textOf(message).includes("[历史摘要]"))
      .map(textOf)
      .join("\n")
    expect(summary).toContain("CURRENT-GOAL")
    expect(summary).toContain("先前摘要")
    expect(summary).toContain("OLD-GOAL")
  })

  it("remembers read and edited files in the history summary", () => {
    const messages: AgentMessage[] = [
      system("task system"),
      user("修改前先读"),
      toolCallAssistant("先读", "call-1", "read", { path: "src/a.ts" }),
      toolCallAssistant("再改", "call-2", "edit", {
        path: "src/a.ts",
        oldText: "x",
        newText: "y",
      }),
      toolCallAssistant("写新文件", "call-3", "write", { path: "src/b.ts", content: "ok" }),
    ]
    for (let index = 0; index < 30; index += 1) {
      messages.push(user(`filler ${index} ${"x".repeat(300)}`))
      messages.push(assistant(`reply ${index} ${"y".repeat(300)}`))
    }
    const result = compactTaskMessages(messages, { maxChars: 4_000 })
    expect(result.compacted).toBe(true)
    const summary = result.messages
      .filter((message) => message.role === "system")
      .map(textOf)
      .join("\n")
    expect(summary).toContain("已涉及文件")
    expect(summary).toContain("src/a.ts（已改）")
    expect(summary).toContain("src/b.ts（已改）")
  })

  it("collapses repeated approval-continue prompts and deduplicates user follow-ups", () => {
    const messages: AgentMessage[] = [
      system("task system"),
      user("实现多处编辑功能 GOAL-1"),
      user("审批已通过，请继续完成任务。"),
      assistant(`step 1 ${"x".repeat(400)}`),
      user("补充：不要改 README"),
      user("审批已通过，请继续完成任务。"),
      user("补充：不要改 README"),
      user("审批已通过，请继续完成任务。"),
    ]
    for (let index = 0; index < 20; index += 1) {
      messages.push(assistant(`过程 ${index} ${"y".repeat(300)}`))
      messages.push(toolResult(`call-${index}`, `输出 ${index} ${"z".repeat(300)}`))
    }
    const result = compactTaskMessages(messages, { maxChars: 4_000 })
    expect(result.compacted).toBe(true)
    const summary = result.messages
      .filter((message) => message.role === "system" && textOf(message).includes("[历史摘要]"))
      .map(textOf)
      .join("\n")
    expect(summary).toContain("GOAL-1")
    expect(summary).not.toContain("- 用户：审批已通过，请继续完成任务。")
    expect(summary).toContain("- 已通过审批继续 3 次")
    const followUpMatches = summary.match(/- 用户：补充：不要改 README/g) ?? []
    expect(followUpMatches).toHaveLength(1)
  })

  it("tolerates messages with undefined content without throwing", () => {
    const messages: AgentMessage[] = [
      system("task system"),
      { role: "system", content: undefined, timestamp: 1 } as unknown as AgentMessage,
      user("真实任务目标"),
    ]
    for (let index = 0; index < 20; index += 1) {
      messages.push(assistant(`过程 ${index} ${"y".repeat(300)}`))
      messages.push(toolResult(`call-${index}`, `输出 ${index} ${"z".repeat(300)}`))
    }
    const result = compactTaskMessages(messages, { maxChars: 4_000 })
    expect(result.compacted).toBe(true)
    expect(result.dropped).toBeGreaterThan(0)
  })
})
