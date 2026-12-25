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

/** Auto-link confirm to a single active confirmed row with the same canonicalKey (M6). */
export function inferSupersedesMemoryId(
  candidate: DurableMemoryRecord,
  activeConfirmed: readonly DurableMemoryRecord[],
  nowMs: number,
): string | null {
  const key = candidate.canonicalKey?.trim()
  if (!key) return null
  const matches = activeConfirmed.filter(
    (row) =>
      row.id !== candidate.id &&
      row.canonicalKey === key &&
      isDurableMemoryActive(row, nowMs),
  )
  if (matches.length !== 1) return null
  return matches[0]?.id ?? null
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

  const warnings = memoryConfirmConflictHints(
    candidate,
    input.activeConfirmedForHints,
    input.nowMs,
  )

  const confirmed = confirmDurableMemory(candidate, input.nowMs, {
    supersedesMemoryId: targetId ?? null,
  })

  return { ok: true, confirmed, superseded, warnings }
}