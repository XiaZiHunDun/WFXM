import { describe, expect, it, vi } from "vitest"
import { createMediaAdapters } from "./minimax-media.js"

interface CapturedRequest {
  readonly url: string
  readonly init: RequestInit
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

function captureFetch(body: unknown): {
  readonly fetchImpl: typeof fetch
  readonly calls: CapturedRequest[]
} {
  const calls: CapturedRequest[] = []
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return jsonResponse(body)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

function firstCall(calls: readonly CapturedRequest[]): CapturedRequest {
  const call = calls[0]
  if (call === undefined) throw new Error("no request captured")
  return call
}

function parseBody(call: CapturedRequest): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>
}

describe("createMediaAdapters", () => {
  it("无任何 key 时不构造端口", () => {
    const adapters = createMediaAdapters({ env: {} })
    expect(adapters.vision).toBeUndefined()
    expect(adapters.image).toBeUndefined()
  })

  it("MiniMax 图片理解使用 data URL 与 M3.1 模型", async () => {
    const { fetchImpl, calls } = captureFetch({
      choices: [{ message: { content: "一只猫" } }],
    })
    const adapters = createMediaAdapters({
      env: {
        MINIMAX_API_KEY: "test-key",
        MINIMAX_BASE_URL: "https://api.test",
      },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })
    expect(adapters.vision?.model).toBe("MiniMax-M3.1-Flash")

    const result = await adapters.vision?.understand({
      prompt: "这是什么",
      images: [{ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/jpeg" }],
    })

    expect(result?.text).toBe("一只猫")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("https://api.test/v1/chat/completions")
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers["authorization"]).toBe("Bearer test-key")
    const body = parseBody(firstCall(calls))
    expect(body["model"]).toBe("MiniMax-M3.1-Flash")
    const messages = body["messages"] as { content: Record<string, unknown>[] }[]
    const imagePart = messages[0]?.content[1] as {
      image_url: { url: string }
    }
    expect(imagePart.image_url.url.startsWith("data:image/jpeg;base64,")).toBe(true)
  })

  it("主模型是 MiniMax 时图片理解复用主模型", () => {
    const adapters = createMediaAdapters({
      env: {
        MINIMAX_CN_API_KEY: "test-key",
        BUTLER_V5_MODEL_PLAN: "MiniMax-M9-Custom",
      },
    })
    expect(adapters.vision?.model).toBe("MiniMax-M9-Custom")
  })

  it("显式 MINIMAX_VISION_MODEL 优先于主模型", () => {
    const adapters = createMediaAdapters({
      env: {
        MINIMAX_CN_API_KEY: "test-key",
        BUTLER_V5_MODEL_PLAN: "MiniMax-M9-Custom",
        MINIMAX_VISION_MODEL: "MiniMax-Vision-Explicit",
      },
    })
    expect(adapters.vision?.model).toBe("MiniMax-Vision-Explicit")
  })

  it("可切换到 DeepSeek 视觉模型", async () => {
    const { fetchImpl, calls } = captureFetch({
      choices: [{ message: { content: "ok" } }],
    })
    const adapters = createMediaAdapters({
      env: {
        BUTLER_V5_VISION_PROVIDER: "deepseek",
        DEEPSEEK_API_KEY: "deepseek-key",
        DEEPSEEK_BASE_URL: "https://deepseek.test",
      },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })

    await adapters.vision?.understand({
      prompt: "描述",
      images: [{ bytes: new Uint8Array([9]), mimeType: "image/png" }],
    })

    expect(adapters.vision?.model).toBe("deepseek-flash")
    expect(calls[0]?.url).toBe("https://deepseek.test/v1/chat/completions")
  })

  it("DeepSeek 视觉模型不复用纯文本主模型", () => {
    const adapters = createMediaAdapters({
      env: {
        BUTLER_V5_VISION_PROVIDER: "deepseek",
        DEEPSEEK_API_KEY: "test-key",
        BUTLER_V5_MODEL_PLAN: "deepseek-v4-pro",
      },
    })
    expect(adapters.vision?.model).toBe("deepseek-flash")
  })

  it("DeepSeek 视觉模型复用支持视觉的主模型", () => {
    const adapters = createMediaAdapters({
      env: {
        BUTLER_V5_VISION_PROVIDER: "deepseek",
        DEEPSEEK_API_KEY: "test-key",
        BUTLER_V5_MODEL_PLAN: "deepseek-v4-flash",
      },
    })
    expect(adapters.vision?.model).toBe("deepseek-v4-flash")
  })

  it("legacy 图片生成解析 image_base64", async () => {
    const { fetchImpl, calls } = captureFetch({
      data: { image_base64: "aGVsbG8=" },
      base_resp: { status_code: 0 },
    })
    const adapters = createMediaAdapters({
      env: { MINIMAX_API_KEY: "test-key", MINIMAX_BASE_URL: "https://api.test" },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })

    const result = await adapters.image?.generate({
      prompt: "一只猫",
      aspectRatio: "1:1",
    })

    expect(calls[0]?.url).toBe("https://api.test/v1/image_generation")
    const body = parseBody(firstCall(calls))
    expect(body["response_format"]).toBe("base64")
    expect(body["aspect_ratio"]).toBe("1:1")
    expect(Buffer.from(result?.images[0]?.bytes ?? []).toString()).toBe("hello")
  })

  it("H3 图片生成走 images/generations 并解析 b64_json", async () => {
    const { fetchImpl, calls } = captureFetch({
      data: [{ b64_json: "aGVsbG8=" }],
    })
    const adapters = createMediaAdapters({
      env: {
        MINIMAX_API_KEY: "test-key",
        MINIMAX_BASE_URL: "https://api.test",
        MINIMAX_IMAGE_MODEL: "MiniMax-H3-Image",
        MINIMAX_IMAGE_ENDPOINT: "h3",
      },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })

    const result = await adapters.image?.generate({
      prompt: "海报",
      width: 1024,
      height: 768,
    })

    expect(calls[0]?.url).toBe("https://api.test/v1/images/generations")
    const body = parseBody(firstCall(calls))
    expect(body["response_format"]).toBe("b64_json")
    expect(body["size"]).toBe("1024x768")
    expect(result?.model).toBe("MiniMax-H3-Image")
    expect(result?.images).toHaveLength(1)
  })

  it("选了 H3 模型时即使没设 MINIMAX_IMAGE_ENDPOINT 也走 H3 接口", async () => {
    const { fetchImpl, calls } = captureFetch({
      data: [{ b64_json: "aGVsbG8=" }],
    })
    const adapters = createMediaAdapters({
      env: {
        MINIMAX_API_KEY: "test-key",
        MINIMAX_BASE_URL: "https://api.test",
        MINIMAX_IMAGE_MODEL: "MiniMax-H3-Image",
      },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })

    await adapters.image?.generate({ prompt: "海报", aspectRatio: "16:9" })

    expect(calls[0]?.url).toBe("https://api.test/v1/images/generations")
    expect(parseBody(firstCall(calls))["model"]).toBe("MiniMax-H3-Image")
  })

  it("image-01-live 仍走 legacy 接口", async () => {
    const { fetchImpl, calls } = captureFetch({
      data: { image_base64: ["aGVsbG8="] },
    })
    const adapters = createMediaAdapters({
      env: {
        MINIMAX_API_KEY: "test-key",
        MINIMAX_BASE_URL: "https://api.test",
        MINIMAX_IMAGE_MODEL: "image-01-live",
      },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })

    await adapters.image?.generate({ prompt: "手绘风" })

    expect(calls[0]?.url).toBe("https://api.test/v1/image_generation")
  })

  it("按文件头判断返回图片的 mime 类型", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")
    const { fetchImpl } = captureFetch({ data: { image_base64: [jpeg] } })
    const adapters = createMediaAdapters({
      env: {
        MINIMAX_API_KEY: "test-key",
        MINIMAX_BASE_URL: "https://api.test",
        MINIMAX_IMAGE_MODEL: "image-01",
      },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })

    const result = await adapters.image?.generate({ prompt: "x" })
    expect(result?.images[0]?.mimeType).toBe("image/jpeg")
  })

  it("base_resp 非 0 时抛错", async () => {
    const { fetchImpl } = captureFetch({
      base_resp: { status_code: 1002, status_msg: "invalid prompt" },
    })
    const adapters = createMediaAdapters({
      env: { MINIMAX_API_KEY: "test-key", MINIMAX_BASE_URL: "https://api.test" },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })

    await expect(adapters.image?.generate({ prompt: "x" })).rejects.toThrow("invalid prompt")
  })
})

describe("createMediaAdapters with config-driven providers", () => {
  const runtimeEnv = (): NodeJS.ProcessEnv => ({
    BUTLER_V5_MODEL_CONFIG: JSON.stringify({
      providers: {
        "company-gw": {
          api: "openai",
          baseUrl: "https://gw.example.com/v1",
          apiKey: "gw-1",
          models: [{ id: "company-vl", input: ["text", "image"] }],
        },
        "anthropic-gw": {
          api: "anthropic",
          baseUrl: "https://claude.example.com",
          apiKey: "an-1",
          models: [{ id: "claude-sonnet-4-20250514", input: ["text", "image"] }],
        },
      },
      roles: { plan: { provider: "company-gw", model: "company-vl" } },
      vision: { provider: "anthropic-gw", model: "claude-sonnet-4-20250514" },
      image: { provider: "company-gw", model: "company-image" },
      planVisionInput: "auto",
    }),
  })

  it("understands images through an Anthropic-compatible gateway", async () => {
    const { fetchImpl, calls } = captureFetch({
      content: [{ type: "text", text: "一只狗" }],
    })
    const adapters = createMediaAdapters({
      env: runtimeEnv(),
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })
    expect(adapters.vision?.model).toBe("claude-sonnet-4-20250514")

    const result = await adapters.vision?.understand({
      prompt: "描述",
      images: [{ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" }],
    })
    expect(result?.text).toBe("一只狗")
    const call = firstCall(calls)
    expect(call.url).toBe("https://claude.example.com/v1/messages")
    expect((call.init.headers as Record<string, string>)["x-api-key"]).toBe("an-1")
    const body = parseBody(call)
    expect(body["model"]).toBe("claude-sonnet-4-20250514")
    const messages = body["messages"] as Record<string, unknown>[]
    const content = messages[0]?.["content"] as Record<string, unknown>[]
    expect(content[0]?.["type"]).toBe("image")
  })

  it("generates images through a generic OpenAI-compatible gateway", async () => {
    const { fetchImpl, calls } = captureFetch({
      data: [{ b64_json: Buffer.from([9, 8, 7]).toString("base64") }],
    })
    const adapters = createMediaAdapters({
      env: runtimeEnv(),
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })
    expect(adapters.image?.model).toBe("company-image")

    const result = await adapters.image?.generate({ prompt: "画一只猫", count: 1 })
    expect(result?.images).toHaveLength(1)
    expect(Array.from(result?.images[0]?.bytes ?? [])).toEqual([9, 8, 7])
    const call = firstCall(calls)
    expect(call.url).toBe("https://gw.example.com/v1/images/generations")
    expect((call.init.headers as Record<string, string>)["authorization"]).toBe("Bearer gw-1")
    expect(parseBody(call)["response_format"]).toBe("b64_json")
  })
})
