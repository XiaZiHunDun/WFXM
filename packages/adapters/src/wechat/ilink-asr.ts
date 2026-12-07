import { readFileSync } from "node:fs"
import { createSpeechAdapters } from "../media/minimax-speech.js"
import type { ILinkResult } from "./ilink-protocol.js"

export const DASHSCOPE_ASR_URL =
  "https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription"

export type TranscribeDashscopeInput = {
  readonly bytes: Buffer
  readonly format: "wav" | "mp3" | "silk" | string
  readonly apiKey: string
  readonly fetch: typeof fetch
  readonly endpoint?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined
  }
  return value as Record<string, unknown>
}

function transcriptFromBody(parsed: Record<string, unknown>): string {
  const output = asRecord(parsed["output"])
  if (output) {
    const text = output["text"]
    if (typeof text === "string" && text.trim()) return text.trim()
  }
  const direct = parsed["text"]
  return typeof direct === "string" ? direct.trim() : ""
}

/**
 * File ASR against DashScope. Silk is refused: WeChat voice needs a
 * decoder we do not ship; use `voice_item.text` or inject transcribeVoice.
 */
export async function transcribeDashscopeFile(
  input: TranscribeDashscopeInput,
): Promise<ILinkResult<string>> {
  const format = input.format.trim().toLowerCase()
  if (format === "silk" || format === "slk") {
    return { ok: false, reason: "silk decode is not bundled" }
  }
  const endpoint = input.endpoint ?? DASHSCOPE_ASR_URL
  try {
    const res = await input.fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "paraformer-v2",
        input: {
          format,
          audio_data: input.bytes.toString("base64"),
        },
      }),
    })
    const raw = await res.text()
    if (!res.ok) return { ok: false, reason: `asr HTTP ${res.status}: ${raw.slice(0, 200)}` }
    const parsed: unknown = JSON.parse(raw)
    const rec = asRecord(parsed)
    if (!rec) return { ok: false, reason: "asr response is not a JSON object" }
    const text = transcriptFromBody(rec)
    if (!text) return { ok: false, reason: "asr response has no text" }
    return { ok: true, value: text }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

export function makeTranscribeVoice(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
  return async (path: string): Promise<ILinkResult<string>> => {
    const apiKey = (env["DASHSCOPE_API_KEY"] ?? "").trim()
    if (!apiKey) return { ok: false, reason: "DASHSCOPE_API_KEY unset" }
    const lower = path.toLowerCase()
    const format = lower.endsWith(".mp3") ? "mp3" : lower.endsWith(".wav") ? "wav" : "silk"
    let bytes: Buffer
    try {
      bytes = readFileSync(path)
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
    return transcribeDashscopeFile({ bytes, format, apiKey, fetch: fetchImpl })
  }
}

const MINIMAX_EXT_MIME: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".aiff": "audio/aiff",
  ".aif": "audio/aiff",
}

/** MiniMax ASR 只支持带容器的音频；微信 .silk 直接视为不支持。 */
async function transcribeMinimaxFile(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  path: string,
): Promise<ILinkResult<string>> {
  const adapters = createSpeechAdapters({ env, fetch: fetchImpl })
  const recognition = adapters.recognition
  if (recognition === undefined) return { ok: false, reason: "minimax speech not configured" }
  const dot = path.lastIndexOf(".")
  const mimeType = dot < 0 ? undefined : MINIMAX_EXT_MIME[path.slice(dot).toLowerCase()]
  if (mimeType === undefined)
    return { ok: false, reason: "minimax asr does not support this format" }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(readFileSync(path))
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
  try {
    const result = await recognition.transcribe({ audio: { bytes, mimeType } })
    return { ok: true, value: result.text }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 入站语音转写：优先 MiniMax ASR，失败（未配置/格式不支持/请求失败）回落到
 * 现有 DashScope 链路。`BUTLER_V5_SPEECH_ASR_PREFER=dashscope` 可强制走旧链路。
 */
export function makeTranscribeVoiceWithFallback(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): (path: string) => Promise<ILinkResult<string>> {
  const fallback = makeTranscribeVoice(env, fetchImpl)
  return async (path: string): Promise<ILinkResult<string>> => {
    const prefer = (env["BUTLER_V5_SPEECH_ASR_PREFER"] ?? "minimax").trim().toLowerCase()
    const disabled = ["0", "false", "off", "no", "dashscope"].includes(
      (env["BUTLER_V5_SPEECH_ENABLED"] ?? "").trim().toLowerCase(),
    )
    if (!disabled && prefer !== "dashscope") {
      const result = await transcribeMinimaxFile(env, fetchImpl, path)
      if (result.ok) return result
    }
    return fallback(path)
  }
}
