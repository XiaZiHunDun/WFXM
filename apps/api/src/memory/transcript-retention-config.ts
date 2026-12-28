import { parsePositiveInt } from "../bootstrap/env-util.js"

export interface TranscriptRetentionConfig {
  /** 0 = disabled (default). */
  readonly retentionDays: number
  readonly tickMs: number
  readonly batchLimit: number
}

const DEFAULT_TICK_MS = 6 * 3_600_000
const DEFAULT_BATCH_LIMIT = 50

export function parseTranscriptRetentionConfig(env: NodeJS.ProcessEnv): TranscriptRetentionConfig {
  return {
    retentionDays: parsePositiveInt(env["BUTLER_V5_TRANSCRIPT_RETENTION_DAYS"], 0),
    tickMs: parsePositiveInt(env["BUTLER_V5_TRANSCRIPT_RETENTION_INTERVAL_MS"], DEFAULT_TICK_MS),
    batchLimit: parsePositiveInt(
      env["BUTLER_V5_TRANSCRIPT_RETENTION_BATCH_LIMIT"],
      DEFAULT_BATCH_LIMIT,
    ),
  }
}

export function transcriptRetentionCutoffMs(nowMs: number, retentionDays: number): number {
  return nowMs - retentionDays * 24 * 3_600_000
}
