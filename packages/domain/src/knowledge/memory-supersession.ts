/**
 * M6 — supersession + confirm conflict hints (pure domain).
 */
import {
  confirmDurableMemory,
  type DurableMemoryRecord,
  isDurableMemoryActive,
} from "./durable-memory.js"

export type MemoryConfirmConflictHint = {
  readonly memoryId: string
  readonly reason: string
}

export function supersedeDurableMemory(
  record: DurableMemoryRecord,
  nowMs: number,
): DurableMemoryRecord {
  return {
    ...record,
    status: "superseded",
    updatedAt: nowMs,
    confirmedAt: null,
    promotedBy: null,
    promotedAt: null,
  }
}

const SEMANTIC_SUPERSEDE_THRESHOLD = 0.35

function projectScopeOf(note: string | undefined): string | undefined {
  if (!note) return undefined
  const match = /project:([^\s;,]+)/.exec(note)
  return match?.[1]
}

function isCorrectionCandidate(record: DurableMemoryRecord): boolean {
  const note = record.provenance.note ?? ""
  return note.split(";").some((part) => part.trim() === "intake:correction")
}

function lexicalShape(text: string): { bigrams: Set<string>; chars: Set<string> } {
  const normalized = text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase()
  const bigrams = new Set<string>()
  for (let i = 0; i < normalized.length - 1; i += 1) {
    bigrams.add(normalized.slice(i, i + 2))
  }
  return { bigrams, chars: new Set(Array.from(normalized)) }
}

function coverage(small: Set<string>, large: Set<string>): number {
  if (small.size === 0) return 0
  let hits = 0
  for (const token of small) if (large.has(token)) hits += 1
  return hits / small.size
}

/** 纠错候选没有 canonicalKey 时的语义兜底：性格相近的同一话题取唯一最高分。 */
function inferSemanticSupersedesMemoryId(
  candidate: DurableMemoryRecord,
  activeConfirmed: readonly DurableMemoryRecord[],
  nowMs: number,
): string | null {
  if (!isCorrectionCandidate(candidate)) return null
  const candidateScope = projectScopeOf(candidate.provenance.note)
  const candidateShape = lexicalShape(candidate.content)
  const scored = activeConfirmed
    .filter((row) => {
      if (row.id === candidate.id || !isDurableMemoryActive(row, nowMs)) return false
      return projectScopeOf(row.provenance.note) === candidateScope
    })
    .map((row) => {
      const existing = lexicalShape(row.content)
      const score =
        0.6 * coverage(candidateShape.bigrams, existing.bigrams) +
        0.4 * coverage(candidateShape.chars, existing.chars)
      return { id: row.id, score }
    })
    .filter((entry) => entry.score >= SEMANTIC_SUPERSEDE_THRESHOLD)
    .sort((a, b) => b.score - a.score)
  if (scored.length === 0) return null
  if (scored.length === 1) return scored[0]?.id ?? null
  const first = scored[0]
  const second = scored[1]
  if (first && second && first.score - second.score >= 0.05) return first.id
  return null
}

/** Auto-link confirm to a single active confirmed row with the same canonicalKey (M6). */
export function inferSupersedesMemoryId(
  candidate: DurableMemoryRecord,
  activeConfirmed: readonly DurableMemoryRecord[],
  nowMs: number,
): string | null {
  const key = candidate.canonicalKey?.trim()
  if (key) {
    const matches = activeConfirmed.filter(
      (row) =>
        row.id !== candidate.id && row.canonicalKey === key && isDurableMemoryActive(row, nowMs),
    )
    if (matches.length === 1) return matches[0]?.id ?? null
  }
  return inferSemanticSupersedesMemoryId(candidate, activeConfirmed, nowMs)
}

export function memoryConfirmConflictHints(
  candidate: DurableMemoryRecord,
  activeConfirmed: readonly DurableMemoryRecord[],
  nowMs: number,
): readonly MemoryConfirmConflictHint[] {
  const hints: MemoryConfirmConflictHint[] = []
  const content = candidate.content.trim()
  for (const other of activeConfirmed) {
    if (other.id === candidate.id) continue
    if (!isDurableMemoryActive(other, nowMs)) continue
    if (
      candidate.canonicalKey &&
      other.canonicalKey === candidate.canonicalKey &&
      other.content.trim() !== content
    ) {
      hints.push({
        memoryId: other.id,
        reason: "同 canonicalKey 的已确认记忆内容不同，确认后可能取代或并存",
      })
    }
  }
  return hints
}

export type PrepareMemoryConfirmResult =
  | {
      readonly ok: true
      readonly confirmed: DurableMemoryRecord
      readonly superseded: DurableMemoryRecord | null
      readonly warnings: readonly MemoryConfirmConflictHint[]
    }
  | { readonly ok: false; readonly reason: string }

export function prepareMemoryConfirm(
  candidate: DurableMemoryRecord,
  prior: DurableMemoryRecord | null,
  input: {
    readonly nowMs: number
    readonly supersedesMemoryId?: string
    readonly activeConfirmedForHints: readonly DurableMemoryRecord[]
  },
): PrepareMemoryConfirmResult {
  if (candidate.status === "confirmed") {
    return { ok: false, reason: "已是已确认状态" }
  }
  if (candidate.status === "expired") {
    return { ok: false, reason: "已是已过期状态" }
  }
  if (candidate.status === "superseded") {
    return { ok: false, reason: "已被取代" }
  }

  let superseded: DurableMemoryRecord | null = null
  const targetId = input.supersedesMemoryId?.trim()
  if (targetId) {
    if (!prior) return { ok: false, reason: "未找到要取代的记忆" }
    if (prior.id !== targetId) return { ok: false, reason: "取代目标不一致" }
    if (prior.subject !== candidate.subject) {
      return { ok: false, reason: "取代目标 subject 不一致" }
    }
    if (prior.status !== "confirmed") {
      return { ok: false, reason: "仅可取代已确认记忆" }
    }
    superseded = supersedeDurableMemory(prior, input.nowMs)
  }

  const warnings = memoryConfirmConflictHints(candidate, input.activeConfirmedForHints, input.nowMs)

  const confirmed = confirmDurableMemory(candidate, input.nowMs, {
    supersedesMemoryId: targetId ?? null,
  })

  return { ok: true, confirmed, superseded, warnings }
}
