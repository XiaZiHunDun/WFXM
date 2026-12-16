import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import type { ButlerLoopResult } from "../wechat/inbound-butler.js"
import type { ButlerRuntimeProvider } from "../butler/runtime-provider.js"
import { createButlerRuntimeProvider } from "../butler/runtime-provider.js"
import type { Wiring } from "./wiring.js"

/**
 * P19-F2：CLI 入口收敛为 `butler.handle()` 的薄包装。
 *
 * 以前 CLI 直接进 legacy 执行循环，与微信/Slack 形成第二条执行路径；
 * 现在和所有渠道一样只走 `ButlerRuntime`。返回值形状保持不变，调用方无感。
 */
export function defaultCliConversationId(subject: string, goal: string): string {
  const slug = Buffer.from(goal, "utf8").toString("base64url").slice(0, 16)
  return `cli-${subject}-${slug}`
}

export async function runCliGoal(args: {
  readonly wiring: Wiring
  readonly goal: string
  readonly subject?: string
  readonly conversationId?: string
  readonly env?: NodeJS.ProcessEnv
  /** Test seam：跳过装配，直接注入 provider。 */
  readonly provider?: ButlerRuntimeProvider
}): Promise<ButlerLoopResult> {
  const env = args.env ?? process.env
  const subject = args.subject ?? resolveOwnerSubject(env, "cli-owner")
  const idempotencyKey = `cli-${Date.now()}`
  const conversationId = args.conversationId ?? defaultCliConversationId(subject, args.goal)
  const provider = args.provider ?? createButlerRuntimeProvider(args.wiring, { env })
  const assembly = await provider.assembly()
  const result = await assembly.butler.handle({
    conversationId,
    userId: subject,
    projectId: "cli",
    content: args.goal,
    messageId: idempotencyKey,
  })
  return {
    reply: result.reply,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: result.traces,
  }
}
