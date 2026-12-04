/**
 * R8.x.21 — `send_wechat_file`: send a workspace file back to the
 * current WeChat user. Parent butler only; not an ALLOWED_CAPABILITY.
 */
import { readFileSync, statSync } from "node:fs"
import { basename } from "node:path"
import {
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_WECHAT_CDN_BASE_URL,
  sendOutboundMedia,
  type ILinkResult,
} from "@butler/adapters"
import { makeToolName, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { resolveUnderWorkspace, workspaceRootFrom } from "../project/workspace-tools.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"

type SendWechatMediaFn = (input: {
  readonly to: string
  readonly fileName: string
  readonly plaintext: Buffer
  readonly caption?: string
  readonly contextToken?: string
}) => Promise<ILinkResult<{ readonly clientId: string; readonly kind: "image" | "file" }>>

export interface SendWechatIncidentInput {
  readonly summary: string
  readonly detail?: Readonly<Record<string, unknown>>
  readonly toolName?: string
}

/** 返回 `IN-XXXXXX` 问题编号；返回 null 表示未配置记录能力。 */
export type SendWechatIncidentRecorder = (
  input: SendWechatIncidentInput,
) => Promise<string | null>

export interface SendWechatFileContext {
  readonly workspaceRoot?: string
  readonly wechatUserId?: string
  readonly wechatContextToken?: string
  readonly sendWechatMedia?: SendWechatMediaFn
  readonly env?: NodeJS.ProcessEnv
  /** 当前用户原始消息；确认门用它判断用户是否真的说了「确认发送」。 */
  readonly userText?: string
  /** 审批恢复路径：owner 已通过审批，可直接发送。 */
  readonly ownerConfirmed?: boolean
  /** 提供时支持用 artifactId 发送统一产物库里的文件。 */
  readonly artifactService?: ArtifactService | null
  /** Phase 1：媒体失败时记录问题编号，随可读原因返回给用户。 */
  readonly recordIncident?: SendWechatIncidentRecorder
}

// D60 T4.3 (audit #1 F-16/F-28/F-29): upper-bound cap on operator-supplied
// media-size env vars. Without this, an operator typo
// (e.g. WECHAT_MEDIA_MAX_BYTES=999999999999) bypasses the gate entirely.
const MAX_MEDIA_BYTES_CAP = 100 * 1024 * 1024

function mediaMaxBytes(env: NodeJS.ProcessEnv): number {
  const raw = Number(env["WECHAT_MEDIA_MAX_BYTES"] ?? 8 * 1024 * 1024)
  if (!Number.isFinite(raw) || raw <= 0) return 8 * 1024 * 1024
  return Math.min(raw, MAX_MEDIA_BYTES_CAP)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} 字节`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 可选发送前确认：`BUTLER_V5_SEND_FILE_CONFIRM=1` 时必须收到用户的确认话术。 */
function confirmRequired(env: NodeJS.ProcessEnv): boolean {
  const raw = (env["BUTLER_V5_SEND_FILE_CONFIRM"] ?? "").trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes"
}

const SEND_CONFIRM_UTTERANCES = new Set(["确认发送", "确认发出", "确认发", "确认", "发吧", "发送"])

/**
 * 判断当前用户消息是否是明确的发送确认。必须由服务端从原始入站消息读取，
 * 不能信任模型自己填的 `confirm` 参数（验收 A16：模型自行 confirm=true 绕过）。
 */
export function isSendConfirmationUtterance(text: string | undefined): boolean {
  if (!text) return false
  const normalized = text
    .trim()
    .replace(/[。！!，,、\s]+$/u, "")
    .trim()
  return SEND_CONFIRM_UTTERANCES.has(normalized)
}

function defaultSendWechatMedia(env: NodeJS.ProcessEnv): SendWechatMediaFn | undefined {
  const token = (env["WECHAT_TOKEN"] ?? "").trim()
  if (!token) return undefined
  const baseUrl = (env["WECHAT_BASE_URL"] ?? env["ILINK_BASE_URL"] ?? DEFAULT_ILINK_BASE_URL).trim()
  const cdnBaseUrl = (env["WECHAT_CDN_BASE_URL"] ?? DEFAULT_WECHAT_CDN_BASE_URL).trim()
  const maxBytes = mediaMaxBytes(env)
  return (input) =>
    sendOutboundMedia(
      { baseUrl, token },
      {
        to: input.to,
        fileName: input.fileName,
        plaintext: input.plaintext,
        cdnBaseUrl,
        maxBytes,
        ...(input.caption ? { caption: input.caption } : {}),
        ...(input.contextToken ? { contextToken: input.contextToken } : {}),
      },
    )
}

export function makeSendWechatFileTool(ctx: SendWechatFileContext = {}): ToolDefinition {
  return {
    name: makeToolName("send_wechat_file"),
    risk: "medium",
    async run(
      args: Record<string, unknown>,
    ): Promise<
      | { readonly ok: true; readonly output: unknown }
      | { readonly ok: false; readonly reason: string }
    > {
      const wechatUserId = ctx.wechatUserId?.trim() ?? ""
      if (!wechatUserId) return { ok: false, reason: "no wechat recipient on this turn" }
      const rawPath = args["path"]
      const rawArtifactId = args["artifactId"]
      const path = typeof rawPath === "string" ? rawPath.trim() : ""
      const artifactId = typeof rawArtifactId === "string" ? rawArtifactId.trim() : ""
      if ((path === "") === (artifactId === "")) {
        return { ok: false, reason: "path 与 artifactId 必须且只能提供一个" }
      }
      const captionRaw = args["caption"]
      const caption = typeof captionRaw === "string" ? captionRaw.trim() : ""
      const env = ctx.env ?? process.env
      const maxBytes = mediaMaxBytes(env)

      let filePath: string
      let fileName: string
      if (artifactId !== "") {
        if (!ctx.artifactService) return { ok: false, reason: "artifact store is not available" }
        const found = await ctx.artifactService.resolvePath(artifactId)
        if (found === null) return { ok: false, reason: `artifact not found: ${artifactId}` }
        filePath = found.absPath
        fileName = found.record.filename
      } else {
        const resolved = resolveUnderWorkspace(workspaceRootFrom(ctx), path)
        if (!resolved.ok) return resolved
        filePath = resolved.path
        fileName = basename(resolved.path)
      }

      try {
        const st = statSync(filePath)
        if (!st.isFile()) return { ok: false, reason: "path is not a file" }
        if (st.size > maxBytes) {
          return {
            ok: false,
            reason: `文件大小 ${formatSize(st.size)}，超过微信发送上限 ${formatSize(maxBytes)}`,
          }
        }
        if (confirmRequired(env)) {
          const confirmed =
            ctx.ownerConfirmed === true || isSendConfirmationUtterance(ctx.userText)
          if (!confirmed) {
            return {
              ok: false,
              reason: `即将发送 ${fileName}（${formatSize(st.size)}）。确认发送请回复「确认发送」。`,
            }
          }
        }
        const plaintext = readFileSync(filePath)
        const send = ctx.sendWechatMedia ?? defaultSendWechatMedia(env)
        if (!send) return { ok: false, reason: "WECHAT_TOKEN is not configured" }
        let lastReason = ""
        // 失败重试一次；只重试网络/上游失败，不做无限重试。
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const sent = await send({
            to: wechatUserId,
            fileName,
            plaintext,
            ...(caption ? { caption } : {}),
            ...(ctx.wechatContextToken ? { contextToken: ctx.wechatContextToken } : {}),
          })
          if (sent.ok) {
            const label = sent.value.kind === "image" ? "图片" : "文件"
            return { ok: true, output: `已发送${label} ${fileName}` }
          }
          lastReason = sent.reason
          // 运维可见：媒体发送失败不再只表现为“没卡片”，每次尝试都留痕。
          // eslint-disable-next-line no-console -- operator-facing retry log
          console.warn(
            `[send-wechat-file] send failed (attempt ${attempt}/2): ${lastReason}`,
          )
          if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 300))
        }
        // eslint-disable-next-line no-console -- operator-facing failure log
        console.warn(`[send-wechat-file] send failed after retries: ${lastReason}`)
        const baseReason = `发送失败（已重试 1 次）：${lastReason}`
        const incidentId =
          ctx.recordIncident === undefined
            ? null
            : await ctx
                .recordIncident({
                  summary: "文件发送失败",
                  detail: { fileSize: st.size, retryCount: 1 },
                  toolName: "send_wechat_file",
                })
                .catch(() => null)
        return {
          ok: false,
          reason: incidentId ? `问题编号：${incidentId}\n${baseReason}` : baseReason,
        }
      } catch (err) {
        const incidentId =
          ctx.recordIncident === undefined
            ? null
            : await ctx
                .recordIncident({
                  summary: "读取或发送文件失败",
                  detail: { retryCount: 0 },
                  toolName: "send_wechat_file",
                })
                .catch(() => null)
        const reason = err instanceof Error ? err.message : String(err)
        return { ok: false, reason: incidentId ? `问题编号：${incidentId}\n${reason}` : reason }
      }
    },
  }
}
