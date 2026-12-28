/**
 * M7 续 — rollup confirmed preferences → profile_slot candidates (opt-in via consolidation profile flag).
 */
import type {
  CreateDurableMemoryInput,
  DurableMemoryPayload,
  DurableMemoryRecord,
} from "./durable-memory.js"
import { isDurableMemoryActive } from "./durable-memory.js"
import { isConsolidationExcludedNote } from "./memory-consolidation.js"

const EXTRACT_NOTE_PREFIX = "profile-extract:"

export type ProfileSlotTarget = {
  readonly canonicalKey: string
  readonly slot: string
}

export type ProfileSlotExtractionPlan = {
  readonly subject: string
  readonly canonicalKey: string
  readonly slot: string
  readonly mergedValue: string
  readonly content: string
  readonly sourceIds: readonly string[]
}

const PREFERENCE_LIKE = /偏好|喜欢|习惯|风格|称呼|沟通|简洁|深色|布局/

export function resolveProfileSlotTarget(record: DurableMemoryRecord): ProfileSlotTarget | null {
  const key = record.canonicalKey?.trim()
  if (key?.startsWith("profile:")) {
    const slot = key.slice("profile:".length)
    if (slot.length > 0) return { canonicalKey: key, slot }
  }
  const text = record.content.trim()
  if (!text) return null
  const display = text.match(/^称呼[是为：:]\s*(.+)$/u)
  if (display?.[1]) {
    return { canonicalKey: "profile:displayName", slot: "displayName" }
  }
  const style = text.match(/^(?:沟通|回复)风格[是为：:]\s*(.+)$/u)
  if (style?.[1]) {
    return { canonicalKey: "profile:communicationStyle", slot: "communicationStyle" }
  }
  if (/^承诺[是为：:]/u.test(text) || text.includes("承诺")) {
    return { canonicalKey: "profile:commitments", slot: "commitments" }
  }
  if (record.memoryKind === "preference" || PREFERENCE_LIKE.test(text)) {
    return { canonicalKey: "profile:preferences", slot: "preferences" }
  }
  return null
}

export function isEligibleForProfileSlotExtraction(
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
  if (record.memoryKind === "preference") return true
  if (record.memoryKind === "fact" && PREFERENCE_LIKE.test(record.content)) return true
  return resolveProfileSlotTarget(record) !== null
}

function payloadString(payload: DurableMemoryPayload | null, key: string): string | undefined {
  if (!payload) return undefined
  const v = payload[key]
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

function profileSlotValue(record: DurableMemoryRecord, target: ProfileSlotTarget): string {
  const payloadSlot = payloadString(record.payload, "slot")
  const payloadValue = payloadString(record.payload, "value") ?? ""
  if (payloadSlot === target.slot && payloadValue.length > 0) return payloadValue
  const text = record.content.trim()
  if (target.slot === "displayName") {
    const m = text.match(/^称呼[是为：:]\s*(.+)$/u)
    return (m?.[1] ?? text).trim()
  }
  if (target.slot === "communicationStyle") {
    const m = text.match(/^(?:沟通|回复)风格[是为：:]\s*(.+)$/u)
    return (m?.[1] ?? text).trim()
  }
  if (target.slot === "commitments") {
    return text.replace(/^承诺[是为：:]\s*/u, "").trim()
  }
  if (target.slot === "preferences") {
    const stripped = text.replace(/^偏好(?:[是为：:]\s*)?/u, "").trim()
    return stripped.length > 0 ? stripped : text
  }
  return text
}

function mergeProfileValues(values: readonly string[]): string {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const raw of values) {
    for (const part of raw.split(/\n|；|;/)) {
      const line = part.trim()
      if (!line || seen.has(line)) continue
      seen.add(line)
      lines.push(line)
    }
  }
  return lines.join("\n").slice(0, 4000)
}

function formatProfileSlotContent(slot: string, value: string): string {
  if (slot === "displayName") return `称呼：${value}`
  if (slot === "communicationStyle") return `沟通风格：${value}`
  if (slot === "commitments") return `承诺：${value}`
  if (slot === "preferences") return `偏好：${value.replace(/\n/g, "；")}`
  return value
}

function activeProfileValue(
  records: readonly DurableMemoryRecord[],
  canonicalKey: string,
  nowMs: number,
): string | null {
  const row = records
    .filter(
      (r) =>
        r.memoryKind === "profile_slot" &&
        r.canonicalKey === canonicalKey &&
        isDurableMemoryActive(r, nowMs),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (!row) return null
  const fromPayload = payloadString(row.payload, "value")
  if (fromPayload !== undefined) return fromPayload
  return row.content.trim()
}

export function planProfileSlotExtractions(input: {
  readonly subject: string
  readonly records: readonly DurableMemoryRecord[]
  readonly existingProfileSlots: readonly DurableMemoryRecord[]
  readonly nowMs: number
  readonly minAgeMs: number
}): readonly ProfileSlotExtractionPlan[] {
  const eligible = input.records.filter((r) =>
    isEligibleForProfileSlotExtraction(r, input.nowMs, input.minAgeMs),
  )
  const byKey = new Map<string, { sourceIds: string[]; values: string[]; slot: string }>()

  for (const row of eligible) {
    const target = resolveProfileSlotTarget(row)
    if (!target) continue
    const bucket = byKey.get(target.canonicalKey) ?? {
      sourceIds: [],
      values: [],
      slot: target.slot,
    }
    bucket.sourceIds.push(row.id)
    bucket.values.push(profileSlotValue(row, target))
    byKey.set(target.canonicalKey, bucket)
  }

  const plans: ProfileSlotExtractionPlan[] = []
  for (const [canonicalKey, bucket] of byKey) {
    if (bucket.sourceIds.length === 0) continue
    const mergedValue = mergeProfileValues(bucket.values)
    if (!mergedValue) continue
    const existing = activeProfileValue(input.existingProfileSlots, canonicalKey, input.nowMs)
    if (existing === mergedValue) continue
    plans.push({
      subject: input.subject,
      canonicalKey,
      slot: bucket.slot,
      mergedValue,
      content: formatProfileSlotContent(bucket.slot, mergedValue),
      sourceIds: bucket.sourceIds,
    })
  }
  return plans
}

export function buildProfileSlotExtractionCandidate(input: {
  readonly plan: ProfileSlotExtractionPlan
  readonly nowMs: number
}): CreateDurableMemoryInput {
  const payload: DurableMemoryPayload = {
    slot: input.plan.slot,
    value: input.plan.mergedValue,
  }
  return {
    subject: input.plan.subject,
    content: input.plan.content,
    sourceKind: "owner",
    status: "candidate",
    memoryKind: "profile_slot",
    canonicalKey: input.plan.canonicalKey,
    payload,
    provenance: {
      note: `${EXTRACT_NOTE_PREFIX}sources=${input.plan.sourceIds.join(",")}`,
    },
    nowMs: input.nowMs,
  }
}
