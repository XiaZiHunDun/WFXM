import { describe, expect, it } from "vitest"
import {
  estimateMediaUsage,
  parseMediaPricing,
  resolveMediaPrice,
} from "./media-usage.js"

describe("media usage pricing", () => {
  it("已知模型按单位估算费用", () => {
    const estimate = estimateMediaUsage(
      { kind: "image", model: "image-01", units: 2 },
      {},
    )
    expect(estimate.unit).toBe("image")
    expect(estimate.costUsd).toBeCloseTo(0.008)
  })

  it("未知模型只记用量，不估算费用", () => {
    const estimate = estimateMediaUsage(
      { kind: "video", model: "unknown-model", units: 6 },
      {},
    )
    expect(estimate.unit).toBeNull()
    expect(estimate.costUsd).toBeNull()
    expect(estimate.units).toBe(6)
  })

  it("环境变量可覆盖定价表", () => {
    const env = {
      BUTLER_V5_MEDIA_PRICING_JSON: JSON.stringify({
        "custom-model": { unit: "second", usdPerUnit: 0.5 },
      }),
    }
    expect(resolveMediaPrice("custom-model", env)).toEqual({ unit: "second", usdPerUnit: 0.5 })
    expect(estimateMediaUsage({ kind: "video", model: "custom-model", units: 2 }, env).costUsd).toBe(1)
  })

  it("非法定价 JSON 回落到默认表", () => {
    expect(parseMediaPricing({ BUTLER_V5_MEDIA_PRICING_JSON: "{not json" })).toHaveProperty(
      "image-01",
    )
  })
})
