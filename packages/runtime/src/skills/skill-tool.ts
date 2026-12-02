/**
 * P14-C：模型侧 `skill` 工具。
 *
 * 目录（名称 + 描述）直接写进工具描述，模型先看目录、再按名称加载正文，
 * 不需要额外的 system prompt 注入，也不会把全部 Skill 正文一次性塞进上下文。
 */
import type { AgentTool, AgentToolResult } from "@butler/pi-agent"
import type { SkillRegistry, SkillSummary } from "./skill-registry.js"

const MAX_DESCRIPTION_CHARS = 200
const MAX_CATALOG_ENTRIES = 30

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

/** 渲染可用 Skill 列表，供工具描述或其他提示位置复用。 */
export function formatSkillCatalog(skills: readonly SkillSummary[]): string {
  if (skills.length === 0) return "当前没有可用 Skill。"
  return skills
    .slice(0, MAX_CATALOG_ENTRIES)
    .map((skill) => {
      const when = skill.whenToUse === undefined ? "" : `（适用：${clip(skill.whenToUse, 80)}）`
      return `- ${skill.name}: ${clip(skill.description, MAX_DESCRIPTION_CHARS)}${when}`
    })
    .join("\n")
}

function textResult(
  text: string,
  details: Record<string, unknown>,
  isError = false,
): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details: { ...details, isError }, isError }
}

/** 任务层 `skill` 工具：按名称加载一个 Skill 的完整说明。只读。 */
export function createSkillTool(registry: SkillRegistry): AgentTool {
  const catalog = formatSkillCatalog(registry.list())
  return {
    name: "skill",
    label: "skill",
    description: `加载一个 Skill 的完整说明。任务明确匹配某个 Skill，或用户点名某个 Skill 时，先调用本工具再行动。可用 Skill：\n${catalog}`,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill 名称，取自可用 Skill 列表" },
        reload: { type: "boolean", description: "新增/修改 Skill 文件后先重载目录" },
      },
    },
    execute: async (_id, raw) => {
      const params = raw as { name?: unknown; reload?: unknown }
      const reload = params.reload === true
      if (reload) registry.reload()
      const name = typeof params.name === "string" ? params.name.trim() : ""
      if (name.length === 0) {
        return reload
          ? textResult(`已重载。可用 Skill：\n${formatSkillCatalog(registry.list())}`, {
              tool: "skill",
              reloaded: true,
            })
          : textResult("[error] name is required", { tool: "skill" }, true)
      }
      const skill = registry.get(name)
      if (!skill) {
        return textResult(
          `[error] 未知 Skill "${name}"。可用：${
            registry
              .list()
              .map((entry) => entry.name)
              .join("、") || "（无）"
          }`,
          { tool: "skill", name },
          true,
        )
      }
      return textResult(`${skill.name}（来源：${skill.source}）\n\n${skill.content}`, {
        tool: "skill",
        name: skill.name,
        source: skill.source,
      })
    },
  }
}
