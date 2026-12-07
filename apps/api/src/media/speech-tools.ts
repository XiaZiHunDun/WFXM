/**
 * 语音合成 / 语音识别工具。
 *
 * 同一套执行逻辑同时暴露给：
 * - 管家层：`ButlerExtraTool`（每轮按 projectId 解析 workspace）
 * - 任务层：pi `AgentTool`（按任务 cwd 工作）
 *
 * 音频来源只允许附件 ID 或工作区相对路径；生成的音频写入 outputs/audio/，
 * 并额外落入统一产物库，便于 `send_wechat_file` 按 artifactId 发送。
 */
import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { extname, isAbsolute, resolve, sep } from "node:path"
import type { AgentTool, AgentToolResult } from "@butler/pi-agent"
import type { SpeechAdapters } from "@butler/adapters"
import type { AudioBytes, SpeechAudioFormat } from "@butler/ports/core/speech.js"
import type { ButlerExtraTool, ButlerTurnInput } from "@butler/runtime/butler/butler-runtime.js"
import type { ButlerToolSpec } from "@butler/runtime/butler/model-port.js"
import type { AttachmentService } from "../wechat/attachment-service.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import type { MediaBudgetService } from "./media-budget.js"

const DEFAULT_MAX_INPUT_BYTES = 50 * 1024 * 1024
const DEFAULT_OUTPUT_DIR = "outputs/audio"
const DEFAULT_LANGUAGE = ""

