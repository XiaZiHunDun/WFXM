/**
 * MiniMax / DeepSeek 图片能力适配器。
 *
 * - 图片理解：OpenAI 兼容 chat/completions，图片以 data URL 传入。
 * - 图片生成：MiniMax legacy `/v1/image_generation` 或 H3 `/v1/images/generations`。
 *
 * 全部 HTTP 走 `postJsonWithRetry`，apps 层只消费端口，不感知协议细节。
 */
import type {
  ImageBytes,
  ImageGenerationPort,
  ImageUnderstandingPort,
} from "@butler/ports/core/media.js"
import { postJsonWithRetry } from "../llm/http-retry.js"
import { modelSupportsImageInput } from "../model-router.js"

export interface MediaAdapters {
  readonly vision?: ImageUnderstandingPort
  readonly image?: ImageGenerationPort
}

export interface MediaAdapterOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly maxRetries?: number
  readonly retryDelayMs?: number
}

type VisionProvider = "minimax" | "deepseek"
type ImageEndpoint = "legacy" | "h3"

interface MediaConfig {
  readonly minimaxKey: string
  readonly minimaxBaseUrl: string
  readonly visionProvider: VisionProvider
  readonly visionModel: string
  readonly visionBaseUrl: string
  readonly visionKey: string
  readonly imageModel: string
  readonly imageEndpoint: ImageEndpoint
}

interface ChatCompletionResponse {
  readonly choices?: readonly {
    readonly message?: { readonly content?: unknown }
  }[]
}

interface LegacyImageResponse {
  readonly data?: {
    readonly image_base64?: string | readonly string[]
    readonly image_urls?: string | readonly string[]
  }
  readonly base_resp?: { readonly status_code?: number; readonly status_msg?: string }
}

interface H3ImageResponse {
  readonly data?: readonly { readonly b64_json?: string; readonly url?: string }[]
  readonly error?: { readonly message?: string }
}

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/v1\/?$/, "").replace(/\/+$/, "")
}

function resolveVisionProvider(env: NodeJS.ProcessEnv, hasMiniMax: boolean): VisionProvider {
  const explicit = envTrim(env, "BUTLER_V5_VISION_PROVIDER").toLowerCase()
  if (explicit === "deepseek") return "deepseek"
  if (explicit === "minimax") return "minimax"
  // 主模型本身是视觉模型时优先复用同一家，避免再单独维护一套视觉配置。
  const planModel = envTrim(env, "BUTLER_V5_MODEL_PLAN")
  if (planModel !== "") {
    if (modelSupportsImageInput("minimax", planModel) && hasMiniMax) return "minimax"
    if (modelSupportsImageInput("deepseek", planModel) && envTrim(env, "DEEPSEEK_API_KEY") !== "") {
      return "deepseek"
    }
  }
  // 默认 MiniMax；没有 MiniMax key 时回落到 DeepSeek。
  return hasMiniMax || envTrim(env, "DEEPSEEK_API_KEY") === "" ? "minimax" : "deepseek"
}

function resolveVisionModel(env: NodeJS.ProcessEnv, provider: VisionProvider): string {
  const plan = envTrim(env, "BUTLER_V5_MODEL_PLAN")
  if (provider === "deepseek") {
    // 不能无条件复用 plan：deepseek-v4-pro 等纯文本模型不接受图片输入。
    return (
      envTrim(env, "DEEPSEEK_VISION_MODEL") ||
      (plan !== "" && modelSupportsImageInput("deepseek", plan) ? plan : "deepseek-flash")
    )
  }
  return (
    envTrim(env, "MINIMAX_VISION_MODEL") ||
    (plan !== "" && modelSupportsImageInput("minimax", plan) ? plan : "MiniMax-M3.1-Flash")
  )
}

