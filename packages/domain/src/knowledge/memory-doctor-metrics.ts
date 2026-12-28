/**
 * M8 — memory health snapshot formatting for doctor / weekly metrics.
 */
import type { MemoryRecallTelemetryState } from "./memory-recall-telemetry.js"
import { recallMissRate } from "./memory-recall-telemetry.js"
export type MemoryDoctorStats = {
  readonly subject: string
  readonly candidatesPending: number
  readonly confirmedActive: number
  readonly supersededCount: number
  readonly consolidatedCount: number
  readonly rejectedCount: number
  /** ms since epoch; null when no candidates. */
  readonly oldestCandidateAgeMs: number | null
}

export type MemoryDoctorLine = {
  readonly key: string
  readonly value: string
  readonly severity: "ok" | "warn"
}

export function formatMemoryDoctorLines(stats: MemoryDoctorStats): readonly MemoryDoctorLine[] {
  const lines: MemoryDoctorLine[] = [
    {
      key: "memory.candidates_pending",
      value: String(stats.candidatesPending),
      severity: stats.candidatesPending > 50 ? "warn" : "ok",
    },
    {
      key: "memory.confirmed_active",
      value: String(stats.confirmedActive),
      severity: "ok",
    },
    {
      key: "memory.superseded",
      value: String(stats.supersededCount),
      severity: "ok",
    },
    {
      key: "memory.consolidated",
      value: String(stats.consolidatedCount),
      severity: "ok",
    },
  ]
  if (stats.oldestCandidateAgeMs !== null) {
    const days = Math.floor(stats.oldestCandidateAgeMs / (24 * 3_600_000))
    lines.push({
      key: "memory.oldest_candidate_age_days",
      value: String(days),
      severity: days >= 30 ? "warn" : "ok",
    })
  } else {
    lines.push({
      key: "memory.oldest_candidate_age_days",
      value: "n/a",
      severity: "ok",
    })
  }
  return lines
}

export function summarizeMemoryDoctor(
  stats: MemoryDoctorStats,
  telemetry?: MemoryRecallTelemetryState,
): string {
  const base = formatMemoryDoctorLines(stats)
    .map((line) => `${line.key}=${line.value}`)
    .join(", ")
  if (telemetry === undefined) return base
  const rate = recallMissRate(telemetry)
  const missLine =
    rate === null ? "memory.recall_miss_rate=n/a" : `memory.recall_miss_rate=${rate.toFixed(3)}`
  return `${base}, ${missLine}`
}

export function memoryDoctorWorstSeverity(
  stats: MemoryDoctorStats,
  telemetry?: MemoryRecallTelemetryState,
): "ok" | "warn" {
  if (formatMemoryDoctorLines(stats).some((line) => line.severity === "warn")) return "warn"
  const rate = telemetry === undefined ? null : recallMissRate(telemetry)
  if (rate !== null && rate >= 0.5) return "warn"
  return "ok"
}
