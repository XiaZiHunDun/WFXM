/**
 * Phase 19-A3：渠道命令注册表。
 *
 * 把原来 `inbound-commands.ts` 里靠数组顺序表达的 13 个 handler 改成显式
 * priority 表。命中语义不变：按 priority 升序，第一个返回非 null 的 handler 生效。
 *
 * 这里只登记“命令 → handler”的对应关系；handler 自身仍留在原文件，保持可单测。
 */
import { resolveAsyncCommand, type AsyncCommandSpec } from "@butler/runtime/butler/index.js"
import type { McpToolBundle } from "../mcp/bootstrap.js"
import type { Wiring } from "../bootstrap/wiring.js"
import type { ButlerLoopResult } from "./loop-result.js"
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

export interface InboundCommandContext {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly conversationId?: string
  readonly env?: NodeJS.ProcessEnv
  readonly mcpBundle?: McpToolBundle
}

/** 优先级 10–130，与迁移前的 handler 数组顺序一一对应。 */
export const INBOUND_COMMANDS: readonly AsyncCommandSpec<
  InboundCommandContext,
  ButlerLoopResult
>[] = [
  {
    id: "incident-query",
    priority: 10,
    run: (ctx) =>
      tryWechatIncidentQuery({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "feedback",
    priority: 20,
    run: (ctx) =>
      tryWechatFeedbackCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "change",
    priority: 30,
    run: async (ctx) =>
      tryWechatChangeCommand({
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.conversationId === undefined ? {} : { conversationId: ctx.conversationId }),
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "detail",
    priority: 40,
    run: (ctx) =>
      tryWechatDetailCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.conversationId === undefined ? {} : { conversationId: ctx.conversationId }),
      }),
  },
  {
    id: "undo",
    priority: 50,
    run: (ctx) =>
      tryWechatUndoCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "project",
    priority: 60,
    run: (ctx) =>
      tryWechatProjectCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
        ...(ctx.mcpBundle === undefined ? {} : { mcpBundle: ctx.mcpBundle }),
      }),
  },
  {
    id: "task",
    priority: 70,
    run: (ctx) =>
      tryWechatTaskCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.conversationId === undefined ? {} : { conversationId: ctx.conversationId }),
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "weekly-digest",
    priority: 80,
    run: (ctx) =>
      tryWechatWeeklyDigestCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "memory",
    priority: 90,
    run: (ctx) =>
      tryWechatMemoryCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "quality-gate",
    priority: 100,
    run: (ctx) =>
      tryWechatQualityGateCommand({
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
        runtimeStore: ctx.wiring.runtimeStore,
      }),
  },
  {
    id: "observability",
    priority: 110,
    run: (ctx) =>
      tryWechatObservabilityCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "replay",
    priority: 120,
    run: (ctx) =>
      tryWechatReplayCommand({
        wiring: ctx.wiring,
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
  {
    id: "config",
    priority: 130,
    run: (ctx) =>
      tryWechatConfigCommand({
        fromUserId: ctx.fromUserId,
        content: ctx.content,
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }),
  },
]

/** 按注册表顺序执行渠道命令；没有命中返回 null。 */
export async function runInboundCommand(
  ctx: InboundCommandContext,
): Promise<ButlerLoopResult | null> {
  const resolved = await resolveAsyncCommand(INBOUND_COMMANDS, ctx)
  return resolved?.outcome ?? null
}
