/**
 * 安全缓存清理工具（任务层）。
 *
 * 只允许删除项目 workspace 内、路径中包含缓存目录标记的相对路径；
 * 拒绝绝对路径、`..` 越界、符号链接与 workspace 根本身。
 */
import { lstat, readdir, realpath, rm } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { AgentTool, AgentToolResult } from "@butler/pi-agent"
import type { ButlerToolSpec } from "@butler/runtime/butler/model-port.js"

const CACHE_MARKERS = new Set([".cache", "cache", ".turbo", ".next", ".vite", ".parcel-cache"])

const ENV_KEY = "BUTLER_V5_CACHE_CLEAN_PATHS"

const CLEAN_SPEC: ButlerToolSpec = {
  name: "cache_clean",
  description:
    "清理项目 workspace 内的缓存目录（如 .cache、node_modules/.cache、.turbo）。默认清理常见缓存目录；只允许缓存路径。",
  parameters: {
    type: "object",
    properties: {
      paths: {
        type: "array",
        items: { type: "string" },
        description: "可选：相对 workspace 的缓存目录列表；缺省使用内置常见目录",
      },
    },
  },
}

export interface CacheCleanBundle {
  readonly taskTools: (input: {
    readonly cwd: string
    readonly taskId: string
  }) => readonly AgentTool[]
}

export interface CacheCleanOptions {
  readonly env: NodeJS.ProcessEnv
}

function defaultPaths(env: NodeJS.ProcessEnv): string[] {
  const raw = (env[ENV_KEY] ?? "").trim()
  if (raw !== "") {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "")
  }
  return [".cache", "node_modules/.cache", ".turbo", ".next/cache", ".vite", ".parcel-cache"]
}

function normalizeRelativePath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, "/")
  if (trimmed === "" || isAbsolute(trimmed)) return null
  const segments = trimmed.split("/").filter((segment) => segment !== "" && segment !== ".")
  if (segments.length === 0 || segments.includes("..")) return null
  // 不允许直接删除 workspace 根或整个 node_modules。
  if (segments.length === 1 && segments[0] === "node_modules") return null
  if (!segments.some((segment) => CACHE_MARKERS.has(segment))) return null
  return segments.join("/")
}

async function pathSize(abs: string): Promise<number> {
  const stat = await lstat(abs)
  if (stat.isSymbolicLink()) return 0
  if (!stat.isDirectory()) return stat.size
  const entries = await readdir(abs)
  let total = 0
  for (const entry of entries) {
    total += await pathSize(join(abs, entry)).catch(() => 0)
  }
  return total
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function textResult(text: string, isError = false): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details: { isError }, isError }
}

export function createCacheCleanTools(options: CacheCleanOptions): CacheCleanBundle {
  return {
    taskTools(input) {
      const tool: AgentTool = {
        name: CLEAN_SPEC.name,
        label: CLEAN_SPEC.description,
        description: CLEAN_SPEC.description,
        parameters: CLEAN_SPEC.parameters as object,
        async execute(_toolCallId, params) {
          const raw = (params ?? {}) as Record<string, unknown>
          const requested = Array.isArray(raw["paths"])
            ? raw["paths"].filter((item): item is string => typeof item === "string")
            : defaultPaths(options.env)
          if (requested.length === 0) return textResult("[error] 未提供可清理的缓存路径", true)

          const realRoot = await realpath(input.cwd).catch(() => resolve(input.cwd))
          const cleared: string[] = []
          let freed = 0
          for (const item of requested) {
            const relativePath = normalizeRelativePath(item)
            if (relativePath === null) {
              return textResult(`[error] 拒绝清理非缓存路径：${item}`, true)
            }
            const abs = resolve(realRoot, relativePath)
            if (abs !== realRoot && !abs.startsWith(`${realRoot}${sep}`)) {
              return textResult(`[error] 路径越出工作区：${item}`, true)
            }
            const realAbs = await realpath(abs).catch(() => abs)
            if (realAbs !== realRoot && !realAbs.startsWith(`${realRoot}${sep}`)) {
              return textResult(`[error] 路径越出工作区：${item}`, true)
            }
            const stat = await lstat(realAbs).catch(() => null)
            if (stat === null) continue
            if (stat.isSymbolicLink()) {
              return textResult(`[error] 拒绝清理符号链接：${item}`, true)
            }
            freed += await pathSize(realAbs).catch(() => 0)
            await rm(realAbs, { recursive: true, force: true })
            cleared.push(relative(realRoot, realAbs).split(sep).join("/"))
          }
          if (cleared.length === 0) return textResult("没有可清理的缓存目录。")
          return textResult(
            `已清理 ${cleared.length} 个缓存目录，释放 ${formatMb(freed)}：\n${cleared
              .map((path) => `- ${path}`)
              .join("\n")}`,
          )
        },
      }
      return [tool]
    },
  }
}
