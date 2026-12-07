import { describe, expect, it, vi } from "vitest"
import { createTraceEvent } from "@butler/domain"
import { createOtlpTraceSink, createOtlpTraceSinkFromEnv } from "./otlp-trace-sink.js"

function event(name: string, index: number) {
  return createTraceEvent({
    kind: "step",
    name,
    status: "ok",
    runId: `run-${index}`,
    nowMs: 1_700_000_000_000 + index,
  })
}

describe("createOtlpTraceSink", () => {
  it("把事件转成 OTLP resourceSpans 并 POST", async () => {
    const bodies: unknown[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response("", { status: 200 })
    })
    const sink = createOtlpTraceSink({
      endpoint: "http://localhost:4318/v1/traces",
      serviceName: "test-svc",
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await sink.append([event("a", 1), event("b", 2)])

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const body = bodies[0] as {
      resourceSpans: {
        resource: { attributes: { key: string; value: { stringValue: string } }[] }
        scopeSpans: { spans: { name: string }[] }[]
      }[]
    }
    const spans = body.resourceSpans.flatMap((item) =>
      item.scopeSpans.flatMap((scope) => scope.spans),
    )
    expect(spans.map((span) => span.name)).toEqual(["step:a", "step:b"])
    expect(body.resourceSpans[0]?.resource.attributes[0]?.value.stringValue).toBe("test-svc")
  })

  it("按采样比例丢弃事件", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 200 }))
    const sink = createOtlpTraceSink({
      endpoint: "http://localhost:4318/v1/traces",
      sampleRatio: 0,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await sink.append([event("a", 1)])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("5xx 重试后成功，4xx 不重试", async () => {
    let attempt = 0
    const retryFetch = vi.fn(async () => {
      attempt += 1
      return new Response("", { status: attempt === 1 ? 500 : 200 })
    })
    const sink = createOtlpTraceSink({
      endpoint: "http://localhost:4318/v1/traces",
      maxRetries: 2,
      fetch: retryFetch as unknown as typeof fetch,
    })
    await sink.append([event("a", 1)])
    expect(retryFetch).toHaveBeenCalledTimes(2)

    const badFetch = vi.fn(async () => new Response("", { status: 400 }))
    const failing = createOtlpTraceSink({
      endpoint: "http://localhost:4318/v1/traces",
      maxRetries: 2,
      fetch: badFetch as unknown as typeof fetch,
    })
    await expect(failing.append([event("b", 2)])).rejects.toThrow("HTTP 400")
    expect(badFetch).toHaveBeenCalledTimes(1)
  })

  it("只有显式 http/otlp 且配置 endpoint 时启用", () => {
    expect(createOtlpTraceSinkFromEnv({})).toBeNull()
    expect(createOtlpTraceSinkFromEnv({ BUTLER_V5_OTEL_EXPORTER: "stdout" })).toBeNull()
    expect(
      createOtlpTraceSinkFromEnv({
        BUTLER_V5_OTEL_EXPORTER: "http",
        BUTLER_V5_OTEL_ENDPOINT: "http://localhost:4318/v1/traces",
      }),
    ).not.toBeNull()
  })
})
