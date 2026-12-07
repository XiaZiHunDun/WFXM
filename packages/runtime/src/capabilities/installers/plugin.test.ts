import { describe, expect, it } from "vitest"
import type { CapabilityManifest } from "@butler/domain/capability.js"
import { validateDeclarativePlugin, type CapabilityDependencyRecord } from "./plugin.js"

function plugin(
  name: string,
  composes: { kind: "plugin" | "skill"; name: string }[],
): CapabilityManifest {
  return {
    schemaVersion: 1,
    kind: "plugin",
    name,
    version: "1.0.0",
    description: name,
    exposure: "task",
    plugin: { composes },
  }
}

function skill(name: string): CapabilityManifest {
  return {
    schemaVersion: 1,
    kind: "skill",
    name,
    version: "1.0.0",
    description: name,
    exposure: "both",
    skill: { entry: "SKILL.md" },
  }
}

function record(manifest: CapabilityManifest, status = "enabled"): CapabilityDependencyRecord {
  return { kind: manifest.kind, name: manifest.name, status, manifest }
}

function mapOf(...records: CapabilityDependencyRecord[]) {
  return new Map(records.map((entry) => [`${entry.kind}:${entry.name}`, entry]))
}

describe("validateDeclarativePlugin", () => {
  it("accepts enabled dependencies", () => {
    const records = mapOf(record(skill("review")))
    expect(
      validateDeclarativePlugin(plugin("combo", [{ kind: "skill", name: "review" }]), records),
    ).toBeNull()
  })

  it("rejects missing and disabled dependencies", () => {
    expect(
      validateDeclarativePlugin(plugin("combo", [{ kind: "skill", name: "missing" }]), mapOf()),
    ).toContain("未安装")
    expect(
      validateDeclarativePlugin(
        plugin("combo", [{ kind: "skill", name: "review" }]),
        mapOf(record(skill("review"), "disabled")),
      ),
    ).toContain("未启用")
  })

  it("detects cycles", () => {
    const a = plugin("a", [{ kind: "plugin", name: "b" }])
    const b = plugin("b", [{ kind: "plugin", name: "a" }])
    const records = mapOf(record(a), record(b))
    expect(validateDeclarativePlugin(a, records)).toContain("环")
  })
})