function resolveConfig(env: NodeJS.ProcessEnv): MediaConfig {
  const cnKey = envTrim(env, "MINIMAX_CN_API_KEY")
  const intlKey = envTrim(env, "MINIMAX_API_KEY")
  const minimaxKey = cnKey || intlKey
  const defaultBase = cnKey && !intlKey ? "https://api.minimaxi.com" : "https://api.minimax.io"
  const minimaxBaseUrl = normalizeBaseUrl(
    envTrim(env, "MINIMAX_BASE_URL") ||
      envTrim(env, "BUTLER_WECHAT_MINIMAX_API_HOST") ||
      defaultBase,
  )
  const visionProvider = resolveVisionProvider(env, minimaxKey !== "")
  const deepseekBaseUrl = normalizeBaseUrl(
    envTrim(env, "DEEPSEEK_BASE_URL") || "https://api.deepseek.com",
  )
  const imageEndpoint =
    envTrim(env, "MINIMAX_IMAGE_ENDPOINT").toLowerCase() === "h3" ? "h3" : "legacy"
  return {
    minimaxKey,
    minimaxBaseUrl,
    visionProvider,
    visionModel: resolveVisionModel(env, visionProvider),
    visionBaseUrl: visionProvider === "deepseek" ? deepseekBaseUrl : minimaxBaseUrl,
    visionKey: visionProvider === "deepseek" ? envTrim(env, "DEEPSEEK_API_KEY") : minimaxKey,
    imageModel: envTrim(env, "MINIMAX_IMAGE_MODEL") || "image-01",
    imageEndpoint,
  }
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64")
}

function toDataUrl(image: ImageBytes): string {
  return `data:${image.mimeType};base64,${toBase64(image.bytes)}`
}

function decodeBase64(raw: string): Uint8Array {
  return Buffer.from(raw, "base64")
}

function joinTextContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (part !== null && typeof part === "object") {
      const record = part as Record<string, unknown>
      if (record["type"] === "text" && typeof record["text"] === "string") {
        parts.push(record["text"])
      }
    }
  }
  return parts.join("\n")
}

function asStringList(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return []
  return typeof value === "string" ? [value] : [...value]
}

async function downloadImage(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<ImageBytes> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`下载生成图片失败：HTTP ${res.status}`)
    const mimeType = (res.headers.get("content-type") ?? "image/jpeg").split(";")[0] ?? "image/jpeg"
    return { bytes: new Uint8Array(await res.arrayBuffer()), mimeType }
  } finally {
    clearTimeout(timer)
  }
}

function createVisionPort(
  config: MediaConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxRetries: number,
  retryDelayMs: number,
): ImageUnderstandingPort | undefined {
  if (config.visionKey === "") return undefined
  return {
    model: config.visionModel,
    async understand(input) {
      const content: unknown[] = [{ type: "text", text: input.prompt }]
      for (const image of input.images) {
        content.push({ type: "image_url", image_url: { url: toDataUrl(image) } })
      }
      const res = await postJsonWithRetry({
        provider: "minimax-media",
        fetch: fetchImpl,
        url: `${config.visionBaseUrl}/v1/chat/completions`,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.visionKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: config.visionModel,
            messages: [{ role: "user", content }],
            max_tokens: 1024,
          }),
        },
        timeoutMs,
        maxRetries,
        retryDelayMs,
      })
      const data = (await res.json()) as ChatCompletionResponse
      const text = joinTextContent(data.choices?.[0]?.message?.content)
      if (text.trim() === "") throw new Error("图片理解返回为空")
      return { text, model: config.visionModel }
    },
  }
}

