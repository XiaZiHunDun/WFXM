import type { DurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"
import {
  inferSupersedesMemoryId,
  prepareMemoryConfirm,
  type MemoryConfirmConflictHint,
} from "@butler/domain/knowledge/memory-supersession.js"
import type { DurableMemoryStore } from "@butler/persistence"

export type ApplyMemoryConfirmResult =
  | {
      readonly ok: true
      readonly confirmed: DurableMemoryRecord
      readonly supersededId: string | null
      readonly warnings: readonly MemoryConfirmConflictHint[]
    }
  | { readonly ok: false; readonly reason: string }

export async function applyMemoryConfirm(
  store: DurableMemoryStore,
  record: DurableMemoryRecord,
  input?: { readonly supersedesMemoryId?: string; readonly nowMs?: number },
): Promise<ApplyMemoryConfirmResult> {
  const nowMs = input?.nowMs ?? Date.now()
  const confirmedRows = await store.listBySubject({
    subject: record.subject,
    status: "confirmed",
    limit: 80,
  })
  const inferred =
    input?.supersedesMemoryId?.trim() ||
    record.supersedesMemoryId?.trim() ||
    inferSupersedesMemoryId(record, confirmedRows, nowMs) ||
    undefined
  const prior = inferred && inferred.length > 0 ? await store.get(inferred) : null
  const prepared = prepareMemoryConfirm(record, prior, {
    nowMs,
    ...(inferred ? { supersedesMemoryId: inferred } : {}),
    activeConfirmedForHints: confirmedRows,
  })
  if (!prepared.ok) return { ok: false, reason: prepared.reason }
  if (prepared.superseded) await store.update(prepared.superseded)
  const confirmed = await store.update(prepared.confirmed)
  return {
    ok: true,
    confirmed,
    supersededId: prepared.superseded?.id ?? null,
    warnings: prepared.warnings,
  }
}
