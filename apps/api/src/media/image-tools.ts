/**
 * 图片理解 / 图片生成工具。
 *
 * 同一套执行逻辑同时暴露给：
 * - 管家层：`ButlerExtraTool`（每轮按 projectId 解析 workspace）
 * - 任务层：pi `AgentTool`（按任务 cwd 工作）
 *
 * 来源只允许附件 ID 或工作区相对路径；不访问公网 URL。
 */
import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { extname, isAbsolute, resolve, sep } from "node:path"
import type { AgentTool, AgentToolResult } from "@butler/pi-agent"
import type { MediaAdapters } from "@butler/adapters"
import type { ImageBytes } from "@butler/ports/core/media.js"
import type { ButlerExtraTool, ButlerTurnInput } from "@butler/runtime/butler/butler-runtime.js"
import type { ButlerToolSpec } from "@butler/runtime/butler/model-port.js"
import type { AttachmentService } from "../wechat/attachment-service.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import type { MediaBudgetService } from "./media-budget.js"

const DEFAULT_MAX_INPUT_BYTES = 10 * 1024 * 1024
const DEFAULT_OUTPUT_DIR = "outputs/images"
const MAX_GENERATE_COUNT = 4
const DEFAULT_QUESTION = "请详细描述这张图片的内容；如果有文字，请原样提取。"

const EXT_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
}

const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp"])

export interface ImageToolsBundle {
  readonly butlerTools: (input: ButlerTurnInput) => readonly ButlerExtraTool[]
  readonly taskTools: (input: {
    readonly cwd: string
    readonly taskId: string
    readonly projectId?: string
  }) => readonly AgentTool[]
}

