/**
 * 媒体调用预算闸门与用量记录。
 *
 * - 调用前 `check`：按定价表估算费用，超过单任务/单日预算直接拒绝，
 *   不发起上游请求。
 * - 调用后 `record`：累计内存用量，并写一条 `step/media_call` trace，
 *   供 `/v1/owner/usage` 按会话与日期汇总。
 * - 未知模型 costUsd=null，只记用量，不参与预算。
 */
import { estimateMediaUsage, type MediaKind, type MediaUsageEstimate } from "@butler/domain"
import type { LocalTracer } from "@butler/runtime/observability/local-tracer.js"
import { getSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"

export interface MediaBudgetCheckInput {
  /** 预算作用域：任务层用 taskId，管家层用 conversationId。 */
  readonly scopeId: string
  readonly kind: MediaKind
  readonly model: string
  readonly units: number
}

export type MediaBudgetDecision =
  | { readonly ok: true; readonly estimate: MediaUsageEstimate }
  | { readonly ok: false; readonly reason: string; readonly estimate: MediaUsageEstimate }

export interface MediaBudgetRecordInput extends MediaBudgetCheckInput {
  readonly conversationId?: string | null
  readonly taskId?: string | null
}

export interface MediaBudgetService {
  check(input: MediaBudgetCheckInput): MediaBudgetDecision
  record(input: MediaBudgetRecordInput): MediaUsageEstimate
  /** 当前作用域已用估算费用（USD）。 */
  spent(scopeId: string): number
}

export interface MediaBudgetOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly tracer?: Pick<LocalTracer, "record">
  readonly now?: () => number
}

function parseBudget(raw: string): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.POSITIVE_INFINITY
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`
}

function dayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

export function createMediaBudget(options: MediaBudgetOptions = {}): MediaBudgetService {
  const env = options.env ?? process.env
  const now = options.now ?? (() => Date.now())
  const tracer = options.tracer ?? getSharedLocalTracer(env)
  const perRunBudget = parseBudget((env["BUTLER_V5_MEDIA_BUDGET_USD_PER_RUN"] ?? "").trim())
  const perDayBudget = parseBudget((env["BUTLER_V5_MEDIA_BUDGET_USD_PER_DAY"] ?? "").trim())
  const perRun = new Map<string, number>()
  let day = dayKey(now())
  let daySpent = 0

  const currentDaySpent = (): number => {
    const today = dayKey(now())
    if (today !== day) {
      day = today
      daySpent = 0
    }
    return daySpent
  }

  return {
    check(input) {
      const estimate = estimateMediaUsage(
        { kind: input.kind, model: input.model, units: input.units },
        env,
      )
      const cost = estimate.costUsd ?? 0
      if (cost === 0) return { ok: true, estimate }
      const runSpent = perRun.get(input.scopeId) ?? 0
      if (runSpent + cost > perRunBudget) {
        return {
          ok: false,
          estimate,
          reason: `本次媒体调用预计 ${formatUsd(cost)}，超过单任务媒体预算 ${formatUsd(perRunBudget)}`,
        }
      }
      const todaySpent = currentDaySpent()
      if (todaySpent + cost > perDayBudget) {
        return {
          ok: false,
          estimate,
          reason: `本次媒体调用预计 ${formatUsd(cost)}，超过今日媒体预算 ${formatUsd(perDayBudget)}`,
        }
      }
      return { ok: true, estimate }
    },
    record(input) {
      const estimate = estimateMediaUsage(
        { kind: input.kind, model: input.model, units: input.units },
        env,
      )
      const cost = estimate.costUsd ?? 0
      if (cost > 0) {
        perRun.set(input.scopeId, (perRun.get(input.scopeId) ?? 0) + cost)
        currentDaySpent()
        daySpent += cost
      }
      tracer.record({
        kind: "step",
        name: "media_call",
        status: "ok",
        conversationId: input.conversationId ?? null,
        runId: input.taskId ?? null,
        costUsd: estimate.costUsd,
        detail: {
          scopeId: input.scopeId,
          mediaKind: input.kind,
          model: input.model,
          units: estimate.units,
          unit: estimate.unit,
          costUsd: estimate.costUsd,
        },
      })
      return estimate
    },
    spent(scopeId) {
      return perRun.get(scopeId) ?? 0
    },
  }
}
