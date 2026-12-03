/**
 * MiniMax 语音能力适配器：语音合成（TTS）与语音识别（ASR）。
 *
 * - TTS：`/v1/t2a_v2` 非流式，hex 编码音频。
 * - ASR：`/v1/speech_to_text` multipart/form-data。
 *
 * 全部 HTTP 走 `postJsonWithRetry`，apps 层只消费端口，不感知协议细节。
 */
import type {
  AudioBytes,
  SpeechAudioFormat,
  SpeechRecognitionPort,
  SpeechSynthesisInput,
  SpeechSynthesisPort,
  SpeechRecognitionInput,
} from "@butler/ports/core/speech.js"
import { postJsonWithRetry } from "../llm/http-retry.js"

export interface SpeechAdapters {
  readonly synthesis?: SpeechSynthesisPort
  readonly recognition?: SpeechRecognitionPort
}

export interface SpeechAdapterOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly maxRetries?: number
  readonly retryDelayMs?: number
}

const DEFAULT_TTS_MODEL = "speech-2.8-hd"
const DEFAULT_VOICE = "male-qn-qingse"
const DEFAULT_SAMPLE_RATE = 32_000
const DEFAULT_BITRATE = 128_000
const DEFAULT_ASR_MODEL = "asr-1.0"
const DEFAULT_ASR_MAX_BYTES = 50 * 1024 * 1024
const MAX_TTS_CHARS = 10_000

interface SpeechConfig {
  readonly key: string
  readonly baseUrl: string
  readonly ttsModel: string
  readonly voice: string
  readonly format: SpeechAudioFormat
  readonly sampleRate: number
  readonly bitrate: number
  readonly asrModel: string
  readonly asrMaxBytes: number
}

interface TtsResponse {
  readonly data?: { readonly audio?: unknown; readonly status?: number }
  readonly extra_info?: { readonly audio_length?: number }
  readonly base_resp?: { readonly status_code?: number; readonly status_msg?: string }
}

interface AsrResponse {
  readonly text?: unknown
  readonly duration?: unknown
}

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

function resolveFormat(raw: string): SpeechAudioFormat {
  const value = raw.toLowerCase()
  if (value === "wav") return "wav"
  if (value === "flac") return "flac"
  return "mp3"
}

function resolveConfig(env: NodeJS.ProcessEnv): SpeechConfig {
  const key = envTrim(env, "MINIMAX_CN_API_KEY") || envTrim(env, "MINIMAX_API_KEY")
  const baseRaw =
    envTrim(env, "MINIMAX_SPEECH_BASE_URL") ||
    envTrim(env, "MINIMAX_BASE_URL") ||
    "https://api.minimaxi.com"
  return {
    key,
    baseUrl: normalizeBaseUrl(baseRaw),
    ttsModel: envTrim(env, "MINIMAX_SPEECH_MODEL") || DEFAULT_TTS_MODEL,
    voice: envTrim(env, "MINIMAX_SPEECH_VOICE") || DEFAULT_VOICE,
    format: resolveFormat(envTrim(env, "MINIMAX_SPEECH_FORMAT")),
    sampleRate: parsePositiveInt(envTrim(env, "MINIMAX_SPEECH_SAMPLE_RATE"), DEFAULT_SAMPLE_RATE),
    bitrate: parsePositiveInt(envTrim(env, "MINIMAX_SPEECH_BITRATE"), DEFAULT_BITRATE),
    asrModel: envTrim(env, "MINIMAX_ASR_MODEL") || DEFAULT_ASR_MODEL,
    asrMaxBytes: parsePositiveInt(
      envTrim(env, "BUTLER_V5_SPEECH_MAX_INPUT_BYTES"),
      DEFAULT_ASR_MAX_BYTES,
    ),
  }
}

function mimeForFormat(format: SpeechAudioFormat): string {
  if (format === "wav") return "audio/wav"
  if (format === "flac") return "audio/flac"
  return "audio/mpeg"
}

function decodeHex(raw: string): Uint8Array {
  const hex = raw.trim()
  if (hex === "" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("语音合成返回了非法音频数据")
  }
  return new Uint8Array(Buffer.from(hex, "hex"))
}

/** ASR 上传需要带扩展名的文件名，provider 靠它判断容器格式。 */
const MIME_EXTENSION: Readonly<Record<string, string>> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/aiff": "aiff",
  "audio/x-aiff": "aiff",
}

function extensionForMime(raw: string): string | undefined {
  const mime = (raw.split(";")[0] ?? "").trim().toLowerCase()
  return MIME_EXTENSION[mime]
}

