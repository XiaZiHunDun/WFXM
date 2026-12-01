import { describe, expect, it, vi } from "vitest"
import { LLMRequestError, postJsonWithRetry } from "./http-retry.js"

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const base = {
  provider: "test-provider",
  url: "https://example.test/v1/messages",
  init: { method: "POST" as const },
  timeoutMs: 1_000,
  retryDelayMs: 10,
}

async function captureError(promise: Promise<unknown>): Promise<LLMRequestError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof LLMRequestError) return err
    throw err
  }
  throw new Error("expected rejection")
}

describe("postJsonWithRetry", () => {
  it("retries 5xx responses and returns the eventual success", async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls += 1
      return calls < 3 ? jsonResponse(503, { error: "busy" }) : jsonResponse(200, { ok: true })
    })
    const res = await postJsonWithRetry({
      ...base,
      fetch: fetchMock as unknown as typeof fetch,
      maxRetries: 2,
      sleep: async () => undefined,
    })
    expect(res.status).toBe(200)
    expect(calls).toBe(3)
  })

  it("does not retry 4xx and exposes a structured error", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(400, { error: "bad request" }))
    const err = await captureError(
      postJsonWithRetry({
        ...base,
        fetch: fetchMock as unknown as typeof fetch,
        maxRetries: 2,
        sleep: async () => undefined,
      }),
    )
    expect(err.code).toBe("provider_4xx")
    expect(err.status).toBe(400)
    expect(err.retryable).toBe(false)
    expect(err.attempts).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("retries timeouts up to the configured budget", async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls += 1
      const err = new Error("aborted")
      err.name = "AbortError"
      throw err
    })
    const err = await captureError(
      postJsonWithRetry({
        ...base,
        fetch: fetchMock as unknown as typeof fetch,
        maxRetries: 1,
        sleep: async () => undefined,
      }),
    )
    expect(err.code).toBe("timeout")
    expect(err.retryable).toBe(true)
    expect(err.attempts).toBe(2)
    expect(calls).toBe(2)
  })

  it("does not retry network errors", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network-down")
    })
    const err = await captureError(
      postJsonWithRetry({
        ...base,
        fetch: fetchMock as unknown as typeof fetch,
        maxRetries: 2,
        sleep: async () => undefined,
      }),
    )
    expect(err.code).toBe("network")
    expect(err.retryable).toBe(false)
    expect(err.attempts).toBe(1)
    expect(err.message).toMatch(/network/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("backs off linearly between retryable attempts", async () => {
    const delays: number[] = []
    const fetchMock = vi.fn(async () => jsonResponse(500, { error: "boom" }))
    const err = await captureError(
      postJsonWithRetry({
        ...base,
        fetch: fetchMock as unknown as typeof fetch,
        maxRetries: 2,
        retryDelayMs: 100,
        sleep: async (ms) => {
          delays.push(ms)
        },
      }),
    )
    expect(err.code).toBe("provider_5xx")
    expect(err.status).toBe(500)
    expect(err.attempts).toBe(3)
    expect(delays).toEqual([100, 200])
  })
})
