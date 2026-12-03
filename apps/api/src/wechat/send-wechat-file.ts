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

export interface SendWechatFileContext {
  readonly workspaceRoot?: string
  readonly wechatUserId?: string
  readonly wechatContextToken?: string
  readonly sendWechatMedia?: SendWechatMediaFn
  readonly env?: NodeJS.ProcessEnv
  /** 提供时支持用 artifactId 发送统一产物库里的文件。 */
  readonly artifactService?: ArtifactService | null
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
        if (st.size > maxBytes) return { ok: false, reason: `file exceeds ${maxBytes} bytes` }
        const plaintext = readFileSync(filePath)
        const send = ctx.sendWechatMedia ?? defaultSendWechatMedia(env)
        if (!send) return { ok: false, reason: "WECHAT_TOKEN is not configured" }
        const sent = await send({
          to: wechatUserId,
          fileName,
          plaintext,
          ...(caption ? { caption } : {}),
          ...(ctx.wechatContextToken ? { contextToken: ctx.wechatContextToken } : {}),
        })
        if (!sent.ok) return sent
        const label = sent.value.kind === "image" ? "图片" : "文件"
        return { ok: true, output: `已发送${label} ${fileName}` }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}
