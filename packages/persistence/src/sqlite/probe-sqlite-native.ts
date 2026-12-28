import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

let cached: boolean | undefined

/**
 * Returns whether `better-sqlite3` can open a database in this Node binary.
 * Uses a child process so a broken native addon does not take down Vitest workers.
 */
export function isSqliteNativeAvailable(): boolean {
  if (cached !== undefined) return cached
  const worker = join(dirname(fileURLToPath(import.meta.url)), "probe-sqlite-native-worker.mjs")
  const result = spawnSync(process.execPath, [worker], {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "ignore", "pipe"],
  })
  cached = result.status === 0 && result.signal === null
  return cached
}
