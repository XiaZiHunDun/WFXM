import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parseProjectKnowledgeSourcesJson } from "@butler/domain/knowledge/project-knowledge-sources.js"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..")

describe("project-knowledge-sources.example.json", () => {
  it("提供可解析、可移植的共享示例", () => {
    const text = readFileSync(
      join(repoRoot, "config/project-knowledge-sources.example.json"),
      "utf8",
    )
    const parsed = parseProjectKnowledgeSourcesJson(text)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const globs = parsed.manifest.projects["my-project"]?.globs ?? []
    expect(globs).toContain("README.md")
    expect(globs).toContain("docs/**/*.md")
    expect(parsed.manifest.projects["my-project"]?.markitdownGlobs).toContain("docs/**/*.pdf")
  })
})
