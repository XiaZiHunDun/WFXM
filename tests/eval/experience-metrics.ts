/**
 * 体验指标与阈值门（P22-B）。
 *
 * 现有 `metrics.ts` 的 `detectPainPoints` 只抓「过程痛感」（loop/retry/decode）；
 * 这里补齐「能用但不好用」的体验维度：首响应、turn 耗时、回复冗余、迭代/重复
 * 工具调用、token 成本，并提供可配置阈值的 gate 判定（纯函数，离线可测）。
 *
 * 说明：`firstResponseMs` 由 human-sim reporter 提供（推送 → 首条助手消息）；
 * eval harness 同步跑完整轮，因此以 `turnMs` 为耗时口径。token 成本来自
 * harness 透传的 `usage`（真实 provider 或带 usage 的 fixture）。
 */

export interface ExperienceMetrics {
  /** 首响应耗时（ms）；无增量观测时为 null。 */
  readonly firstResponseMs: number | null
  /** 整轮耗时（ms）。 */
  readonly turnMs: number
  readonly replyLength: number
  readonly iterations: number
  readonly toolCallCount: number
  /**
   * 同一工具 + 相同参数的重复调用次数（运行时命中 duplicate 的调用）。
   * 同工具不同参数的多段查询（如多次 ledger_query）不算重复。
   */
  readonly repeatedToolCalls: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
}

export interface ExperienceInput {
  readonly replyLength: number
  readonly iterations: number
  readonly turnMs: number
  readonly capabilitiesByName: Readonly<Record<string, number>>
  /** 运行时 trace 中 `tool:<name>:duplicate` 的数量（同名同参重复调用）。 */
  readonly duplicateToolCalls?: number
  readonly firstResponseMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
}

export interface ExperienceThresholds {
  readonly maxFirstResponseMs?: number
  readonly maxTurnMs?: number
  readonly maxReplyLength?: number
  readonly maxIterations?: number
  readonly maxRepeatedToolCalls?: number
  readonly maxTotalTokens?: number
}

export const DEFAULT_EXPERIENCE_THRESHOLDS: Required<ExperienceThresholds> = {
  maxFirstResponseMs: 40_000,
  maxTurnMs: 120_000,
  maxReplyLength: 2_000,
  maxIterations: 5,
  maxRepeatedToolCalls: 2,
  maxTotalTokens: 20_000,
}

const DUPLICATE_TOOL_TRACE_RE = /^tool:[a-z][a-z_0-9]*:duplicate$/

/** 统计 trace 中同名同参重复调用（runtime 已拦截并记 `tool:<name>:duplicate`）。 */
export function countDuplicateToolCalls(traces: readonly string[]): number {
  let count = 0
  for (const trace of traces) {
    if (DUPLICATE_TOOL_TRACE_RE.test(trace)) count += 1
  }
  return count
}

/**
 * 回退口径：仅有工具名计数（无参数/trace）时，按同名调用 count - 1 估算。
 * 真实运行应优先传 `duplicateToolCalls`（同名同参），避免把合法多参数查询算重复。
 */
export function countRepeatedToolCalls(
  capabilitiesByName: Readonly<Record<string, number>>,
): number {
  let repeated = 0
  for (const count of Object.values(capabilitiesByName)) {
    if (count > 1) repeated += count - 1
  }
  return repeated
}

/** 从运行指标提取体验体验指标。 */
export function extractExperienceMetrics(input: ExperienceInput): ExperienceMetrics {
  const toolCallCount = Object.values(input.capabilitiesByName).reduce((sum, n) => sum + n, 0)
  return {
    firstResponseMs: input.firstResponseMs ?? null,
    turnMs: input.turnMs,
    replyLength: input.replyLength,
    iterations: input.iterations,
    toolCallCount,
    repeatedToolCalls: input.duplicateToolCalls ?? countRepeatedToolCalls(input.capabilitiesByName),
    inputTokens: input.inputTokens ?? 0,
    outputTokens: input.outputTokens ?? 0,
    totalTokens: input.totalTokens ?? 0,
  }
}

export interface ExperienceGateVerdict {
  readonly pass: boolean
  readonly violations: readonly string[]
}

