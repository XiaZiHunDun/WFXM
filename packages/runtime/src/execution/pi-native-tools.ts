/**
 * P4.1 native pi tools for the task layer.
 *
 * These are intentionally pi-shaped (`read/write/edit/bash/grep/find/ls`) and
 * independent from the butler capability facade. Every path stays inside the
 * task workspace; expected failures are returned as `isError` results so pi can
 * feed them back to the model without aborting the run.
 */
import { spawn } from "node:child_process"
import {
  mkdir,
  lstat,
  readdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { AgentTool, AgentToolResult } from "@butler/pi-agent"

/**
 * 可选的 bash 沙箱包装：由装配层注入，runtime 不依赖具体沙箱实现。
 * 返回 `{ error }` 表示必须 fail-closed，不能回落到宿主 bash。
 */
export type PiBashSandbox = (input: {
  readonly command: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
}) => { readonly command: string; readonly args: readonly string[] } | { readonly error: string }

export interface PiNativeToolOptions {
  readonly cwd: string
  readonly maxReadBytes?: number
  readonly maxWriteBytes?: number
  readonly maxOutputBytes?: number
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
  /** Directory for full tool output when it exceeds the preview limit. */
  readonly spillDir?: string
  /** Spill files older than this are pruned before a command. */
  readonly spillRetentionMs?: number
  /** 可选 bash 沙箱；缺省时在宿主直接执行。 */
  readonly bashSandbox?: PiBashSandbox
}

const DEFAULT_MAX_READ_BYTES = 64 * 1024
const DEFAULT_MAX_WRITE_BYTES = 64 * 1024
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_READ_LINES = 2_000
/** 读取/编辑的硬上限，只防失控大文件；正常大文件靠 offset/limit 与字节预算分页。 */
const MAX_READ_FILE_BYTES = 16 * 1024 * 1024
const MAX_EDIT_FILE_BYTES = 16 * 1024 * 1024
const MAX_EDIT_HUNKS = 20
const MAX_SEARCH_RESULTS = 200
const MAX_SCAN_ENTRIES = 20_000
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".turbo", "coverage", ".butler"])
const DEFAULT_SPILL_RETENTION_MS = 24 * 60 * 60_000
const MAX_SPILL_CAPTURE_BYTES = 4 * 1024 * 1024

const SAFE_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "NODE_ENV", "TERM", "TMPDIR"] as const

export type ResolvePathResult =
  { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string }

function escapesRoot(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate)
  return rel.startsWith("..") || isAbsolute(rel)
}

async function pathExists(path: string): Promise<boolean> {
  try {
    // lstat, not stat: a dangling symlink must count as an existing component
    // so its target gets resolved and rejected instead of written through.
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve `requested` so the result stays inside `root`.
 *
 * Existing targets are checked through `realpath` so symlinks cannot escape.
 * For new files we walk up to the nearest existing ancestor and verify it too.
 */
export async function resolveInsideWorkspace(
  root: string,
  requested: string,
): Promise<ResolvePathResult> {
  const trimmed = requested.trim()
  if (!trimmed) return { ok: false, reason: "path is required" }

  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch (error) {
    return {
      ok: false,
      reason: `workspace root is not readable: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed)
  if (escapesRoot(rootReal, abs)) return { ok: false, reason: "path is outside the workspace" }

  let existing = abs
  while (!(await pathExists(existing))) {
    const parent = dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  try {
    const real = await realpath(existing)
    if (escapesRoot(rootReal, real)) {
      return { ok: false, reason: "path is outside the workspace" }
    }
    if (existing === abs) return { ok: true, path: real }
  } catch (error) {
    // Fail closed: a component exists but cannot be resolved (dangling symlink,
    // permission error). Falling back to the lexical path could write through
    // a symlink that points outside the workspace.
    return {
      ok: false,
      reason: `cannot resolve path inside the workspace: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  return { ok: true, path: abs }
}

function textResult(
  text: string,
  details: Record<string, unknown>,
  isError = false,
): AgentToolResult<Record<string, unknown>> {
  return {
    content: [{ type: "text", text }],
    details: { ...details, isError },
    isError,
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncateToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let result = ""
  let used = 0
  for (const char of text) {
    const bytes = Buffer.byteLength(char, "utf8")
    if (used + bytes > maxBytes) break
    result += char
    used += bytes
  }
  return result
}

function safeEnv(source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value !== undefined) env[key] = value
  }
  return env
}

interface WalkEntry {
  readonly abs: string
  readonly rel: string
  readonly kind: "file" | "dir"
}

async function walk(
  root: string,
  start: string,
  visit: (entry: WalkEntry) => Promise<boolean | void> | boolean | void,
): Promise<void> {
  let scanned = 0
  const stack: string[] = [start]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (!dir) continue
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      scanned += 1
      if (scanned > MAX_SCAN_ENTRIES) return
      const abs = resolve(dir, entry.name)
      const rel = relative(root, abs)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        const stop = await visit({ abs, rel, kind: "dir" })
        if (stop === true) return
        stack.push(abs)
      } else if (entry.isFile()) {
        const stop = await visit({ abs, rel, kind: "file" })
        if (stop === true) return
      }
    }
  }
}

