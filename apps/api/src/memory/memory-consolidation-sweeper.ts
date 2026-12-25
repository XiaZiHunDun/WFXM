/**
 * M7: opt-in consolidation sweeper — merges near-duplicate confirmed into new candidates.
 */
import {
  buildConsolidationCandidateInput,
  buildConsolidationProfileSlotCandidate,
  buildProfileSlotExtractionCandidate,
  planConsolidationClusters,
  planProfileSlotExtractions,
  validateConsolidationCandidate,
} from "@butler/domain"
import type { MemoryConsolidationConfig } from "./memory-consolidation-config.js"
import type { Wiring } from "../bootstrap/wiring.js"

export type MemoryConsolidationLogger = {
  readonly info: (msg: string, ...args: unknown[]) => void
  readonly error: (msg: string, ...args: unknown[]) => void
}

export type MemoryConsolidationSweeperHandle = {
  readonly stop: () => void
}

export interface MemoryConsolidationTickDeps {
  readonly wiring: Wiring
  readonly config: MemoryConsolidationConfig
  readonly now?: () => Date
  readonly logger?: MemoryConsolidationLogger
}

export async function runMemoryConsolidationTick(
  deps: MemoryConsolidationTickDeps,
): Promise<{
  readonly subjects: number
  readonly merged: number
  readonly candidates: number
  readonly profileSlots: number
}> {
  const logger = deps.logger ?? defaultLogger
  const store = deps.wiring.durableMemoryStore
  if (!store) {
    logger.error("[memory-consolidation] tick skipped: durableMemoryStore not wired")
    return { subjects: 0, merged: 0, candidates: 0, profileSlots: 0 }
  }
  const now = deps.now?.() ?? new Date()
  const nowMs = now.getTime()
  let merged = 0
  let candidates = 0
  let profileSlots = 0
  try {
    const subjects = await store.listConsolidationSubjects({
      limit: deps.config.subjectLimit,
    })
    for (const subject of subjects) {
      const records = await store.listBySubject({ subject, status: "confirmed", limit: 200 })
      const plans = planConsolidationClusters({
        records,
        threshold: deps.config.threshold,
        nowMs,
        minAgeMs: deps.config.minAgeMs,
      })
      for (const plan of plans) {
        const input = buildConsolidationCandidateInput({
          subject,
          mergedContent: plan.mergedContent,
          sourceIds: plan.sourceIds,
          nowMs,
        })
        const validated = validateConsolidationCandidate(input)
        if (!validated.ok) {
          logger.error("[memory-consolidation] invalid candidate:", validated.reason)
          continue
        }
        const applied = await store.applyConsolidation({
          proposal: validated.value,
          archiveIds: plan.sourceIds,
        })
        if (applied.archived > 0) {
          merged += applied.archived
          candidates += 1
        }
        if (deps.config.profileSlot) {
          const profileInput = buildConsolidationProfileSlotCandidate({
            subject,
            mergedContent: plan.mergedContent,
            sourceIds: plan.sourceIds,
            nowMs,
          })
          if (profileInput !== null) {
            const profileValidated = validateConsolidationCandidate(profileInput)
            if (profileValidated.ok) {
              await store.create(profileValidated.value)
              candidates += 1
              profileSlots += 1
            }
          }
        }
      }
      if (deps.config.profileSlot) {
        const profileRows = records.filter((r) => r.memoryKind === "profile_slot")
        const extractPlans = planProfileSlotExtractions({
          subject,
          records,
          existingProfileSlots: profileRows,
          nowMs,
          minAgeMs: deps.config.minAgeMs,
        })
        for (const plan of extractPlans) {
          const extractInput = buildProfileSlotExtractionCandidate({ plan, nowMs })
          const extractValidated = validateConsolidationCandidate(extractInput)
          if (extractValidated.ok) {
            await store.create(extractValidated.value)
            candidates += 1
            profileSlots += 1
          }
        }
      }
    }
    logger.info(
      `[memory-consolidation] subjects=${subjects.length} merged=${merged} candidates=${candidates} profileSlots=${profileSlots}`,
    )
    return { subjects: subjects.length, merged, candidates, profileSlots }
  } catch (err) {
    logger.error(
      "[memory-consolidation] tick failed:",
      err instanceof Error ? err.message : String(err),
    )
    return { subjects: 0, merged: 0, candidates: 0, profileSlots: 0 }
  }
}

const defaultLogger: MemoryConsolidationLogger = {
  info: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.info(msg, ...args)
  },
  error: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.error(msg, ...args)
  },
}

export function startMemoryConsolidationSweeperIfEnabled(args: {
  readonly wiring: Wiring
  readonly config: MemoryConsolidationConfig
  readonly logger?: MemoryConsolidationLogger
}): MemoryConsolidationSweeperHandle | null {
  if (!args.config.enabled) return null

  const logger = args.logger ?? defaultLogger
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const tick = async (): Promise<void> => {
    if (stopped) return
    await runMemoryConsolidationTick({
      wiring: args.wiring,
      config: args.config,
      logger,
    })
    if (stopped) return
    timer = setTimeout(() => {
      void tick()
    }, args.config.sweepIntervalMs)
  }

  logger.info(
    `[memory-consolidation] sweeper started intervalMs=${args.config.sweepIntervalMs} threshold=${args.config.threshold}`,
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