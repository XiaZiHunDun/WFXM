import { Effect, Stream } from "effect"
import type {
  LLMAssistantResponse,
  LLMMessage,
  LLMTool,
  LLMToolCall,
  LLMStopReason,
} from "../llm-provider.js"
import { messageText } from "../llm-provider.js"
import { postJsonWithRetry } from "./http-retry.js"

interface OpenAICompatibleConfig {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model?: string
  readonly fetch?: typeof fetch
  /** Merged into chat/completions JSON body (e.g. DeepSeek thinking toggle). */
  readonly requestExtras?: Readonly<Record<string, unknown>>
  /** chat 路径后缀；默认 `/v1/chat/completions`（Gemini / 智谱不在 /v1 下）。 */
  readonly chatPath?: string
  /** 单次请求超时；默认见 http-retry。 */
  readonly timeoutMs?: number
  /** 5xx / 超时重试次数；默认见 http-retry。 */
  readonly maxRetries?: number
  /** 重试退避基数；测试可注入 0。 */
  readonly retryDelayMs?: number
}

/**
 * OpenAI message in API request form. We extend the basic text shape
 * with `tool_calls` (for assistant messages that want to invoke tools)
 * and `tool_call_id` (for tool result messages — OpenAI's `role:"tool"`).
 */
interface OpenAIRequestMessage {
  readonly role: "user" | "assistant" | "system" | "tool"
  readonly content: string | null | readonly OpenAIContentPart[]
  readonly tool_calls?: readonly OpenAIToolCallRequest[]
  readonly tool_call_id?: string
}

type OpenAIContentPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image_url"
      readonly image_url: { readonly url: string }
    }

interface OpenAIToolCallRequest {
  readonly id: string
  readonly type: "function"
  readonly function: { readonly name: string; readonly arguments: string }
}

/**
 * OpenAI tool-call returned by the model. The `arguments` field is a
 * JSON string that the adapter parses into `args` on the provider-
 * agnostic `LLMToolCall`.
 */
interface OpenAIToolCallResponse {
  readonly id: string
  readonly type: "function"
  readonly function: { readonly name: string; readonly arguments: string }
}

interface OpenAIResponse {
  readonly choices: readonly {
    readonly message: {
      readonly role: string
      readonly content: string | null
      readonly tool_calls?: readonly OpenAIToolCallResponse[]
    }
    readonly finish_reason: string
  }[]
  readonly usage?: {
    readonly prompt_tokens: number
    readonly completion_tokens: number
    readonly total_tokens: number
  }
}

/**
 * OpenAI-compatible tool definition as serialized into the chat
 * completions request body. The outer `type: "function"` envelope is
 * required by the OpenAI function-calling schema; parameters is a JSON
 * schema describing the tool's argument shape.
 */
export interface OpenAITool {
  readonly type: "function"
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: {
      readonly type: "object"
      readonly properties?: Record<string, unknown>
      readonly required?: readonly string[]
    }
  }
}

/**
 * Adapter accepts the provider-agnostic `LLMTool` shape (`parameters`)
 * and wraps it in the OpenAI `type: "function"` envelope. Keeps
 * callers free of provider knowledge.
 */
export interface OpenAICallOptions {
  readonly tools?: readonly LLMTool[]
}

function toOpenAITools(tools: readonly LLMTool[]): readonly OpenAITool[] {
  return tools.map((t) => {
    const params: {
      readonly type: "object"
      readonly properties?: Record<string, unknown>
      readonly required?: readonly string[]
    } = { type: "object", properties: t.parameters.properties ?? {} }
    if (t.parameters.required) {
      return {
        type: "function" as const,
        function: {
          name: t.name,
          description: t.description,
          parameters: { ...params, required: t.parameters.required },
        },
      }
    }
    return {
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: params,
      },
    }
  })
}

/**
 * 把多模态文本 + 图片块序列化成 OpenAI content 数组；图片用 data URL。
 * 没有图片块时返回纯文本，保持旧请求体不变。
 */
function toOpenAIContent(message: LLMMessage): string | readonly OpenAIContentPart[] {
  const parts = message.contentParts
  if (parts === undefined || parts.length === 0) return message.content
  const out: OpenAIContentPart[] = []
  for (const part of parts) {
    if (part.type === "text") {
      out.push({ type: "text", text: part.text })
    } else {
      out.push({
        type: "image_url",
        image_url: { url: `data:${part.mimeType};base64,${part.data}` },
      })
    }
  }
  return out
}

/**
 * Convert provider-agnostic `LLMMessage`s into OpenAI's request shape.
 *   - assistant messages with toolCalls  → tool_calls field (stringified args)
 *   - role:"tool" messages                → tool_call_id field, content as the result
 *   - everything else                     → plain { role, content }
 *
 * user 消息带 `contentParts` 时序列化为 text + image_url 数组。
 */