function globToRegExp(glob: string): RegExp {
  let pattern = ""
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i] ?? ""
    if (char === "*") {
      if (glob[i + 1] === "*") {
        pattern += ".*"
        i += 1
      } else {
        pattern += "[^/]*"
      }
    } else if (char === "?") {
      pattern += "[^/]"
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    }
  }
  return new RegExp(`^${pattern}$`)
}

function makeReadTool(cwd: string, maxBytes: number): AgentTool {
  return {
    name: "read",
    label: "read",
    description:
      "Read a text file inside the workspace with line numbers. Large files are paginated with offset/limit and a per-call byte budget.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        offset: { type: "number", description: "1-based first line to return" },
        limit: { type: "number", description: "Maximum number of lines" },
      },
      required: ["path"],
    },
    execute: async (_id, raw) => {
      const params = raw as { path?: unknown; offset?: unknown; limit?: unknown }
      if (typeof params.path !== "string") {
        return textResult("[error] path is required", { tool: "read" }, true)
      }
      const resolved = await resolveInsideWorkspace(cwd, params.path)
      if (!resolved.ok) return textResult(`[error] ${resolved.reason}`, { tool: "read" }, true)
      try {
        const info = await stat(resolved.path)
        if (!info.isFile()) return textResult("[error] path is not a file", { tool: "read" }, true)
        if (info.size > MAX_READ_FILE_BYTES) {
          return textResult(
            `[error] file exceeds ${MAX_READ_FILE_BYTES} bytes; use grep or bash to inspect it in parts`,
            { tool: "read" },
            true,
          )
        }
        const buffer = await readFile(resolved.path)
        if (buffer.includes(0)) {
          return textResult("[error] refusing binary file", { tool: "read" }, true)
        }
        const lines = buffer.toString("utf8").split("\n")
        const offset =
          typeof params.offset === "number" && params.offset > 0 ? Math.floor(params.offset) : 1
        const limit =
          typeof params.limit === "number" && params.limit > 0
            ? Math.min(Math.floor(params.limit), MAX_READ_LINES)
            : MAX_READ_LINES
        const slice = lines.slice(offset - 1, offset - 1 + limit)
        // 大文件不再整文件拒绝：只按本次返回的字节预算截断，并给出下一次 offset。
        const numbered = slice.map(
          (line, index) => `${String(offset + index).padStart(6, " ")} | ${line}`,
        )
        const budget = Math.max(1, maxBytes)
        const kept: string[] = []
        let usedBytes = 0
        let truncated = false
        for (let index = 0; index < numbered.length; index += 1) {
          const row = numbered[index] ?? ""
          const rowBytes = Buffer.byteLength(row, "utf8")
          const separatorBytes = kept.length === 0 ? 0 : 1
          if (usedBytes + separatorBytes + rowBytes <= budget) {
            kept.push(row)
            usedBytes += separatorBytes + rowBytes
            continue
          }
          if (kept.length === 0) {
            kept.push(truncateToBytes(row, budget))
          }
          truncated = true
          break
        }
        const nextOffset = offset + kept.length
        const hasMoreLines = offset - 1 + slice.length < lines.length
        const notice = truncated
          ? `\n…(truncated at ${budget} bytes; next offset=${nextOffset}; total ${lines.length} lines)`
          : hasMoreLines
            ? `\n…(showing up to line ${offset + kept.length - 1} of ${lines.length}; next offset=${nextOffset})`
            : ""
        // F-11: a truly empty file must read as "(empty file)", not as a
        // numbered blank line invented by "".split("\n").
        const text =
          buffer.byteLength === 0 ? "(empty file)" : `${kept.join("\n")}${notice}` || "(empty file)"
        return textResult(text, {
          tool: "read",
          path: resolved.path,
          lines: kept.length,
          bytes: buffer.byteLength,
          totalLines: lines.length,
          ...(truncated || hasMoreLines ? { truncated: true, nextOffset } : {}),
        })
      } catch (error) {
        return textResult(`[error] ${errorText(error)}`, { tool: "read" }, true)
      }
    },
  }
}

