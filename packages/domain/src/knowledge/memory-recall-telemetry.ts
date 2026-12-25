/**
 * M8 — in-process recall hit/miss counters (doctor / owner metrics).
 */
import type { RetrievalChannel } from "./retrieval-orchestrator.js"

export type RecallTelemetryChannel = RetrievalChannel

export type MemoryRecallTelemetryState = {
  readonly durableHits: number
  readonly durableMisses: number
  readonly sessionHits: number
  readonly sessionMisses: number
  readonly pkHits: number
  readonly pkMisses: number
  readonly documentHits: number
  readonly documentMisses: number
}

export const EMPTY_MEMORY_RECALL_TELEMETRY: MemoryRecallTelemetryState = {
  durableHits: 0,
  durableMisses: 0,
  sessionHits: 0,
  sessionMisses: 0,
  pkHits: 0,
  pkMisses: 0,
  documentHits: 0,
  documentMisses: 0,
}

function channelKeys(channel: RecallTelemetryChannel): {
  readonly hit: keyof MemoryRecallTelemetryState
  readonly miss: keyof MemoryRecallTelemetryState
} {
  switch (channel) {
    case "durable":
      return { hit: "durableHits", miss: "durableMisses" }
    case "session_search":
      return { hit: "sessionHits", miss: "sessionMisses" }
    case "pk":
      return { hit: "pkHits", miss: "pkMisses" }
    case "document":
      return { hit: "documentHits", miss: "documentMisses" }
  }
}

export function recordRecallSample(
  state: MemoryRecallTelemetryState,
  input: {
    readonly channel: RecallTelemetryChannel
    readonly hadQuery: boolean
    readonly hitCount: number
  },
): MemoryRecallTelemetryState {
  const keys = channelKeys(input.channel)
  const isMiss = input.hadQuery && input.hitCount === 0
  const isHit = input.hitCount > 0
  return {
    ...state,
    ...(isHit ? { [keys.hit]: state[keys.hit] + 1 } : {}),
    ...(isMiss ? { [keys.miss]: state[keys.miss] + 1 } : {}),
  }
}

export function recallMissRate(state: MemoryRecallTelemetryState): number | null {
  const hits =
    state.durableHits +
    state.sessionHits +
    state.pkHits +
    state.documentHits
  const misses =
    state.durableMisses +
    state.sessionMisses +
    state.pkMisses +
    state.documentMisses
  const total = hits + misses
  if (total === 0) return null
  return misses / total
}

export function formatRecallTelemetrySummary(state: MemoryRecallTelemetryState): string {
  const rate = recallMissRate(state)
  const rateText = rate === null ? "n/a" : rate.toFixed(3)
  return `memory.recall_miss_rate=${rateText} samples=${state.durableHits + state.durableMisses + state.sessionHits + state.sessionMisses + state.pkHits + state.pkMisses + state.documentHits + state.documentMisses}`
}