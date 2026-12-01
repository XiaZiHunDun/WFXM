/**
 * LLM HTTP 公共超时 / 有限重试 / 错误映射。
 *
 * 适配器只负责协议适配：把上游 5xx、超时映射成可判别的稳定错误码，并做有限次
 * 重试；4xx、网络错误不做重试，避免无效放大。返回的结构化错误由调用方决定
 * 用户可见文案，适配器不伪造回复。
 */

/** 稳定错误码：调用方可据此区分「可重试的上游故障」与「请求本身有问题」。 */
export type LLMErrorCode = "timeout" | "network" | "provider_5xx" | "provider_4xx"

/** LLM 请求的结构化错误。继承 Error 以兼容现有 Effect.tryPromise / catch。 */
export class LLMRequestError extends Error {
  readonly code: LLMErrorCode
  readonly status: number | null
  readonly retryable: boolean
  readonly attempts: number

  constructor(input: {
    readonly code: LLMErrorCode
    readonly provider: string
    readonly status?: number
    readonly attempts: number
    readonly detail: string
  }) {
    const statusPart = input.status === undefined ? "" : ` status=${input.status}`
    super(
      `${input.provider} request failed: ${input.code}${statusPart} attempts=${input.attempts} (${input.detail})`,
    )
    this.name = "LLMRequestError"
    this.code = input.code
    this.status = input.status ?? null
    this.retryable = input.code === "timeout" || input.code === "provider_5xx"
    this.attempts = input.attempts
  }
}

export const DEFAULT_LLM_TIMEOUT_MS = 60_000
export const DEFAULT_LLM_MAX_RETRIES = 2
const DEFAULT_RETRY_DELAY_MS = 250
const MAX_ERROR_BODY_CHARS = 200

export interface PostJsonWithRetryConfig {
  readonly provider: string
  readonly fetch: typeof fetch
  readonly url: string
  readonly init: RequestInit
  /** 单次请求超时；默认 60s。调用方通常另有更短的上层超时包装。 */
  readonly timeoutMs?: number
  /** 重试次数（不含首次）；默认 2。 */
  readonly maxRetries?: number
  /** 重试退避基数；测试可注入 0 以避免等待。 */
  readonly retryDelayMs?: number
  /** 可注入 sleep（测试用）。 */
  readonly sleep?: (ms: number) => Promise<void>
}

function isTimeoutError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : ""
  return name === "AbortError" || name === "TimeoutError"
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * POST JSON 并在 5xx / 429 / 超时时有限重试。
 *
 * 成功返回原始 `Response`；耗尽重试后抛出 `LLMRequestError`。
 */
export async function postJsonWithRetry(config: PostJsonWithRetryConfig): Promise<Response> {
  const timeoutMs =
    config.timeoutMs !== undefined && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_LLM_TIMEOUT_MS
  const maxRetries =
    config.maxRetries !== undefined && config.maxRetries >= 0
      ? Math.floor(config.maxRetries)
      : DEFAULT_LLM_MAX_RETRIES
  const retryDelayMs =
    config.retryDelayMs !== undefined && config.retryDelayMs >= 0
      ? config.retryDelayMs
      : DEFAULT_RETRY_DELAY_MS
  const sleep = config.sleep ?? defaultSleep

  let lastError: LLMRequestError | null = null

  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await config.fetch(config.url, { ...config.init, signal: controller.signal })
      if (res.ok) return res
      const body = await res.text().catch(() => "")
      const retryable = res.status >= 500 || res.status === 429
      const error = new LLMRequestError({
        code: retryable ? "provider_5xx" : "provider_4xx",
        provider: config.provider,
        status: res.status,
        attempts: attempt,
        detail: body.slice(0, MAX_ERROR_BODY_CHARS) || `HTTP ${res.status}`,
      })
      if (!error.retryable || attempt > maxRetries) throw error
      lastError = error
    } catch (err) {
      if (err instanceof LLMRequestError) throw err
      const code: LLMErrorCode = isTimeoutError(err) ? "timeout" : "network"
      const error = new LLMRequestError({
        code,
        provider: config.provider,
        attempts: attempt,
        detail: errorDetail(err),
      })
      if (!error.retryable || attempt > maxRetries) throw error
      lastError = error
    } finally {
      clearTimeout(timer)
    }
    await sleep(retryDelayMs * attempt)
  }

  // 理论上不可达（循环最后一次必定 throw 或 return）；保留防御式错误。
  throw (
    lastError ??
    new LLMRequestError({
      code: "network",
      provider: config.provider,
      attempts: maxRetries + 1,
      detail: "unknown error",
    })
  )
}
