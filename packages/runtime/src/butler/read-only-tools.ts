/**
 * Phase 19-D：管家层只读工具。
 *
 * 只读不是“少给几个工具”，而是可验证的护栏：
 *   1. 敏感文件拒绝清单（`.env*`、密钥/证书、`.butler` 凭据）；
 *   2. 单文件大小上限；
 *   3. 输出字符预算（网关兜底，这里先做局部预览）；
 *   4. 工作区逃逸防护（含 symlink：用 realpath 比对）。
 *
 * 写工具与 `run_command` 永不在这里出现——它们属于任务层。
 */
import { readFile, readdir, realpath, stat } from "node:fs/promises"
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  clipRetrievalSnippets,
  planRetrievalBudget,
  resolveRetrievalChannelLimit,
} from "@butler/domain"
import type { RecalledUserMemory } from "@butler/ports/core/butler-memory.js"
import { recordMemoryRecallSample } from "../observability/recall-telemetry.js"
import { BUTLER_READ_ONLY_TOOLS } from "./tool-descriptor.js"
import { shanghaiNowLine } from "./prompt-builder.js"

const MAX_FILE_BYTES = 1_000_000
const MAX_LIST_ENTRIES = 200
const LIST_SKIP = new Set([
  ".git",
  ".pnpm-store",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".turbo",
])
const DENY_FILE_NAMES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".butler-credentials",
  "credentials.json",
])
const DENY_FILE_PATTERNS = [
  /^\.env(?:\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i,
]
const DENY_PATH_FRAGMENTS = [".butler/credentials", ".butler/secrets", ".ssh/"]

export interface ReadOnlyToolDeps {
  readonly workspaceRoot?: string
  readonly userId: string
  readonly projectId?: string
  readonly now?: () => string
  readonly recallMemory?: (
    query: string,
    limit: number,
    userId: string,
  ) => Promise<readonly RecalledUserMemory[]>
  readonly recallHistory?: (
    query: string,
    limit: number,
    projectId: string | undefined,
  ) => Promise<string>
  readonly recallDocument?: (query: string, limit: number) => Promise<readonly string[]>
  readonly recallProjectKnowledge?: (query: string, limit: number) => Promise<readonly string[]>
  readonly summarizeToday?: () => Promise<string>
}

const READ_ONLY_TOOL_SET = new Set<string>(BUTLER_READ_ONLY_TOOLS)

export function isReadOnlyButlerTool(name: string): boolean {
  return READ_ONLY_TOOL_SET.has(name)
}

/** 敏感文件拒绝清单；命中即拒绝，不做任何“脱敏后返回”。 */
export function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/")
  const name = basename(normalized)
  if (DENY_FILE_NAMES.has(name)) return true
  if (DENY_FILE_PATTERNS.some((pattern) => pattern.test(name))) return true
  return DENY_PATH_FRAGMENTS.some((fragment) => normalized.includes(fragment))
}

/** 工作区逃逸：realpath 后必须仍在 root 内（symlink 也逃不掉）。 */
async function resolveInsideWorkspace(root: string, raw: string): Promise<string> {
  if (isAbsolute(raw)) throw new Error("只接受相对项目工作区的路径。")
  const target = resolve(root, raw)
  const realRoot = await realpath(root)
  let realTarget: string
  try {
    realTarget = await realpath(target)
  } catch {
    // 目标不存在时退回词法比对，交给后续 stat 报出可读错误。
    realTarget = target
  }
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new Error("路径超出项目工作区，已拒绝。")
  }
  return target
}

function toWorkspaceRelative(root: string, abs: string): string {
  const rel = relative(root, abs)
  return rel.length === 0 ? "." : rel.split(sep).join("/")
}

async function readFileTool(
  root: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const rawPath = typeof args["path"] === "string" ? args["path"].trim() : ""
  if (rawPath.length === 0) return "[error] 缺少 path。"
  if (isSensitivePath(rawPath)) return "[error] 该文件属于敏感文件，管家层不读取。"
  const abs = await resolveInsideWorkspace(root, rawPath)
  const info = await stat(abs).catch(() => null)
  if (!info) return `[error] 文件不存在：${rawPath}`
  if (!info.isFile()) return `[error] 不是文件：${rawPath}`
  if (info.size > MAX_FILE_BYTES) {
    return `[error] 文件过大（${info.size} 字节，上限 ${MAX_FILE_BYTES}），请让任务层处理或改用更小的文件。`
  }
  const content = await readFile(abs, "utf8")
  const lines = content.split("\n")
  const rawOffset = args["offset"]
  const rawLimit = args["limit"]
  const offset =
    typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset > 0
      ? Math.floor(rawOffset)
      : 0
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), 2_000)
      : lines.length
  const slice = lines.slice(offset, offset + limit).join("\n")
  return `${toWorkspaceRelative(root, abs)}（共 ${lines.length} 行，显示第 ${offset + 1}-${
    offset + Math.min(limit, lines.length - offset)
  } 行）\n${slice}`
}

