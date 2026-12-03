import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  DEFAULT_CAPABILITY_POLICY,
  applyCapabilityPolicyEnv,
  loadCapabilityPolicy,
  normalizeCapabilityPolicy,
} from "./policy.js"

describe("normalizeCapabilityPolicy", () => {
  it("falls back to defaults for a non-object", () => {
    const result = normalizeCapabilityPolicy("nope")
    expect(result.policy).toEqual(DEFAULT_CAPABILITY_POLICY)
    expect(result.warnings.length).toBeGreaterThan(0)
  })

  it("keeps defaults for invalid fields (fail-closed)", () => {
    const result = normalizeCapabilityPolicy({
      version: 1,
      enabledKinds: ["skill", "unknown"],
      install: { maxInstalled: -1, requireApproval: "yes" },
      mcp: { allowStdio: true, hostAllowlist: [1] },
    })
    expect(result.policy.enabledKinds).toEqual(DEFAULT_CAPABILITY_POLICY.enabledKinds)
    expect(result.policy.install.maxInstalled).toBe(DEFAULT_CAPABILITY_POLICY.install.maxInstalled)
    expect(result.policy.install.requireApproval).toBe(true)
    expect(result.policy.mcp.allowStdio).toBe(true)
    expect(result.policy.mcp.hostAllowlist).toEqual([])
  })

  it("rejects unsupported schema versions", () => {
    const result = normalizeCapabilityPolicy({ version: 2, enabledKinds: [] })
    expect(result.policy).toEqual(DEFAULT_CAPABILITY_POLICY)
  })
})

describe("applyCapabilityPolicyEnv", () => {
  it("applies valid env overrides", () => {
    const result = applyCapabilityPolicyEnv(DEFAULT_CAPABILITY_POLICY, {
      BUTLER_V5_CAPABILITY_KINDS: "skill,tool",
      BUTLER_V5_CAPABILITY_MAX_INSTALLED: "5",
      BUTLER_V5_MCP_ALLOW_STDIO: "1",
    })
    expect(result.policy.enabledKinds).toEqual(["skill", "tool"])
    expect(result.policy.install.maxInstalled).toBe(5)
    expect(result.policy.mcp.allowStdio).toBe(true)
  })

  it("ignores invalid env values", () => {
    const result = applyCapabilityPolicyEnv(DEFAULT_CAPABILITY_POLICY, {
      BUTLER_V5_CAPABILITY_KINDS: "skill,nope",
      BUTLER_V5_CAPABILITY_MAX_INSTALLED: "abc",
    })
    expect(result.policy.enabledKinds).toEqual(DEFAULT_CAPABILITY_POLICY.enabledKinds)
    expect(result.warnings.length).toBe(2)
  })
})

describe("loadCapabilityPolicy", () => {
  it("reads .butler/capabilities.json before env", () => {
    const root = mkdtempSync(join(tmpdir(), "cap-policy-"))
    mkdirSync(join(root, ".butler"), { recursive: true })
    writeFileSync(
      join(root, ".butler", "capabilities.json"),
      JSON.stringify({ version: 1, enabledKinds: ["skill"], install: { maxInstalled: 3 } }),
    )
    const result = loadCapabilityPolicy({ cwd: root, env: {} })
    expect(result.policy.enabledKinds).toEqual(["skill"])
    expect(result.policy.install.maxInstalled).toBe(3)
  })

  it("keeps defaults when the file is corrupt", () => {
    const root = mkdtempSync(join(tmpdir(), "cap-policy-bad-"))
    mkdirSync(join(root, ".butler"), { recursive: true })
    writeFileSync(join(root, ".butler", "capabilities.json"), "{not json")
    const result = loadCapabilityPolicy({ cwd: root, env: {} })
    expect(result.policy).toEqual(DEFAULT_CAPABILITY_POLICY)
  })
})
