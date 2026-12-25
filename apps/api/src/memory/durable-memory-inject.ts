/**
 * Opt-in Durable Memory injection into the model working set.
 * Compaction / rolling summaries never write here.
 */
import {
  formatDurableInjectPrefix,
  planRetrievalBudget,
  selectDurableForOrchestrator,
} from "@butler/domain"
import { recordMemoryRecallSample } from "@butler/runtime/observability/recall-telemetry.js"
import { envTruthy } from "../bootstrap/env-util.js"
import type { DurableMemoryStore } from "@butler/persistence"

function isDurableMemoryInjectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_DURABLE_MEMORY"])
}

export async function loadDurableMemorySystemPrefix(args: {
  readonly store: DurableMemoryStore | null | undefined
  readonly subject: string
  readonly query?: string
  readonly env?: NodeJS.ProcessEnv
  readonly nowMs?: number
  readonly limit?: number
  readonly maxChars?: number
}): Promise<string | null> {
  if (!isDurableMemoryInjectEnabled(args.env ?? process.env)) return null
  if (!args.store) return null
  const subject = args.subject.trim()
  if (!subject) return null
  try {
    const records = await args.store.listBySubject({
      subject,
      status: "confirmed",
      limit: 40,
    })
    const plan = planRetrievalBudget({ ...(args.query === undefined ? {} : { query: args.query }) })
    const nowMs = args.nowMs ?? Date.now()
    const selected = selectDurableForOrchestrator({
      records,
      nowMs,
      plan,
      ...(args.query === undefined ? {} : { query: args.query }),
      ...(args.limit === undefined ? {} : { requestedLimit: args.limit }),
    })
    const effectivePlan =
      args.maxChars === undefined
        ? plan
        : { ...plan, durable: { ...plan.durable, maxChars: args.maxChars } }
    const hadQuery = (args.query ?? "").trim().length > 0
    recordMemoryRecallSample({
      channel: "durable",
      hadQuery,
      hitCount: selected.length,
    })
    return formatDurableInjectPrefix({ selected, plan: effectivePlan })
  } catch (error) {
    // 记忆故障不得阻塞主链：召回失败时本轮不注入，对话照常继续。
    // eslint-disable-next-line no-console -- operator visibility for degraded memory
    console.error(
      "[durable-memory] inject skipped:",
      error instanceof Error ? error.message : error,
    )
    return null
  }
}
