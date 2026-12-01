// P13-F1: ports 是纯契约层——不得引入 IO、进程环境或具体实现包。
import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const PORTS = join(process.cwd(), "packages/ports/src")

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

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
}

describe("ports purity", () => {
  it("does not import IO, adapters, persistence or runtime", () => {
    const forbidden: readonly (readonly [RegExp, string])[] = [
      [/from\s+["']node:(?:fs|http|https|net|tls|dgram|child_process)["']/, "node IO"],
      [/from\s+["']@butler\/(?:adapters|persistence|runtime)["']/, "concrete package"],
      [/\bfetch\s*\(/, "fetch"],
      [/\bprocess\.env\b/, "process.env"],
    ]
    const violations: string[] = []
    for (const file of listTs(PORTS)) {
      const src = stripComments(readFileSync(file, "utf8"))
      for (const [re, label] of forbidden) {
        if (re.test(src)) violations.push(`${relative(process.cwd(), file)}: ${label}`)
      }
    }
    expect(violations).toEqual([])
  })
})