const EXT_MIME: Readonly<Record<string, string>> = {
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

const ALLOWED_MIME = new Set(Object.values(EXT_MIME))

export interface SpeechToolsBundle {
  readonly butlerTools: (input: ButlerTurnInput) => readonly ButlerExtraTool[]
  readonly taskTools: (input: {
    readonly cwd: string
    readonly taskId: string
    readonly projectId?: string
  }) => readonly AgentTool[]
}

export interface SpeechToolsOptions {
  readonly env: NodeJS.ProcessEnv
  readonly speech: SpeechAdapters
  readonly projects: Readonly<Record<string, string>>
  readonly attachmentService: AttachmentService | null
  /** 提供时生成音频额外存一份到 artifacts/generated，便于按 artifactId 发送/清理。 */
  readonly artifactService?: ArtifactService | null
  /** 提供时做媒体预算闸门与用量记录。 */
  readonly budget?: MediaBudgetService
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

interface ToolDeps {
  readonly env: NodeJS.ProcessEnv
  readonly speech: SpeechAdapters
  readonly attachmentService: AttachmentService | null
  readonly artifactService?: ArtifactService | null
  readonly budget?: MediaBudgetService
  readonly maxInputBytes: number
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

interface BudgetScope {
  readonly scopeId: string
  readonly conversationId?: string | null
  readonly taskId?: string | null
  /** 产物归属项目；写入 artifacts 时使用（S10）。 */
  readonly projectId?: string | null
}

type SourceResult =
  | { readonly ok: true; readonly audio: AudioBytes }
  | { readonly ok: false; readonly reason: string }

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function normalizeMime(raw: string): string {
  return (raw.split(";")[0] ?? "").trim().toLowerCase()
}

function resolveMaxInputBytes(env: NodeJS.ProcessEnv): number {
  const raw = envTrim(env, "BUTLER_V5_SPEECH_MAX_INPUT_BYTES")
  if (raw === "") return DEFAULT_MAX_INPUT_BYTES
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_INPUT_BYTES
}

function resolveOutputDir(
  env: NodeJS.ProcessEnv,
  cwd: string,
): { readonly ok: true; readonly abs: string } | { readonly ok: false; readonly reason: string } {
  const configured = envTrim(env, "BUTLER_V5_SPEECH_OUTPUT_DIR") || DEFAULT_OUTPUT_DIR
  if (isAbsolute(configured)) return { ok: false, reason: "输出目录必须是工作区相对路径" }
  const root = resolve(cwd)
  const abs = resolve(root, configured)
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    return { ok: false, reason: "输出目录越出工作区" }
  }
  return { ok: true, abs }
}

function toPosixRelative(cwd: string, abs: string): string {
  const root = resolve(cwd)
  const rel = abs.startsWith(`${root}${sep}`) ? abs.slice(root.length + 1) : abs
  return rel.split(sep).join("/")
}

function extensionForMime(mimeType: string): string {
  if (mimeType === "audio/wav") return "wav"
  if (mimeType === "audio/flac") return "flac"
  return "mp3"
}

async function safeWorkspacePath(
  root: string,
  relativePath: string,
): Promise<
  { readonly ok: true; readonly abs: string } | { readonly ok: false; readonly reason: string }
> {
  if (isAbsolute(relativePath)) return { ok: false, reason: "path 必须是工作区相对路径" }
  const realRoot = await realpath(root).catch(() => resolve(root))
  const abs = resolve(realRoot, relativePath)
  if (abs !== realRoot && !abs.startsWith(`${realRoot}${sep}`)) {
    return { ok: false, reason: "path 越出工作区" }
  }
  const realAbs = await realpath(abs).catch(() => abs)
  if (realAbs !== realRoot && !realAbs.startsWith(`${realRoot}${sep}`)) {
    return { ok: false, reason: "path 越出工作区" }
  }
  return { ok: true, abs: realAbs }
}

async function readSourceAudio(
  deps: ToolDeps,
  cwd: string,
  raw: { readonly attachmentId?: unknown; readonly path?: unknown },
): Promise<SourceResult> {
  const attachmentId = typeof raw.attachmentId === "string" ? raw.attachmentId.trim() : ""
  const path = typeof raw.path === "string" ? raw.path.trim() : ""
  if ((attachmentId === "") === (path === "")) {
    return { ok: false, reason: "attachmentId 与 path 必须且只能提供一个" }
  }

  if (attachmentId !== "") {
    if (deps.attachmentService === null) return { ok: false, reason: "附件服务未启用" }
    const loaded = await deps.attachmentService.read(attachmentId)
    if (loaded === null) return { ok: false, reason: `附件不存在：${attachmentId}` }
    const mimeType = normalizeMime(loaded.record.mimeType)
    if (!mimeType.startsWith("audio/") || !ALLOWED_MIME.has(mimeType)) {
      return { ok: false, reason: `不支持的音频类型：${loaded.record.mimeType}` }
    }
    if (loaded.bytes.byteLength > deps.maxInputBytes) {
      return { ok: false, reason: `音频超过大小上限（${deps.maxInputBytes} 字节）` }
    }
    return { ok: true, audio: { bytes: new Uint8Array(loaded.bytes), mimeType } }
  }

  const ext = extname(path).toLowerCase()
  const extMime = EXT_MIME[ext]
  if (extMime === undefined) {
    return { ok: false, reason: `不支持的音频扩展名：${ext || "（无）"}` }
  }
  const safe = await safeWorkspacePath(cwd, path)
  if (!safe.ok) return safe
  try {
    const bytes = await readFile(safe.abs)
    if (bytes.byteLength > deps.maxInputBytes) {
      return { ok: false, reason: `音频超过大小上限（${deps.maxInputBytes} 字节）` }
    }
    return { ok: true, audio: { bytes: new Uint8Array(bytes), mimeType: extMime } }
  } catch (error) {
    return {
      ok: false,
      reason: `读取音频失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function parseFormat(raw: unknown): SpeechAudioFormat | undefined {
  if (typeof raw !== "string") return undefined
  const value = raw.trim().toLowerCase()
  if (value === "mp3" || value === "wav" || value === "flac") return value
  return undefined
}

function parsePositiveNumber(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined
  return raw
}

async function runSynthesize(
  deps: ToolDeps,
  cwd: string,
  raw: Record<string, unknown>,
  scope: BudgetScope,
): Promise<string> {
  const synthesis = deps.speech.synthesis
  if (synthesis === undefined) return "[error] 语音合成未配置"
  const text = typeof raw["text"] === "string" ? raw["text"].trim() : ""
  if (text === "") return "[error] text is required"
  const voice = typeof raw["voice"] === "string" ? raw["voice"].trim() : ""
  const format = parseFormat(raw["format"])
  const speed = parsePositiveNumber(raw["speed"])

  const dir = resolveOutputDir(deps.env, cwd)
  if (!dir.ok) return `[error] ${dir.reason}`

  const budgetCheck = deps.budget?.check({
    scopeId: scope.scopeId,
    kind: "speech",
    model: synthesis.model,
    units: text.length,
  })
  if (budgetCheck !== undefined && !budgetCheck.ok) return `[error] ${budgetCheck.reason}`

  try {
    const result = await synthesis.synthesize({
      text,
      ...(voice === "" ? {} : { voice }),
      ...(format === undefined ? {} : { format }),
      ...(speed === undefined ? {} : { speed }),
    })
    deps.budget?.record({
      scopeId: scope.scopeId,
      kind: "speech",
      model: synthesis.model,
      units: text.length,
      conversationId: scope.conversationId ?? null,
      taskId: scope.taskId ?? null,
    })
    await mkdir(dir.abs, { recursive: true, mode: 0o700 })
    const mimeType = normalizeMime(result.audio.mimeType)
    const name = `${Date.now()}-${randomUUID().slice(0, 8)}.${extensionForMime(mimeType)}`
    const abs = resolve(dir.abs, name)
    await writeFile(abs, result.audio.bytes, { mode: 0o600 })
    const relative = toPosixRelative(cwd, abs)
    let line = `- ${relative}`
    if (deps.artifactService) {
      try {
        const saved = await deps.artifactService.save({
          source: "generated",
          filename: name,
          mimeType,
          bytes: result.audio.bytes,
          projectId: scope.projectId ?? null,
          metadata: {
            voice: voice || "default",
            textPreview: text.slice(0, 200),
            workspacePath: relative,
          },
        })
        if (saved.ok) {
          line += `（artifactId=${saved.record.id}）`
        } else {
          deps.logger?.warn("[speech-tools] artifact save failed", { reason: saved.reason })
        }
      } catch (error) {
        deps.logger?.warn("[speech-tools] artifact save threw", { error })
      }
    }
    return `已生成语音：\n${line}`
  } catch (error) {
    return `[error] 语音合成失败：${error instanceof Error ? error.message : String(error)}`
  }
}

async function runTranscribe(
  deps: ToolDeps,
  cwd: string,
  raw: Record<string, unknown>,
  scope: BudgetScope,
): Promise<string> {
  const recognition = deps.speech.recognition
  if (recognition === undefined) return "[error] 语音识别未配置"
  const source = await readSourceAudio(deps, cwd, raw)
  if (!source.ok) return `[error] ${source.reason}`
  const language =
    typeof raw["language"] === "string" && raw["language"].trim() !== ""
      ? raw["language"].trim()
      : DEFAULT_LANGUAGE
  try {
    const result = await recognition.transcribe({
      audio: source.audio,
      ...(language === "" ? {} : { language }),
    })
    deps.budget?.record({
      scopeId: scope.scopeId,
      kind: "speech",
      model: recognition.model,
      units: result.durationSeconds ?? 0,
      conversationId: scope.conversationId ?? null,
      taskId: scope.taskId ?? null,
    })
    return result.text
  } catch (error) {
    return `[error] 语音识别失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const SYNTHESIZE_SPEC: ButlerToolSpec = {
  name: "speech_synthesize",
  description:
    "把文字合成为语音并写入工作区 outputs/audio/。需要语音播报、配音时使用。可用 voice 指定音色。",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "要合成的文本" },
      voice: { type: "string", description: "可选音色 ID，如 male-qn-qingse" },
      format: { type: "string", description: "音频格式：mp3（默认）、wav、flac" },
      speed: { type: "number", description: "语速，默认 1.0" },
    },
    required: ["text"],
  },
}

const TRANSCRIBE_SPEC: ButlerToolSpec = {
  name: "speech_transcribe",
  description:
    "把附件或工作区里的音频转写为文字。attachmentId 与 path 二选一。用户发来语音或问音频内容时使用。",
  parameters: {
    type: "object",
    properties: {
      attachmentId: { type: "string", description: "微信附件的 attachmentId" },
      path: { type: "string", description: "相对项目工作区的音频路径" },
      language: { type: "string", description: "可选语言标签，如 zh、en；缺省混合识别" },
    },
  },
}

function textResult(text: string, isError = false): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details: { isError }, isError }
}

