import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createSkillRegistry, type SkillRegistry } from "./skill-registry.js"
import { createSkillTool } from "./skill-tool.js"

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-skill-"))
  tempDirs.push(dir)
  return dir
}

function writeSkill(root: string, name: string, body: string): void {
  const dir = join(root, ".butler", "skills", name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} 的说明\n---\n\n${body}\n`,
    "utf8",
  )
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("SkillRegistry", () => {
  it("always exposes the three builtin skills", () => {
    const registry = createSkillRegistry({ cwd: tempDir(), homeDir: tempDir() })
    const names = registry.list().map((skill) => skill.name)
    expect(names).toEqual(
      expect.arrayContaining(["code-review", "release-check", "incident-triage"]),
    )
    const review = registry.get("code-review")
    expect(review?.source).toBe("bundled")
    expect(review?.content).toContain("What it does")
  })

  it("lets a project skill override a user and builtin skill of the same name", () => {
    const home = tempDir()
    const project = tempDir()
    writeSkill(home, "code-review", "用户级版本")
    writeSkill(project, "code-review", "项目级版本")

    const registry = createSkillRegistry({ cwd: project, homeDir: home })
    const review = registry.get("code-review")
    expect(review?.source).toBe("project")
    expect(review?.content).toContain("项目级版本")
  })

  it("supports flat markdown skills and falls back to the file name", () => {
    const project = tempDir()
    const dir = join(project, ".butler", "skills")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "quick-fix.md"), "---\ndescription: 快速修复\n---\n\n步骤\n", "utf8")

    const registry = createSkillRegistry({ cwd: project, homeDir: tempDir() })
    const skill = registry.get("quick-fix")
    expect(skill?.source).toBe("project")
    expect(skill?.description).toBe("快速修复")
  })

  it("skips invalid frontmatter and keeps scanning other skills", () => {
    const project = tempDir()
    const bad = join(project, ".butler", "skills", "bad")
    mkdirSync(bad, { recursive: true })
    writeFileSync(join(bad, "SKILL.md"), "no frontmatter here", "utf8")
    writeSkill(project, "good-skill", "有效内容")

    const warnings: string[] = []
    const registry = createSkillRegistry({
      cwd: project,
      homeDir: tempDir(),
      logger: { warn: (message) => warnings.push(message) },
    })
    expect(registry.get("bad")).toBeNull()
    expect(registry.get("good-skill")?.content).toContain("有效内容")
    expect(warnings.some((message) => message.includes("bad"))).toBe(true)
  })

  it("reloads newly added skills on demand", () => {
    const project = tempDir()
    const registry: SkillRegistry = createSkillRegistry({ cwd: project, homeDir: tempDir() })
    expect(registry.get("late-skill")).toBeNull()

    writeSkill(project, "late-skill", "后加的 Skill")
    registry.reload()
    expect(registry.get("late-skill")?.content).toContain("后加的 Skill")
  })
})

describe("createSkillTool", () => {
  it("loads a skill body and reports unknown names", async () => {
    const tool = createSkillTool(createSkillRegistry({ cwd: tempDir(), homeDir: tempDir() }))

    const ok = await tool.execute("call-1", { name: "code-review" }, undefined)
    expect(ok.isError).toBeFalsy()
    expect(ok.content[0]).toMatchObject({ type: "text" })
    expect(JSON.stringify(ok.content)).toContain("What it does")

    const missing = await tool.execute("call-2", { name: "nope" }, undefined)
    expect(missing.isError).toBe(true)
  })
})
