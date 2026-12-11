import { Effect, Stream } from "effect"
import type {
  LLMAssistantResponse,
  LLMContentPart,
  LLMMessage,
  LLMTool,
  LLMToolCall,
  LLMStopReason,
} from "../llm-provider.js"
import { countImageParts, messageText } from "../llm-provider.js"
import { postJsonWithRetry } from "./http-retry.js"

interface AnthropicConfig {
  readonly apiKey: string
  readonly model?: string
  readonly baseUrl?: string
  readonly fetch?: typeof fetch
  /** 单次请求超时；默认见 http-retry。 */
  readonly timeoutMs?: number
  /** 5xx / 超时重试次数；默认见 http-retry。 */
  readonly maxRetries?: number
  /** 重试退避基数；测试可注入 0。 */
  readonly retryDelayMs?: number
  /** 期望的输出上限；会被上下文窗口钳制。默认 4096。 */
  readonly maxTokens?: number
  /** 模型上下文窗口；默认 200k。 */
  readonly contextWindowTokens?: number
}

const DEFAULT_MAX_OUTPUT_TOKENS = 4096
const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000
const OUTPUT_RESERVE_TOKENS = 1024
const MIN_OUTPUT_TOKENS = 512

/** 粗略 token 估算：文本按 chars/4，图片按固定 1600 tokens/张。 */
export function estimateInputTokens(
  messages: readonly {
    readonly content: string
    readonly contentParts?: readonly LLMContentPart[]
  }[],
  tools?: readonly unknown[],
): number {
  let textChars = 0
  let imageTokens = 0
  for (const message of messages) {
    textChars += messageText(message).length
    imageTokens += countImageParts(message.contentParts) * 1600
  }
  const toolChars = tools === undefined ? 0 : JSON.stringify(tools).length
  return Math.ceil((textChars + toolChars) / 4) + imageTokens
}

/** `maxTokens = min(请求值, 上下文窗口 - 估算输入 - reserve)`，并保留下限。 */
export function clampMaxTokens(
  requested: number,
  contextWindowTokens: number,
  estimatedInputTokens: number,
): number {
  const available = contextWindowTokens - estimatedInputTokens - OUTPUT_RESERVE_TOKENS
  return Math.max(MIN_OUTPUT_TOKENS, Math.min(requested, available))
}

/**
 * Anthropic message in API request form. Anthropic's content field is a
 * list of typed blocks; we serialize provider-agnostic `LLMMessage`s
 * into this shape in `toAnthropicMessages`.
 */
interface AnthropicRequestMessage {
  readonly role: "user" | "assistant" | "system"
  readonly content: string | readonly AnthropicContentBlock[]
}

type AnthropicContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image"
      readonly source: {
        readonly type: "base64"
        readonly media_type: string
        readonly data: string
      }
    }
  | {
      readonly type: "tool_use"
      readonly id: string
      readonly name: string
      readonly input: Record<string, unknown>
    }
  | { readonly type: "tool_result"; readonly tool_use_id: string; readonly content: string }
  | { readonly type: string; readonly [key: string]: unknown }

/**
 * Anthropic response shape. Content is a list of typed blocks; the
 * adapter parses text blocks into `content` and tool_use blocks into
 * `toolCalls`. Unknown block types are silently dropped (forward
 * compatibility for new Anthropic features). `usage` carries token
 * counts surfaced to the butler loop and forwarded to trace events
 * (D23); the field is optional because some upstream paths (mocked
 * fixtures, certain failure modes) may omit it.
 */
interface AnthropicResponse {
  readonly content: readonly AnthropicContentBlock[]
  readonly stop_reason: string
  readonly usage?: {
    readonly input_tokens: number
    readonly output_tokens: number
    /** prompt cache 命中读取的 token 数（Anthropic 扩展）。 */
    readonly cache_read_input_tokens?: number
    /** 本轮写入缓存的 token 数（Anthropic 扩展）。 */
    readonly cache_creation_input_tokens?: number
  }
}

/**
 * Anthropic tool definition as serialized into the Messages API request
 * body. Anthropic keeps tools as a top-level field (separate from
 * messages), so each tool needs a `name`, `description`, and an
 * `input_schema` describing its argument shape.
 */
export interface AnthropicTool {
  readonly name: string
  readonly description: string
  readonly input_schema: {
    readonly type: "object"
    readonly properties?: Record<string, unknown>
    readonly required?: readonly string[]
  }
  /** 稳定工具前缀的缓存断点；只标在最后一个工具上。 */
  readonly cache_control?: { readonly type: "ephemeral" }
}

/**
 * Adapter accepts the provider-agnostic `LLMTool` shape (`parameters`)
 * and translates it to the Anthropic-specific shape (`input_schema`).
 * Keeps callers free of provider knowledge.
 */
export interface AnthropicCallOptions {
  readonly tools?: readonly LLMTool[]
}

function toAnthropicTools(tools: readonly LLMTool[]): readonly AnthropicTool[] {
  return tools.map((t, index) => {
    const input_schema: {
      readonly type: "object"
      readonly properties?: Record<string, unknown>
      readonly required?: readonly string[]
    } = { type: "object", properties: t.parameters.properties ?? {} }
    // 只给最后一个工具加 cache_control：缓存断点覆盖“system + 全部工具”前缀。
    const cache =
      index === tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}
    if (t.parameters.required) {
      return {
        name: t.name,
        description: t.description,
        input_schema: { ...input_schema, required: t.parameters.required },
        ...cache,
      }
    }
    return {
      name: t.name,
      description: t.description,
      input_schema,
      ...cache,
    }
  })
}

