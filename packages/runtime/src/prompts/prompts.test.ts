import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  DEFAULT_PROMPTS,
  loadPrompt,
  readPromptOverride,
  type PromptName,
} from "./index.js"

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-prompt-"))
  tempDirs.push(dir)
  return dir
}

function writePrompt(root: string, name: string, content: string): void {
  const dir = join(root, ".butler", "prompts")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.md`), content, "utf8")
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("prompt assets", () => {
  it("falls back to the built-in default when no override exists", () => {
    const root = tempDir()
    expect(readPromptOverride(root, "butler")).toBeNull()
    expect(loadPrompt("butler", root)).toBe(DEFAULT_PROMPTS.butler)
    expect(loadPrompt("task")).toBe(DEFAULT_PROMPTS.task)
  })

  it("reads a project override", () => {
    const root = tempDir()
    writePrompt(root, "task", "  项目自定义任务提示词  ")
    expect(readPromptOverride(root, "task")).toBe("项目自定义任务提示词")
    expect(loadPrompt("task", root)).toBe("项目自定义任务提示词")
  })

  it("ignores empty overrides", () => {
    const root = tempDir()
    writePrompt(root, "subagent", "   \n")
    expect(readPromptOverride(root, "subagent")).toBeNull()
    expect(loadPrompt("subagent", root)).toBe(DEFAULT_PROMPTS.subagent)
  })

  it("rejects unknown prompt names", () => {
    const root = tempDir()
    expect(readPromptOverride(root, "../etc/passwd" as PromptName)).toBeNull()
  })
})
