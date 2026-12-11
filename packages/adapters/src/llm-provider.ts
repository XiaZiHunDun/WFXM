import type { Effect } from "effect"

/**
 * 多模态内容块。`content` 仍是纯文本摘要（历史、日志、token 估算都用它）；
 * `contentParts` 只在需要把当前轮图片直通给模型时出现，不落库。
 */
export type LLMContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string }

/**
 * Minimal LLM message shape shared by all adapters.
 *
 * R8.x.4: extended with optional tool-call fields so the butler loop can
 * echo back assistant messages that contain native tool calls and feed
 * tool results back into the conversation. Providers serialize these
 * fields into the format each API expects:
 *   - Anthropic: assistant.toolCalls → content: [{type:"tool_use", ...}];
 *     role:"tool" → user message with content: [{type:"tool_result", ...}]
 *   - OpenAI-compatible: assistant.toolCalls → top-level tool_calls field;
 *     role:"tool" → top-level tool_call_id field
 */
export interface LLMMessage {
  readonly role: "user" | "assistant" | "system" | "tool"
  readonly content: string
  /**
   * 可选的多模态内容块；存在且非空时适配器优先按块序列化。
   * `content` 必须同时保留同样含义的纯文本，供缺少多模态能力的调用方降级。
   */
  readonly contentParts?: readonly LLMContentPart[]
  /**
   * For assistant messages: the tool calls the model wanted to make
   * (echoed back so the model sees its own tool_use in the next turn).
   * Adapter-specific: Anthropic serializes into tool_use blocks;
   * OpenAI-compatible serializes into tool_calls field.
   */
  readonly toolCalls?: readonly LLMToolCall[]
  /**
   * For tool result messages (role="tool"): links the result back to the
   * tool call that produced it. Required by OpenAI; ignored by Anthropic
   * (which uses the assistant.toolCalls position to associate results).
   */
  readonly toolCallId?: string
  /**
   * For tool result messages: the name of the tool that produced the
   * result. Anthropic tool_result blocks require the tool name.
   * OpenAI ignores it.
   */
  readonly toolName?: string
}

/**
 * 取消息的纯文本表示。历史摘要、日志和 token 估算统一走这里，
 * 避免多模态消息把 base64 当成文本统计。
 */
export function messageText(message: {
  readonly content: string
  readonly contentParts?: readonly LLMContentPart[]
}): string {
  return message.content
}

/** 当前轮需要直通给模型的图片块数量（用于粗略 token 估算）。 */
export function countImageParts(parts: readonly LLMContentPart[] | undefined): number {
  return parts === undefined ? 0 : parts.filter((part) => part.type === "image").length
}

/**
 * Provider-agnostic tool descriptor passed to the adapter. Each
 * adapter serializes this into the format its API expects:
 *   - Anthropic: top-level `tools: [{ name, description, input_schema }]`
 *   - OpenAI-compatible: top-level `tools: [{ type: "function", function: {...} }]`
 *
 * The shape is intentionally narrow — the butler loop needs name +
 * description + parameter JSON schema, nothing more.
 */
export interface LLMTool {
  readonly name: string
  readonly description: string
  readonly parameters: {
    readonly type: "object"
    readonly properties?: Record<string, unknown>
    readonly required?: readonly string[]
  }
}

/**
 * Provider-agnostic tool call: the model wants to invoke `name` with
 * `args` (parsed from provider-specific response). `id` lets the butler
 * loop pair each result with its originating call so the model sees a
 * clean back-reference on the next turn.
 */
export interface LLMToolCall {
  readonly id: string
  readonly name: string
  readonly args: Record<string, unknown>
}

/**
 * Provider-agnostic stop reason. Normalized across Anthropic and
 * OpenAI-compatible so the butler loop can dispatch on a single union:
 *   - "end_turn" / "tool_use" — Anthropic native values
 *   - "stop" / "max_tokens"   — generic fallbacks (OpenAI "stop", "length",
 *                                "content_filter", or anything else)
 */
export type LLMStopReason = "end_turn" | "tool_use" | "max_tokens" | "stop"

/**
 * Provider-agnostic token usage. Captured from the upstream API when
 * the adapter exposes it (Anthropic `usage.input_tokens` /
 * `usage.output_tokens`; OpenAI-compatible `usage.prompt_tokens` /
 * `usage.completion_tokens` / `usage.total_tokens`). Optional because
 * some providers / fixtures may omit it.
 *
 * D23: surfaces into `TraceEvent.token` first-class so §14 observability
 * can record input/output token counts per LLM call. `costUsd` is left
 * for future pricing-env-var batches and stays undefined here.
 */
export interface LLMUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  /** P14-E：Anthropic prompt cache 命中读取的 token 数（其他 provider 可省略）。 */
  readonly cacheReadTokens?: number
  /** P14-E：本轮写入 prompt cache 的 token 数。 */
  readonly cacheCreationTokens?: number
}

/**
 * Rich assistant response shape returned by `LLMAdapter.complete`.
 *
 * R8.x.4: replaces the previous plain `LLMMessage` return so adapters
 * surface native tool_calls to the butler loop without parsing JSON out
 * of the model's text. `content` carries any text the model emitted
 * alongside tool calls (often empty when the model called a tool);
 * `toolCalls` is non-empty only when the model wanted to invoke one or
 * more tools.
 *
 * D23: adds `usage?` so adapters that receive usage from the upstream
 * API can surface it through the boundary into trace events. Existing
 * callers that do not propagate `usage` keep working because the field
 * is optional.
 */
export interface LLMAssistantResponse {
  readonly content: string
  readonly toolCalls: readonly LLMToolCall[]
  readonly stopReason: LLMStopReason
  readonly usage?: LLMUsage
}

/**
 * Minimal LLM adapter interface. `complete` accepts an optional
 * `tools` array; the butler loop (R8.x.3) passes the wechat tool set
 * so the model can decide whether to call a tool or reply directly.
 *
 * R8.x.4: the return is now `LLMAssistantResponse` (content + tool
 * calls + stop reason) so the butler loop can handle native tool_calls
 * without parsing JSON. `stream` is left out of scope until the async
 * butler loop lands.
 */
export interface LLMAdapter {
  readonly complete: (
    messages: readonly LLMMessage[],
    opts?: { readonly tools?: readonly LLMTool[] },
  ) => Effect.Effect<LLMAssistantResponse, Error>
}
