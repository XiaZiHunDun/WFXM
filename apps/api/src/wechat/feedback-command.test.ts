import { describe, expect, it } from "vitest"
import type { IncidentService } from "../observability/incident-service.js"
import type { Wiring } from "../bootstrap/wiring.js"
import {
  parseWechatFeedbackCommand,
  tryWechatFeedbackCommand,
} from "./feedback-command.js"

const env = { BUTLER_OWNER_WECHAT_ID: "owner-1" } as NodeJS.ProcessEnv

function wiringWith(service: IncidentService | null): Wiring {
  return { incidentService: service } as unknown as Wiring
}

describe("parseWechatFeedbackCommand", () => {
  it("recognizes the bare triggers", () => {
    expect(parseWechatFeedbackCommand("反馈问题")).toEqual({ note: "", incidentId: null })
    expect(parseWechatFeedbackCommand(" 我要反馈 ")).toEqual({ note: "", incidentId: null })
  })

  it("captures an optional note and problem id", () => {
    expect(parseWechatFeedbackCommand("反馈：安装失败")).toEqual({
      note: "安装失败",
      incidentId: null,
    })
    expect(parseWechatFeedbackCommand("反馈问题: 安装失败 in-7k3f9q")).toEqual({
      note: "安装失败 in-7k3f9q",
      incidentId: "IN-7K3F9Q",
    })
  })

  it("does not steal unrelated text", () => {
    expect(parseWechatFeedbackCommand("反馈")).toBeNull()
    expect(parseWechatFeedbackCommand("帮我反馈一下今天的任务")).toBeNull()
  })
})

describe("tryWechatFeedbackCommand", () => {
  it("returns null for unrelated content", async () => {
    const result = await tryWechatFeedbackCommand({
      wiring: wiringWith(null),
      fromUserId: "owner-1",
      content: "今天天气怎么样",
      env,
    })
    expect(result).toBeNull()
  })

  it("reports the ticket id on success", async () => {
    const service = {
      async createFeedback() {
        return {
          ticketId: "FB-7K3F9Q",
          incidentId: "IN-7K3F9Q",
          persisted: true,
          reused: false,
        }
      },
    } as unknown as IncidentService
    const result = await tryWechatFeedbackCommand({
      wiring: wiringWith(service),
      fromUserId: "owner-1",
      content: "反馈：安装失败",
      env,
    })
    expect(result?.reply).toContain("FB-7K3F9Q")
    expect(result?.reply).toContain("IN-7K3F9Q")
  })

  it("explains when there is nothing to attach feedback to", async () => {
    const service = {
      async createFeedback() {
        return null
      },
    } as unknown as IncidentService
    const result = await tryWechatFeedbackCommand({
      wiring: wiringWith(service),
      fromUserId: "owner-1",
      content: "反馈问题",
      env,
    })
    expect(result?.reply).toContain("没有可反馈的问题")
  })

  it("degrades gracefully without an incident service", async () => {
    const result = await tryWechatFeedbackCommand({
      wiring: wiringWith(null),
      fromUserId: "owner-1",
      content: "反馈问题",
      env,
    })
    expect(result?.reply).toContain("暂不可用")
  })
})