function makeWriteTool(cwd: string, maxBytes: number): AgentTool {
  return {
    name: "write",
    label: "write",
    description:
      "Create or overwrite a text file inside the workspace. Prefer edit with small fragments for large existing files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        content: { type: "string", description: "Full file content" },
      },
      required: ["path", "content"],
    },
    execute: async (_id, raw) => {
      const params = raw as { path?: unknown; content?: unknown }
      if (typeof params.path !== "string") {
        return textResult("[error] path is required", { tool: "write" }, true)
      }
      if (typeof params.content !== "string") {
        return textResult("[error] content is required", { tool: "write" }, true)
      }
      if (Buffer.byteLength(params.content, "utf8") > maxBytes) {
        return textResult(
          `[error] content exceeds ${maxBytes} bytes; use edit with small fragments for large existing files`,
          { tool: "write" },
          true,
        )
      }
      if (params.content.includes("\0")) {
        return textResult("[error] refusing binary content", { tool: "write" }, true)
      }
      const resolved = await resolveInsideWorkspace(cwd, params.path)
      if (!resolved.ok) return textResult(`[error] ${resolved.reason}`, { tool: "write" }, true)
      try {
        await mkdir(dirname(resolved.path), { recursive: true })
        await writeFile(resolved.path, params.content, "utf8")
        return textResult(`wrote ${params.path.trim()} (${params.content.length} chars)`, {
          tool: "write",
          path: resolved.path,
          bytes: Buffer.byteLength(params.content, "utf8"),
        })
      } catch (error) {
        return textResult(`[error] ${errorText(error)}`, { tool: "write" }, true)
      }
    },
  }
}

interface EditHunk {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll: boolean
}

function parseEditHunks(params: {
  readonly oldText?: unknown
  readonly newText?: unknown
  readonly replaceAll?: unknown
  readonly edits?: unknown
}):
  | { readonly ok: true; readonly hunks: readonly EditHunk[]; readonly multi: boolean }
  | { readonly ok: false; readonly reason: string } {
  if (params.edits !== undefined) {
    if (!Array.isArray(params.edits) || params.edits.length === 0) {
      return { ok: false, reason: "edits must be a non-empty array" }
    }
    if (params.edits.length > MAX_EDIT_HUNKS) {
      return { ok: false, reason: `edits cannot exceed ${MAX_EDIT_HUNKS} items in one call` }
    }
    const hunks: EditHunk[] = []
    for (let index = 0; index < params.edits.length; index += 1) {
      const item = params.edits[index]
      if (!item || typeof item !== "object") {
        return { ok: false, reason: `edits[${index}] must be an object` }
      }
      const record = item as { oldText?: unknown; newText?: unknown; replaceAll?: unknown }
      if (typeof record.oldText !== "string" || record.oldText.length === 0) {
        return { ok: false, reason: `edits[${index}].oldText is required` }
      }
      if (typeof record.newText !== "string") {
        return { ok: false, reason: `edits[${index}].newText is required` }
      }
      if (record.newText.includes("\0")) {
        return { ok: false, reason: `edits[${index}]: refusing binary content` }
      }
      hunks.push({
        oldText: record.oldText,
        newText: record.newText,
        replaceAll: record.replaceAll === true,
      })
    }
    return { ok: true, hunks, multi: true }
  }
  if (typeof params.oldText !== "string" || params.oldText.length === 0) {
    return { ok: false, reason: "oldText is required" }
  }
  if (typeof params.newText !== "string") {
    return { ok: false, reason: "newText is required" }
  }
  if (params.newText.includes("\0")) {
    return { ok: false, reason: "refusing binary content" }
  }
  return {
    ok: true,
    hunks: [
      {
        oldText: params.oldText,
        newText: params.newText,
        replaceAll: params.replaceAll === true,
      },
    ],
    multi: false,
  }
}

