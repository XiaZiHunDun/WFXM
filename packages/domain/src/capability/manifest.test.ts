import { describe, expect, it } from "vitest"
import { parseCapabilityManifest } from "./manifest.js"

const skillManifest = {
  schemaVersion: 1,
  kind: "skill",
  name: "code-review",
  version: "1.0.0",
  description: "审查 diff",
  exposure: "both",
  skill: { entry: "SKILL.md" },
}

describe("parseCapabilityManifest", () => {
  it("accepts a valid skill manifest", () => {
    const result = parseCapabilityManifest(skillManifest)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.name).toBe("code-review")
      expect(result.manifest.skill?.entry).toBe("SKILL.md")
    }
  })

  it("rejects two payload blocks", () => {
    const result = parseCapabilityManifest({
      ...skillManifest,
      mcp: { serverId: "srv", transport: "http", url: "https://example.com/mcp" },
    })
    expect(result.ok).toBe(false)
  })

  it("rejects kind/payload mismatch", () => {
    const result = parseCapabilityManifest({ ...skillManifest, kind: "mcp" })
    expect(result.ok).toBe(false)
  })

  it("rejects unsafe skill entry", () => {
    const result = parseCapabilityManifest({
      ...skillManifest,
      skill: { entry: "../secrets/SKILL.md" },
    })
    expect(result.ok).toBe(false)
  })

  it("rejects plugin entry unless code execution is allowed", () => {
    const base = {
      schemaVersion: 1,
      kind: "plugin",
      name: "combo",
      version: "1.0.0",
      description: "组合",
      exposure: "task",
      plugin: { composes: [], entry: "./index.js" },
    }
    expect(parseCapabilityManifest(base).ok).toBe(false)
    expect(parseCapabilityManifest(base, { allowCodeExecution: true }).ok).toBe(true)
  })

  it("requires command for stdio MCP", () => {
    const result = parseCapabilityManifest({
      schemaVersion: 1,
      kind: "mcp",
      name: "local",
      version: "1.0.0",
      description: "local",
      exposure: "task",
      mcp: { serverId: "local", transport: "stdio" },
    })
    expect(result.ok).toBe(false)
  })

  it("rejects mcp token in plaintext fields", () => {
    const result = parseCapabilityManifest({
      schemaVersion: 1,
      kind: "mcp",
      name: "remote",
      version: "1.0.0",
      description: "remote",
      exposure: "task",
      mcp: {
        serverId: "remote",
        transport: "http",
        url: "https://example.com/mcp",
        tokenEnv: "not a var",
      },
    })
    expect(result.ok).toBe(false)
  })

  it("rejects invalid names", () => {
    expect(parseCapabilityManifest({ ...skillManifest, name: "Bad Name" }).ok).toBe(false)
    expect(parseCapabilityManifest({ ...skillManifest, name: "x" }).ok).toBe(false)
  })
})

