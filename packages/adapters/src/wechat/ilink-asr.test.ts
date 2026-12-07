import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { makeTranscribeVoiceWithFallback, transcribeDashscopeFile } from "./ilink-asr.js"

let tempDir = ""

afterEach(async () => {
  if (tempDir !== "") await rm(tempDir, { recursive: true, force: true })
  tempDir = ""
})

describe("transcribeDashscopeFile", () => {
  it("reads transcript from DashScope JSON", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ output: { text: "你好管家" } }), { status: 200 }),
    )
    const result = await transcribeDashscopeFile({
      bytes: Buffer.from("RIFF"),
      format: "wav",
      apiKey: "sk-test",
      fetch: fetchMock as unknown as typeof fetch,
    })
    expect(result).toEqual({ ok: true, value: "你好管家" })
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("dashscope.aliyuncs.com")
  })

  it("refuses silk without a decoder", async () => {
    const result = await transcribeDashscopeFile({
      bytes: Buffer.from("silk"),
      format: "silk",
      apiKey: "sk-test",
      fetch: vi.fn() as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toMatch(/silk/)
  })

  it("returns false when the API errors", async () => {
    const result = await transcribeDashscopeFile({
      bytes: Buffer.from("RIFF"),
      format: "wav",
      apiKey: "sk-test",
      fetch: vi.fn(async () => new Response("fail", { status: 500 })) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
  })
})

describe("makeTranscribeVoiceWithFallback", () => {
  it("优先使用 MiniMax ASR", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "ilink-asr-"))
    const path = join(tempDir, "voice.mp3")
    await writeFile(path, Buffer.from([1, 2, 3]))
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ text: "MiniMax 转写" }), { status: 200 }),
    )
    const transcribe = makeTranscribeVoiceWithFallback(
      {
        MINIMAX_API_KEY: "test-key",
        MINIMAX_BASE_URL: "https://api.test",
        DASHSCOPE_API_KEY: "ds",
      },
      fetchMock as unknown as typeof fetch,
    )

    const result = await transcribe(path)

    expect(result).toEqual({ ok: true, value: "MiniMax 转写" })
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://api.test/v1/speech_to_text")
  })

  it("MiniMax 失败时回落到 DashScope", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "ilink-asr-"))
    const path = join(tempDir, "voice.wav")
    await writeFile(path, Buffer.from("RIFF"))
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes("speech_to_text")) {
        return new Response("bad request", { status: 422 })
      }
      return new Response(JSON.stringify({ output: { text: "DashScope 转写" } }), { status: 200 })
    })
    const transcribe = makeTranscribeVoiceWithFallback(
      {
        MINIMAX_API_KEY: "test-key",
        MINIMAX_BASE_URL: "https://api.test",
        DASHSCOPE_API_KEY: "ds",
      },
      fetchMock as unknown as typeof fetch,
    )

    const result = await transcribe(path)

    expect(result).toEqual({ ok: true, value: "DashScope 转写" })
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("dashscope.aliyuncs.com")
  })
})