function makeEditTool(cwd: string, maxBytes: number): AgentTool {
  return {
    name: "edit",
    label: "edit",
    description:
      "Replace one or more exact text fragments in a workspace file atomically. For multiple changes in the same file, pass `edits` in one call instead of calling edit repeatedly.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        oldText: { type: "string", description: "Exact text to replace (single edit)" },
        newText: { type: "string", description: "Replacement text (single edit)" },
        replaceAll: { type: "boolean", description: "Replace every occurrence (single edit)" },
        edits: {
          type: "array",
          description:
            "Multiple exact replacements applied sequentially and atomically to the same file",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string", description: "Exact text to replace" },
              newText: { type: "string", description: "Replacement text" },
              replaceAll: { type: "boolean", description: "Replace every occurrence" },
            },
            required: ["oldText", "newText"],
          },
        },
      },
      required: ["path"],
    },
    execute: async (_id, raw) => {
      const params = raw as {
        path?: unknown
        oldText?: unknown
        newText?: unknown
        replaceAll?: unknown
        edits?: unknown
      }
      if (typeof params.path !== "string") {
        return textResult("[error] path is required", { tool: "edit" }, true)
      }
      const parsed = parseEditHunks(params)
      if (!parsed.ok) {
        return textResult(`[error] ${parsed.reason}`, { tool: "edit" }, true)
      }
      const resolved = await resolveInsideWorkspace(cwd, params.path)
      if (!resolved.ok) return textResult(`[error] ${resolved.reason}`, { tool: "edit" }, true)
      try {
        let totalOldBytes = 0
        let totalNewBytes = 0
        for (const hunk of parsed.hunks) {
          const oldBytes = Buffer.byteLength(hunk.oldText, "utf8")
          const newBytes = Buffer.byteLength(hunk.newText, "utf8")
          totalOldBytes += oldBytes
          totalNewBytes += newBytes
          if (
            oldBytes > maxBytes ||
            newBytes > maxBytes ||
            totalOldBytes > maxBytes ||
            totalNewBytes > maxBytes
          ) {
            return textResult(
              `[error] oldText/newText exceeds ${maxBytes} bytes; replace a smaller fragment`,
              { tool: "edit" },
              true,
            )
          }
        }
        const info = await stat(resolved.path)
        if (!info.isFile()) return textResult("[error] path is not a file", { tool: "edit" }, true)
        if (info.size > MAX_EDIT_FILE_BYTES) {
          return textResult(
            `[error] file exceeds ${MAX_EDIT_FILE_BYTES} bytes; split the change into smaller edits`,
            { tool: "edit" },
            true,
          )
        }
        // 多处修改全部在内存中按顺序校验通过后再一次性落盘，任一处失败均不写盘。
        let current = await readFile(resolved.path, "utf8")
        let totalReplacements = 0
        for (let index = 0; index < parsed.hunks.length; index += 1) {
          const hunk = parsed.hunks[index]
          if (!hunk) continue
          const prefix = parsed.multi ? `edits[${index}]: ` : ""
          const occurrences = current.split(hunk.oldText).length - 1
          if (occurrences === 0) {
            return textResult(`[error] ${prefix}oldText was not found`, { tool: "edit" }, true)
          }
          if (occurrences > 1 && !hunk.replaceAll) {
            return textResult(
              `[error] ${prefix}oldText matched ${occurrences} times; pass replaceAll or provide more context`,
              { tool: "edit" },
              true,
            )
          }
          current = current.split(hunk.oldText).join(hunk.newText)
          totalReplacements += hunk.replaceAll ? occurrences : 1
        }
        await writeFile(resolved.path, current, "utf8")
        const summary =
          parsed.hunks.length > 1
            ? `edited ${params.path.trim()} (${parsed.hunks.length} edits, ${totalReplacements} replacement(s))`
            : `edited ${params.path.trim()} (${totalReplacements} replacement(s))`
        return textResult(summary, {
          tool: "edit",
          path: resolved.path,
          replacements: totalReplacements,
          edits: parsed.hunks.length,
        })
      } catch (error) {
        return textResult(`[error] ${errorText(error)}`, { tool: "edit" }, true)
      }
    },
  }
}

