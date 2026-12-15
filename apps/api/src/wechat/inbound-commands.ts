import type { ButlerLoopResult } from "./inbound-butler.js"
import { tryWechatChangeCommand } from "./change-commands.js"
import { tryWechatConfigCommand } from "./config-commands.js"
import { tryWechatDetailCommand } from "./detail-command.js"
import { tryWechatFeedbackCommand } from "./feedback-command.js"
import { tryWechatIncidentQuery } from "./incident-query.js"
import { tryWechatMemoryCommand } from "./memory-commands.js"
import { tryWechatObservabilityCommand } from "./observability-commands.js"
import { tryWechatProjectCommand } from "./project-surface.js"
import { tryWechatQualityGateCommand } from "./quality-gate.js"
import { tryWechatReplayCommand } from "./replay-commands.js"
import { tryWechatTaskCommand } from "./task-commands.js"
import { tryWechatUndoCommand } from "./undo-command.js"
import { tryWechatWeeklyDigestCommand } from "./weekly-digest-command.js"
import type { McpToolBundle } from "../mcp/bootstrap.js"
import type { Wiring } from "../bootstrap/wiring.js"

/**
 * Pre-loop WeChat slash commands: project surface, tasks, memory, quality gate, subagent.
 */
export async function tryWechatInboundCommand(args: {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly conversationId?: string
  readonly env?: NodeJS.ProcessEnv
  readonly mcpBundle?: McpToolBundle
}): Promise<ButlerLoopResult | null> {
  const handlers = [
    () =>
      tryWechatIncidentQuery({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatFeedbackCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatChangeCommand({
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.conversationId === undefined ? {} : { conversationId: args.conversationId }),
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatDetailCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
      }),
    () =>
      tryWechatUndoCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatProjectCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
        ...(args.mcpBundle === undefined ? {} : { mcpBundle: args.mcpBundle }),
      }),
    () =>
      tryWechatTaskCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.conversationId === undefined ? {} : { conversationId: args.conversationId }),
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatWeeklyDigestCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatMemoryCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatQualityGateCommand({
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
        runtimeStore: args.wiring.runtimeStore,
      }),
    () =>
      tryWechatObservabilityCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatReplayCommand({
        wiring: args.wiring,
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
    () =>
      tryWechatConfigCommand({
        fromUserId: args.fromUserId,
        content: args.content,
        ...(args.env === undefined ? {} : { env: args.env }),
      }),
  ]

  for (const handler of handlers) {
    const result = await handler()
    if (result) return result
  }
  return null
}
