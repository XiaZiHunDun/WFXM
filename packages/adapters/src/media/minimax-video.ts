/**
 * MiniMax 视频生成适配器。
 *
 * 异步链路：`POST /v1/video_generation` 提交 → `GET /v1/query/video_generation`
 * 轮询 → `GET /v1/files/retrieve` 取下载地址 → 下载 mp4。
 *
 * `wait` 只做本地轮询，取消通过 AbortSignal 传递，不依赖远端取消接口。
 */
import type { ImageBytes } from "@butler/ports/core/media.js"
import type {
  VideoBytes,
  VideoGenerationInput,
  VideoGenerationPort,
  VideoTaskStatus,
} from "@butler/ports/core/video.js"
import { postJsonWithRetry } from "../llm/http-retry.js"

export interface VideoAdapterOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly maxRetries?: number
  readonly retryDelayMs?: number
}

interface VideoConfig {
  readonly key: string
  readonly baseUrl: string
  readonly model: string
  readonly resolution: string
  readonly durationSeconds: number
  readonly pollIntervalMs: number
  readonly waitTimeoutMs: number
  readonly maxDownloadBytes: number
}

interface SubmitResponse {
  readonly task_id?: unknown
  readonly base_resp?: { readonly status_code?: number; readonly status_msg?: string }
}

interface QueryResponse {
  readonly status?: unknown
  readonly file_id?: unknown
  readonly error_message?: unknown
  readonly base_resp?: { readonly status_code?: number; readonly status_msg?: string }
}

interface RetrieveResponse {
  readonly file?: { readonly download_url?: unknown }
  readonly base_resp?: { readonly status_code?: number; readonly status_msg?: string }
}

const DEFAULT_MODEL = "MiniMax-Hailuo-2.3"
const DEFAULT_RESOLUTION = "1080P"
const DEFAULT_DURATION_SECONDS = 6
const DEFAULT_POLL_INTERVAL_MS = 10_000
const DEFAULT_WAIT_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024
const CANCEL_MESSAGE = "视频生成已取消"

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/v1\/?$/, "").replace(/\/+$/, "")
}

function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function resolveConfig(env: NodeJS.ProcessEnv): VideoConfig {
  const key = envTrim(env, "MINIMAX_CN_API_KEY") || envTrim(env, "MINIMAX_API_KEY")
  const baseRaw =
    envTrim(env, "MINIMAX_VIDEO_BASE_URL") ||
    envTrim(env, "MINIMAX_SPEECH_BASE_URL") ||
    envTrim(env, "MINIMAX_BASE_URL") ||
    "https://api.minimaxi.com"
  return {
    key,
    baseUrl: normalizeBaseUrl(baseRaw),
    model: envTrim(env, "MINIMAX_VIDEO_MODEL") || DEFAULT_MODEL,
    resolution: envTrim(env, "MINIMAX_VIDEO_RESOLUTION") || DEFAULT_RESOLUTION,
    durationSeconds: parsePositiveInt(
      envTrim(env, "MINIMAX_VIDEO_DURATION"),
      DEFAULT_DURATION_SECONDS,
    ),
    pollIntervalMs: parsePositiveInt(
      envTrim(env, "MINIMAX_VIDEO_POLL_INTERVAL_MS"),
      DEFAULT_POLL_INTERVAL_MS,
    ),
    waitTimeoutMs: parsePositiveInt(
      envTrim(env, "MINIMAX_VIDEO_TIMEOUT_MS"),
      DEFAULT_WAIT_TIMEOUT_MS,
    ),
    maxDownloadBytes: parsePositiveInt(
      envTrim(env, "MINIMAX_VIDEO_MAX_BYTES"),
      DEFAULT_MAX_DOWNLOAD_BYTES,
    ),
  }
}

