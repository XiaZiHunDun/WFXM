import { envTruthy, parsePositiveInt } from "../bootstrap/env-util.js"

export interface MemoryConsolidationConfig {
  readonly enabled: boolean
  readonly threshold: number
  readonly minAgeMs: number
  readonly subjectLimit: number
  readonly sweepIntervalMs: number
  /** M7 续：巩固 tick 写 profile_slot（合并簇 + confirmed preference rollup） */
  readonly profileSlot: boolean
}

const DEFAULT_THRESHOLD = 0.9
const DEFAULT_MIN_AGE_DAYS = 7
const DEFAULT_SUBJECT_LIMIT = 8
const DEFAULT_INTERVAL_HOURS = 24

function parseThreshold(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback
  const n = Number.parseFloat(raw)
  if (!Number.isFinite(n) || n <= 0 || n > 1) return fallback
  return n
}

export function parseMemoryConsolidationConfig(env: NodeJS.ProcessEnv): MemoryConsolidationConfig {
  return {
    enabled: envTruthy(env["BUTLER_V5_MEMORY_CONSOLIDATION"]),
    threshold: parseThreshold(env["BUTLER_V5_MEMORY_CONSOLIDATION_THRESHOLD"], DEFAULT_THRESHOLD),
    minAgeMs:
      parsePositiveInt(env["BUTLER_V5_MEMORY_CONSOLIDATION_MIN_AGE_DAYS"], DEFAULT_MIN_AGE_DAYS) *
      24 *
      3_600_000,
    subjectLimit: parsePositiveInt(
      env["BUTLER_V5_MEMORY_CONSOLIDATION_SUBJECT_LIMIT"],
      DEFAULT_SUBJECT_LIMIT,
    ),
    sweepIntervalMs:
      parsePositiveInt(
        env["BUTLER_V5_MEMORY_CONSOLIDATION_INTERVAL_HOURS"],
        DEFAULT_INTERVAL_HOURS,
      ) * 3_600_000,
    profileSlot: envTruthy(env["BUTLER_V5_MEMORY_CONSOLIDATION_PROFILE"]),
  }
}