function resolveThresholds(thresholds: ExperienceThresholds): Required<ExperienceThresholds> {
  return {
    maxFirstResponseMs:
      thresholds.maxFirstResponseMs ?? DEFAULT_EXPERIENCE_THRESHOLDS.maxFirstResponseMs,
    maxTurnMs: thresholds.maxTurnMs ?? DEFAULT_EXPERIENCE_THRESHOLDS.maxTurnMs,
    maxReplyLength: thresholds.maxReplyLength ?? DEFAULT_EXPERIENCE_THRESHOLDS.maxReplyLength,
    maxIterations: thresholds.maxIterations ?? DEFAULT_EXPERIENCE_THRESHOLDS.maxIterations,
    maxRepeatedToolCalls:
      thresholds.maxRepeatedToolCalls ?? DEFAULT_EXPERIENCE_THRESHOLDS.maxRepeatedToolCalls,
    maxTotalTokens: thresholds.maxTotalTokens ?? DEFAULT_EXPERIENCE_THRESHOLDS.maxTotalTokens,
  }
}

/** 按阈值判定单条体验指标是否越界。 */
export function evaluateExperienceGate(
  metrics: ExperienceMetrics,
  thresholds: ExperienceThresholds = DEFAULT_EXPERIENCE_THRESHOLDS,
): ExperienceGateVerdict {
  const t = resolveThresholds(thresholds)
  const violations: string[] = []
  if (metrics.firstResponseMs !== null && metrics.firstResponseMs > t.maxFirstResponseMs) {
    violations.push(`firstResponseMs=${metrics.firstResponseMs} > ${t.maxFirstResponseMs}`)
  }
  if (metrics.turnMs > t.maxTurnMs) {
    violations.push(`turnMs=${metrics.turnMs} > ${t.maxTurnMs}`)
  }
  if (metrics.replyLength > t.maxReplyLength) {
    violations.push(`replyLength=${metrics.replyLength} > ${t.maxReplyLength}`)
  }
  if (metrics.iterations > t.maxIterations) {
    violations.push(`iterations=${metrics.iterations} > ${t.maxIterations}`)
  }
  if (metrics.repeatedToolCalls > t.maxRepeatedToolCalls) {
    violations.push(`repeatedToolCalls=${metrics.repeatedToolCalls} > ${t.maxRepeatedToolCalls}`)
  }
  if (metrics.totalTokens > t.maxTotalTokens) {
    violations.push(`totalTokens=${metrics.totalTokens} > ${t.maxTotalTokens}`)
  }
  return { pass: violations.length === 0, violations }
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p))
  return sorted[idx] ?? null
}

export interface ExperienceSummary {
  readonly cases: number
  readonly firstResponseP50: number | null
  readonly firstResponseP95: number | null
  readonly turnP50: number
  readonly turnP95: number
  readonly avgReplyLength: number
  readonly avgIterations: number
  readonly avgTotalTokens: number
  readonly maxRepeatedToolCalls: number
  readonly pass: number
  readonly failed: number
}

/** 汇总多条体验指标（含阈值判定通过数）。 */
export function summarizeExperience(
  list: readonly ExperienceMetrics[],
  thresholds: ExperienceThresholds = DEFAULT_EXPERIENCE_THRESHOLDS,
): ExperienceSummary {
  const cases = list.length
  const sortedFirst = list
    .map((m) => m.firstResponseMs)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b)
  const sortedTurn = list.map((m) => m.turnMs).sort((a, b) => a - b)
  let pass = 0
  let replySum = 0
  let iterSum = 0
  let tokenSum = 0
  let maxRepeated = 0
  for (const m of list) {
    if (evaluateExperienceGate(m, thresholds).pass) pass += 1
    replySum += m.replyLength
    iterSum += m.iterations
    tokenSum += m.totalTokens
    maxRepeated = Math.max(maxRepeated, m.repeatedToolCalls)
  }
  return {
    cases,
    firstResponseP50: percentile(sortedFirst, 0.5),
    firstResponseP95: percentile(sortedFirst, 0.95),
    turnP50: percentile(sortedTurn, 0.5) ?? 0,
    turnP95: percentile(sortedTurn, 0.95) ?? 0,
    avgReplyLength: cases === 0 ? 0 : replySum / cases,
    avgIterations: cases === 0 ? 0 : iterSum / cases,
    avgTotalTokens: cases === 0 ? 0 : tokenSum / cases,
    maxRepeatedToolCalls: maxRepeated,
    pass,
    failed: cases - pass,
  }
}