function toDataUrl(image: ImageBytes): string {
  return `data:${image.mimeType};base64,${Buffer.from(image.bytes).toString("base64")}`
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error(CANCEL_MESSAGE))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error(CANCEL_MESSAGE))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  key: string,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => "")
      throw new Error(`视频接口请求失败：HTTP ${res.status} ${body.slice(0, 200)}`)
    }
    return (await res.json()) as unknown
  } catch (error) {
    if (isAbortError(error)) throw new Error("视频接口请求超时", { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function mapStatus(data: QueryResponse): VideoTaskStatus {
  const raw = typeof data.status === "string" ? data.status.trim().toLowerCase() : ""
  if (raw === "success") {
    const fileId = typeof data.file_id === "string" ? data.file_id.trim() : ""
    if (fileId === "") return { status: "failed", reason: "任务成功但未返回 file_id" }
    return { status: "success", fileId }
  }
  if (raw === "fail" || raw === "failed") {
    const reason =
      typeof data.error_message === "string" && data.error_message.trim() !== ""
        ? data.error_message.trim()
        : "视频生成失败"
    return { status: "failed", reason }
  }
  return { status: "processing" }
}

function createVideoPort(
  config: VideoConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxRetries: number,
  retryDelayMs: number,
): VideoGenerationPort {
  async function query(taskId: string): Promise<VideoTaskStatus> {
    const data = (await getJson(
      fetchImpl,
      `${config.baseUrl}/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`,
      config.key,
      timeoutMs,
    )) as QueryResponse
    return mapStatus(data)
  }

  async function retrieve(fileId: string): Promise<string> {
    const data = (await getJson(
      fetchImpl,
      `${config.baseUrl}/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
      config.key,
      timeoutMs,
    )) as RetrieveResponse
    const url = typeof data.file?.download_url === "string" ? data.file.download_url.trim() : ""
    if (url === "") throw new Error("视频文件未返回下载地址")
    return url
  }

  return {
    model: config.model,
    async submit(input: VideoGenerationInput) {
      const prompt = input.prompt.trim()
      if (prompt === "") throw new Error("prompt is required")
      const body: Record<string, unknown> = {
        prompt,
        model: config.model,
        duration: input.durationSeconds ?? config.durationSeconds,
        resolution: input.resolution ?? config.resolution,
      }
      if (input.firstFrame !== undefined) body["first_frame_image"] = toDataUrl(input.firstFrame)
      if (input.lastFrame !== undefined) body["last_frame_image"] = toDataUrl(input.lastFrame)
      const res = await postJsonWithRetry({
        provider: "minimax-video",
        fetch: fetchImpl,
        url: `${config.baseUrl}/v1/video_generation`,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.key}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
        timeoutMs,
        maxRetries,
        retryDelayMs,
      })
      const data = (await res.json()) as SubmitResponse
      const statusCode = data.base_resp?.status_code
      if (statusCode !== undefined && statusCode !== 0) {
        throw new Error(data.base_resp?.status_msg || `视频任务提交失败：status_code=${statusCode}`)
      }
      const taskId = typeof data.task_id === "string" ? data.task_id.trim() : ""
      if (taskId === "") throw new Error("视频任务未返回 task_id")
      return { taskId }
    },
    query,
    async wait(input) {
      const deadline = Date.now() + (input.timeoutMs ?? config.waitTimeoutMs)
      const interval = input.pollIntervalMs ?? config.pollIntervalMs
      for (;;) {
        if (input.signal?.aborted === true) throw new Error(CANCEL_MESSAGE)
        const status = await query(input.taskId)
        if (status.status === "success") {
          return { fileId: status.fileId, downloadUrl: await retrieve(status.fileId) }
        }
        if (status.status === "failed") throw new Error(status.reason)
        if (Date.now() + interval > deadline) throw new Error("视频生成超时")
        await sleep(interval, input.signal)
      }
    },
    async download(fileId: string): Promise<VideoBytes> {
      const url = await retrieve(fileId)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const res = await fetchImpl(url, { signal: controller.signal })
        if (!res.ok) throw new Error(`视频下载失败：HTTP ${res.status}`)
        const declared = Number.parseInt(res.headers.get("content-length") ?? "", 10)
        if (Number.isFinite(declared) && declared > config.maxDownloadBytes) {
          throw new Error(`视频超过大小上限（${config.maxDownloadBytes} 字节）`)
        }
        const bytes = new Uint8Array(await res.arrayBuffer())
        if (bytes.byteLength > config.maxDownloadBytes) {
          throw new Error(`视频超过大小上限（${config.maxDownloadBytes} 字节）`)
        }
        const mimeType =
          (res.headers.get("content-type") ?? "video/mp4").split(";")[0]?.trim() || "video/mp4"
        return { bytes, mimeType }
      } catch (error) {
        if (isAbortError(error)) throw new Error("视频下载超时", { cause: error })
        throw error
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** 只要配置了 MiniMax key 就提供视频端口；开关由 apps 层控制。 */
export function createVideoAdapters(options: VideoAdapterOptions = {}): {
  readonly video?: VideoGenerationPort
} {
  const env = options.env ?? process.env
  const config = resolveConfig(env)
  if (config.key === "") return {}
  return {
    video: createVideoPort(
      config,
      options.fetch ?? fetch,
      options.timeoutMs ?? 60_000,
      options.maxRetries ?? 2,
      options.retryDelayMs ?? 250,
    ),
  }
}
