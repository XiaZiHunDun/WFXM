/**
 * P14-C：Skill 发现与加载。
 *
 * 根目录优先级：`<project>/.butler/skills` > `~/.butler/skills` > 内置资产。
 * 同步扫描（Skill 数量少、文件小），启动时扫一次，`reload()` 手动重载；
 * 不做文件监听，避免引入 chokidar 和热加载竞态。
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { BUILTIN_SKILLS } from "./builtin-skills.js"
import { parseSkillFile, type ParsedSkill } from "./skill-parse.js"

export type SkillSource = "project" | "user" | "bundled"

export interface SkillSummary {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly source: SkillSource
  /** Phase 15：来自托管目录（`.butler/capabilities/skills`）。 */
  readonly managed?: boolean
}

export interface SkillDefinition extends SkillSummary {
  /** SKILL.md 正文（frontmatter 之后的部分）。 */
  readonly content: string
  readonly path?: string
}

export interface SkillRegistryOptions {
  readonly cwd: string
  /** 默认 `~`；测试可注入临时目录。 */
  readonly homeDir?: string
  /** Phase 15：额外根目录，优先级最高（供能力管理器使用）。 */
  readonly extraRoots?: readonly {
    readonly path: string
    readonly source: SkillSource
    readonly managed?: boolean
  }[]
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

interface SkillRoot {
  readonly path: string
  readonly source: SkillSource
  readonly managed?: boolean
}

const DEFAULT_MAX_SKILL_BYTES = 64 * 1024

function toDefinition(
  skill: ParsedSkill,
  source: SkillSource,
  path?: string,
  managed?: boolean,
): SkillDefinition {
  return {
    name: skill.name,
    description: skill.description,
    ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
    source,
    ...(managed === true ? { managed: true } : {}),
    content: skill.body,
    ...(path === undefined ? {} : { path }),
  }
}

function readRoot(
  root: SkillRoot,
  logger: SkillRegistryOptions["logger"],
): readonly SkillDefinition[] {
  let entries
  try {
    entries = readdirSync(root.path, { withFileTypes: true })
  } catch {
    // 目录不存在是常态（项目还没建 Skill），不视为错误。
    return []
  }
  const skills: SkillDefinition[] = []
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue
    const full = join(root.path, entry.name)
    let filePath: string
    let fallbackName: string
    if (entry.isDirectory()) {
      filePath = join(full, "SKILL.md")
      fallbackName = entry.name
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      filePath = full
      fallbackName = basename(entry.name, ".md")
    } else {
      continue
    }
    let raw: string
    try {
      const info = statSync(filePath)
      if (!info.isFile() || info.size > DEFAULT_MAX_SKILL_BYTES) continue
      raw = readFileSync(filePath, "utf8")
    } catch {
      continue
    }
    const parsed = parseSkillFile(raw, { fallbackName })
    if (!parsed.ok) {
      logger?.warn(`[skills] ${filePath} ignored: ${parsed.reason}`)
      continue
    }
    skills.push(toDefinition(parsed.skill, root.source, filePath, root.managed))
  }
  return skills
}

export class SkillRegistry {
  private byName = new Map<string, SkillDefinition>()

  constructor(private readonly options: SkillRegistryOptions) {
    this.scan()
  }

  /** 可用 Skill 摘要，按名称排序；同名已按根目录优先级去重。 */
  list(): readonly SkillSummary[] {
    return [...this.byName.values()]
      .map((skill) => ({
        name: skill.name,
        description: skill.description,
        ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
        source: skill.source,
        ...(skill.managed === true ? { managed: true } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 按名称加载完整正文；不存在返回 null。 */
  get(name: string): SkillDefinition | null {
    return this.byName.get(name.trim()) ?? null
  }

  /** 手动重载（新增/修改 Skill 后调用）。 */
  reload(): void {
    this.scan()
  }

  private scan(): void {
    const home = this.options.homeDir ?? homedir()
    const roots: readonly SkillRoot[] = [
      // Phase 15：托管目录优先于用户手写目录，卸载只删这里。
      {
        path: join(this.options.cwd, ".butler", "capabilities", "skills"),
        source: "project",
        managed: true,
      },
      ...(this.options.extraRoots ?? []),
      { path: join(this.options.cwd, ".butler", "skills"), source: "project" },
      { path: join(home, ".butler", "skills"), source: "user" },
    ]
    const found = new Map<string, SkillDefinition>()
    for (const root of roots) {
      for (const skill of readRoot(root, this.options.logger)) {
        // 高优先级根目录先扫描；同名后到的覆盖不生效。
        if (!found.has(skill.name)) found.set(skill.name, skill)
      }
    }
    for (const skill of BUILTIN_SKILLS) {
      if (!found.has(skill.name)) found.set(skill.name, toDefinition(skill, "bundled"))
    }
    this.byName = found
  }
}

export function createSkillRegistry(options: SkillRegistryOptions): SkillRegistry {
  return new SkillRegistry(options)
}
