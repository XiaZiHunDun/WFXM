/**
 * 图片能力适配器。
 *
 * 配置驱动：`model.vision` / `model.image` 指定 provider + model，
 * provider 的 api/baseUrl/key 来自 config.yaml 投影（`BUTLER_V5_MODEL_CONFIG`）。
 *
 * - 图片理解：OpenAI 兼容 chat/completions 或 Anthropic messages（base64 image）
 * - 图片生成：MiniMax legacy / H3，以及通用 OpenAI `/v1/images/generations`
 *
 * 未配置新视图时回落到旧的 env 行为（MiniMax / DeepSeek）。
 */
import type {
  ImageBytes,
  ImageGenerationPort,
  ImageUnderstandingPort,
} from "@butler/ports/core/media.js"
import {
  parseModelRuntime,
  type ModelRuntime,
  type ResolvedProviderRuntime,
} from "@butler/ports/core/model-runtime.js"
import {
  presetBaseUrl,
  presetChatPath,
  presetImagePath,
  stripV1,
} from "@butler/ports/core/model-presets.js"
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

interface VisionTarget {
  readonly provider: string
  readonly api: "openai" | "anthropic"
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
}

type ImageKind = "minimax-legacy" | "minimax-h3" | "openai"

interface ImageTarget {
  readonly provider: string
  readonly kind: ImageKind
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
}

interface MediaConfig {
  readonly vision?: VisionTarget
  readonly image?: ImageTarget
}

interface ChatCompletionResponse {
  readonly choices?: readonly {
    readonly message?: { readonly content?: unknown }
  }[]
}

interface AnthropicMessagesResponse {
  readonly content?: readonly { readonly type?: string; readonly text?: string }[]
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
  return stripV1(raw)
}

function runtimeVisionTarget(runtime: ModelRuntime | undefined): VisionTarget | undefined {
  const ref = runtime?.vision
  if (ref === undefined) return undefined
  const spec: ResolvedProviderRuntime | undefined = runtime?.providers[ref.provider]
  const baseUrl = normalizeBaseUrl(spec?.baseUrl ?? presetBaseUrl(ref.provider) ?? "")
  if (spec === undefined || baseUrl === "" || spec.apiKey === "") return undefined
  return {
    provider: ref.provider,
    api: spec.api,
    baseUrl,
    apiKey: spec.apiKey,
    model: ref.model,
  }
}

/**
 * MiniMax 图片端点的选择：env 显式指定优先，否则按模型名判断。
 *
 * 目录里 `MiniMax-H3-Image` 是 H3 通道（`/v1/images/generations`），
 * `image-01` / `image-01-live` 走 legacy（`/v1/image_generation`）。
 * 只按 env 判断会让用户选了 H3 模型却打到 legacy 接口，报“模型不受支持”。
 */
function minimaxImageKind(env: NodeJS.ProcessEnv, model: string): ImageKind {
  const explicit = envTrim(env, "MINIMAX_IMAGE_ENDPOINT").toLowerCase()
  if (explicit === "h3") return "minimax-h3"
  if (explicit === "legacy") return "minimax-legacy"
  return /h3/i.test(model) ? "minimax-h3" : "minimax-legacy"
}

function runtimeImageTarget(
  runtime: ModelRuntime | undefined,
  env: NodeJS.ProcessEnv,
): ImageTarget | undefined {
  const ref = runtime?.image
  if (ref === undefined) return undefined
  const spec: ResolvedProviderRuntime | undefined = runtime?.providers[ref.provider]
  const baseUrl = normalizeBaseUrl(spec?.baseUrl ?? presetBaseUrl(ref.provider) ?? "")
  if (spec === undefined || baseUrl === "" || spec.apiKey === "") return undefined
  const minimax = ref.provider.startsWith("minimax")
  const kind: ImageKind = minimax ? minimaxImageKind(env, ref.model) : "openai"
  return { provider: ref.provider, kind, baseUrl, apiKey: spec.apiKey, model: ref.model }
}

