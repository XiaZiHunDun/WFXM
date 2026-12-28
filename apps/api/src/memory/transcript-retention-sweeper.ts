/**
 * M7: opt-in butler session transcript TTL (A 层); durable memory untouched.
 */
import { pruneButlerSessionsUpdatedBefore } from "@butler/persistence"
import type { TranscriptRetentionConfig } from "./transcript-retention-config.js"
import { transcriptRetentionCutoffMs } from "./transcript-retention-config.js"
import type { Wiring } from "../bootstrap/wiring.js"

type PruneCapableStore = {
  readonly pruneUpdatedBefore: (input: {
    readonly cutoffIso: string
    readonly limit: number
  }) => Promise<number>
}

export type TranscriptRetentionLogger = {
  readonly info: (msg: string, ...args: unknown[]) => void
  readonly error: (msg: string, ...args: unknown[]) => void
}

export type TranscriptRetentionSweeperHandle = {
  readonly stop: () => void
}

export async function runTranscriptRetentionTick(deps: {
  readonly wiring: Wiring
  readonly config: TranscriptRetentionConfig
  readonly now?: () => Date
  readonly logger?: TranscriptRetentionLogger
}): Promise<{ readonly pruned: number }> {
  const logger = deps.logger ?? defaultLogger
  if (deps.config.retentionDays <= 0) {
    return { pruned: 0 }
  }
  const now = deps.now?.() ?? new Date()
  const cutoffMs = transcriptRetentionCutoffMs(now.getTime(), deps.config.retentionDays)
  const cutoffIso = new Date(cutoffMs).toISOString()
  try {
    const sqliteStore = deps.wiring.butlerSessionStore as PruneCapableStore | undefined
    const pruned =
      sqliteStore?.pruneUpdatedBefore !== undefined
        ? await sqliteStore.pruneUpdatedBefore({
            cutoffIso,
            limit: deps.config.batchLimit,
          })
        : await pruneButlerSessionsUpdatedBefore(deps.wiring.db, {
            cutoffMs,
            limit: deps.config.batchLimit,
          })
    if (pruned > 0) {
      logger.info(
        `[transcript-retention] pruned=${pruned} cutoff=${cutoffIso} retentionDays=${deps.config.retentionDays}`,
      )
    }
    return { pruned }
  } catch (err) {
    logger.error(
      "[transcript-retention] tick failed:",
      err instanceof Error ? err.message : String(err),
    )
    return { pruned: 0 }
  }
}

const defaultLogger: TranscriptRetentionLogger = {
  info: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.info(msg, ...args)
  },
  error: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.error(msg, ...args)
  },
}

export function startTranscriptRetentionSweeperIfEnabled(args: {
  readonly wiring: Wiring
  readonly config: TranscriptRetentionConfig
  readonly logger?: TranscriptRetentionLogger
}): TranscriptRetentionSweeperHandle | null {
  if (args.config.retentionDays <= 0) return null

  const logger = args.logger ?? defaultLogger
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const tick = async (): Promise<void> => {
    if (stopped) return
    await runTranscriptRetentionTick({
      wiring: args.wiring,
      config: args.config,
      logger,
    })
    if (stopped) return
    timer = setTimeout(() => {
      void tick()
    }, args.config.tickMs)
  }

  logger.info(
    `[transcript-retention] sweeper started retentionDays=${args.config.retentionDays} intervalMs=${args.config.tickMs}`,
  )
  void tick()

  return {
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
