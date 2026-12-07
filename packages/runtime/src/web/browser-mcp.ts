/**
 * P14-D：浏览器 MCP 客户端。
 *
 * 通过 stdio JSON-RPC 启动 `@playwright/mcp`，把它的工具转成任务层可调用的
 * session。这里不内置 Agent、不依赖视觉模型：页面理解完全走 accessibility
 * snapshot + ref。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

export interface BrowserMcpLogger {
  warn(message: string, extra?: unknown): void
}

export interface BrowserMcpSessionOptions {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly logger?: BrowserMcpLogger
}

export interface BrowserMcpResult {
  readonly ok: boolean
  readonly output?: unknown
  readonly reason?: string
}

export interface BrowserMcpSession {
  invoke(toolName: string, args: Readonly<Record<string, unknown>>): Promise<BrowserMcpResult>
  close(): Promise<void>
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

const DEFAULT_TIMEOUT_MS = 60_000
const INITIALIZE_TIMEOUT_MS = 15_000
const MAX_STDERR_CHARS = 1_000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 某些 IDE/宿主会把自带的旧 glib 目录塞进 `LD_LIBRARY_PATH`，覆盖系统的
 * glib，导致 Chromium 启动时报 `undefined symbol: g_memdup2`。浏览器子进程
 * 只保留非 IDE 注入的条目，避免污染系统库解析。
 */
function sanitizeLibraryPath(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const kept = value
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !entry.includes(".trae-cn-server"))
  return kept.length === 0 ? undefined : kept.join(":")
}

function buildChildEnv(
  extra: Readonly<Record<string, string | undefined>> | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  const libraryPath = sanitizeLibraryPath(env["LD_LIBRARY_PATH"])
  if (libraryPath === undefined) {
    delete env["LD_LIBRARY_PATH"]
  } else {
    env["LD_LIBRARY_PATH"] = libraryPath
  }
  return env
}

export function createBrowserMcpSession(options: BrowserMcpSessionOptions): BrowserMcpSession {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let child: ChildProcessWithoutNullStreams | null = null
  let pendingBuffer = ""
  let nextId = 0
  let initialized = false
  let closed = false
  const pending = new Map<number, PendingRequest>()
  // 父进程退出时确保不遗留 Chromium 子进程；close() 会移除监听。
  const killOnExit = (): void => {
    child?.kill("SIGKILL")
  }
  process.once("exit", killOnExit)

  function rejectAll(error: Error): void {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    pending.clear()
  }

  function handleLine(line: string): void {
    let parsed: {
      readonly id?: unknown
      readonly result?: unknown
      readonly error?: { readonly message?: string }
    }
    try {
      parsed = JSON.parse(line) as typeof parsed
    } catch {
      return
    }
    if (typeof parsed.id !== "number") return
    const waiter = pending.get(parsed.id)
    if (waiter === undefined) return
    pending.delete(parsed.id)
    clearTimeout(waiter.timer)
    if (parsed.error !== undefined) {
      waiter.reject(new Error(parsed.error.message ?? "browser MCP error"))
      return
    }
    waiter.resolve(parsed.result)
  }

  function start(): ChildProcessWithoutNullStreams {
    if (closed) throw new Error("browser MCP session is closed")
    if (child !== null) return child
    const proc = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: buildChildEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    child = proc
    proc.stdout.setEncoding("utf8")
    proc.stdout.on("data", (chunk: string) => {
      pendingBuffer += chunk
      let newline = pendingBuffer.indexOf("\n")
      while (newline >= 0) {
        const line = pendingBuffer.slice(0, newline).trim()
        pendingBuffer = pendingBuffer.slice(newline + 1)
        if (line.length > 0) handleLine(line)
        newline = pendingBuffer.indexOf("\n")
      }
    })
    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (chunk: string) => {
      const text = chunk.trim()
      if (text.length > 0) {
        options.logger?.warn(`[browser-mcp] ${text.slice(0, MAX_STDERR_CHARS)}`)
      }
    })
    proc.on("error", (error) =>
      rejectAll(error instanceof Error ? error : new Error(String(error))),
    )
    proc.on("exit", (code, signal) => {
      if (closed) return
      rejectAll(new Error(`browser MCP exited (${code ?? signal ?? "unknown"})`))
      child = null
      initialized = false
    })
    return proc
  }

  function request(method: string, params: unknown, timeout = timeoutMs): Promise<unknown> {
    const proc = start()
    const id = ++nextId
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`browser MCP ${method} timeout after ${timeout}ms`))
      }, timeout)
      timer.unref?.()
      pending.set(id, { resolve, reject, timer })
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }

  function notify(method: string, params: unknown): void {
    start().stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }

  async function ensureInitialized(): Promise<void> {
    if (initialized) return
    await request(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "butler-v5-browser", version: "1.0.0" },
      },
      INITIALIZE_TIMEOUT_MS,
    )
    notify("notifications/initialized", {})
    initialized = true
  }

  function extractResult(result: unknown): BrowserMcpResult {
    if (result === null || typeof result !== "object") return { ok: true, output: result }
    const record = result as {
      readonly isError?: boolean
      readonly content?: readonly { readonly type?: string; readonly text?: string }[]
    }
    const text = record.content
      ?.filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
    if (record.isError === true) {
      return { ok: false, reason: text?.trim() || "browser MCP tool failed" }
    }
    if (text !== undefined && text.length > 0) return { ok: true, output: text }
    return { ok: true, output: result }
  }

  return {
    async invoke(toolName, args) {
      try {
        await ensureInitialized()
        const result = await request("tools/call", { name: toolName, arguments: args })
        return extractResult(result)
      } catch (error) {
        return { ok: false, reason: errorMessage(error) }
      }
    },

    async close() {
      closed = true
      process.removeListener("exit", killOnExit)
      rejectAll(new Error("browser MCP session closed"))
      const proc = child
      child = null
      initialized = false
      if (proc === null) return
      proc.kill("SIGTERM")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL")
          resolve()
        }, 2_000)
        timer.unref?.()
        proc.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}
