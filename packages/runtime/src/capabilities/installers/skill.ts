/**
 * Phase 15：托管 Skill 落盘/删除。
 *
 * 只允许写/删 `<root>/.butler/capabilities/skills/<name>/SKILL.md`。
 * 删除前用 realpath 校验，禁止借 name 逃出托管目录。
 */
import { mkdir, rename, rm, realpath, writeFile } from "node:fs/promises"
import { dirname, join, relative, isAbsolute } from "node:path"

export function managedSkillsRoot(projectRoot: string): string {
  return join(projectRoot, ".butler", "capabilities", "skills")
}

export function managedSkillDir(projectRoot: string, name: string): string {
  return join(managedSkillsRoot(projectRoot), name)
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return !rel.startsWith("..") && !isAbsolute(rel)
}

export async function writeManagedSkill(input: {
  readonly projectRoot: string
  readonly name: string
  readonly content: string
}): Promise<string> {
  const dir = managedSkillDir(input.projectRoot, input.name)
  await mkdir(dir, { recursive: true })
  const target = join(dir, "SKILL.md")
  const temp = join(dir, `.SKILL.md.${process.pid}.${Date.now()}.tmp`)
  await writeFile(temp, input.content, { encoding: "utf8", mode: 0o644 })
  await rename(temp, target)
  return target
}

/**
 * 删除托管 Skill 目录。目录不存在视为成功（幂等）。
 * 返回 false 表示目标解析后不在托管根内，调用方必须视为错误。
 */
export async function removeManagedSkill(input: {
  readonly projectRoot: string
  readonly name: string
}): Promise<boolean> {
  const root = managedSkillsRoot(input.projectRoot)
  const dir = managedSkillDir(input.projectRoot, input.name)
  let rootReal: string
  let dirReal: string
  try {
    rootReal = await realpath(root)
  } catch {
    return true
  }
  try {
    dirReal = await realpath(dir)
  } catch {
    return true
  }
  if (!inside(rootReal, dirReal)) return false
  await rm(dirReal, { recursive: true, force: true })
  return true
}

/** 安装请求批准后重算摘要时读取托管文件。 */
export async function readManagedSkill(input: {
  readonly projectRoot: string
  readonly name: string
}): Promise<string | null> {
  const target = join(managedSkillDir(input.projectRoot, input.name), "SKILL.md")
  try {
    const { readFile } = await import("node:fs/promises")
    return await readFile(target, "utf8")
  } catch {
    return null
  }
}

/** 确保目录存在（写入前的显式一步，便于测试断言）。 */
export async function ensureManagedSkillRoot(projectRoot: string): Promise<void> {
  await mkdir(managedSkillsRoot(projectRoot), { recursive: true })
  const parent = dirname(managedSkillsRoot(projectRoot))
  await mkdir(parent, { recursive: true })
}
