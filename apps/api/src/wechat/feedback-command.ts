import type { Wiring } from "../bootstrap/wiring.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import type { ButlerLoopResult } from "./inbound-butler.js"

/**
 * Phase 2：微信「反馈问题」。优先于模型执行。
 *
 * 支持：
 *   - 反馈问题 / 我要反馈        → 取该 owner 最近一条 incident
 *   - 反馈：<说明>               → 附带用户主动输入的补充说明
 *   - 说明里带 IN-XXXXXX         → 指定问题编号（校验 owner 归属）
 */

const ID_PATTERN = /\bIN-[0-9A-HJKMNP-TV-Z]{6}\b/i

export interface WechatFeedbackCommand {
  readonly note: string
  readonly incidentId: string | null
}

export function parseWechatFeedbackCommand(content: string): WechatFeedbackCommand | null {
  const trimmed = content.trim()
  if (trimmed === "反馈问题" || trimmed === "我要反馈") {
    return { note: "", incidentId: null }
  }
  const match = /^(?:反馈问题|我要反馈|反馈)\s*[:：]\s*(.*)$/s.exec(trimmed)
  if (!match) return null
  const note = (match[1] ?? "").trim()
  const id = ID_PATTERN.exec(note)
  return { note, incidentId: id === null ? null : id[0].toUpperCase() }
}

function done(reply: string, traces: readonly string[]): ButlerLoopResult {
  return {
    reply,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: [...traces],
  }
}

export async function tryWechatFeedbackCommand(args: {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<ButlerLoopResult | null> {
  const command = parseWechatFeedbackCommand(args.content)
  if (command === null) return null

  const service = args.wiring.incidentService
  if (service === null) {
    return done("反馈功能暂不可用，请稍后重试。", ["wechat-feedback: unavailable"])
  }

  const env = args.env ?? process.env
  const subject = resolveOwnerSubject(env, args.fromUserId)
  const result = await service.createFeedback({
    subject,
    ...(command.incidentId === null ? {} : { incidentId: command.incidentId }),
    ...(command.note === "" ? {} : { note: command.note }),
  })

  if (result === null) {
    const reply =
      command.incidentId === null
        ? "最近 24 小时没有可反馈的问题。可以把问题编号（IN-XXXXXX）和说明一起发给我。"
        : `没有找到问题编号 ${command.incidentId}。请确认后重试。`
    return done(reply, ["wechat-feedback: not-found"])
  }

  return done(
    [
      `已提交，反馈编号 ${result.ticketId}。`,
      `管理员会按问题编号 ${result.incidentId} 定位。`,
    ].join("\n"),
    [`wechat-feedback: ${result.ticketId}`],
  )
}
