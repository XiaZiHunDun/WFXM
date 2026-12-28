/**
 * 评测总门（P22-B）。把工具选择判分（P22-A）与体验指标合成一个可配置阈值的
 * gate 判定，供 `eval:gate`（owner 显式触发）与离线测试复用。
 *
 * 判定为纯函数：不读环境、不联网、不落盘。
 */
import {
  evaluateExperienceGate,
  type ExperienceMetrics,
  type ExperienceThresholds,
} from "./experience-metrics.js"
import type { ToolSelectionReport } from "./tool-selection.js"

export interface EvalGateThresholds {
  readonly minRecall: number
  readonly minPrecision: number
  readonly minExactRate: number
  readonly maxReplyLength: number
  readonly maxTurnMs: number
  readonly maxIterations: number
  readonly maxRepeatedToolCalls: number
  readonly maxTotalTokens: number
}

export const DEFAULT_EVAL_GATE_THRESHOLDS: EvalGateThresholds = {
  minRecall: 0.9,
  minPrecision: 0.8,
  minExactRate: 0.6,
  maxReplyLength: 2_000,
  maxTurnMs: 40_000,
  maxIterations: 6,
  maxRepeatedToolCalls: 1,
  maxTotalTokens: 20_000,
}

export const EVAL_MODEL_KEY_ENV_NAMES = [
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
] as const

/**
 * 返回第一个非空白的真实模型 key 环境变量名；没有任何 key 时返回 null。
 * 空字符串（CI 中未配置的 secret 会渲染为空串）不算已配置，避免遮蔽其他 provider。
 */
export function detectEvalModelKeyName(env: Readonly<NodeJS.ProcessEnv>): string | null {
  for (const name of EVAL_MODEL_KEY_ENV_NAMES) {
    if ((env[name] ?? "").trim() !== "") return name
  }
  return null
}

export interface MemoryRecallInvariantVerdict {
  readonly pass: boolean
  readonly violations: readonly string[]
}

export interface EvalGateInput {
  readonly toolSelection: ToolSelectionReport
  readonly experiences: readonly ExperienceMetrics[]
  /** M8：离线记忆召回不变量（可选；失败时 gate 不通过）。 */
  readonly memoryInvariants?: MemoryRecallInvariantVerdict
}

export interface EvalGateVerdict {
  readonly pass: boolean
  readonly violations: readonly string[]
}

function resolveGateThresholds(
  thresholds: Partial<EvalGateThresholds> | undefined,
): EvalGateThresholds {
  return {
    minRecall: thresholds?.minRecall ?? DEFAULT_EVAL_GATE_THRESHOLDS.minRecall,
    minPrecision: thresholds?.minPrecision ?? DEFAULT_EVAL_GATE_THRESHOLDS.minPrecision,
    minExactRate: thresholds?.minExactRate ?? DEFAULT_EVAL_GATE_THRESHOLDS.minExactRate,
    maxReplyLength: thresholds?.maxReplyLength ?? DEFAULT_EVAL_GATE_THRESHOLDS.maxReplyLength,
    maxTurnMs: thresholds?.maxTurnMs ?? DEFAULT_EVAL_GATE_THRESHOLDS.maxTurnMs,
    maxIterations: thresholds?.maxIterations ?? DEFAULT_EVAL_GATE_THRESHOLDS.maxIterations,
    maxRepeatedToolCalls:
      thresholds?.maxRepeatedToolCalls ?? DEFAULT_EVAL_GATE_THRESHOLDS.maxRepeatedToolCalls,
    maxTotalTokens: thresholds?.maxTotalTokens ?? DEFAULT_EVAL_GATE_THRESHOLDS.maxTotalTokens,
  }
}

/** 合成工具选择 + 体验阈值的 gate 判定。 */
export function evaluateEvalGate(
  input: EvalGateInput,
  thresholds?: Partial<EvalGateThresholds>,
): EvalGateVerdict {
  const t = resolveGateThresholds(thresholds)
  const violations: string[] = []
  if (input.toolSelection.cases > 0) {
    if (input.toolSelection.recall < t.minRecall) {
      violations.push(`tool recall=${input.toolSelection.recall.toFixed(3)} < ${t.minRecall}`)
    }
    if (input.toolSelection.precision < t.minPrecision) {
      violations.push(
        `tool precision=${input.toolSelection.precision.toFixed(3)} < ${t.minPrecision}`,
      )
    }
    if (input.toolSelection.exactRate < t.minExactRate) {
      violations.push(
        `tool exactRate=${input.toolSelection.exactRate.toFixed(3)} < ${t.minExactRate}`,
      )
    }
  }
  const expThresholds: ExperienceThresholds = {
    maxTurnMs: t.maxTurnMs,
    maxReplyLength: t.maxReplyLength,
    maxIterations: t.maxIterations,
    maxRepeatedToolCalls: t.maxRepeatedToolCalls,
    maxTotalTokens: t.maxTotalTokens,
  }
  input.experiences.forEach((metrics, index) => {
    const verdict = evaluateExperienceGate(metrics, expThresholds)
    for (const violation of verdict.violations) {
      violations.push(`#${index + 1}: ${violation}`)
    }
  })
  if (input.memoryInvariants !== undefined && !input.memoryInvariants.pass) {
    for (const violation of input.memoryInvariants.violations) {
      violations.push(`memory: ${violation}`)
    }
  }
  return { pass: violations.length === 0, violations }
}
