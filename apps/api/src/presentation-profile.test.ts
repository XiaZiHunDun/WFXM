import { describe, expect, it } from "vitest"
import {
  PRESENTATION_PROFILE_HEADER,
  resolvePresentationProfile,
} from "./presentation-profile.js"

describe("presentation profile（P3）", () => {
  it("只有显式 demo 才切换 profile", () => {
    expect(PRESENTATION_PROFILE_HEADER).toBe("x-presentation-profile")
    expect(resolvePresentationProfile(undefined).id).toBe("wechat")
    expect(resolvePresentationProfile("").id).toBe("wechat")
    expect(resolvePresentationProfile("wechat").id).toBe("wechat")
    expect(resolvePresentationProfile(" Demo ").id).toBe("demo")
  })
})