function createImagePort(
  config: MediaConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxRetries: number,
  retryDelayMs: number,
): ImageGenerationPort | undefined {
  if (config.minimaxKey === "") return undefined
  return {
    model: config.imageModel,
    async generate(input) {
      if (input.reference !== undefined && config.imageEndpoint === "h3") {
        throw new Error("H3 图片接口暂不支持参考图")
      }
      if (config.imageEndpoint === "h3") {
        const body: Record<string, unknown> = {
          model: config.imageModel,
          prompt: input.prompt,
          n: input.count ?? 1,
          response_format: "b64_json",
        }
        if (input.aspectRatio !== undefined) {
          body["size"] = input.aspectRatio
        } else if (input.width !== undefined && input.height !== undefined) {
          body["size"] = `${input.width}x${input.height}`
        }
        const res = await postJsonWithRetry({
          provider: "minimax-media",
          fetch: fetchImpl,
          url: `${config.minimaxBaseUrl}/v1/images/generations`,
          init: {
            method: "POST",
            headers: {
              authorization: `Bearer ${config.minimaxKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          },
          timeoutMs,
          maxRetries,
          retryDelayMs,
        })
        const data = (await res.json()) as H3ImageResponse
        if (data.error?.message !== undefined) throw new Error(data.error.message)
        const items = data.data ?? []
        const images: ImageBytes[] = []
        for (const item of items) {
          if (item.b64_json !== undefined) {
            images.push({ bytes: decodeBase64(item.b64_json), mimeType: "image/png" })
          } else if (item.url !== undefined) {
            images.push(await downloadImage(fetchImpl, item.url, timeoutMs))
          }
        }
        if (images.length === 0) throw new Error("图片生成未返回图片")
        return { model: config.imageModel, images }
      }

      const body: Record<string, unknown> = {
        model: config.imageModel,
        prompt: input.prompt,
        response_format: "base64",
        n: input.count ?? 1,
      }
      if (input.aspectRatio !== undefined) {
        body["aspect_ratio"] = input.aspectRatio
      } else if (input.width !== undefined && input.height !== undefined) {
        body["width"] = input.width
        body["height"] = input.height
      }
      if (input.reference !== undefined) {
        body["subject_reference"] = [{ type: "character", image_file: toDataUrl(input.reference) }]
      }
      const res = await postJsonWithRetry({
        provider: "minimax-media",
        fetch: fetchImpl,
        url: `${config.minimaxBaseUrl}/v1/image_generation`,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.minimaxKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
        timeoutMs,
        maxRetries,
        retryDelayMs,
      })
      const data = (await res.json()) as LegacyImageResponse
      const statusCode = data.base_resp?.status_code
      if (statusCode !== undefined && statusCode !== 0) {
        throw new Error(data.base_resp?.status_msg || `图片生成失败：status_code=${statusCode}`)
      }
      const base64List = asStringList(data.data?.image_base64)
      const images: ImageBytes[] = base64List.map((raw) => ({
        bytes: decodeBase64(raw),
        mimeType: "image/jpeg",
      }))
      if (images.length === 0) {
        for (const url of asStringList(data.data?.image_urls)) {
          images.push(await downloadImage(fetchImpl, url, timeoutMs))
        }
      }
      if (images.length === 0) throw new Error("图片生成未返回图片")
      return { model: config.imageModel, images }
    },
  }
}

/**
 * 按 env 构造媒体端口。未配置对应 key 时返回空字段，调用方据此不暴露工具。
 */
export function createMediaAdapters(options: MediaAdapterOptions = {}): MediaAdapters {
  const env = options.env ?? process.env
  const config = resolveConfig(env)
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 60_000
  const maxRetries = options.maxRetries ?? 2
  const retryDelayMs = options.retryDelayMs ?? 250
  const vision = createVisionPort(config, fetchImpl, timeoutMs, maxRetries, retryDelayMs)
  const image = createImagePort(config, fetchImpl, timeoutMs, maxRetries, retryDelayMs)
  return {
    ...(vision === undefined ? {} : { vision }),
    ...(image === undefined ? {} : { image }),
  }
}

/** 是否存在任一媒体能力（用于提示词广告与工具注册）。 */
export function isMediaCapabilityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const adapters = createMediaAdapters({ env })
  return adapters.vision !== undefined || adapters.image !== undefined
}
