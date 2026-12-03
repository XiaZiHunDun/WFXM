/**
 * Phase 9 P3 — optional LLM compression for owner notifications.
 *
 * Default OFF (`BUTLER_V5_OUTBOUND_SUMMARY=1` to enable). The pipeline still
 * enforces the 2s timeout and falls back to deterministic condensation; this
 * port only decides whether a model-generated summary is worth using. It never
 * throws — errors and empty responses surface as `null`.
 */
import { Effect } from "effect"
import { pickLLMForRole, type LLMAdapter } from "@butler/adapters"
import type { OutboundSummarizer } from "@butler/runtime/butler/presentation-pipeline.js"
import { envTruthy } from "../bootstrap/env-util.js"

export const OUTBOUND_SUMMARY_ENV = "BUTLER_V5_OUTBOUND_SUMMARY"

const SUMMARY_PROMPT = [
  "你是管家出站通知的压缩器。",
  "只保留：结论、关键数字、文件名、测试结果、风险与下一步。",
  "不得编造原文没有的事实，不要输出 Markdown 标题，只输出压缩后的正文。",
].join("")

/** 架构约束 §15：每次直接调用 adapter 都必须有超时上界。 */
const LLM_CALL_TIMEOUT_MS = 2_000

export function isLlmOutboundSummaryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env[OUTBOUND_SUMMARY_ENV])
}

/** Returns `undefined` when the switch is off or no model is configured. */
export function createLlmOutboundSummarizer(
  args: { readonly env?: NodeJS.ProcessEnv; readonly adapter?: LLMAdapter } = {},
): OutboundSummarizer | undefined {
  const env = args.env ?? process.env
  if (!isLlmOutboundSummaryEnabled(env)) return undefined
  // Resolve lazily so env-gated notifications still work when the adapter is
  // created after a fixture/config swap in tests.
  let adapter = args.adapter
  return {
    id: "llm",
    async summarize(input) {
      try {
        adapter ??= pickLLMForRole(env, "intake")
        if (adapter === undefined) return null
        const response = await Effect.runPromise(
          adapter
            .complete([
              { role: "system", content: SUMMARY_PROMPT },
              {
                role: "user",
                content: `类型：${input.kind}\n字数上限：${input.maxChars}\n\n${input.text}`,
              },
            ])
            .pipe(Effect.timeout(LLM_CALL_TIMEOUT_MS)),
        )
        const summary = response.content.trim()
        return summary.length === 0 ? null : summary
      } catch {
        // 端口内部吞错；管线会回退到确定性压缩。
        return null
      }
    },
  }
}
