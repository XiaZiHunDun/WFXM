/**
 * 视频生成工具（任务层）。
 *
 * 视频生成是分钟级异步任务，管家层不阻塞等待；由任务层调用本工具完成
 * 提交 → 轮询 → 下载 → 落盘，任务结束后通过既有任务通知回传用户。
 */
import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { extname, isAbsolute, resolve, sep } from "node:path"
import type { AgentTool, AgentToolResult } from "@butler/pi-agent"
import type { VideoGenerationPort } from "@butler/ports/core/video.js"
import type { ImageBytes } from "@butler/ports/core/media.js"
import type { ButlerToolSpec } from "@butler/runtime/butler/model-port.js"
import type { AttachmentService } from "../wechat/attachment-service.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import type { MediaBudgetService } from "./media-budget.js"

const DEFAULT_OUTPUT_DIR = "outputs/videos"
const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024
const DEFAULT_WECHAT_MAX_BYTES = 8 * 1024 * 1024

const IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
}

const ALLOWED_IMAGE_MIME = new Set(Object.values(IMAGE_EXT_MIME))

export interface VideoToolsBundle {
  readonly taskTools: (input: {
    readonly cwd: string
    readonly taskId: string
    readonly projectId?: string
  }) => readonly AgentTool[]
}

export interface VideoToolsOptions {
  readonly env: NodeJS.ProcessEnv
  readonly video: VideoGenerationPort
  readonly attachmentService: AttachmentService | null
  readonly artifactService?: ArtifactService | null
  /** 提供时做媒体预算闸门与用量记录。 */
  readonly budget?: MediaBudgetService
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

interface BudgetScope {
  readonly scopeId: string
  readonly conversationId?: string | null
  readonly taskId?: string | null
  /** 产物归属项目；写入 artifacts 时使用（S10）。 */
  readonly projectId?: string | null
}

type ImageSourceResult =
  | { readonly ok: true; readonly image: ImageBytes }
  | { readonly ok: false; readonly reason: string }

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function parseIntEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const parsed = Number.parseInt(envTrim(env, key), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function resolveOutputDir(
  env: NodeJS.ProcessEnv,
  cwd: string,
): { readonly ok: true; readonly abs: string } | { readonly ok: false; readonly reason: string } {
  const configured = envTrim(env, "BUTLER_V5_VIDEO_OUTPUT_DIR") || DEFAULT_OUTPUT_DIR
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

async function readSourceImage(
  deps: {
    readonly env: NodeJS.ProcessEnv
    readonly attachmentService: AttachmentService | null
  },
  cwd: string,
  attachmentIdRaw: unknown,
  pathRaw: unknown,
): Promise<ImageSourceResult> {
  const attachmentId = typeof attachmentIdRaw === "string" ? attachmentIdRaw.trim() : ""
  const path = typeof pathRaw === "string" ? pathRaw.trim() : ""
  if (attachmentId === "" && path === "") return { ok: false, reason: "未提供图片" }
  if (attachmentId !== "" && path !== "") {
    return { ok: false, reason: "attachmentId 与 path 只能提供一个" }
  }
  const maxBytes = parseIntEnv(deps.env, "BUTLER_V5_VIDEO_MAX_IMAGE_BYTES", DEFAULT_MAX_IMAGE_BYTES)

  if (attachmentId !== "") {
    if (deps.attachmentService === null) return { ok: false, reason: "附件服务未启用" }
    const loaded = await deps.attachmentService.read(attachmentId)
    if (loaded === null) return { ok: false, reason: `附件不存在：${attachmentId}` }
    const mimeType = (loaded.record.mimeType.split(";")[0] ?? "").trim().toLowerCase()
    if (!ALLOWED_IMAGE_MIME.has(mimeType)) {
      return { ok: false, reason: `不支持的图片类型：${loaded.record.mimeType}` }
    }
    if (loaded.bytes.byteLength > maxBytes) {
      return { ok: false, reason: `图片超过大小上限（${maxBytes} 字节）` }
    }
    return { ok: true, image: { bytes: new Uint8Array(loaded.bytes), mimeType } }
  }

  const extMime = IMAGE_EXT_MIME[extname(path).toLowerCase()]
  if (extMime === undefined) return { ok: false, reason: `不支持的图片扩展名：${extname(path)}` }
  const safe = await safeWorkspacePath(cwd, path)
  if (!safe.ok) return safe
  try {
    const bytes = await readFile(safe.abs)
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: `图片超过大小上限（${maxBytes} 字节）` }
    }
    return { ok: true, image: { bytes: new Uint8Array(bytes), mimeType: extMime } }
  } catch (error) {
    return {
      ok: false,
      reason: `读取图片失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function textResult(text: string, isError = false): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details: { isError }, isError }
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function runGenerate(
  deps: {
    readonly env: NodeJS.ProcessEnv
    readonly video: VideoGenerationPort
    readonly attachmentService: AttachmentService | null
    readonly artifactService?: ArtifactService | null
    readonly budget?: MediaBudgetService
    readonly logger?: { warn(message: string, extra?: unknown): void }
  },
  cwd: string,
  raw: Record<string, unknown>,
  scope: BudgetScope,
  signal?: AbortSignal,
): Promise<string> {
  const prompt = typeof raw["prompt"] === "string" ? raw["prompt"].trim() : ""
  if (prompt === "") return "[error] prompt is required"

  let firstFrame: ImageBytes | undefined
  const hasFirst =
    (typeof raw["firstFrameAttachmentId"] === "string" &&
      raw["firstFrameAttachmentId"].trim() !== "") ||
    (typeof raw["firstFramePath"] === "string" && raw["firstFramePath"].trim() !== "")
  if (hasFirst) {
    const source = await readSourceImage(
      deps,
      cwd,
      raw["firstFrameAttachmentId"],
      raw["firstFramePath"],
    )
    if (!source.ok) return `[error] 首帧图片：${source.reason}`
    firstFrame = source.image
  }

  let lastFrame: ImageBytes | undefined
  const hasLast =
    (typeof raw["lastFrameAttachmentId"] === "string" &&
      raw["lastFrameAttachmentId"].trim() !== "") ||
    (typeof raw["lastFramePath"] === "string" && raw["lastFramePath"].trim() !== "")
  if (hasLast) {
    const source = await readSourceImage(
      deps,
      cwd,
      raw["lastFrameAttachmentId"],
      raw["lastFramePath"],
    )
    if (!source.ok) return `[error] 尾帧图片：${source.reason}`
    lastFrame = source.image
  }

  const durationRaw = raw["durationSeconds"]
  const durationSeconds =
    typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw > 0
      ? Math.floor(durationRaw)
      : undefined
  const resolution =
    typeof raw["resolution"] === "string" && raw["resolution"].trim() !== ""
      ? raw["resolution"].trim()
      : undefined

  const dir = resolveOutputDir(deps.env, cwd)
  if (!dir.ok) return `[error] ${dir.reason}`

  const budgetCheck = deps.budget?.check({
    scopeId: scope.scopeId,
    kind: "video",
    model: deps.video.model,
    units: durationSeconds ?? 6,
  })
  if (budgetCheck !== undefined && !budgetCheck.ok) return `[error] ${budgetCheck.reason}`

  try {
    const job = await deps.video.submit({
      prompt,
      ...(firstFrame === undefined ? {} : { firstFrame }),
      ...(lastFrame === undefined ? {} : { lastFrame }),
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      ...(resolution === undefined ? {} : { resolution }),
    })
    // 提交成功即产生计费，后续轮询失败也保留这次用量。
    deps.budget?.record({
      scopeId: scope.scopeId,
      kind: "video",
      model: deps.video.model,
      units: durationSeconds ?? 6,
      conversationId: scope.conversationId ?? null,
      taskId: scope.taskId ?? null,
    })
    const done = await deps.video.wait({
      taskId: job.taskId,
      ...(signal === undefined ? {} : { signal }),
    })
    const video = await deps.video.download(done.fileId)
    if (signal?.aborted === true) return "[error] 视频生成已取消"

    await mkdir(dir.abs, { recursive: true, mode: 0o700 })
    const extension = video.mimeType === "video/quicktime" ? "mov" : "mp4"
    const name = `${Date.now()}-${randomUUID().slice(0, 8)}.${extension}`
    const abs = resolve(dir.abs, name)
    await writeFile(abs, video.bytes, { mode: 0o600 })
    const relative = toPosixRelative(cwd, abs)
    let line = `- ${relative}`
    if (deps.artifactService) {
      try {
        const saved = await deps.artifactService.save({
          source: "generated",
          filename: name,
          mimeType: video.mimeType,
          bytes: video.bytes,
          projectId: scope.projectId ?? null,
          metadata: { prompt, workspacePath: relative, taskId: job.taskId },
        })
        if (saved.ok) {
          line += `（artifactId=${saved.record.id}）`
        } else {
          deps.logger?.warn("[video-tools] artifact save failed", { reason: saved.reason })
        }
      } catch (error) {
        deps.logger?.warn("[video-tools] artifact save threw", { error })
      }
    }
    const wechatMax = parseIntEnv(deps.env, "WECHAT_MEDIA_MAX_BYTES", DEFAULT_WECHAT_MAX_BYTES)
    const sizeNotice =
      video.bytes.byteLength > wechatMax
        ? `\n视频大小 ${formatMb(video.bytes.byteLength)}，超过微信发送上限 ${formatMb(wechatMax)}，请在任务产物中查看。`
        : ""
    return `已生成视频：\n${line}${sizeNotice}`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (signal?.aborted === true || message.includes("已取消")) return "[error] 视频生成已取消"
    return `[error] 视频生成失败：${message}`
  }
}

const GENERATE_SPEC: ButlerToolSpec = {
  name: "video_generate",
  description:
    "根据文字生成视频（可选首帧/尾帧图片），写入工作区 outputs/videos/。耗时较长，需要在任务层调用。",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "视频画面与运镜描述" },
      firstFrameAttachmentId: { type: "string", description: "可选首帧图片附件 ID" },
      firstFramePath: { type: "string", description: "可选首帧图片工作区相对路径" },
      lastFrameAttachmentId: { type: "string", description: "可选尾帧图片附件 ID" },
      lastFramePath: { type: "string", description: "可选尾帧图片工作区相对路径" },
      durationSeconds: { type: "number", description: "视频时长（秒），默认 6" },
      resolution: { type: "string", description: "分辨率，如 768P、1080P" },
    },
    required: ["prompt"],
  },
}

/** 开关：显式 0/false/off/no 关闭；默认存在视频端口即开启。 */
export function isVideoToolsEnabled(
  env: NodeJS.ProcessEnv,
  video: VideoGenerationPort | undefined,
): boolean {
  const raw = envTrim(env, "BUTLER_V5_VIDEO_ENABLED").toLowerCase()
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false
  return video !== undefined
}

export function createVideoTools(options: VideoToolsOptions): VideoToolsBundle {
  const enabled = isVideoToolsEnabled(options.env, options.video)

  return {
    taskTools(input) {
      if (!enabled) return []
      const tool: AgentTool = {
        name: GENERATE_SPEC.name,
        label: GENERATE_SPEC.description,
        description: GENERATE_SPEC.description,
        parameters: GENERATE_SPEC.parameters as object,
        async execute(_toolCallId, params, signal) {
          const raw = (params ?? {}) as Record<string, unknown>
          try {
            const text = await runGenerate(
              options,
              input.cwd,
              raw,
              {
                scopeId: input.taskId,
                taskId: input.taskId,
                projectId: input.projectId,
              },
              signal,
            )
            return textResult(text, text.startsWith("[error]"))
          } catch (error) {
            return textResult(
              `[error] ${error instanceof Error ? error.message : String(error)}`,
              true,
            )
          }
        },
      }
      return [tool]
    },
  }
}
