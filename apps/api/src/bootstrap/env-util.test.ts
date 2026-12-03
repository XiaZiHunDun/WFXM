import { describe, expect, it } from "vitest"
import { envTruthy, parseBooleanFlag } from "./env-util.js"

describe("envTruthy (shared env boolean convention)", () => {
  it("treats 1/true/yes/on as truthy (trimmed, case-insensitive)", () => {
    for (const truthy of ["1", "true", "yes", "on", " 1 ", "TRUE", "Yes"]) {
      expect(envTruthy(truthy)).toBe(true)
    }
  })

  it("treats empty / missing / 0 / false / off / arbitrary as falsy", () => {
    expect(envTruthy(undefined)).toBe(false)
    expect(envTruthy("")).toBe(false)
    expect(envTruthy("   ")).toBe(false)
    for (const falsy of ["0", "false", "off", "no", "2", "enabled"]) {
      expect(envTruthy(falsy)).toBe(false)
    }
  })
})

describe("parseBooleanFlag (explicit default)", () => {
  it("keeps the fallback when unset or blank", () => {
    expect(parseBooleanFlag(undefined, true)).toBe(true)
    expect(parseBooleanFlag("", true)).toBe(true)
    expect(parseBooleanFlag("  ", true)).toBe(true)
    expect(parseBooleanFlag(undefined, false)).toBe(false)
  })

  it("parses explicit values in both directions", () => {
    expect(parseBooleanFlag("1", false)).toBe(true)
    expect(parseBooleanFlag("yes", false)).toBe(true)
    expect(parseBooleanFlag("0", true)).toBe(false)
    expect(parseBooleanFlag("false", true)).toBe(false)
    expect(parseBooleanFlag("off", true)).toBe(false)
  })
})
