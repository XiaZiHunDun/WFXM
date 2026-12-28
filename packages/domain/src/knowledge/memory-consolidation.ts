/**
 * M7 — opt-in library consolidation (merge near-duplicate confirmed → new candidate).
 */
import type { CreateDurableMemoryInput, DurableMemoryRecord } from "./durable-memory.js"
import { createDurableMemoryRecord } from "./durable-memory.js"
import { trigramJaccard } from "./dedup.js"

const CONSOLIDATION_NOTE_PREFIX = "consolidation:"

export function isConsolidationExcludedNote(note: string | undefined): boolean {
  const text = (note ?? "").toLowerCase()
  return (
    text.includes("session-summary") ||
    text.includes("task:") ||
    text.includes("correction") ||
    text.startsWith(CONSOLIDATION_NOTE_PREFIX)
  )
}

export function isEligibleForConsolidation(
  record: DurableMemoryRecord,
  nowMs: number,
  minAgeMs: number,
): boolean {
  if (record.status !== "confirmed") return false
  if (record.memoryKind === "profile_slot") return false
  if (record.consolidatedIntoMemoryId !== null) return false
  if (isConsolidationExcludedNote(record.provenance.note)) return false
  const confirmedAt = record.confirmedAt ?? record.updatedAt
  if (nowMs - confirmedAt < minAgeMs) return false
  return true
}

export interface ConsolidationClusterPlan {
  readonly sourceIds: readonly string[]
  readonly mergedContent: string
}

export function mergeConsolidationContent(contents: readonly string[]): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const raw of contents) {
    const line = raw.trim()
    if (!line || seen.has(line)) continue
    seen.add(line)
    parts.push(line)
  }
  return parts.join("；").slice(0, 4000)
}

export function planConsolidationClusters(input: {
  readonly records: readonly DurableMemoryRecord[]
  readonly threshold: number
  readonly nowMs: number
  readonly minAgeMs: number
}): readonly ConsolidationClusterPlan[] {
  const eligible = input.records.filter((r) =>
    isEligibleForConsolidation(r, input.nowMs, input.minAgeMs),
  )
  const used = new Set<string>()
  const plans: ConsolidationClusterPlan[] = []

  for (const seed of eligible) {
    if (used.has(seed.id)) continue
    const cluster: DurableMemoryRecord[] = [seed]
    used.add(seed.id)
    for (const other of eligible) {
      if (used.has(other.id)) continue
      if (other.subject !== seed.subject) continue
      const sim = trigramJaccard(seed.content, other.content)
      if (sim >= input.threshold) {
        cluster.push(other)
        used.add(other.id)
      }
    }
    if (cluster.length < 2) continue
    plans.push({
      sourceIds: cluster.map((r) => r.id),
      mergedContent: mergeConsolidationContent(cluster.map((r) => r.content)),
    })
  }
  return plans
}

export function buildConsolidationCandidateInput(input: {
  readonly subject: string
  readonly mergedContent: string
  readonly sourceIds: readonly string[]
  readonly nowMs: number
}): CreateDurableMemoryInput {
  return {
    subject: input.subject,
    content: input.mergedContent,
    sourceKind: "owner",
    status: "candidate",
    memoryKind: "fact",
    provenance: {
      note: `${CONSOLIDATION_NOTE_PREFIX}sources=${input.sourceIds.join(",")}`,
    },
    nowMs: input.nowMs,
  }
}

export function markMemoryConsolidated(
  record: DurableMemoryRecord,
  intoMemoryId: string,
  nowMs: number,
): DurableMemoryRecord {
  return {
    ...record,
    status: "consolidated",
    consolidatedIntoMemoryId: intoMemoryId,
    updatedAt: nowMs,
  }
}

export type ConsolidationCandidateValidation =
  | { readonly ok: true; readonly value: DurableMemoryRecord }
  | { readonly ok: false; readonly reason: string }

export function validateConsolidationCandidate(
  input: CreateDurableMemoryInput,
): ConsolidationCandidateValidation {
  return createDurableMemoryRecord(input)
}

const PROFILE_LIKE = /偏好|喜欢|习惯|风格|称呼|沟通/

/** Optional profile_slot candidate when consolidation merged owner preference facts (M7 续). */
export function buildConsolidationProfileSlotCandidate(input: {
  readonly subject: string
  readonly mergedContent: string
  readonly sourceIds: readonly string[]
  readonly nowMs: number
}): CreateDurableMemoryInput | null {
  if (!PROFILE_LIKE.test(input.mergedContent)) return null
  return {
    subject: input.subject,
    content: input.mergedContent,
    sourceKind: "owner",
    status: "candidate",
    memoryKind: "profile_slot",
    canonicalKey: "profile:consolidated-preferences",
    payload: { slot: "preferences", value: input.mergedContent },
    provenance: {
      note: `${CONSOLIDATION_NOTE_PREFIX}profile;sources=${input.sourceIds.join(",")}`,
    },
    nowMs: input.nowMs,
  }
}