export interface ImageToolsOptions {
  readonly env: NodeJS.ProcessEnv
  readonly media: MediaAdapters
  readonly projects: Readonly<Record<string, string>>
  readonly attachmentService: AttachmentService | null
  /** 提供时生成图片额外存一份到 artifacts/generated，便于按 artifactId 发送/清理。 */
  readonly artifactService?: ArtifactService | null
  /** 提供时做媒体预算闸门与用量记录。 */
  readonly budget?: MediaBudgetService
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

interface ToolDeps {
  readonly env: NodeJS.ProcessEnv
  readonly media: MediaAdapters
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
  | { readonly ok: true; readonly image: ImageBytes }
  | { readonly ok: false; readonly reason: string }

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function normalizeMime(raw: string): string {
  const base = (raw.split(";")[0] ?? "").trim().toLowerCase()
  return base === "image/jpg" ? "image/jpeg" : base
}

function detectMime(bytes: Uint8Array, fallback: string): string {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png"
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }
  return fallback
}

function resolveMaxInputBytes(env: NodeJS.ProcessEnv): number {
  const raw = envTrim(env, "BUTLER_V5_IMAGE_MAX_INPUT_BYTES")
  if (raw === "") return DEFAULT_MAX_INPUT_BYTES
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_INPUT_BYTES
}

async function safeWorkspacePath(
  root: string,
  relativePath: string,
): Promise<{ readonly ok: true; readonly abs: string } | { readonly ok: false; readonly reason: string }> {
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

async function readSourceImage(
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
    if (!ALLOWED_MIME.has(mimeType)) {
      return { ok: false, reason: `不支持的图片类型：${loaded.record.mimeType}` }
    }
    if (loaded.bytes.byteLength > deps.maxInputBytes) {
      return { ok: false, reason: `图片超过大小上限（${deps.maxInputBytes} 字节）` }
    }
    return {
      ok: true,
      image: {
        bytes: new Uint8Array(loaded.bytes),
        mimeType: detectMime(loaded.bytes, mimeType),
      },
    }
  }

  const ext = extname(path).toLowerCase()
  const extMime = EXT_MIME[ext]
  if (extMime === undefined) {
    return { ok: false, reason: `不支持的图片扩展名：${ext || "（无）"}` }
  }
  const safe = await safeWorkspacePath(cwd, path)
  if (!safe.ok) return safe
  try {
    const bytes = await readFile(safe.abs)
    if (bytes.byteLength > deps.maxInputBytes) {
      return { ok: false, reason: `图片超过大小上限（${deps.maxInputBytes} 字节）` }
    }
    return {
      ok: true,
      image: { bytes: new Uint8Array(bytes), mimeType: detectMime(bytes, extMime) },
    }
  } catch (error) {
    return {
      ok: false,
      reason: `读取图片失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function resolveOutputDir(
  env: NodeJS.ProcessEnv,
  cwd: string,
): { readonly ok: true; readonly abs: string } | { readonly ok: false; readonly reason: string } {
  const configured = envTrim(env, "BUTLER_V5_IMAGE_OUTPUT_DIR") || DEFAULT_OUTPUT_DIR
  if (isAbsolute(configured)) return { ok: false, reason: "输出目录必须是工作区相对路径" }
  const root = resolve(cwd)
  const abs = resolve(root, configured)
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    return { ok: false, reason: "输出目录越出工作区" }
  }
  return { ok: true, abs }
}

function extensionForMime(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg"
    case "image/webp":
      return "webp"
    default:
      return "png"
  }
}

function toPosixRelative(cwd: string, abs: string): string {
  const root = resolve(cwd)
  const rel = abs.startsWith(`${root}${sep}`) ? abs.slice(root.length + 1) : abs
  return rel.split(sep).join("/")
}

async function runUnderstand(deps: ToolDeps, cwd: string, raw: Record<string, unknown>): Promise<string> {
  const vision = deps.media.vision
  if (vision === undefined) return "[error] 图片理解未配置"
  const source = await readSourceImage(deps, cwd, raw)
  if (!source.ok) return `[error] ${source.reason}`
  const question =
    typeof raw["question"] === "string" && raw["question"].trim() !== ""
      ? raw["question"].trim()
      : DEFAULT_QUESTION
  try {
    const result = await vision.understand({ prompt: question, images: [source.image] })
    return result.text
  } catch (error) {
    return `[error] 图片理解失败：${error instanceof Error ? error.message : String(error)}`
  }
}

async function runGenerate(
  deps: ToolDeps,
  cwd: string,
  raw: Record<string, unknown>,
  scope: BudgetScope,
): Promise<string> {
  const imagePort = deps.media.image
  if (imagePort === undefined) return "[error] 图片生成未配置"
  const prompt = typeof raw["prompt"] === "string" ? raw["prompt"].trim() : ""
  if (prompt === "") return "[error] prompt is required"

  const aspectRatio =
    typeof raw["aspectRatio"] === "string" && raw["aspectRatio"].trim() !== ""
      ? raw["aspectRatio"].trim()
      : undefined
  const countRaw = raw["count"]
  const count =
    typeof countRaw === "number" && Number.isFinite(countRaw)
      ? Math.min(MAX_GENERATE_COUNT, Math.max(1, Math.floor(countRaw)))
      : 1

  const referenceId =
    typeof raw["referenceAttachmentId"] === "string" ? raw["referenceAttachmentId"].trim() : ""
  const referencePath = typeof raw["referencePath"] === "string" ? raw["referencePath"].trim() : ""
  let reference: ImageBytes | undefined
  if (referenceId !== "" && referencePath !== "") {
    return "[error] referenceAttachmentId 与 referencePath 只能提供一个"
  }
  if (referenceId !== "" || referencePath !== "") {
    const source = await readSourceImage(
      deps,
      cwd,
      referenceId !== "" ? { attachmentId: referenceId } : { path: referencePath },
    )
    if (!source.ok) return `[error] ${source.reason}`
    reference = source.image
  }

  const dir = resolveOutputDir(deps.env, cwd)
  if (!dir.ok) return `[error] ${dir.reason}`

  const budgetCheck = deps.budget?.check({
    scopeId: scope.scopeId,
    kind: "image",
    model: imagePort.model,
    units: count,
  })
  if (budgetCheck !== undefined && !budgetCheck.ok) return `[error] ${budgetCheck.reason}`

  try {
    const result = await imagePort.generate({
      prompt,
      ...(aspectRatio === undefined ? {} : { aspectRatio }),
      count,
      ...(reference === undefined ? {} : { reference }),
    })
    deps.budget?.record({
      scopeId: scope.scopeId,
      kind: "image",
      model: imagePort.model,
      units: result.images.length,
      conversationId: scope.conversationId ?? null,
      taskId: scope.taskId ?? null,
    })
    await mkdir(dir.abs, { recursive: true, mode: 0o700 })
    const written: string[] = []
    const lines: string[] = []
    try {
      for (const image of result.images) {
        const mimeType = detectMime(image.bytes, image.mimeType)
        const name = `${Date.now()}-${randomUUID().slice(0, 8)}.${extensionForMime(mimeType)}`
        const abs = resolve(dir.abs, name)
        await writeFile(abs, image.bytes, { mode: 0o600 })
        written.push(abs)
        const relative = toPosixRelative(cwd, abs)
        let line = `- ${relative}`
        if (deps.artifactService) {
          try {
            const saved = await deps.artifactService.save({
              source: "generated",
              filename: name,
              mimeType,
              bytes: image.bytes,
              projectId: scope.projectId ?? null,
              metadata: { prompt, workspacePath: relative },
            })
            if (saved.ok) {
              line += `（artifactId=${saved.record.id}）`
            } else {
              deps.logger?.warn("[image-tools] artifact save failed", { reason: saved.reason })
            }
          } catch (error) {
            deps.logger?.warn("[image-tools] artifact save threw", { error })
          }
        }
        lines.push(line)
      }
    } catch (error) {
      await Promise.all(written.map((path) => rm(path, { force: true }).catch(() => undefined)))
      throw error
    }
    if (lines.length === 0) return "[error] 图片生成未返回图片"
    return `已生成 ${lines.length} 张图片：\n${lines.join("\n")}`
  } catch (error) {
    return `[error] 图片生成失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const UNDERSTAND_SPEC: ButlerToolSpec = {
  name: "image_understand",
  description:
    "理解附件或工作区里的图片（截图、照片、设计稿），返回文字描述。用户发来图片并问“这是什么/帮我看看”时使用。attachmentId 与 path 二选一。",
  parameters: {
    type: "object",
    properties: {
      attachmentId: { type: "string", description: "微信附件的 attachmentId" },
      path: { type: "string", description: "相对项目工作区的图片路径" },
      question: { type: "string", description: "想了解的问题，缺省时描述图片并提取文字" },
    },
  },
}

const GENERATE_SPEC: ButlerToolSpec = {
  name: "image_generate",
  description:
    "根据文字生成图片并写入工作区 outputs/images/。需要海报、示意图、配图时使用。可传一张参考图。",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "画面描述" },
      aspectRatio: { type: "string", description: "宽高比，如 1:1、16:9、3:4" },
      count: { type: "number", description: "生成数量，1-4，默认 1" },
      referenceAttachmentId: { type: "string", description: "可选参考图附件 ID" },
      referencePath: { type: "string", description: "可选参考图工作区相对路径" },
    },
    required: ["prompt"],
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
        return textResult(
          `[error] ${error instanceof Error ? error.message : String(error)}`,
          true,
        )
      }
    },
  }
}

