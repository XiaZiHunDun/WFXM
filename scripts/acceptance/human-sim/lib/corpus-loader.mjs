import { execFileSync } from "node:child_process"
import { join } from "node:path"

/** P22-D：从 P22-A TS 语料导出 JSON（仅 `--corpus` 时调用）。 */
export function loadEvalCorpus(repoRoot, options = {}) {
  const script = join(repoRoot, "scripts/acceptance/export-eval-corpus.ts")
  const run = options.execFileSync ?? execFileSync
  const raw = run("pnpm", ["exec", "tsx", script], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error("导出语料失败：空输出")
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new Error(`导出语料不是合法 JSON：${err instanceof Error ? err.message : String(err)}`)
  }
}
