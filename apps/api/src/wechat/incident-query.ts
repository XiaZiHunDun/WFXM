import {
  ERROR_CODES,
  type TraceErrorCode,
} from "@butler/domain/observability/error-codes.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import type { ButlerLoopResult } from "./inbound-butler.js"

/**
 * Phase 1：自然语言「上次怎么了」查询。优先于模型执行，只返回该 owner
 * 最近 24 小时最近一条 open incident 的编号、错误码与时间。
 */

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DEFAULT_WITHIN_MS = 24 * 60 * 60 * 1000

const TRIGGERS: ReadonlySet<string> = new Set([
  "上次怎么了",
  "刚才怎么了",
  "上次报错",
  "刚才失败",
  "出什么问题了",
])

function normalize(content: string): string {
  return content
    .trim()
    .replace(/[。！!？?，,、\s]+$/u, "")
    .trim()
}

/** 是否是「上次怎么了」类查询。 */
export function isIncidentQuery(content: string): boolean {
  return TRIGGERS.has(normalize(content))
}

function pad(n: number): string {
  return n.toString().padStart(2, "0")
}

/** `MM-DD HH:mm` in Asia/Shanghai (UTC+8, no DST). */
function formatShanghaiClock(ms: number): string {
  const d = new Date(ms + SHANGHAI_OFFSET_MS)
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes(),
  )}`
}

function errorTitle(code: string): string {
  const info = ERROR_CODES[code as TraceErrorCode]
  return info?.title ?? "内部错误"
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

export async function tryWechatIncidentQuery(args: {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<ButlerLoopResult | null> {
  if (!isIncidentQuery(args.content)) return null
  const env = args.env ?? process.env
  const subject = resolveOwnerSubject(env, args.fromUserId)
  const record = await args.wiring.incidentService?.findLastIncident(subject, DEFAULT_WITHIN_MS)
  if (record === undefined || record === null) {
    return done("最近 24 小时没有记录到失败。", ["wechat-incident: none"])
  }
  const clock = formatShanghaiClock(record.lastSeenAt.getTime())
  return done(
    [
      `最近一次问题是 ${record.incidentId}（${record.errorCode}，${errorTitle(record.errorCode)}），发生在 ${clock}。`,
      "已记录；如需帮助，把这条信息发给管理员即可按编号定位。",
    ].join("\n"),
    [`wechat-incident: ${record.incidentId}`],
  )
}
