/**
 * 工具选择判分（意图 → 工具 → 轨迹对齐）。
 *
 * 语料 `tools` 字段记录「该意图应触发的工具集合」；真实模型实际调用的工具
 * 从 trace（`tool:<name>:ok|error|duplicate`）中提取。本模块回答三件事：
 *   - recall：期望工具里被真正调用的比例（有没有漏掉关键工具）；
 *   - precision：实际调用里命中期望的比例（有没有乱调无关工具）；
 *   - exact：期望与实际的集合是否完全相等。
 *
 * 这是纯函数，离线可测；真实 LLM 轨迹正确率 runner
 * （scripts/acceptance/eval-tool-selection.ts）复用同一判分，避免两套口径。
 */

export interface ToolSelectionScore {
  readonly expected: readonly string[]
  readonly actual: readonly string[]
  readonly matched: readonly string[]
  readonly missing: readonly string[]
  /** 期望之外且不在 allowExtra 内的非预期工具。 */
  readonly extra: readonly string[]
  /** 实际调用中命中 allowExtra 的附带只读工具（不计入 precision/exact 惩罚）。 */
  readonly allowedExtra: readonly string[]
  /** |matched| / |expected|；expected 为空时记 1。 */
  readonly recall: number
  /** |matched| / (|matched| + |extra|)；无 matched/extra 时记 1（允许的附带工具不计惩罚）。 */
  readonly precision: number
  /** 允许 allowExtra 下的集合匹配：无漏调且无非预期 extra。 */
  readonly exact: boolean
  /** 严格集合相等（忽略 allowExtra）：用于报告观察严格口径。 */
  readonly strictExact: boolean
}

export interface ToolSelectionScoreOptions {
  /** 语料显式声明的合法附带只读工具。 */
  readonly allowExtra?: readonly string[]
}

const TOOL_TRACE_RE = /^tool:([a-z][a-z_0-9]*):[a-z_]+$/

/** 从 trace 列表提取去重后的工具名（按字典序）。 */
export function extractToolNames(traces: readonly string[]): readonly string[] {
  const names = new Set<string>()
  for (const trace of traces) {
    const match = TOOL_TRACE_RE.exec(trace)
    if (match?.[1]) names.add(match[1])
  }
  return [...names].sort()
}

/** 计算工具选择判分（集合语义，忽略调用次数与顺序）。 */
export function scoreToolSelection(
  expected: readonly string[],
  actual: readonly string[],
  options: ToolSelectionScoreOptions = {},
): ToolSelectionScore {
  const expectedUnique = [...new Set(expected)]
  const actualUnique = [...new Set(actual)]
  const allowedSet = new Set(options.allowExtra ?? [])
  const expectedSet = new Set(expectedUnique)
  const actualSet = new Set(actualUnique)
  const matched = expectedUnique.filter((name) => actualSet.has(name))
  const missing = expectedUnique.filter((name) => !actualSet.has(name))
  const allowedExtra = actualUnique.filter((name) => !expectedSet.has(name) && allowedSet.has(name))
  const extra = actualUnique.filter((name) => !expectedSet.has(name) && !allowedSet.has(name))
  const recall = expectedUnique.length === 0 ? 1 : matched.length / expectedUnique.length
  const precisionDenominator = matched.length + extra.length
  const precision = precisionDenominator === 0 ? 1 : matched.length / precisionDenominator
  const exact = missing.length === 0 && extra.length === 0
  const strictExact = exact && allowedExtra.length === 0
  return {
    expected: expectedUnique,
    actual: actualUnique,
    matched,
    missing,
    extra,
    allowedExtra,
    recall,
    precision,
    exact,
    strictExact,
  }
}

export interface ToolSelectionReport {
  /** 参与判分的用例数。 */
  readonly cases: number
  /** 期望工具覆盖完全（recall === 1）的用例数。 */
  readonly recallFull: number
  /** 允许 allowExtra 下的集合匹配（exact === true）的用例数。 */
  readonly exactFull: number
  /** 严格集合完全相等（strictExact === true）的用例数。 */
  readonly strictExactFull: number
  readonly recall: number
  readonly precision: number
  /** 允许 allowExtra 口径的 exact 通过率（gate 使用）。 */
  readonly exactRate: number
  /** 严格集合相等通过率（仅报告观察，不参与 gate 阈值）。 */
  readonly strictExactRate: number
}

/** 汇总多条用例判分为一个报告。 */
export function summarizeToolSelection(scores: readonly ToolSelectionScore[]): ToolSelectionReport {
  const cases = scores.length
  if (cases === 0) {
    return {
      cases: 0,
      recallFull: 0,
      exactFull: 0,
      strictExactFull: 0,
      recall: 1,
      precision: 1,
      exactRate: 1,
      strictExactRate: 1,
    }
  }
  let recallSum = 0
  let precisionSum = 0
  let recallFull = 0
  let exactFull = 0
  let strictExactFull = 0
  for (const score of scores) {
    recallSum += score.recall
    precisionSum += score.precision
    if (score.recall === 1) recallFull += 1
    if (score.exact) exactFull += 1
    if (score.strictExact) strictExactFull += 1
  }
  return {
    cases,
    recallFull,
    exactFull,
    strictExactFull,
    recall: recallSum / cases,
    precision: precisionSum / cases,
    exactRate: exactFull / cases,
    strictExactRate: strictExactFull / cases,
  }
}