/** 旧 env 行为（MiniMax / DeepSeek），仅在未投影新配置时生效。 */
function legacyMediaConfig(env: NodeJS.ProcessEnv): MediaConfig {
  const cnKey = envTrim(env, "MINIMAX_CN_API_KEY")
  const intlKey = envTrim(env, "MINIMAX_API_KEY")
  const minimaxKey = cnKey || intlKey
  const defaultBase = cnKey && !intlKey ? "https://api.minimaxi.com" : "https://api.minimax.io"
  const minimaxBaseUrl = normalizeBaseUrl(
    envTrim(env, "MINIMAX_BASE_URL") ||
      envTrim(env, "BUTLER_WECHAT_MINIMAX_API_HOST") ||
      defaultBase,
  )
  const explicitVision = envTrim(env, "BUTLER_V5_VISION_PROVIDER").toLowerCase()
  const planModel = envTrim(env, "BUTLER_V5_MODEL_PLAN")
  const deepseekKey = envTrim(env, "DEEPSEEK_API_KEY")
  const deepseekBaseUrl = normalizeBaseUrl(
    envTrim(env, "DEEPSEEK_BASE_URL") || "https://api.deepseek.com",
  )

  const useDeepSeek =
    explicitVision === "deepseek"
      ? true
      : explicitVision === "minimax"
        ? false
        : planModel !== "" && deepseekKey !== ""
          ? modelSupportsImageInput("deepseek", planModel, env) && minimaxKey === ""
          : minimaxKey === "" && deepseekKey !== ""

  const vision: VisionTarget | undefined = useDeepSeek
    ? deepseekKey === ""
      ? undefined
      : {
          provider: "deepseek",
          api: "openai",
          baseUrl: deepseekBaseUrl,
          apiKey: deepseekKey,
          model:
            envTrim(env, "DEEPSEEK_VISION_MODEL") ||
            (planModel !== "" && modelSupportsImageInput("deepseek", planModel, env)
              ? planModel
              : "deepseek-flash"),
        }
    : minimaxKey === ""
      ? undefined
      : {
          provider: "minimax",
          api: "openai",
          baseUrl: minimaxBaseUrl,
          apiKey: minimaxKey,
          model:
            envTrim(env, "MINIMAX_VISION_MODEL") ||
            (planModel !== "" && modelSupportsImageInput("minimax", planModel, env)
              ? planModel
              : "MiniMax-M3.1-Flash"),
        }

  const imageModel = envTrim(env, "MINIMAX_IMAGE_MODEL")
  const legacyImageModel = imageModel || "image-01"
  const image: ImageTarget | undefined =
    minimaxKey === ""
      ? undefined
      : {
          provider: "minimax",
          kind: minimaxImageKind(env, legacyImageModel),
          baseUrl: minimaxBaseUrl,
          apiKey: minimaxKey,
          model: legacyImageModel,
        }
  return {
    ...(vision === undefined ? {} : { vision }),
    ...(image === undefined ? {} : { image }),
  }
}

