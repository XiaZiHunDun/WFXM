import {
  EMPTY_MEMORY_RECALL_TELEMETRY,
  recordRecallSample,
  type MemoryRecallTelemetryState,
  type RecallTelemetryChannel,
} from "@butler/domain"

let state: MemoryRecallTelemetryState = EMPTY_MEMORY_RECALL_TELEMETRY

export function getMemoryRecallTelemetryState(): MemoryRecallTelemetryState {
  return state
}

export function resetMemoryRecallTelemetryForTests(): void {
  state = EMPTY_MEMORY_RECALL_TELEMETRY
}

export function recordMemoryRecallSample(input: {
  readonly channel: RecallTelemetryChannel
  readonly hadQuery: boolean
  readonly hitCount: number
}): void {
  state = recordRecallSample(state, input)
}
