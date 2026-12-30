/**
 * OTLP/HTTP（JSON）trace sink。
 *
 * 仅做批量导出，不引入 OpenTelemetry SDK：
 * - 复用 `formatOtelStdoutLine` 生成 span，再按 resourceSpans 合并；
 * - 支持采样比例、批次大小、超时、指数退避重试；
 * - 429/5xx/网络错误重试，其他 4xx 直接失败。
 */
import { formatOtelStdoutLine, type TraceEvent } from "@butler/domain"

export interface OtlpTraceSink {
  append(events: readonly TraceEvent[]): Promise<void>
}

export interface OtlpTraceSinkOptions {
  readonly endpoint: string
  readonly headers?: Readonly<Record<string, string>>
  readonly serviceName?: string
  readonly timeoutMs?: number
  readonly maxRetries?: number
  readonly sampleRatio?: number
  readonly batchSize?: number
  readonly fetch?: typeof fetch
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_BATCH_SIZE = 100
const MAX_BATCH_SIZE = 1000

interface ResourceSpan {
  readonly resource?: { readonly attributes?: readonly unknown[] }
  readonly scopeSpans?: readonly { readonly spans?: readonly unknown[] }[]
}

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function parseRatio(raw: string, fallback: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(0, Math.min(1, parsed))
}

function parseHeaders(raw: string): Record<string, string> | undefined {
  if (raw === "") return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") headers[key] = value
    }
    return Object.keys(headers).length === 0 ? undefined : headers
  } catch {
    return undefined
  }
}

function sampleEvent(event: TraceEvent, ratio: number): boolean {
  if (ratio >= 1) return true
  if (ratio <= 0) return false
  const bucket = Number.parseInt(event.id.replace(/-/g, "").slice(0, 8), 16)
  if (!Number.isFinite(bucket)) return true
  return bucket / 0xffffffff < ratio
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function buildPayload(events: readonly TraceEvent[], serviceName: string): unknown {
  const resource = {
    attributes: [
      { key: "service.name", value: { stringValue: serviceName } },
      { key: "telemetry.sdk.language", value: { stringValue: "nodejs" } },
    ],
  }
  const resourceSpans: ResourceSpan[] = []
  for (const event of events) {
    const parsed = JSON.parse(formatOtelStdoutLine(event)) as { resourceSpans?: ResourceSpan[] }
    for (const span of parsed.resourceSpans ?? []) {
      resourceSpans.push({ resource, scopeSpans: span.scopeSpans ?? [] })
    }
  }
  return { resourceSpans }
}

export function createOtlpTraceSink(options: OtlpTraceSinkOptions): OtlpTraceSink {
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const sampleRatio = options.sampleRatio ?? 1
  const batchSize = Math.min(options.batchSize ?? DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE)
  const serviceName = options.serviceName ?? "butler-v5"

  async function post(body: unknown): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let res: Response | undefined
      try {
        res = await fetchImpl(options.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(options.headers ?? {}),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
      } catch (error) {
        if (attempt >= maxRetries) {
          if (isAbortError(error)) throw new Error("OTLP 导出超时", { cause: error })
          throw error
        }
      } finally {
        clearTimeout(timer)
      }
      if (res !== undefined) {
        if (res.ok) return
        if (!isRetryableStatus(res.status) || attempt >= maxRetries) {
          throw new Error(`OTLP 导出失败：HTTP ${res.status}`)
        }
      }
      await sleep(Math.min(200 * 2 ** attempt, 5_000))
    }
  }

  return {
    async append(events) {
      const sampled = events.filter((event) => sampleEvent(event, sampleRatio))
      for (let index = 0; index < sampled.length; index += batchSize) {
        const chunk = sampled.slice(index, index + batchSize)
        if (chunk.length === 0) continue
        await post(buildPayload(chunk, serviceName))
      }
    },
  }
}

/**
 * 从 env 构建 OTLP sink。
 *
 * - `BUTLER_V5_OTEL_EXPORTER=http|otlp` 且 `BUTLER_V5_OTEL_ENDPOINT` 非空时启用；
 * - 其他取值（含缺省）返回 null，保持原有 DB/stdout 行为。
 */
export function createOtlpTraceSinkFromEnv(env: NodeJS.ProcessEnv): OtlpTraceSink | null {
  const exporter = envTrim(env, "BUTLER_V5_OTEL_EXPORTER").toLowerCase()
  if (exporter !== "http" && exporter !== "otlp") return null
  const endpoint = envTrim(env, "BUTLER_V5_OTEL_ENDPOINT")
  if (endpoint === "") return null
  const headers = parseHeaders(envTrim(env, "BUTLER_V5_OTEL_HEADERS"))
  return createOtlpTraceSink({
    endpoint,
    ...(headers === undefined ? {} : { headers }),
    ...(envTrim(env, "BUTLER_V5_OTEL_SERVICE_NAME") === ""
      ? {}
      : { serviceName: envTrim(env, "BUTLER_V5_OTEL_SERVICE_NAME") }),
    timeoutMs: parsePositiveInt(envTrim(env, "BUTLER_V5_OTEL_TIMEOUT_MS"), DEFAULT_TIMEOUT_MS),
    maxRetries: parsePositiveInt(envTrim(env, "BUTLER_V5_OTEL_MAX_RETRIES"), DEFAULT_MAX_RETRIES),
    sampleRatio: parseRatio(envTrim(env, "BUTLER_V5_OTEL_SAMPLE_RATIO"), 1),
    batchSize: parsePositiveInt(envTrim(env, "BUTLER_V5_OTEL_BATCH_SIZE"), DEFAULT_BATCH_SIZE),
  })
}