async function pruneSpillDir(dir: string, retentionMs: number): Promise<void> {
  if (retentionMs <= 0) return
  const cutoff = Date.now() - retentionMs
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return
  }
  await Promise.all(
    entries.map(async (name) => {
      if (!name.endsWith(".log")) return
      const path = join(dir, name)
      try {
        const info = await stat(path)
        if (info.mtimeMs < cutoff) await unlink(path)
      } catch {
        // Another turn may have removed it; a missing spill file is harmless.
      }
    }),
  )
}

function spillPreview(text: string): string {
  if (text.length <= 8_000) return text
  return `${text.slice(0, 4_000)}\n…(middle omitted)…\n${text.slice(-4_000)}`
}

async function spillBashOutput(
  dir: string,
  toolCallId: string,
  full: string,
  maxOutputBytes: number,
  captureCapped: boolean,
): Promise<string> {
  const safeId = toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "bash"
  const path = join(dir, `${safeId}.log`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, full, { encoding: "utf8", mode: 0o600 })
    const size = Buffer.byteLength(full, "utf8")
    const capped = captureCapped ? "; capture capped at 4MB" : ""
    return `${spillPreview(full)}\n…(truncated at ${maxOutputBytes} bytes; output ${size} bytes; full output: ${path}${capped})`
  } catch (error) {
    return `${full.slice(0, maxOutputBytes)}\n…(truncated at ${maxOutputBytes} bytes; spill failed: ${errorText(error)})`
  }
}