function makeAgentTool(
  spec: ButlerToolSpec,
  run: (raw: Record<string, unknown>) => Promise<string>,
): AgentTool {
  return {
    name: spec.name,
    label: spec.description,
    description: spec.description,
    parameters: spec.parameters as object,
    async execute(_toolCallId, params) {
      const raw = (params ?? {}) as Record<string, unknown>
      try {
        const text = await run(raw)
        return textResult(text, text.startsWith("[error]"))
      } catch (error) {
        return textResult(`[error] ${error instanceof Error ? error.message : String(error)}`, true)
      }
    },
  }
}

/** 开关：显式 0/false/off/no 关闭；默认只要存在任一端口就开启。 */
export function isSpeechToolsEnabled(env: NodeJS.ProcessEnv, speech: SpeechAdapters): boolean {
  const raw = envTrim(env, "BUTLER_V5_SPEECH_ENABLED").toLowerCase()
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false
  return speech.synthesis !== undefined || speech.recognition !== undefined
}

export function createSpeechTools(options: SpeechToolsOptions): SpeechToolsBundle {
  const deps: ToolDeps = {
    env: options.env,
    speech: options.speech,
    attachmentService: options.attachmentService,
    ...(options.artifactService === undefined ? {} : { artifactService: options.artifactService }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    maxInputBytes: resolveMaxInputBytes(options.env),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  }
  const enabled = isSpeechToolsEnabled(options.env, options.speech)

  return {
    butlerTools(input) {
      if (!enabled || input.projectId === undefined) return []
      const cwd = options.projects[input.projectId]
      if (cwd === undefined) return []
      const tools: ButlerExtraTool[] = []
      if (options.speech.synthesis !== undefined) {
        tools.push({
          spec: SYNTHESIZE_SPEC,
          async execute(raw) {
            return await runSynthesize(deps, cwd, raw, {
              scopeId: input.conversationId,
              conversationId: input.conversationId,
              projectId: input.projectId,
            })
          },
        })
      }
      if (options.speech.recognition !== undefined) {
        tools.push({
          spec: TRANSCRIBE_SPEC,
          async execute(raw) {
            return await runTranscribe(deps, cwd, raw, {
              scopeId: input.conversationId,
              conversationId: input.conversationId,
              projectId: input.projectId,
            })
          },
        })
      }
      return tools
    },
    taskTools(input) {
      if (!enabled) return []
      const tools: AgentTool[] = []
      if (options.speech.synthesis !== undefined) {
        tools.push(
          makeAgentTool(SYNTHESIZE_SPEC, (raw) =>
            runSynthesize(deps, input.cwd, raw, {
              scopeId: input.taskId,
              taskId: input.taskId,
              projectId: input.projectId,
            }),
          ),
        )
      }
      if (options.speech.recognition !== undefined) {
        tools.push(
          makeAgentTool(TRANSCRIBE_SPEC, (raw) =>
            runTranscribe(deps, input.cwd, raw, {
              scopeId: input.taskId,
              taskId: input.taskId,
              projectId: input.projectId,
            }),
          ),
        )
      }
      return tools
    },
  }
}