function toOpenAIMessages(messages: readonly LLMMessage[]): readonly OpenAIRequestMessage[] {
  return messages.map((m) => {
    if (m.role === "tool") {
      return {
        role: "tool",
        content: messageText(m),
        tool_call_id: m.toolCallId ?? "",
      }
    }
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: messageText(m).length > 0 ? messageText(m) : null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          },
        })),
      }
    }
    return { role: m.role, content: toOpenAIContent(m) }
  })
}

/**
 * Parse OpenAI response into a provider-agnostic `LLMAssistantResponse`.
 * `arguments` on each tool_call is a JSON string — we parse it lazily
 * inside `tryParseArgs` so a malformed payload does not blow up the
 * whole response (we drop the call and log via the result instead).
 * When `data.usage` is present, surface it as `usage` (D23) so the
 * caller can forward it to trace events.
 */
function parseOpenAIResponse(data: OpenAIResponse): LLMAssistantResponse {
  const choice = data.choices[0]
  if (!choice) {
    return {
      content: "",
      toolCalls: [],
      stopReason: "stop",
      ...(data.usage !== undefined ? { usage: mapOpenAIUsage(data.usage) } : {}),
    }
  }
  const message = choice.message
  const content = message.content ?? ""
  const toolCalls: LLMToolCall[] = []
  const rawCalls = message.tool_calls ?? []
  for (const tc of rawCalls) {
    const args = tryParseArgs(tc.function.arguments)
    toolCalls.push({ id: tc.id, name: tc.function.name, args })
  }
  return {
    content,
    toolCalls,
    stopReason: mapStopReason(choice.finish_reason),
    ...(data.usage !== undefined ? { usage: mapOpenAIUsage(data.usage) } : {}),
  }
}

/**
 * Normalize OpenAI `usage` (`prompt_tokens` / `completion_tokens` /
 * `total_tokens`) into the provider-agnostic `LLMUsage` shape. We
 * still pass through `total_tokens` from the provider when present
 * because some providers compute cache-aware totals that differ from
 * `prompt + completion`; otherwise we fall back to the sum.
 */
function mapOpenAIUsage(raw: {
  readonly prompt_tokens: number
  readonly completion_tokens: number
  readonly total_tokens: number
}): {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
} {
  return {
    inputTokens: raw.prompt_tokens,
    outputTokens: raw.completion_tokens,
    totalTokens: raw.total_tokens,
  }
}

/**
 * Parse the `arguments` JSON string on an OpenAI tool_call. If the
 * payload is malformed we return an empty object — the butler loop
 * will run the tool with no args and the tool's own validation can
 * surface the error if the missing arg matters.
 */
function tryParseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
}

function mapStopReason(reason: string): LLMStopReason {
  switch (reason) {
    case "stop":
      return "end_turn"
    case "tool_calls":
      return "tool_use"
    case "length":
      return "max_tokens"
    case "content_filter":
    default:
      return "stop"
  }
}

export function makeOpenAICompatibleAdapter(config: OpenAICompatibleConfig) {
  const model = config.model ?? "gpt-4o"
  const fetchImpl = config.fetch ?? fetch
  const requestExtras = config.requestExtras

  async function call(
    messages: readonly LLMMessage[],
    opts?: OpenAICallOptions,
  ): Promise<LLMAssistantResponse> {
    const body: Record<string, unknown> = {
      model,
      messages: toOpenAIMessages(messages),
      ...(requestExtras ?? {}),
    }
    const tools = opts?.tools
    if (tools && tools.length > 0) {
      body["tools"] = toOpenAITools(tools)
    }
    const res = await postJsonWithRetry({
      provider: "openai-compatible",
      fetch: fetchImpl,
      url: `${config.baseUrl}${config.chatPath ?? "/v1/chat/completions"}`,
      init: {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(config.maxRetries !== undefined ? { maxRetries: config.maxRetries } : {}),
      ...(config.retryDelayMs !== undefined ? { retryDelayMs: config.retryDelayMs } : {}),
    })
    const data = (await res.json()) as OpenAIResponse
    return parseOpenAIResponse(data)
  }

  return {
    complete: (messages: readonly LLMMessage[], opts?: OpenAICallOptions) =>
      Effect.tryPromise({
        try: () => call(messages, opts),
        // 保留已结构化的 LLMRequestError，避免被包装成普通 Error 丢失 code/attempts。
        catch: (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      }),
    stream: (messages: readonly LLMMessage[], opts?: OpenAICallOptions) =>
      Stream.fromEffect(
        Effect.tryPromise({
          try: () => call(messages, opts),
          catch: (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
        }),
      ),
  }
}
