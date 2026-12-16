import type { ButlerLoopResult } from "./inbound-butler.js"
import type { McpToolBundle } from "../mcp/bootstrap.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { runInboundCommand } from "./inbound-command-registry.js"

/**
 * Pre-loop WeChat slash commands: project surface, tasks, memory, quality gate, subagent.
 *
 * Phase 19-A3：handler 的判定顺序迁到 `inbound-command-registry.ts` 的显式
 * priority 表；本文件保留入口签名，调用方不需要改动。
 */
export async function tryWechatInboundCommand(args: {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly conversationId?: string
  readonly env?: NodeJS.ProcessEnv
  readonly mcpBundle?: McpToolBundle
}): Promise<ButlerLoopResult | null> {
  return runInboundCommand(args)
}
