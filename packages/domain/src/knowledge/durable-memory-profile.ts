/**
 * M5 — Owner profile slots read model (structured payload on profile_slot rows).
 */
import type {
  DurableMemoryKind,
  DurableMemoryPayload,
  DurableMemoryRecord,
} from "./durable-memory.js"
import { isDurableMemoryActive } from "./durable-memory.js"

/** Mirrors ports `ButlerProfileSnapshot` — kept in domain to avoid cross-layer imports. */
export type ProfileSnapshotInput = {
  readonly displayName?: string
  readonly communicationStyle?: string
  readonly preferences?: readonly string[]
  readonly commitments?: readonly string[]
  readonly relationships?: readonly {
    readonly name: string
    readonly relation: string
    readonly notes?: string
  }[]
}

export type OwnerProfileAggregate = {
  readonly displayName?: string
  readonly communicationStyle?: string
  readonly preferences: readonly string[]
  readonly commitments: readonly string[]
  readonly relationships: readonly {
    readonly name: string
    readonly relation: string
    readonly notes?: string
  }[]
}

export function profileSlotRowsFromSnapshot(
  profile: ProfileSnapshotInput,
): readonly {
  readonly canonicalKey: string
  readonly content: string
  readonly payload: DurableMemoryPayload
}[] {
  const rows: {
    readonly canonicalKey: string
    readonly content: string
    readonly payload: DurableMemoryPayload
  }[] = []
  if (profile.displayName?.trim()) {
    const v = profile.displayName.trim()
    rows.push({
      canonicalKey: "profile:displayName",
      content: `称呼：${v}`,
      payload: { slot: "displayName", value: v },
    })
  }
  if (profile.communicationStyle?.trim()) {
    const v = profile.communicationStyle.trim()
    rows.push({
      canonicalKey: "profile:communicationStyle",
      content: `沟通风格：${v}`,
      payload: { slot: "communicationStyle", value: v },
    })
  }
  if (profile.preferences?.length) {
    const list = profile.preferences.map((p) => p.trim()).filter((p) => p.length > 0)
    if (list.length > 0) {
      rows.push({
        canonicalKey: "profile:preferences",
        content: `偏好：${list.join("；")}`,
        payload: { slot: "preferences", value: list.join("\n") },
      })
    }
  }
  if (profile.commitments?.length) {
    const list = profile.commitments.map((p) => p.trim()).filter((p) => p.length > 0)
    if (list.length > 0) {
      rows.push({
        canonicalKey: "profile:commitments",
        content: `承诺：${list.join("；")}`,
        payload: { slot: "commitments", value: list.join("\n") },
      })
    }
  }
  if (profile.relationships?.length) {
    const names = profile.relationships.map((r) => r.name).join("、")
    rows.push({
      canonicalKey: "profile:relationships",
      content: `关系：${names}`,
      payload: {
        slot: "relationships",
        value: JSON.stringify(profile.relationships),
      },
    })
  }
  return rows
}

function slotString(payload: DurableMemoryPayload | null, key: string): string | undefined {
  if (!payload) return undefined
  const v = payload[key]
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

/** Merge latest active profile_slot rows into a single Owner-readable aggregate. */
export function buildOwnerProfileAggregate(
  records: readonly DurableMemoryRecord[],
  nowMs: number,
): OwnerProfileAggregate {
  const slots = records
    .filter((r) => r.memoryKind === "profile_slot" && isDurableMemoryActive(r, nowMs))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const byKey = new Map<string, DurableMemoryRecord>()
  for (const row of slots) {
    const key = row.canonicalKey ?? row.id
    if (!byKey.has(key)) byKey.set(key, row)
  }

  const agg: {
    displayName?: string
    communicationStyle?: string
    preferences: string[]
    commitments: string[]
    relationships: OwnerProfileAggregate["relationships"]
  } = {
    preferences: [],
    commitments: [],
    relationships: [],
  }

  for (const row of byKey.values()) {
    const slot = slotString(row.payload, "slot")
    if (slot === "displayName") agg.displayName = slotString(row.payload, "value") ?? row.content
    if (slot === "communicationStyle") {
      agg.communicationStyle = slotString(row.payload, "value") ?? row.content
    }
    if (slot === "preferences") {
      const raw = slotString(row.payload, "value")
      agg.preferences = raw ? raw.split("\n").filter((l) => l.length > 0) : []
    }
    if (slot === "commitments") {
      const raw = slotString(row.payload, "value")
      agg.commitments = raw ? raw.split("\n").filter((l) => l.length > 0) : []
    }
    if (slot === "relationships") {
      const raw = slotString(row.payload, "value")
      if (raw) {
        try {
          const parsed: unknown = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            agg.relationships = parsed.filter(
              (item): item is { name: string; relation: string } =>
                Boolean(item) &&
                typeof item === "object" &&
                typeof (item as { name?: string }).name === "string" &&
                typeof (item as { relation?: string }).relation === "string",
            )
          }
        } catch {
          // ignore malformed relationship payload
        }
      }
    }
  }

  return agg
}

export function isProfileSlotKind(kind: DurableMemoryKind): boolean {
  return kind === "profile_slot"
}