function createSynthesisPort(
  config: SpeechConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxRetries: number,
  retryDelayMs: number,
): SpeechSynthesisPort {
  return {
    model: config.ttsModel,
    async synthesize(input: SpeechSynthesisInput) {
      const text = input.text.trim()
      if (text === "") throw new Error("text is required")
      if (text.length > MAX_TTS_CHARS) {
        throw new Error(`文本超过 ${MAX_TTS_CHARS} 字符上限`)
      }
      const format = input.format ?? config.format
      const voiceSetting: Record<string, unknown> = {
        voice_id: input.voice?.trim() || config.voice,
      }
      if (input.speed !== undefined) voiceSetting["speed"] = input.speed
      if (input.volume !== undefined) voiceSetting["vol"] = input.volume
      if (input.pitch !== undefined) voiceSetting["pitch"] = input.pitch
      if (input.emotion !== undefined && input.emotion.trim() !== "") {
        voiceSetting["emotion"] = input.emotion.trim()
      }
      const res = await postJsonWithRetry({
        provider: "minimax-speech",
        fetch: fetchImpl,
        url: `${config.baseUrl}/v1/t2a_v2`,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.key}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: config.ttsModel,
            text,
            stream: false,
            voice_setting: voiceSetting,
            audio_setting: {
              sample_rate: config.sampleRate,
              bitrate: config.bitrate,
              format,
              channel: 1,
            },
            output_format: "hex",
          }),
        },
        timeoutMs,
        maxRetries,
        retryDelayMs,
      })
      const data = (await res.json()) as TtsResponse
      const statusCode = data.base_resp?.status_code
      if (statusCode !== undefined && statusCode !== 0) {
        throw new Error(data.base_resp?.status_msg || `语音合成失败：status_code=${statusCode}`)
      }
      const audioHex = data.data?.audio
      if (typeof audioHex !== "string") throw new Error("语音合成返回为空")
      return {
        audio: { bytes: decodeHex(audioHex), mimeType: mimeForFormat(format) },
        model: config.ttsModel,
        ...(typeof data.extra_info?.audio_length === "number"
          ? { durationMs: data.extra_info.audio_length }
          : {}),
      }
    },
  }
}

function createRecognitionPort(
  config: SpeechConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxRetries: number,
  retryDelayMs: number,
): SpeechRecognitionPort {
  return {
    model: config.asrModel,
    async transcribe(input: SpeechRecognitionInput) {
      const audio: AudioBytes = input.audio
      if (audio.bytes.byteLength === 0) throw new Error("音频内容为空")
      if (audio.bytes.byteLength > config.asrMaxBytes) {
        throw new Error(`音频超过大小上限（${config.asrMaxBytes} 字节）`)
      }
      const extension = extensionForMime(audio.mimeType)
      if (extension === undefined) {
        throw new Error(`不支持的音频格式：${audio.mimeType}`)
      }
      const form = new FormData()
      const payload = new Uint8Array(audio.bytes.byteLength)
      payload.set(audio.bytes)
      form.append("model", config.asrModel)
      form.append("file", new Blob([payload], { type: audio.mimeType }), `audio.${extension}`)
      const language = input.language?.trim() ?? ""
      const res = await postJsonWithRetry({
        provider: "minimax-speech",
        fetch: fetchImpl,
        url: `${config.baseUrl}/v1/speech_to_text`,
        init: {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.key}`,
            ...(language === "" ? {} : { language }),
          },
          body: form,
        },
        timeoutMs,
        maxRetries,
        retryDelayMs,
      })
      const data = (await res.json()) as AsrResponse
      const text = typeof data.text === "string" ? data.text.trim() : ""
      if (text === "") throw new Error("语音识别返回为空")
      return {
        text,
        model: config.asrModel,
        ...(typeof data.duration === "number" ? { durationSeconds: data.duration } : {}),
      }
    },
  }
}

/** 只要配置了 MiniMax key 就同时提供 TTS 与 ASR；开关由 apps 层控制。 */
export function createSpeechAdapters(options: SpeechAdapterOptions = {}): SpeechAdapters {
  const env = options.env ?? process.env
  const config = resolveConfig(env)
  if (config.key === "") return {}
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 60_000
  const maxRetries = options.maxRetries ?? 2
  const retryDelayMs = options.retryDelayMs ?? 250
  return {
    synthesis: createSynthesisPort(config, fetchImpl, timeoutMs, maxRetries, retryDelayMs),
    recognition: createRecognitionPort(config, fetchImpl, timeoutMs, maxRetries, retryDelayMs),
  }
}
