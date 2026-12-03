import { describe, expect, it } from "vitest"
import { DEFAULT_APPROVAL_TTL_MS, resolveApprovalTtlMs } from "./approval-config.js"

describe("resolveApprovalTtlMs", () => {
  it("returns undefined for unset or invalid values and warns once", () => {
    expect(resolveApprovalTtlMs({})).toBeUndefined()
    const warnings: string[] = []
    expect(
      resolveApprovalTtlMs(
        { BUTLER_V5_APPROVAL_TTL_MS: "soon" },
        { warn: (message) => warnings.push(message) },
      ),
    ).toBeUndefined()
    expect(warnings).toHaveLength(1)
  })

  it("reads positive values and treats non-positive values as disabled", () => {
    expect(resolveApprovalTtlMs({ BUTLER_V5_APPROVAL_TTL_MS: "60000" })).toBe(60_000)
    expect(resolveApprovalTtlMs({ BUTLER_V5_APPROVAL_TTL_MS: "0" })).toBe(0)
    expect(resolveApprovalTtlMs({ BUTLER_V5_APPROVAL_TTL_MS: "-5" })).toBe(0)
  })

  it("exposes the shared 30-minute default", () => {
    expect(DEFAULT_APPROVAL_TTL_MS).toBe(30 * 60_000)
  })
})
