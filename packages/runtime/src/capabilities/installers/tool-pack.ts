/**
 * Phase 15：声明式工具包校验。
 *
 * 工具包不安装新代码，只选择已存在的内置/MCP 工具；因此安装时必须
 * 校验 include 全部存在、exclude 属于 include。
 */
import type { CapabilityManifest } from "@butler/domain/capability.js"

export function validateToolPackManifest(
  manifest: CapabilityManifest,
  knownToolNames: readonly string[],
): string | null {
  const tool = manifest.tool
  if (!tool) return "缺少 tool 配置"
  if (tool.include.length === 0) return "tool.include 不能为空"
  const include = new Set(tool.include)
  for (const name of tool.include) {
    if (!knownToolNames.includes(name)) return `未知工具 "${name}"`
  }
  for (const name of tool.exclude ?? []) {
    if (!include.has(name)) return `tool.exclude "${name}" 不在 include 内`
  }
  return null
}