function makeBashTool(
  cwd: string,
  maxOutputBytes: number,
  timeoutMs: number,
  env: NodeJS.ProcessEnv | undefined,
  spillDir: string,
  spillRetentionMs: number,
  sandbox?: PiBashSandbox,
): AgentTool {
  return {
    name: "bash",
    label: "bash",
    description: "Run a shell command inside the workspace and return combined output.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run" },
        timeoutMs: { type: "number", description: "Optional timeout in milliseconds" },
      },
      required: ["command"],
    },
    execute: async (id, raw, signal) => {
      const params = raw as { command?: unknown; timeoutMs?: unknown }
      if (typeof params.command !== "string" || params.command.trim().length === 0) {
        return textResult("[error] command is required", { tool: "bash" }, true)
      }
      const limit =
        typeof params.timeoutMs === "number" && params.timeoutMs > 0
          ? Math.min(Math.floor(params.timeoutMs), 300_000)
          : timeoutMs
      const sandboxed = sandbox?.({
        command: params.command as string,
        cwd,
        env: safeEnv(env),
        timeoutMs: limit,
      })
      if (sandboxed !== undefined && "error" in sandboxed) {
        return textResult(
          `[error] ${sandboxed.error}`,
          { tool: "bash", sandbox: "failed", isError: true },
          true,
        )
      }
      const spawnCommand = sandboxed === undefined ? "bash" : sandboxed.command
      const spawnArgs =
        sandboxed === undefined ? ["-lc", params.command as string] : [...sandboxed.args]
      await pruneSpillDir(spillDir, spillRetentionMs)
      return new Promise<AgentToolResult<Record<string, unknown>>>((resolvePromise) => {
        const started = Date.now()
        let settled = false
        let output = ""
        let truncated = false
        let captureCapped = false
        const child = spawn(spawnCommand, spawnArgs, {
          cwd,
          env: safeEnv(env),
          stdio: ["ignore", "pipe", "pipe"],
        })
        const finish = async (exitCode: number | null, reason?: string): Promise<void> => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
          const body = truncated
            ? await spillBashOutput(spillDir, id, output, maxOutputBytes, captureCapped)
            : output
          const details = {
            tool: "bash",
            cwd,
            exitCode,
            durationMs: Date.now() - started,
            sandboxed: sandboxed !== undefined,
          }
          if (exitCode === 0) {
            resolvePromise(textResult(body || "(no output)", details))
          } else {
            resolvePromise(
              textResult(
                `[exit ${exitCode ?? "null"}] ${reason ? `${reason}\n` : ""}${body || "(no output)"}`,
                details,
                true,
              ),
            )
          }
        }
        const append = (chunk: Buffer): void => {
          if (output.length >= MAX_SPILL_CAPTURE_BYTES) {
            truncated = true
            captureCapped = true
            return
          }
          output += chunk.toString()
          if (output.length > MAX_SPILL_CAPTURE_BYTES) {
            output = output.slice(0, MAX_SPILL_CAPTURE_BYTES)
            truncated = true
            captureCapped = true
          }
          if (output.length > maxOutputBytes) truncated = true
        }
        const onAbort = (): void => {
          child.kill("SIGKILL")
          // Resolve immediately; waiting for "close" can hang when the shell
          // spawned grandchildren that keep the pipes open.
          void finish(null, "aborted")
        }
        // Declared before the process listeners so every async finish path has
        // an initialized handle; callbacks never run during this synchronous block.
        const timer = setTimeout(() => {
          child.kill("SIGKILL")
          void finish(null, `timeout after ${limit}ms`)
        }, limit)
        child.stdout.on("data", append)
        child.stderr.on("data", append)
        child.on("error", (error) => void finish(null, error.message))
        child.on("close", (code) => void finish(code))
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener("abort", onAbort, { once: true })
      })
    },
  }
}

function makeGrepTool(cwd: string): AgentTool {
  return {
    name: "grep",
    label: "grep",
    description: "Search text files inside the workspace and return path:line matches.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression" },
        path: { type: "string", description: "Optional directory or file to search" },
        glob: { type: "string", description: "Optional filename glob filter" },
      },
      required: ["pattern"],
    },
    execute: async (_id, raw) => {
      const params = raw as { pattern?: unknown; path?: unknown; glob?: unknown }
      if (typeof params.pattern !== "string" || params.pattern.length === 0) {
        return textResult("[error] pattern is required", { tool: "grep" }, true)
      }
      let matcher: RegExp
      try {
        matcher = new RegExp(params.pattern)
      } catch (error) {
        return textResult(`[error] invalid pattern: ${errorText(error)}`, { tool: "grep" }, true)
      }
      const globFilter =
        typeof params.glob === "string" && params.glob.length > 0
          ? globToRegExp(params.glob)
          : undefined
      const start =
        typeof params.path === "string" && params.path.trim().length > 0
          ? await resolveInsideWorkspace(cwd, params.path)
          : ({ ok: true, path: cwd } as const)
      if (!start.ok) return textResult(`[error] ${start.reason}`, { tool: "grep" }, true)

      const hits: string[] = []
      try {
        await walk(cwd, start.path, async (entry) => {
          if (entry.kind !== "file") return
          if (globFilter && !globFilter.test(entry.rel)) return
          const info = await stat(entry.abs).catch(() => undefined)
          if (!info || info.size > 1024 * 1024) return
          const buffer = await readFile(entry.abs).catch(() => undefined)
          if (!buffer || buffer.includes(0)) return
          const lines = buffer.toString("utf8").split("\n")
          for (let index = 0; index < lines.length; index += 1) {
            if (matcher.test(lines[index] ?? "")) {
              hits.push(`${entry.rel}:${index + 1}:${lines[index] ?? ""}`)
              if (hits.length >= MAX_SEARCH_RESULTS) return true
            }
          }
          return
        })
      } catch (error) {
        return textResult(`[error] ${errorText(error)}`, { tool: "grep" }, true)
      }
      return textResult(hits.length > 0 ? hits.join("\n") : "no matches", {
        tool: "grep",
        matches: hits.length,
      })
    },
  }
}

