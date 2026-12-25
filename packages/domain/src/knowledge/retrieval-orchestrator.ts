/**
 * M8 — personal retrieval budget planner (inject + tools share one plan).
 */
import type { DurableMemoryRecord } from "./durable-memory.js"
import { formatDurableMemoryPrefix, selectDurableMemoriesForWorkingSet } from "./durable-memory.js"

export type RetrievalChannel = "session_search" | "durable" | "pk" | "document"

export interface RetrievalChannelBudget {
  readonly limit: number
  readonly maxChars: number
}

export interface RetrievalOrchestratorPlan {
  readonly durable: RetrievalChannelBudget
  readonly sessionSearch: RetrievalChannelBudget
  readonly pk: RetrievalChannelBudget
  readonly document: RetrievalChannelBudget
  readonly hints: readonly string[]
}

export const DEFAULT_RETRIEVAL_PLAN: RetrievalOrchestratorPlan = {
  durable: { limit: 8, maxChars: 4_000 },
  sessionSearch: { limit: 5, maxChars: 1_500 },
  pk: { limit: 5, maxChars: 2_000 },
  document: { limit: 5, maxChars: 2_000 },
  hints: [],
}

const HISTORY_HINT =
  /历史|会话|之前|上次|刚才|说过|聊过|工单|那次|回忆|检索|search|history|session/i
const PK_HINT = /项目|仓库|决策|manifest|知识库|pk|project|repo|架构/i
const DOCUMENT_HINT = /文档|说明书|readme|spec|设计|接口|api|doc|pdf|markdown/i

export function planRetrievalBudget(input: {
  readonly query?: string
  readonly projectId?: string
}): RetrievalOrchestratorPlan {
  const q = (input.query ?? "").trim()
  const hints: string[] = []
  let sessionLimit = DEFAULT_RETRIEVAL_PLAN.sessionSearch.limit
  let pkLimit = DEFAULT_RETRIEVAL_PLAN.pk.limit
  let documentLimit = DEFAULT_RETRIEVAL_PLAN.document.limit

  if (q.length > 0 && HISTORY_HINT.test(q)) {
    hints.push("boost:session_search")
    sessionLimit = Math.min(10, sessionLimit + 2)
  }
  if (input.projectId !== undefined && input.projectId.trim().length > 0) {
    hints.push("scope:project")
    pkLimit = Math.min(8, pkLimit + 2)
  }
  if (q.length > 0 && PK_HINT.test(q)) {
    hints.push("boost:pk")
    pkLimit = Math.min(8, pkLimit + 2)
  }
  if (q.length > 0 && DOCUMENT_HINT.test(q)) {
    hints.push("boost:document")
    documentLimit = Math.min(8, documentLimit + 2)
  }

  return {
    durable: DEFAULT_RETRIEVAL_PLAN.durable,
    sessionSearch: { ...DEFAULT_RETRIEVAL_PLAN.sessionSearch, limit: sessionLimit },
    pk: { ...DEFAULT_RETRIEVAL_PLAN.pk, limit: pkLimit },
    document: { ...DEFAULT_RETRIEVAL_PLAN.document, limit: documentLimit },
    hints,
  }
}

const CHANNEL_MAX_HARD: Record<RetrievalChannel, number> = {
  session_search: 10,
  durable: 20,
  pk: 10,
  document: 10,
}

export function resolveRetrievalChannelLimit(input: {
  readonly plan: RetrievalOrchestratorPlan
  readonly channel: RetrievalChannel
  readonly requestedLimit?: number
}): number {
  const budget =
    input.channel === "durable"
      ? input.plan.durable
      : input.channel === "session_search"
        ? input.plan.sessionSearch
        : input.channel === "pk"
          ? input.plan.pk
          : input.plan.document
  const hard = CHANNEL_MAX_HARD[input.channel]
  const fallback = budget.limit
  const requested =
    input.requestedLimit === undefined
      ? fallback
      : Math.min(Math.max(1, Math.floor(input.requestedLimit)), hard)
  return Math.min(requested, budget.limit, hard)
}

/** Clip joined retrieval snippets to a channel char budget (PK / document tools). */
export function clipRetrievalSnippets(input: {
  readonly snippets: readonly string[]
  readonly maxChars: number
  readonly separator?: string
}): string {
  const sep = input.separator ?? "\n\n"
  const parts: string[] = []
  let used = 0
  for (const raw of input.snippets) {
    const piece = raw.trim()
    if (piece.length === 0) continue
    const add = parts.length === 0 ? piece.length : sep.length + piece.length
    if (used + add > input.maxChars) break
    parts.push(piece)
    used += add
  }
  if (parts.length === 0) return ""
  let out = parts.join(sep)
  if (out.length > input.maxChars) out = `${out.slice(0, input.maxChars - 1)}…`
  return out
}

export function selectDurableForOrchestrator(input: {
  readonly records: readonly DurableMemoryRecord[]
  readonly query?: string
  readonly nowMs: number
  readonly plan: RetrievalOrchestratorPlan
  readonly requestedLimit?: number
}): readonly DurableMemoryRecord[] {
  const ceiling = input.plan.durable.limit
  const limit =
    input.requestedLimit === undefined
      ? ceiling
      : Math.min(Math.max(1, Math.floor(input.requestedLimit)), ceiling)
  return selectDurableMemoriesForWorkingSet({
    records: input.records,
    nowMs: input.nowMs,
    ...(input.query === undefined || input.query.trim().length === 0
      ? {}
      : { query: input.query }),
    limit,
  })
}

export function formatDurableInjectPrefix(input: {
  readonly selected: readonly DurableMemoryRecord[]
  readonly plan: RetrievalOrchestratorPlan
}): string | null {
  const raw = formatDurableMemoryPrefix(input.selected)
  if (raw === null) return null
  const max = input.plan.durable.maxChars
  if (raw.length <= max) return raw
  if (max <= 0) return null
  return `${raw.slice(0, max - 1)}…`
}

export type DurableRetrievalHitMeta = {
  readonly docId: string
  readonly chunkId: string
  readonly chunkIndex: number
  readonly rank: number
  readonly title: string
  readonly score: number
  readonly scoreKind: "confidence"
  readonly chars: number
  readonly text: string
  readonly citation: string
}

export function buildDurableRetrievalMeta(input: {
  readonly query: string
  readonly limit: number
  readonly selected: readonly DurableMemoryRecord[]
}): {
  readonly scope: "durable_memory"
  readonly query: string
  readonly limit: number
  readonly hits: readonly DurableRetrievalHitMeta[]
} {
  return {
    scope: "durable_memory",
    query: input.query,
    limit: input.limit,
    hits: input.selected.map((r, i) => ({
      docId: r.id,
      chunkId: r.id,
      chunkIndex: 0,
      rank: i + 1,
      title: r.sourceKind,
      score: r.confidence,
      scoreKind: "confidence",
      chars: r.content.length,
      text: r.content.slice(0, 1200),
      citation: `memo:${r.id.slice(0, 8)}#0`,
    })),
  }
}