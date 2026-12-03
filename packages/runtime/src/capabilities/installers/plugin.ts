/**
 * Phase 15：声明式插件校验。
 *
 * 插件不允许携带可执行入口（由 manifest 解析层拒绝）；这里只校验
 * composes 依赖存在、已启用且无环。
 */
import { capabilityId, type CapabilityManifest } from "@butler/domain/capability.js"

export interface CapabilityDependencyRecord {
  readonly kind: CapabilityManifest["kind"]
  readonly name: string
  readonly status: string
  readonly manifest: CapabilityManifest
}

export function validateDeclarativePlugin(
  manifest: CapabilityManifest,
  records: ReadonlyMap<string, CapabilityDependencyRecord>,
): string | null {
  const composes = manifest.plugin?.composes ?? []
  if (composes.length === 0) return "插件至少需要一个 composes 依赖"

  for (const ref of composes) {
    const id = capabilityId(ref.kind, ref.name)
    const target = records.get(id)
    if (!target || target.status === "uninstalled") return `插件依赖 "${id}" 未安装`
    if (target.status !== "enabled") return `插件依赖 "${id}" 未启用`
  }

  // 环检测：从当前插件出发，沿 composes 深度优先。
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const selfId = capabilityId(manifest.kind, manifest.name)

  const walk = (current: CapabilityDependencyRecord, depth: number): string | null => {
    if (depth > 8) return "插件依赖层级过深"
    const id = capabilityId(current.kind, current.name)
    if (visiting.has(id)) return `插件依赖存在环：${id}`
    if (visited.has(id)) return null
    visiting.add(id)
    for (const ref of current.manifest.plugin?.composes ?? []) {
      const nextId = capabilityId(ref.kind, ref.name)
      if (nextId === selfId) return `插件依赖存在环：${selfId}`
      const next = records.get(nextId)
      if (!next) continue
      const reason = walk(next, depth + 1)
      if (reason) return reason
    }
    visiting.delete(id)
    visited.add(id)
    return null
  }

  return walk(
    {
      kind: manifest.kind,
      name: manifest.name,
      status: "enabled",
      manifest,
    },
    0,
  )
}
