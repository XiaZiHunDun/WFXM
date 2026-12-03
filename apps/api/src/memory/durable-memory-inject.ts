/**
 * Opt-in Durable Memory injection into the model working set.
 * Compaction / rolling summaries never write here.
 */
import {
  formatDurableMemoryPrefix,
  selectDurableMemoriesForWorkingSet,
} from "@butler/domain/knowledge/durable-memory.js"
import { envTruthy } from "../bootstrap/env-util.js"
import type { DurableMemoryStore } from "@butler/persistence"

/** 注入预算：避免长期记忆挤占工作集（条数由 select 控制，字符总量在此兜底）。 */
const DEFAULT_MAX_INJECT_CHARS = 4000

function isDurableMemoryInjectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_DURABLE_MEMORY"])
}

function clampPrefix(prefix: string | null, maxChars: number): string | null {
  if (prefix === null || prefix.length <= maxChars) return prefix
  if (maxChars <= 0) return null
  return `${prefix.slice(0, maxChars - 1)}…`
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
    const selected = selectDurableMemoriesForWorkingSet({
      records,
      nowMs: args.nowMs ?? Date.now(),
      ...(args.query === undefined ? {} : { query: args.query }),
      limit: args.limit ?? 8,
    })
    return clampPrefix(
      formatDurableMemoryPrefix(selected),
      args.maxChars ?? DEFAULT_MAX_INJECT_CHARS,
    )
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
