import { describe, expect, it, vi } from "vitest"
import { LLMRequestError } from "../llm/http-retry.js"
import { createSpeechAdapters } from "./minimax-speech.js"

interface CapturedRequest {
  readonly url: string
  readonly init: RequestInit
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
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

const ENV = { MINIMAX_API_KEY: "test-key", MINIMAX_BASE_URL: "https://api.test/v1" }

describe("createSpeechAdapters", () => {
  it("无 key 时不构造端口", () => {
    const adapters = createSpeechAdapters({ env: {} })
    expect(adapters.synthesis).toBeUndefined()
    expect(adapters.recognition).toBeUndefined()
  })

  it("TTS 请求 t2a_v2 并解码 hex 音频", async () => {
    const { fetchImpl, calls } = captureFetch({
      data: { audio: "0011ff", status: 2 },
      extra_info: { audio_length: 9900 },
      base_resp: { status_code: 0, status_msg: "success" },
    })
    const adapters = createSpeechAdapters({
      env: { ...ENV, MINIMAX_SPEECH_VOICE: "male-qn-qingse" },
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })
    expect(adapters.synthesis?.model).toBe("speech-2.8-hd")

    const result = await adapters.synthesis?.synthesize({ text: "你好" })

    expect(result?.audio.mimeType).toBe("audio/mpeg")
    expect([...(result?.audio.bytes ?? [])]).toEqual([0x00, 0x11, 0xff])
    expect(result?.durationMs).toBe(9900)
    expect(calls[0]?.url).toBe("https://api.test/v1/t2a_v2")
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>
    expect(body["text"]).toBe("你好")
    expect(body["output_format"]).toBe("hex")
    const voice = body["voice_setting"] as Record<string, unknown>
    expect(voice["voice_id"]).toBe("male-qn-qingse")
    const audio = body["audio_setting"] as Record<string, unknown>
    expect(audio["format"]).toBe("mp3")
    expect(audio["sample_rate"]).toBe(32000)
  })

  it("TTS base_resp 非 0 时报错", async () => {
    const { fetchImpl } = captureFetch({
      data: { audio: "" },
      base_resp: { status_code: 1004, status_msg: "invalid api key" },
    })
    const adapters = createSpeechAdapters({ env: ENV, fetch: fetchImpl, maxRetries: 0 })
    await expect(adapters.synthesis?.synthesize({ text: "你好" })).rejects.toThrow(
      "invalid api key",
    )
  })

  it("TTS 非法 hex 音频报错", async () => {
    const { fetchImpl } = captureFetch({ data: { audio: "zz" }, base_resp: { status_code: 0 } })
    const adapters = createSpeechAdapters({ env: ENV, fetch: fetchImpl, maxRetries: 0 })
    await expect(adapters.synthesis?.synthesize({ text: "你好" })).rejects.toThrow("非法音频")
  })

  it("TTS 429 后有限重试成功", async () => {
    let attempt = 0
    const calls: CapturedRequest[] = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      attempt += 1
      if (attempt === 1) return jsonResponse({ error: "rate limit" }, 429)
      return jsonResponse({ data: { audio: "00" }, base_resp: { status_code: 0 } })
    }) as unknown as typeof fetch
    const adapters = createSpeechAdapters({
      env: ENV,
      fetch: fetchImpl,
      maxRetries: 1,
      retryDelayMs: 0,
    })
    const result = await adapters.synthesis?.synthesize({ text: "你好" })
    expect(result?.audio.bytes.byteLength).toBe(1)
    expect(calls).toHaveLength(2)
  })

  it("TTS 超时映射为 timeout 错误", async () => {
    const fetchImpl = vi.fn(async () => {
      const error = new Error("aborted")
      error.name = "AbortError"
      throw error
    }) as unknown as typeof fetch
    const adapters = createSpeechAdapters({
      env: ENV,
      fetch: fetchImpl,
      maxRetries: 0,
      retryDelayMs: 0,
    })
    await expect(adapters.synthesis?.synthesize({ text: "你好" })).rejects.toMatchObject({
      code: "timeout",
    })
  })

  it("ASR 用 multipart 上传并返回文本", async () => {
    const { fetchImpl, calls } = captureFetch({ text: "你好世界", duration: 2.5 })
    const adapters = createSpeechAdapters({ env: ENV, fetch: fetchImpl, maxRetries: 0 })

    const result = await adapters.recognition?.transcribe({
      audio: { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" },
      language: "zh",
    })

    expect(result?.text).toBe("你好世界")
    expect(result?.durationSeconds).toBe(2.5)
    expect(calls[0]?.url).toBe("https://api.test/v1/speech_to_text")
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers["authorization"]).toBe("Bearer test-key")
    expect(headers["language"]).toBe("zh")
    const body = calls[0]?.init.body
    expect(body).toBeInstanceOf(FormData)
    const form = body as FormData
    expect(form.get("model")).toBe("asr-1.0")
    const file = form.get("file")
    expect(file).toBeInstanceOf(Blob)
    expect((file as File).name).toBe("audio.mp3")
  })

  it("ASR 4xx 不重试并抛出 provider_4xx", async () => {
    const calls: CapturedRequest[] = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return jsonResponse({ error: { message: "sensitive content" } }, 422)
    }) as unknown as typeof fetch
    const adapters = createSpeechAdapters({ env: ENV, fetch: fetchImpl, maxRetries: 2 })
    const error = await adapters.recognition
      ?.transcribe({ audio: { bytes: new Uint8Array([1]), mimeType: "audio/wav" } })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(LLMRequestError)
    expect((error as LLMRequestError).code).toBe("provider_4xx")
    expect(calls).toHaveLength(1)
  })

  it("ASR 拒绝不支持的音频格式与超限音频", async () => {
    const { fetchImpl, calls } = captureFetch({ text: "x" })
    const adapters = createSpeechAdapters({
      env: { ...ENV, BUTLER_V5_SPEECH_MAX_INPUT_BYTES: "2" },
      fetch: fetchImpl,
      maxRetries: 0,
    })
    await expect(
      adapters.recognition?.transcribe({
        audio: { bytes: new Uint8Array([1]), mimeType: "audio/silk" },
      }),
    ).rejects.toThrow("不支持")
    await expect(
      adapters.recognition?.transcribe({
        audio: { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" },
      }),
    ).rejects.toThrow("大小上限")
    expect(calls).toHaveLength(0)
  })
})