/** 开关：显式 0/false/off/no 关闭；默认只要存在任一端口就开启。 */
export function isImageToolsEnabled(env: NodeJS.ProcessEnv, media: MediaAdapters): boolean {
  const raw = envTrim(env, "BUTLER_V5_IMAGE_ENABLED").toLowerCase()
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false
  return media.vision !== undefined || media.image !== undefined
}

export function createImageTools(options: ImageToolsOptions): ImageToolsBundle {
  const deps: ToolDeps = {
    env: options.env,
    media: options.media,
    attachmentService: options.attachmentService,
    ...(options.artifactService === undefined ? {} : { artifactService: options.artifactService }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    maxInputBytes: resolveMaxInputBytes(options.env),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  }
  const enabled = isImageToolsEnabled(options.env, options.media)

  return {
    butlerTools(input) {
      if (!enabled || input.projectId === undefined) return []
      const cwd = options.projects[input.projectId]
      if (cwd === undefined) return []
      const tools: ButlerExtraTool[] = []
      if (options.media.vision !== undefined) {
        tools.push({
          spec: UNDERSTAND_SPEC,
          async execute(raw) {
            return await runUnderstand(deps, cwd, raw)
          },
        })
      }
      if (options.media.image !== undefined) {
        tools.push({
          spec: GENERATE_SPEC,
          async execute(raw) {
            return await runGenerate(deps, cwd, raw, {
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
      if (options.media.vision !== undefined) {
        tools.push(makeAgentTool(UNDERSTAND_SPEC, (raw) => runUnderstand(deps, input.cwd, raw)))
      }
      if (options.media.image !== undefined) {
        tools.push(
          makeAgentTool(GENERATE_SPEC, (raw) =>
            runGenerate(deps, input.cwd, raw, {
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
