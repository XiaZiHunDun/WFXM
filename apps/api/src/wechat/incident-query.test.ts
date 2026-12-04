import { describe, expect, it } from "vitest"
import type { IncidentRecord } from "@butler/persistence"
import type { Wiring } from "../bootstrap/wiring.js"
import { isIncidentQuery, tryWechatIncidentQuery } from "./incident-query.js"

function record(overrides: Partial<IncidentRecord> = {}): IncidentRecord {
  return {
    incidentId: "IN-7K3F9Q",
    createdAt: new Date("2026-12-04T06:00:00.000Z"),
    lastSeenAt: new Date("2026-12-04T06:00:00.000Z"),
    occurrenceCount: 1,
    status: "open",
    stage: "tool",
    errorCode: "E-TOOL-01",
    turnId: "turn-1",
    messageId: null,
    conversationId: "conv-1",
    subject: "owner",
    projectId: null,
    taskId: null,
    runId: null,
    stepId: null,
    toolName: "run_command",
    summary: "工具执行失败",
    detail: {},
    appVersion: null,
    ...overrides,
  }
}

function wiringWith(last: IncidentRecord | null): Wiring {
  return {
    incidentService: {
      async record() {
        return { incidentId: "IN-000000", persisted: true }
      },
      async findLastIncident() {
        return last
      },
      async findIncident() {
        return last
      },
    },
  } as unknown as Wiring
}

describe("incident query", () => {
  it("recognizes the natural-language triggers", () => {
    expect(isIncidentQuery("上次怎么了")).toBe(true)
    expect(isIncidentQuery("刚才怎么了？")).toBe(true)
    expect(isIncidentQuery("上次报错")).toBe(true)
    expect(isIncidentQuery("帮我写个脚本")).toBe(false)
  })

  it("returns the latest incident id for the owner", async () => {
    const result = await tryWechatIncidentQuery({
      wiring: wiringWith(record()),
      fromUserId: "owner",
      content: "上次怎么了",
      env: {},
    })
    expect(result?.reply).toContain("IN-7K3F9Q")
    expect(result?.reply).toContain("E-TOOL-01")
    expect(result?.reply).toContain("工具执行失败")
  })

  it("gives a readable reply when nothing was recorded", async () => {
    const result = await tryWechatIncidentQuery({
      wiring: wiringWith(null),
      fromUserId: "owner",
      content: "刚才怎么了",
      env: {},
    })
    expect(result?.reply).toBe("最近 24 小时没有记录到失败。")
  })

  it("ignores unrelated messages", async () => {
    const result = await tryWechatIncidentQuery({
      wiring: wiringWith(record()),
      fromUserId: "owner",
      content: "今天天气怎样",
      env: {},
    })
    expect(result).toBeNull()
  })
})
