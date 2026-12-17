import type { AgentMessage } from "@butler/pi-agent"
import type { PiTaskPendingStep } from "@butler/ports/core/pi-task-session.js"

export interface TranscriptToolCall {
  readonly rawName: string
  readonly ok: boolean
  readonly args: Readonly<Record<string, unknown>>
}

/** 判断某个 toolCall 是否是 assistant 消息里最后一个工具调用。 */
export function isLastToolCall(
  message: { readonly content: readonly unknown[] },
  toolCallId: string,
): boolean {
  const ids: string[] = []
  for (const block of message.content) {
    const candidate = block as { type?: unknown; id?: unknown }
    if (candidate.type === "toolCall" && typeof candidate.id === "string") ids.push(candidate.id)
  }
  return ids.length > 0 && ids[ids.length - 1] === toolCallId
}

export function usageOf(messages: readonly AgentMessage[]): {
  inputTokens: number
  outputTokens: number
  totalTokens: number
} {
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  for (const message of messages) {
    if (message.role !== "assistant") continue
    inputTokens += message.usage.input
    outputTokens += message.usage.output
    totalTokens += message.usage.totalTokens
  }
  return { inputTokens, outputTokens, totalTokens }
}

const TEST_COMMAND_PATTERN =
  /\b(?:vitest|jest|mocha|node\s+--test|pnpm\s+(?:run\s+)?test|npm\s+(?:run\s+)?test|yarn\s+test)\b/

export function textOfUser(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("")
}

export function changedFilesOf(toolCalls: readonly TranscriptToolCall[]): string[] {
  const files = new Set<string>()
  for (const call of toolCalls) {
    if (!call.ok || (call.rawName !== "write" && call.rawName !== "edit")) continue
    const path = call.args["path"]
    if (typeof path === "string" && path.trim()) files.add(path)
  }
  return [...files]
}

export function testResultOf(
  toolCalls: readonly TranscriptToolCall[],
): { readonly command: string; readonly passed: boolean } | undefined {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const call = toolCalls[index]
    if (!call || call.rawName !== "bash") continue
    const command = call.args["command"]
    if (typeof command !== "string" || !TEST_COMMAND_PATTERN.test(command)) continue
    return { command, passed: call.ok }
  }
  return undefined
}

export function replaceToolResult(
  messages: readonly AgentMessage[],
  pending: Pick<PiTaskPendingStep, "toolCallId" | "toolName">,
  text: string,
  isError: boolean,
): AgentMessage[] {
  let replaced = false
  const next = messages.map((message) => {
    if (message.role !== "toolResult" || message.toolCallId !== pending.toolCallId) return message
    replaced = true
    return {
      ...message,
      content: [{ type: "text" as const, text }],
      isError,
      timestamp: Date.now(),
    } satisfies AgentMessage
  })
  if (replaced) return next
  return [
    ...next,
    {
      role: "toolResult",
      toolCallId: pending.toolCallId,
      toolName: pending.toolName,
      content: [{ type: "text", text }],
      isError,
      timestamp: Date.now(),
    } satisfies AgentMessage,
  ]
}

/**
 * Aborting at the approval point means later calls from the same assistant
 * message never run and never get a tool result. Fill them in explicitly so the
 * next model turn sees "not executed" instead of a silently dropped call (and
 * so the transcript stays valid for OpenAI-compatible APIs).
 */
export function completeDanglingToolResults(
  messages: readonly AgentMessage[],
  text = "本步未执行。",
): AgentMessage[] {
  let assistantIndex = -1
  let calls: { id: string; name: string }[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== "assistant") continue
    const found: { id: string; name: string }[] = []
    for (const block of message.content) {
      if (block.type === "toolCall") found.push({ id: block.id, name: block.name })
    }
    if (found.length > 0) {
      assistantIndex = index
      calls = found
      break
    }
  }
  if (assistantIndex === -1) return [...messages]

  const answered = new Set(
    messages
      .slice(assistantIndex + 1)
      .filter((message) => message.role === "toolResult")
      .map((message) => message.toolCallId),
  )
  const missing = calls.filter((call) => !answered.has(call.id))
  if (missing.length === 0) return [...messages]

  const synthetic = missing.map(
    (call) =>
      ({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text }],
        isError: true,
        timestamp: Date.now(),
      }) satisfies AgentMessage,
  )

  // Results must follow the assistant message that produced the calls. Skip
  // the contiguous results that already belong to this batch and insert the
  // synthetic ones there, never after a later user/assistant message.
  let insertAt = assistantIndex + 1
  while (messages[insertAt]?.role === "toolResult") insertAt += 1
  return [...messages.slice(0, insertAt), ...synthetic, ...messages.slice(insertAt)]
}
