import { describe, expect, it } from "vitest"
import {
  BUILTIN_INTEGRATED_CAPABILITIES,
  MCP_INTEGRATED_CAPABILITIES,
  PLANNED_CAPABILITIES,
  describePlannedCapabilities,
  findPlannedCapability,
  formatCapabilityGap,
  formatCapabilityGapForTool,
  formatCapabilityUnavailable,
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
    expect(formatCapabilityGapForTool("send_email")).toContain("邮件读写与发送")
    expect(findPlannedCapability("email_read")?.id).toBe("email")
    expect(findPlannedCapability("email_download")?.id).toBe("email")
    expect(findPlannedCapability("email_send")?.id).toBe("email")
    expect(formatCapabilityGapForTool("send_email")).not.toContain("[未接入] 邮件发送")
    expect(formatCapabilityUnavailable("email_search")).toContain("邮件读写")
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

  it("MCP 已接入能力不在待接入清单，但保留未接入/暂不可用信封", () => {
    expect(PLANNED_CAPABILITIES.map((capability) => capability.id)).not.toContain("git_host")
    expect(PLANNED_CAPABILITIES.map((capability) => capability.id)).not.toContain("weather")
    expect(PLANNED_CAPABILITIES.map((capability) => capability.id)).not.toContain("web_search")
    expect(PLANNED_CAPABILITIES.map((capability) => capability.id)).not.toContain("email")
    // 本地已落地能力不再出现在未接入清单（库存/生日档案由本地 store + 工具提供）。
    expect(PLANNED_CAPABILITIES.map((capability) => capability.id)).not.toContain("inventory")
    expect(PLANNED_CAPABILITIES.map((capability) => capability.id)).not.toContain("birthday_store")
    expect(findPlannedCapability("inventory_list")).toBeNull()
    expect(findPlannedCapability("birthday_add")).toBeNull()
    // 健康档案改为本地手工记录 + 本地汇总，不再是能力缺口。
    expect(PLANNED_CAPABILITIES.map((capability) => capability.id)).not.toContain("health_log")
    expect(findPlannedCapability("health_log")).toBeNull()
    expect(findPlannedCapability("health_summary")).toBeNull()
    expect(BUILTIN_INTEGRATED_CAPABILITIES.map((capability) => capability.id)).toContain("email")
    expect(MCP_INTEGRATED_CAPABILITIES.map((capability) => capability.id)).toContain("git_host")
    expect(MCP_INTEGRATED_CAPABILITIES.map((capability) => capability.id)).toContain("weather")
    expect(MCP_INTEGRATED_CAPABILITIES.map((capability) => capability.id)).not.toContain(
      "web_search",
    )
    expect(formatCapabilityGap("git_host").startsWith("[未接入]")).toBe(true)
    expect(formatCapabilityGap("weather").startsWith("[未接入]")).toBe(true)
    const unavailable = formatCapabilityUnavailable("git_host")
    expect(unavailable.startsWith("[暂不可用]")).toBe(true)
    expect(unavailable).toContain("Git 平台读取")
    expect(unavailable).not.toContain("未接入")
    expect(formatCapabilityUnavailable("air_quality")).toContain("天气与空气质量")
    expect(formatCapabilityGapForTool("list_issues")).toContain("Git 平台读取")
    expect(formatCapabilityGapForTool("git_list_issues")).toContain("Git 平台读取")
    expect(formatCapabilityGapForTool("get_weather")).toContain("天气与空气质量")
    expect(findPlannedCapability("git_ci_status")?.id).toBe("git_host")
    expect(findPlannedCapability("weather_air_quality")?.id).toBe("weather")
    // 网页检索改为内置无 key 浏览器工具，不再是缺口或 MCP 待挂载能力。
    expect(findPlannedCapability("web_search")).toBeNull()
    expect(formatCapabilityGapForTool("search_web")).toBeNull()
  })

  it("能力目录里已出现稳定工具时不再列入尚未接入", () => {
    const line = describePlannedCapabilities(["git_list_issues"])
    expect(line).not.toContain("Git 平台读取")
    expect(line).toContain("天气与空气质量")
    expect(line).not.toContain("网页检索")
    expect(line).toContain("邮件读写与发送")
    const mailLine = describePlannedCapabilities(["email_search"])
    expect(mailLine).not.toContain("邮件读写与发送")
    expect(describePlannedCapabilities(["weather_forecast"])).not.toContain("天气与空气质量")
    const built = buildSystemPrompt({
      now: "2026-12-16T02:00:00.000Z",
      capabilityCatalog:
        "本轮可用工具：\n- git_list_issues：读取 Issue\n- weather_forecast：查天气\n- web_search：检索网页\n- email_search：检索邮件",
    })
    expect(built.text).not.toContain("Git 平台读取")
    expect(built.text).not.toContain("天气与空气质量")
    expect(built.text).not.toContain("网页检索")
    expect(built.text).not.toContain("邮件读写与发送")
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
