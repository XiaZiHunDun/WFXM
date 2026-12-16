import { describe, expect, it } from "vitest"
import {
  PLANNED_CAPABILITIES,
  describePlannedCapabilities,
  findPlannedCapability,
  formatCapabilityGap,
  formatCapabilityGapForTool,
} from "./capability-gap.js"
import { resolveButlerDecision } from "./butler-decision.js"
import { buildSystemPrompt } from "./prompt-builder.js"

describe("capability gap 信封（P20 P0）", () => {
  it("每个未接入能力都有用户可读的信封文案", () => {
    for (const capability of PLANNED_CAPABILITIES) {
      const text = formatCapabilityGap(capability.id)
      expect(text.startsWith("[未接入]")).toBe(true)
      expect(text).toContain(capability.label)
      expect(text).toContain(capability.hint)
    }
  })

  it("归一化工具名能映射到缺口，未知名字仍返回 null", () => {
    expect(formatCapabilityGapForTool("get_weather")).toContain("天气")
    expect(formatCapabilityGapForTool("query_email_search")).toContain("邮件")
    expect(formatCapabilityGapForTool("start_task")).toBeNull()
    expect(formatCapabilityGapForTool("totally_unknown_tool")).toBeNull()
    expect(findPlannedCapability("weather_forecast")?.id).toBe("weather")
  })

  it("一句话清单列出未接入能力并明确禁止编造", () => {
    const line = describePlannedCapabilities()
    expect(line).toContain("尚未接入的能力")
    expect(line).toContain("天气与空气质量")
    expect(line).toContain("不要编造结果")
  })

  it("提示词 S1 带上未接入能力清单", () => {
    const built = buildSystemPrompt({ now: "2026-12-16T02:00:00.000Z" })
    expect(built.text).toContain("尚未接入的能力")
  })

  it("模型调用未接入能力工具时得到缺口信封而不是未知工具", () => {
    const decision = resolveButlerDecision(
      { name: "get_weather", args: { city: "北京" } },
      { sourceRef: "conversation:c1" },
    )
    expect(decision?.kind).toBe("reply")
    expect(decision?.kind === "reply" ? decision.reply : "").toContain("[未接入]")
    expect(
      resolveButlerDecision({ name: "no_such_tool", args: {} }, { sourceRef: "conversation:c1" }),
    ).toBeNull()
  })
})
