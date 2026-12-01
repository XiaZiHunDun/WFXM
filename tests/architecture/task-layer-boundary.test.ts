// P13-F4: 任务层不得回调管家运行时、渠道入口或具体适配器。
import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const EXECUTION = join(process.cwd(), "packages/runtime/src/execution")

function listTs(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue
    const path = join(dir, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) out.push(...listTs(path))
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(path)
  }
  return out
}

describe("task layer boundary", () => {
  it("does not import butler runtime, channel entrypoints or adapters", () => {
    const forbidden: readonly (readonly [RegExp, string])[] = [
      [/from\s+["'][^"']*\/butler\/butler-runtime["']/, "butler runtime"],
      [/from\s+["'][^"']*\/butler\/pi-task-adapter["']/, "butler task adapter"],
      [/from\s+["']@butler\/adapters["']/, "adapters"],
      [/from\s+["'][^"']*apps\/api[^"']*["']/, "api entrypoint"],
    ]
    const violations: string[] = []
    for (const file of listTs(EXECUTION)) {
      const src = readFileSync(file, "utf8")
      for (const [re, label] of forbidden) {
        if (re.test(src)) violations.push(`${relative(process.cwd(), file)}: ${label}`)
      }
    }
    expect(violations).toEqual([])
  })
})
