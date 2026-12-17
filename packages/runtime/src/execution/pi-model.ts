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
import { parseModelRuntime } from "@butler/ports/core/model-runtime.js"
import { presetBaseUrl, presetChatPath, stripV1, withV1 } from "@butler/ports/core/model-presets.js"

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

/**
 * 解析任务层模型：优先用 config.yaml 投影（任意兼容网关），
 * 否则回落到旧的 DeepSeek / MiniMax env 行为。
 */
export function resolvePiModelFromEnv(env: NodeJS.ProcessEnv = process.env): PiModelConfig {
  const resolved = resolveModelForRole(env, "exec")
  if (!resolved) {
    throw new Error("未配置可用模型；请运行 wfxm init 或在 config.yaml 的 model.exec 指定")
  }

  const runtime = parseModelRuntime(env)
  const spec = runtime?.providers[resolved.provider]
  let baseUrl: string
  let apiKey: string
  if (spec !== undefined) {
    apiKey = spec.apiKey
    baseUrl = spec.baseUrl ?? presetBaseUrl(resolved.provider) ?? ""
  } else if (resolved.provider === "deepseek") {
    apiKey = envTrim(env, "DEEPSEEK_API_KEY")
    baseUrl = envTrim(env, "DEEPSEEK_BASE_URL") || "https://api.deepseek.com"
  } else if (resolved.provider === "minimax") {
    const connection = resolveMiniMaxConnection(env)
    apiKey = connection.apiKey
    baseUrl = connection.baseUrl
  } else {
    const presetBase = presetBaseUrl(resolved.provider)
    const presetKey = env[`${resolved.provider.replace(/-/g, "_").toUpperCase()}_API_KEY`] ?? ""
    if (presetBase === undefined || presetKey.trim() === "") {
      throw new Error(
        `任务层需要 OpenAI 兼容 provider；${resolved.provider} 缺少 baseUrl 或 apiKey，请在 config.yaml 的 providers 中补齐`,
      )
    }
    apiKey = presetKey.trim()
    baseUrl = presetBase
  }
  // pi-ai 的 OpenAI SDK 直接以 model.baseUrl 为 baseURL、自行拼 /chat/completions；
  // 这里把配置里的厂商根地址还原成 SDK 期望的前缀（默认补 /v1，自定义 chatPath 按预设）。
  const chatPath = presetChatPath(resolved.provider) ?? "/v1/chat/completions"
  const chatPrefix = chatPath.replace(/\/chat\/completions$/, "")
  baseUrl = chatPrefix === "/v1" ? withV1(baseUrl) : `${stripV1(baseUrl)}${chatPrefix}`
  if (!baseUrl) throw new Error(`${resolved.provider} base URL is required for the pi task layer`)
  if (!apiKey) throw new Error(`${resolved.provider} API key is required for the pi task layer`)

  const input = spec?.models.find(
    (item) => item.id.toLowerCase() === resolved.model.toLowerCase(),
  )?.input
  const model: Model<"openai-completions"> = {
    id: resolved.model,
    name: resolved.provider,
    api: "openai-completions",
    provider: resolved.provider,
    baseUrl,
    input: input === undefined ? ["text"] : [...input],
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
