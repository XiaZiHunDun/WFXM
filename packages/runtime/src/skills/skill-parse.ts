/**
 * P14-C：SKILL.md 解析。
 *
 * 只支持 `key: value` 形式的 YAML frontmatter（name / description /
 * when-to-use），不引入完整 YAML 依赖。格式与 opencode / deepseek 的
 * `SKILL.md` 兼容：`---` 开头和结尾，正文为可执行的流程说明。
 */

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export interface ParsedSkill {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly body: string
}

export type ParseSkillResult =
  | { readonly ok: true; readonly skill: ParsedSkill }
  | { readonly ok: false; readonly reason: string }

export function isSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name)
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * 解析一个 SKILL.md。
 * `fallbackName` 用于扁平文件（`<root>/foo.md`）缺少 name 时回退到文件名。
 */
export function parseSkillFile(
  raw: string,
  options: { readonly fallbackName?: string } = {},
): ParseSkillResult {
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return { ok: false, reason: "missing frontmatter" }

  let closing = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      closing = index
      break
    }
  }
  if (closing < 0) return { ok: false, reason: "unterminated frontmatter" }

  const data = new Map<string, string>()
  for (const line of lines.slice(1, closing)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue
    const colon = trimmed.indexOf(":")
    if (colon <= 0) return { ok: false, reason: `invalid frontmatter line: ${trimmed}` }
    const key = trimmed.slice(0, colon).trim()
    if (key.length === 0) return { ok: false, reason: `invalid frontmatter line: ${trimmed}` }
    data.set(key, unquote(trimmed.slice(colon + 1)))
  }

  const name = data.get("name") ?? options.fallbackName
  if (name === undefined || name.length === 0) {
    return { ok: false, reason: "frontmatter requires name" }
  }
  if (!isSkillName(name)) return { ok: false, reason: `invalid skill name "${name}"` }
  const description = data.get("description")
  if (description === undefined || description.length === 0) {
    return { ok: false, reason: "frontmatter requires description" }
  }
  const body = lines
    .slice(closing + 1)
    .join("\n")
    .trim()
  if (body.length === 0) return { ok: false, reason: "skill body is empty" }
  const whenToUse = data.get("when-to-use") ?? data.get("whenToUse")
  return {
    ok: true,
    skill: {
      name,
      description,
      ...(whenToUse === undefined || whenToUse.length === 0 ? {} : { whenToUse }),
      body,
    },
  }
}