function resolveConfig(env: NodeJS.ProcessEnv): MediaConfig {
  const runtime = parseModelRuntime(env)
  if (runtime === undefined) return legacyMediaConfig(env)
  const vision = runtimeVisionTarget(runtime)
  const image = runtimeImageTarget(runtime, env)
  // 只配了角色模型、没配 vision/image 时，沿用旧行为补齐（MiniMax/DeepSeek）。
  if (vision === undefined && image === undefined) return legacyMediaConfig(env)
  return {
    ...(vision === undefined ? {} : { vision }),
    ...(image === undefined ? {} : { image }),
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

/**
 * 按文件头判断图片 MIME。
 *
 * MiniMax 两条通道返回的格式不固定（H3 实际返回 JPEG，legacy 也返回 JPEG），
 * 硬写 image/png 会让下游按错误类型发送/落盘，所以这里统一嗅探。
 */
function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) {
    return "image/png"
  }
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif"
  }
  if (
    bytes.length >= 12 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }
  return "image/png"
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
  const target = config.vision
  if (target === undefined) return undefined
  return {
    model: target.model,
    async understand(input) {
      if (target.api === "anthropic") {
        const content: unknown[] = []
        for (const image of input.images) {
          content.push({
            type: "image",
            source: {
              type: "base64",
              media_type: image.mimeType,
              data: toBase64(image.bytes),
            },
          })
        }
        content.push({ type: "text", text: input.prompt })
        const res = await postJsonWithRetry({
          provider: target.provider,
          fetch: fetchImpl,
          url: `${target.baseUrl}/v1/messages`,
          init: {
            method: "POST",
            headers: {
              "x-api-key": target.apiKey,
              "anthropic-version": "2023-06-01",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: target.model,
              max_tokens: 1024,
              messages: [{ role: "user", content }],
            }),
          },
          timeoutMs,
          maxRetries,
          retryDelayMs,
        })
        const data = (await res.json()) as AnthropicMessagesResponse
        const text = (data.content ?? [])
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("\n")
        if (text.trim() === "") throw new Error("图片理解返回为空")
        return { text, model: target.model }
      }

      const content: unknown[] = [{ type: "text", text: input.prompt }]
      for (const image of input.images) {
        content.push({ type: "image_url", image_url: { url: toDataUrl(image) } })
      }
      const res = await postJsonWithRetry({
        provider: target.provider,
        fetch: fetchImpl,
        url: `${target.baseUrl}${presetChatPath(target.provider) ?? "/v1/chat/completions"}`,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${target.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: target.model,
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
      return { text, model: target.model }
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
  const target = config.image
  if (target === undefined) return undefined
  return {
    model: target.model,
    async generate(input) {
      if (input.reference !== undefined && target.kind === "minimax-h3") {
        throw new Error("H3 图片接口暂不支持参考图")
      }

      if (target.kind === "openai") {
        const body: Record<string, unknown> = {
          model: target.model,
          prompt: input.prompt,
          n: input.count ?? 1,
          response_format: "b64_json",
        }
        if (input.width !== undefined && input.height !== undefined) {
          body["size"] = `${input.width}x${input.height}`
        } else if (input.aspectRatio !== undefined) {
          body["size"] = input.aspectRatio
        }
        const res = await postJsonWithRetry({
          provider: target.provider,
          fetch: fetchImpl,
          url: `${target.baseUrl}${presetImagePath(target.provider) ?? "/v1/images/generations"}`,
          init: {
            method: "POST",
            headers: {
              authorization: `Bearer ${target.apiKey}`,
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
        const images: ImageBytes[] = []
        for (const item of data.data ?? []) {
          if (item.b64_json !== undefined) {
            images.push({
              bytes: decodeBase64(item.b64_json),
              mimeType: sniffImageMime(decodeBase64(item.b64_json)),
            })
          } else if (item.url !== undefined) {
            images.push(await downloadImage(fetchImpl, item.url, timeoutMs))
          }
        }
        if (images.length === 0) throw new Error("图片生成未返回图片")
        return { model: target.model, images }
      }

      if (target.kind === "minimax-h3") {
        const body: Record<string, unknown> = {
          model: target.model,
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
          provider: target.provider,
          fetch: fetchImpl,
          url: `${target.baseUrl}${presetImagePath(target.provider) ?? "/v1/images/generations"}`,
          init: {
            method: "POST",
            headers: {
              authorization: `Bearer ${target.apiKey}`,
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
            images.push({
              bytes: decodeBase64(item.b64_json),
              mimeType: sniffImageMime(decodeBase64(item.b64_json)),
            })
          } else if (item.url !== undefined) {
            images.push(await downloadImage(fetchImpl, item.url, timeoutMs))
          }
        }
        if (images.length === 0) throw new Error("图片生成未返回图片")
        return { model: target.model, images }
      }

      const body: Record<string, unknown> = {
        model: target.model,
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
        provider: target.provider,
        fetch: fetchImpl,
        url: `${target.baseUrl}/v1/image_generation`,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${target.apiKey}`,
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
      const images: ImageBytes[] = base64List.map((raw) => {
        const bytes = decodeBase64(raw)
        return { bytes, mimeType: sniffImageMime(bytes) }
      })
      if (images.length === 0) {
        for (const url of asStringList(data.data?.image_urls)) {
          images.push(await downloadImage(fetchImpl, url, timeoutMs))
        }
      }
      if (images.length === 0) throw new Error("图片生成未返回图片")
      return { model: target.model, images }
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