/**
 * Convert provider-agnostic `LLMMessage`s into Anthropic's request shape.
 * The mapping handles three special cases:
 *   - role:"tool"           → user message with a tool_result block
 *   - assistant.toolCalls   → assistant message with tool_use blocks
 *                              (and an optional text block if content is non-empty)
 *   - everything else        → plain { role, content: string }
 *
 * user 消息带 `contentParts` 时序列化为 text + image 块（base64 source）。
 */
function toAnthropicMessages(messages: readonly LLMMessage[]): readonly AnthropicRequestMessage[] {
  const out: AnthropicRequestMessage[] = []
  for (const m of messages) {
    if (m.role === "tool") {
      out.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId ?? "",
            content: messageText(m),
          },
        ],
      })
      continue
    }
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: AnthropicContentBlock[] = []
      if (messageText(m).length > 0) {
        blocks.push({ type: "text", text: messageText(m) })
      }
      for (const tc of m.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: tc.args,
        })
      }
      out.push({ role: "assistant", content: blocks })
      continue
    }
    if (m.contentParts !== undefined && m.contentParts.length > 0) {
      const blocks: AnthropicContentBlock[] = []
      for (const part of m.contentParts) {
        if (part.type === "text") {
          blocks.push({ type: "text", text: part.text })
        } else {
          blocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: part.mimeType,
              data: part.data,
            },
          })
        }
      }
      out.push({ role: m.role, content: blocks })
      continue
    }
    out.push({ role: m.role, content: m.content })
  }
  return out
}

/**
 * Parse Anthropic response content blocks into a provider-agnostic
 * `LLMAssistantResponse`. Text blocks join into `content`; tool_use
 * blocks become `toolCalls`. Other block types are ignored (forward
 * compatibility for new Anthropic content types). When `data.usage`
 * is present, surface it as `usage` (D23) so the caller can forward
 * it to trace events.
 */
function parseAnthropicResponse(data: AnthropicResponse): LLMAssistantResponse {
  const textParts: string[] = []
  const toolCalls: LLMToolCall[] = []
  for (const block of data.content) {
    if (block.type === "text") {
      const textBlock = block as { readonly type: "text"; readonly text: string }
      textParts.push(textBlock.text)
    } else if (block.type === "tool_use") {
      const toolBlock = block as {
        readonly type: "tool_use"
        readonly id: string
        readonly name: string
        readonly input: Record<string, unknown>
      }
      toolCalls.push({
        id: toolBlock.id,
        name: toolBlock.name,
        args: toolBlock.input,
      })
    }
    // Unknown block types are ignored on purpose.
  }
  const usage = data.usage
    ? {
        inputTokens: data.usage.input_tokens,
        outputTokens: data.usage.output_tokens,
        totalTokens: data.usage.input_tokens + data.usage.output_tokens,
        ...(data.usage.cache_read_input_tokens === undefined
          ? {}
          : { cacheReadTokens: data.usage.cache_read_input_tokens }),
        ...(data.usage.cache_creation_input_tokens === undefined
          ? {}
          : { cacheCreationTokens: data.usage.cache_creation_input_tokens }),
      }
    : undefined
  return {
    content: textParts.join(""),
    toolCalls,
    stopReason: mapStopReason(data.stop_reason),
    ...(usage !== undefined ? { usage } : {}),
  }
}

function mapStopReason(reason: string): LLMStopReason {
  switch (reason) {
    case "end_turn":
      return "end_turn"
    case "tool_use":
      return "tool_use"
    case "max_tokens":
      return "max_tokens"
    default:
      return "stop"
  }
}

export function makeAnthropicAdapter(config: AnthropicConfig) {
  const model = config.model ?? "claude-sonnet-4-20250514"
  const baseUrl = config.baseUrl ?? "https://api.anthropic.com"
  const fetchImpl = config.fetch ?? fetch

  async function call(
    messages: readonly LLMMessage[],
    opts?: AnthropicCallOptions,
  ): Promise<LLMAssistantResponse> {
    // Anthropic 的 system 是顶层字段；抽出来才能挂 cache_control，
    // 也避免把 system 当成普通 user/assistant 消息发出去。
    const systemParts: string[] = []
    const dialog: LLMMessage[] = []
    for (const message of messages) {
      if (message.role === "system") systemParts.push(message.content)
      else dialog.push(message)
    }
    const tools = opts?.tools
    const estimatedInput = estimateInputTokens(messages, tools)
    const maxTokens = clampMaxTokens(
      config.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      config.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
      estimatedInput,
    )
    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      messages: toAnthropicMessages(dialog),
    }
    if (systemParts.length > 0) {
      body["system"] = [
        { type: "text", text: systemParts.join("\n\n"), cache_control: { type: "ephemeral" } },
      ]
    }
    if (tools && tools.length > 0) {
      body["tools"] = toAnthropicTools(tools)
    }
    const res = await postJsonWithRetry({
      provider: "anthropic",
      fetch: fetchImpl,
      url: `${baseUrl}/v1/messages`,
      init: {
        method: "POST",
        headers: {
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(config.maxRetries !== undefined ? { maxRetries: config.maxRetries } : {}),
      ...(config.retryDelayMs !== undefined ? { retryDelayMs: config.retryDelayMs } : {}),
    })
    const data = (await res.json()) as AnthropicResponse
    return parseAnthropicResponse(data)
  }

  return {
    complete: (messages: readonly LLMMessage[], opts?: AnthropicCallOptions) =>
      Effect.tryPromise({
        try: () => call(messages, opts),
        // 保留已结构化的 LLMRequestError，避免被包装成普通 Error 丢失 code/attempts。
        catch: (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      }),
    stream: (messages: readonly LLMMessage[], opts?: AnthropicCallOptions) =>
      Stream.fromEffect(
        Effect.tryPromise({
          try: () => call(messages, opts),
          catch: (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
        }),
      ),
  }
}