async function listDirTool(root: string, args: Readonly<Record<string, unknown>>): Promise<string> {
  const rawPath = typeof args["path"] === "string" ? args["path"].trim() : "."
  const abs = await resolveInsideWorkspace(root, rawPath.length === 0 ? "." : rawPath)
  const info = await stat(abs).catch(() => null)
  if (!info) return `[error] 目录不存在：${rawPath}`
  if (!info.isDirectory()) return `[error] 不是目录：${rawPath}`
  const entries = await readdir(abs, { withFileTypes: true })
  const visible = entries
    .filter((entry) => !entry.name.startsWith(".") && !LIST_SKIP.has(entry.name))
    .sort((left, right) => {
      if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1
      return left.name.localeCompare(right.name)
    })
    .slice(0, MAX_LIST_ENTRIES)
  if (visible.length === 0) return `${toWorkspaceRelative(root, abs)}：空目录`
  const lines = visible.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
  const suffix = entries.length > visible.length ? `\n…（仅显示前 ${MAX_LIST_ENTRIES} 项）` : ""
  return `${toWorkspaceRelative(root, abs)}：\n${lines.join("\n")}${suffix}`
}

function normalizeLimit(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), max)
    : fallback
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 执行一个只读工具。
 *
 * 调用方先用 `isReadOnlyButlerTool` 判定；这里不做未知工具兜底，
 * 避免把非只读工具误当只读执行。
 */
export async function runReadOnlyButlerTool(
  name: string,
  args: Readonly<Record<string, unknown>>,
  deps: ReadOnlyToolDeps,
): Promise<string> {
  switch (name) {
    case "get_current_time":
      return shanghaiNowLine(deps.now?.() ?? new Date().toISOString())
    case "summarize_today":
      return deps.summarizeToday === undefined
        ? "还查不到今天的任务概况（任务层未接入）。"
        : deps.summarizeToday()
    case "read_file": {
      if (deps.workspaceRoot === undefined) return "[error] 当前没有绑定项目工作区。"
      return readFileTool(deps.workspaceRoot, args).catch(
        (error: unknown) => `[error] ${errorMessage(error)}`,
      )
    }
    case "list_dir": {
      if (deps.workspaceRoot === undefined) return "[error] 当前没有绑定项目工作区。"
      return listDirTool(deps.workspaceRoot, args).catch(
        (error: unknown) => `[error] ${errorMessage(error)}`,
      )
    }
    case "recall_durable_memory": {
      if (deps.recallMemory === undefined) return "长期记忆未接入。"
      const query = typeof args["query"] === "string" ? args["query"].trim() : ""
      const plan = planRetrievalBudget({
        query,
        ...(deps.projectId === undefined ? {} : { projectId: deps.projectId }),
      })
      const limit = resolveRetrievalChannelLimit({
        plan,
        channel: "durable",
        requestedLimit: normalizeLimit(args["limit"], plan.durable.limit, 10),
      })
      const hits = await deps.recallMemory(query, limit, deps.userId)
      recordMemoryRecallSample({
        channel: "durable",
        hadQuery: query.length > 0,
        hitCount: hits.length,
      })
      return hits.length === 0
        ? "没有找到相关的长期记忆。"
        : `长期记忆：\n${hits.map((hit) => `- ${hit.title}：${hit.text}`).join("\n")}`
    }
    case "recall_history": {
      if (deps.recallHistory === undefined) return "会话历史检索未接入。"
      const query = typeof args["query"] === "string" ? args["query"].trim() : ""
      if (query.length === 0) return "[error] 请提供检索关键词。"
      return deps.recallHistory(query, normalizeLimit(args["limit"], 5, 10), undefined)
    }
    case "recall_document": {
      if (deps.recallDocument === undefined) return "项目文档检索未接入。"
      const query = typeof args["query"] === "string" ? args["query"].trim() : ""
      const plan = planRetrievalBudget({
        query,
        ...(deps.projectId === undefined ? {} : { projectId: deps.projectId }),
      })
      const limit = resolveRetrievalChannelLimit({
        plan,
        channel: "document",
        requestedLimit: normalizeLimit(args["limit"], plan.document.limit, 10),
      })
      const hits = await deps.recallDocument(query, limit)
      recordMemoryRecallSample({
        channel: "document",
        hadQuery: query.length > 0,
        hitCount: hits.length,
      })
      return hits.length === 0
        ? "没有找到相关文档片段。"
        : clipRetrievalSnippets({ snippets: hits, maxChars: plan.document.maxChars })
    }
    case "recall_project_knowledge": {
      if (deps.recallProjectKnowledge === undefined) return "项目知识检索未接入。"
      const query = typeof args["query"] === "string" ? args["query"].trim() : ""
      const plan = planRetrievalBudget({
        query,
        ...(deps.projectId === undefined ? {} : { projectId: deps.projectId }),
      })
      const limit = resolveRetrievalChannelLimit({
        plan,
        channel: "pk",
        requestedLimit: normalizeLimit(args["limit"], plan.pk.limit, 10),
      })
      const hits = await deps.recallProjectKnowledge(query, limit)
      recordMemoryRecallSample({
        channel: "pk",
        hadQuery: query.length > 0,
        hitCount: hits.length,
      })
      return hits.length === 0
        ? "没有找到相关项目知识。"
        : clipRetrievalSnippets({ snippets: hits, maxChars: plan.pk.maxChars })
    }
    default:
      return `[error] 未实现工具：${name}`
  }
}

/** 目录分隔符导出给测试用，避免测试自己拼路径踩平台差异。 */
export const WORKSPACE_SEPARATOR = sep

export { join as joinWorkspacePath, resolve as resolveWorkspacePath }
