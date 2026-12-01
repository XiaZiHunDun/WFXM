import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ownerRateLimitRetryAfterSeconds,
  resetOwnerRateLimitForTests,
  tryAcquireOwnerSlot,
} from "./owner-rate-limit.js"

const BASE_MS = Date.parse("2026-12-01T00:00:00Z")

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { BUTLER_V5_OWNER_RATE_LIMIT_WINDOW_MS: "60000", ...overrides } as NodeJS.ProcessEnv
}

describe("owner rate limit", () => {
  beforeEach(() => {
    resetOwnerRateLimitForTests()
    vi.useFakeTimers()
    vi.setSystemTime(new Date(BASE_MS))
  })

  afterEach(() => {
    vi.useRealTimers()
    resetOwnerRateLimitForTests()
  })

  it("allows requests up to the configured cap and rejects the next one", () => {
    const e = env({ BUTLER_V5_OWNER_RATE_LIMIT_MAX: "2" })
    expect(tryAcquireOwnerSlot("owner", e)).toBe(true)
    expect(tryAcquireOwnerSlot("owner", e)).toBe(true)
    expect(tryAcquireOwnerSlot("owner", e)).toBe(false)
  })

  it("keeps different owner keys isolated", () => {
    const e = env({ BUTLER_V5_OWNER_RATE_LIMIT_MAX: "1" })
    expect(tryAcquireOwnerSlot("owner-a", e)).toBe(true)
    // owner-b 不受 owner-a 已用额度影响。
    expect(tryAcquireOwnerSlot("owner-b", e)).toBe(true)
    expect(tryAcquireOwnerSlot("owner-a", e)).toBe(false)
    expect(tryAcquireOwnerSlot("owner-b", e)).toBe(false)
  })

  it("frees capacity once the sliding window passes", () => {
    const e = env({ BUTLER_V5_OWNER_RATE_LIMIT_MAX: "1" })
    expect(tryAcquireOwnerSlot("owner", e)).toBe(true)
    expect(tryAcquireOwnerSlot("owner", e)).toBe(false)
    vi.setSystemTime(new Date(BASE_MS + 60_001))
    expect(tryAcquireOwnerSlot("owner", e)).toBe(true)
  })

  it("disables throttling when the window is zero", () => {
    const e = env({
      BUTLER_V5_OWNER_RATE_LIMIT_WINDOW_MS: "0",
      BUTLER_V5_OWNER_RATE_LIMIT_MAX: "1",
    })
    for (let i = 0; i < 5; i++) expect(tryAcquireOwnerSlot("owner", e)).toBe(true)
  })

  it("falls back to defaults for invalid env values", () => {
    const e = env({ BUTLER_V5_OWNER_RATE_LIMIT_MAX: "nope" })
    // 默认上限 120：前 120 次允许，第 121 次拒绝。
    for (let i = 0; i < 120; i++) expect(tryAcquireOwnerSlot("owner", e)).toBe(true)
    expect(tryAcquireOwnerSlot("owner", e)).toBe(false)
  })

  it("derives Retry-After seconds from the window", () => {
    expect(ownerRateLimitRetryAfterSeconds(env())).toBe(60)
    expect(
      ownerRateLimitRetryAfterSeconds(env({ BUTLER_V5_OWNER_RATE_LIMIT_WINDOW_MS: "0" })),
    ).toBe(0)
  })
})
