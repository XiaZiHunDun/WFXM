/**
 * Phase 15：能力曝光计算。
 *
 * 曝光是纯函数：给定已安装记录与策略，算出某层/某项目可见的工具名。
 * 真正的工具对象由装配层按名字解析；这里只决定"谁能看到什么"。
 */
import type { CapabilityRecord } from "@butler/domain/capability.js"
import type { CapabilityPolicy } from "./policy.js"

export interface CapabilityExposureInput {
  readonly layer: "butler" | "task"
  readonly projectId?: string
  /** 子代理：只有 manifest.delegatable=true 的工具包可见。 */
  readonly subagent?: boolean
}

export interface CapabilityExposureResult {
  readonly toolNames: readonly string[]
  readonly diagnostics: readonly string[]
}

function scopeMatches(record: CapabilityRecord, projectId: string | undefined): boolean {
  if (record.scope.kind === "global") return true
  return projectId !== undefined && record.scope.projectId === projectId
}

function layerMatches(record: CapabilityRecord, layer: "butler" | "task"): boolean {
  return record.exposure === "both" || record.exposure === layer
}

function toolNamesOf(record: CapabilityRecord): readonly string[] {
  const tool = record.manifest.tool
  if (!tool) return []
  const excluded = new Set(tool.exclude ?? [])
  return tool.include.filter((name) => !excluded.has(name))
}

/** 展开声明式插件的 composes（最多 3 层，防环）。 */
function expandPlugin(
  record: CapabilityRecord,
  records: readonly CapabilityRecord[],
  depth = 0,
): readonly string[] {
  if (depth > 3) return []
  const composes = record.manifest.plugin?.composes ?? []
  const names: string[] = []
  for (const ref of composes) {
    const target = records.find(
      (entry) => entry.kind === ref.kind && entry.name === ref.name && entry.status === "enabled",
    )
    if (!target) continue
    names.push(...toolNamesOf(target))
    if (target.kind === "plugin") names.push(...expandPlugin(target, records, depth + 1))
  }
  return names
}

export function computeCapabilityExposure(
  records: readonly CapabilityRecord[],
  policy: CapabilityPolicy,
  input: CapabilityExposureInput,
): CapabilityExposureResult {
  const diagnostics: string[] = []
  const names = new Set<string>()

  for (const record of records) {
    if (record.status !== "enabled") continue
    if (!scopeMatches(record, input.projectId)) continue
    if (!layerMatches(record, input.layer)) continue
    if (record.kind === "tool") {
      if (input.subagent === true && record.manifest.delegatable !== true) continue
      for (const name of toolNamesOf(record)) names.add(name)
    } else if (record.kind === "plugin") {
      for (const name of expandPlugin(record, records)) names.add(name)
    }
  }

  const sorted = [...names].sort()
  const cap =
    input.layer === "butler" ? policy.exposure.maxButlerTools : policy.exposure.maxTaskTools
  const toolNames = sorted.slice(0, cap)
  if (sorted.length > cap) {
    diagnostics.push(`capability:truncated:${input.layer}:${sorted.length - cap}`)
  }
  return { toolNames, diagnostics }
}
