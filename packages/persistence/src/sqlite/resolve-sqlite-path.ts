import { homedir } from "node:os"
import { join } from "node:path"

const DEFAULT_SQLITE_FILE = join(homedir(), ".butler", "v5.sqlite")

function expandHome(path: string): string {
  if (path.startsWith("~/")) return join(homedir(), path.slice(2))
  return path
}

/**
 * SQLite 文件路径。测试默认 `:memory:`；生产/本地默认 `~/.butler/v5.sqlite`。
 */
export function resolveSqlitePath(env: NodeJS.ProcessEnv): string {
  const isTest = (env["NODE_ENV"] ?? "").trim() === "test" || (env["VITEST"] ?? "").trim() !== ""
  const explicit = (env["BUTLER_V5_SQLITE_PATH"] ?? "").trim()
  if (explicit) {
    const lower = explicit.toLowerCase()
    if (lower === "memory" || lower === ":memory:") return ":memory:"
    return expandHome(explicit)
  }
  if (isTest) return ":memory:"
  return DEFAULT_SQLITE_FILE
}
