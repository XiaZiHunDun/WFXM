/**
 * P4.1 model layer: pi-ai -> custom OpenAI-compatible endpoint (MiniMax).
 *
 * Uses non-streaming `completeSimple` wrapped in pi's assistant event stream.
 * `retryAssistantCall` owns 429/5xx retries so the task runner does not need a
 * second retry loop.
 */
import type { StreamFn } from "@butler/pi-agent"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { retryAssistantCall } from "@earendil-works/pi-ai/utils/retry"
import type { AssistantMessage, Model } from "@earendil-works/pi-ai"
import { completeSimple } from "@earendil-works/pi-ai/compat"
import { resolveMiniMaxConnection, resolveModelForRole } from "@butler/ports"

export interface PiModelConfig {
  readonly model: Model<"openai-completions">
  readonly apiKey: string
}

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function positiveInt(raw: string, fallback: number): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** Resolve the task-layer model from the same exec/plan routing as the butler. */
export function resolvePiModelFromEnv(env: NodeJS.ProcessEnv = process.env): PiModelConfig {
  const resolved = resolveModelForRole(env, "exec")
  if (!resolved) {
    throw new Error("At least one DeepSeek, MiniMax, Anthropic or DashScope model is required")
  }
  let baseUrl: string
  let apiKey: string
  if (resolved.provider === "deepseek") {
    apiKey = envTrim(env, "DEEPSEEK_API_KEY")
    baseUrl = envTrim(env, "DEEPSEEK_BASE_URL") || "https://api.deepseek.com"
  } else if (resolved.provider === "minimax") {
    const connection = resolveMiniMaxConnection(env)
    apiKey = connection.apiKey
    baseUrl = connection.baseUrl
  } else {
    throw new Error(
      `Pi task layer currently requires an OpenAI-compatible DeepSeek or MiniMax model; got ${resolved.provider}`,
    )
  }
  baseUrl = baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "")
  if (!baseUrl) throw new Error(`${resolved.provider} base URL is required for the pi task layer`)
  if (!apiKey) throw new Error(`${resolved.provider} API key is required for the pi task layer`)

  const model: Model<"openai-completions"> = {
    id: resolved.model,
    name: resolved.provider,
    api: "openai-completions",
    provider: resolved.provider,
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: positiveInt(envTrim(env, "BUTLER_V5_PI_MAX_TOKENS"), 8_192),
    reasoning: false,
  }
  return { model, apiKey }
}

export interface PiStreamFnOptions {
  readonly model: Model<"openai-completions">
  readonly apiKey: string
  readonly temperature?: number
  readonly maxRetries?: number
  readonly baseDelayMs?: number
}

/** Wrap `completeSimple` in a pi stream so the vendored Agent can consume it. */
export function createPiStreamFn(input: PiStreamFnOptions): StreamFn {
  const temperature = input.temperature ?? 0
  const maxRetries = input.maxRetries ?? 3
  const baseDelayMs = input.baseDelayMs ?? 1_000

  return (_model, context, options) => {
    const stream = createAssistantMessageEventStream()
    void (async () => {
      try {
        const message = await retryAssistantCall(
          () =>
            completeSimple(input.model, context, {
              apiKey: input.apiKey,
              temperature,
              maxTokens: input.model.maxTokens,
              signal: options?.signal,
            }),
          { enabled: maxRetries > 0, maxRetries, baseDelayMs },
          options?.signal,
        )
        emitAssistant(stream, message)
      } catch (error) {
        const message: AssistantMessage = {
          role: "assistant",
          content: [],
          api: input.model.api,
          provider: input.model.provider,
          model: input.model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        }
        stream.push({ type: "error", reason: "error", error: message })
      }
    })()
    return stream
  }
}

type AssistantStream = ReturnType<typeof createAssistantMessageEventStream>

function emitAssistant(stream: AssistantStream, message: AssistantMessage): void {
  stream.push({ type: "start", partial: message })

  let contentIndex = 0
  for (const block of message.content) {
    if (block.type !== "text") continue
    stream.push({ type: "text_start", contentIndex, partial: message })
    stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: message })
    stream.push({ type: "text_end", contentIndex, content: block.text, partial: message })
    contentIndex += 1
  }

  if (message.stopReason === "error") {
    stream.push({ type: "error", reason: "error", error: message })
    return
  }
  stream.push({
    type: "done",
    reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
    message,
  })
}
