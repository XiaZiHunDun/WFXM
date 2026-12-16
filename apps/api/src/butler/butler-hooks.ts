/**
 * Phase 19-C：渠道侧内置 hook。
 *
 * 把 legacy 里散在 `inbound-butler.ts` 的两段硬编码逻辑搬进 hook 通道：
 *   - 垃圾检测 → `beforeTurn` 短路（零模型调用）；
 *   - 审批疲劳 → `beforeTool` 门禁（cooldown / checklist / allow）。
 *
 * checklist 在管家轨不再挂起 Run，而是 veto 该次工具调用并把确认清单回灌
 * 给模型，由模型向主人要确认——任务层的 Run 暂停语义属于任务层。
 */
import { randomUUID } from "node:crypto"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ButlerHook } from "@butler/runtime/butler/hooks.js"
import { auditFatigueReader } from "../lib/fatigue/audit-reader.js"
import type { AuditFatigueDetail } from "../lib/fatigue/audit-event.js"
import { executeToolWithFatigue } from "../lib/fatigue/execute-tool-with-fatigue.js"
import {
  hasAbnormalStructure,
  hasExcessiveEmojiRatio,
  hasExcessiveLength,
  hasRepeatedCharacter,
  hasRepeatedLines,
  hasRepeatedTokens,
  resolveMaxSpamChars,
} from "./spam-detectors.js"

/** 垃圾检测：命中即短路，返回固定话术，不调模型。 */
export function createSpamGuardHook(env: NodeJS.ProcessEnv = process.env): ButlerHook {
  const maxChars = resolveMaxSpamChars(env)
  return {
    name: "spam-guard",
    async beforeTurn(ctx) {
      const content = ctx.content
      if (content.length === 0) return null
      const reason =
        hasExcessiveLength(content, maxChars) ??
        hasRepeatedCharacter(content) ??
        hasExcessiveEmojiRatio(content) ??
        hasRepeatedLines(content) ??
        hasRepeatedTokens(content) ??
        hasAbnormalStructure(content)
      if (reason === null) return null
      return { reply: reason, traces: ["spam-guard:short-circuit"], rule: "spam-guard" }
    },
  }
}

/**
 * 审批疲劳门禁：cooldown 睡够再放行，checklist 拒绝本次调用并给出清单。
 *
 * `beforeTool` 对 write/external 默认 fail-closed：审计读失败时宁可拒绝，
 * 也不能静默跳过疲劳校验。
 */
export function createFatigueHook(args: {
  readonly runtimeStore: RuntimeStore
  readonly actor?: string
}): ButlerHook {
  return {
    name: "approval-fatigue",
    failPolicy: "closed",
    // 该 hook 内部会按 legacy 语义 sleep 一次 cooldown（默认 3s），
    // 必须给足超时，否则会被 hook 默认 2s 误杀并 fail-closed 拦掉工具。
    timeoutMs: 15_000,
    async beforeTool(ctx, call) {
      const decision = await executeToolWithFatigue(
        call.name,
        call.args,
        auditFatigueReader(args.runtimeStore, { columnActor: true }),
      )
      const detail: AuditFatigueDetail =
        decision.kind === "cooldown"
          ? {
              cooldown_applied: { duration_ms: decision.durationMs },
              fatigue_signal: decision.signal,
            }
          : decision.kind === "checklist"
            ? { checklist_required: true, fatigue_signal: decision.signal }
            : decision.kind === "allow" && decision.signal
              ? { fatigue_signal: decision.signal }
              : {}
      try {
        await args.runtimeStore.appendAuditEvent({
          auditId: randomUUID(),
          runId: null,
          conversationId: ctx.conversationId,
          action: "fatigue.decision",
          actor: args.actor ?? "fatigue-agent",
          subject: call.name,
          detail: { ...detail },
          createdAt: new Date(),
          correlationId: ctx.conversationId,
        })
      } catch {
        // 审计写失败不影响判定结果；门禁本身已 fail-closed。
      }
      if (decision.kind === "cooldown") {
        if (decision.durationMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, decision.durationMs))
        }
        ctx.traces.push(`fatigue cooldown ${call.name} ${decision.durationMs}ms`)
        return null
      }
      if (decision.kind === "checklist") {
        const prompt = [
          `此操作 [${call.name}] 不可撤销，请先向主人确认：`,
          ...decision.items.map((item, index) => `${index + 1}. ${item}`),
        ].join("\n")
        return {
          reason: prompt,
          traces: [`fatigue checklist ${call.name} items=${decision.items.length}`],
        }
      }
      return null
    },
  }
}

/** 组合根使用的 hook 集合；没有 runtimeStore 时只装垃圾检测。 */
export function createButlerHooks(args: {
  readonly env?: NodeJS.ProcessEnv
  readonly runtimeStore?: RuntimeStore
}): readonly ButlerHook[] {
  const hooks: ButlerHook[] = [createSpamGuardHook(args.env ?? process.env)]
  if (args.runtimeStore !== undefined) {
    hooks.push(createFatigueHook({ runtimeStore: args.runtimeStore }))
  }
  return hooks
}