function makeFindTool(cwd: string): AgentTool {
  return {
    name: "find",
    label: "find",
    description: "Find workspace files whose relative path matches a glob.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob such as **/*.ts" },
        path: { type: "string", description: "Optional directory to search" },
      },
      required: ["pattern"],
    },
    execute: async (_id, raw) => {
      const params = raw as { pattern?: unknown; path?: unknown }
      if (typeof params.pattern !== "string" || params.pattern.length === 0) {
        return textResult("[error] pattern is required", { tool: "find" }, true)
      }
      const matcher = globToRegExp(params.pattern)
      const start =
        typeof params.path === "string" && params.path.trim().length > 0
          ? await resolveInsideWorkspace(cwd, params.path)
          : ({ ok: true, path: cwd } as const)
      if (!start.ok) return textResult(`[error] ${start.reason}`, { tool: "find" }, true)

      const hits: string[] = []
      await walk(cwd, start.path, (entry) => {
        if (entry.kind !== "file") return
        if (!matcher.test(entry.rel)) return
        hits.push(entry.rel)
        if (hits.length >= MAX_SEARCH_RESULTS) return true
        return
      })
      hits.sort()
      return textResult(hits.length > 0 ? hits.join("\n") : "no files", {
        tool: "find",
        matches: hits.length,
      })
    },
  }
}

function makeLsTool(cwd: string): AgentTool {
  return {
    name: "ls",
    label: "ls",
    description: "List a directory inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional directory path" },
      },
    },
    execute: async (_id, raw) => {
      const params = raw as { path?: unknown }
      const requested = typeof params.path === "string" ? params.path : "."
      const resolved = await resolveInsideWorkspace(cwd, requested)
      if (!resolved.ok) return textResult(`[error] ${resolved.reason}`, { tool: "ls" }, true)
      try {
        const entries = await readdir(resolved.path, { withFileTypes: true })
        const lines = await Promise.all(
          entries
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(async (entry) => {
              if (entry.isDirectory()) return `d ${entry.name}`
              const info = await stat(resolve(resolved.path, entry.name)).catch(() => undefined)
              return `f ${entry.name} ${info?.size ?? 0}`
            }),
        )
        return textResult(lines.length > 0 ? lines.join("\n") : "(empty directory)", {
          tool: "ls",
          path: resolved.path,
          entries: lines.length,
        })
      } catch (error) {
        return textResult(`[error] ${errorText(error)}`, { tool: "ls" }, true)
      }
    },
  }
}

/** Build the seven pi-native tools bound to one workspace. */
export function createPiNativeTools(options: PiNativeToolOptions): AgentTool[] {
  const cwd = resolve(options.cwd)
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES
  const maxWriteBytes = options.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const spillDir = options.spillDir ?? resolve(cwd, ".butler", "spill")
  const spillRetentionMs = options.spillRetentionMs ?? DEFAULT_SPILL_RETENTION_MS
  return [
    makeReadTool(cwd, maxReadBytes),
    makeWriteTool(cwd, maxWriteBytes),
    makeEditTool(cwd, maxWriteBytes),
    makeBashTool(
      cwd,
      maxOutputBytes,
      timeoutMs,
      options.env,
      spillDir,
      spillRetentionMs,
      options.bashSandbox,
    ),
    makeGrepTool(cwd),
    makeFindTool(cwd),
    makeLsTool(cwd),
  ]
}
