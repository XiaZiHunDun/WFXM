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
  readonly extra: readonly string[]
  /** |matched| / |expected|；expected 为空时记 1。 */
  readonly recall: number
  /** |matched| / |actual|；actual 为空时记 1（没有调无关工具）。 */
  readonly precision: number
  /** 期望集合与调用集合完全相等。 */
  readonly exact: boolean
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
): ToolSelectionScore {
  const expectedUnique = [...new Set(expected)]
  const actualUnique = [...new Set(actual)]
  const expectedSet = new Set(expectedUnique)
  const actualSet = new Set(actualUnique)
  const matched = expectedUnique.filter((name) => actualSet.has(name))
  const missing = expectedUnique.filter((name) => !actualSet.has(name))
  const extra = actualUnique.filter((name) => !expectedSet.has(name))
  const recall = expectedUnique.length === 0 ? 1 : matched.length / expectedUnique.length
  const precision = actualUnique.length === 0 ? 1 : matched.length / actualUnique.length
  const exact = expectedUnique.length === actualUnique.length && missing.length === 0
  return {
    expected: expectedUnique,
    actual: actualUnique,
    matched,
    missing,
    extra,
    recall,
    precision,
    exact,
  }
}

export interface ToolSelectionReport {
  /** 参与判分的用例数。 */
  readonly cases: number
  /** 期望工具覆盖完全（recall === 1）的用例数。 */
  readonly recallFull: number
  /** 完全匹配（exact === true）的用例数。 */
  readonly exactFull: number
  readonly recall: number
  readonly precision: number
  readonly exactRate: number
}

/** 汇总多条用例判分为一个报告。 */
export function summarizeToolSelection(scores: readonly ToolSelectionScore[]): ToolSelectionReport {
  const cases = scores.length
  if (cases === 0) {
    return { cases: 0, recallFull: 0, exactFull: 0, recall: 1, precision: 1, exactRate: 1 }
  }
  let recallSum = 0
  let precisionSum = 0
  let recallFull = 0
  let exactFull = 0
  for (const score of scores) {
    recallSum += score.recall
    precisionSum += score.precision
    if (score.recall === 1) recallFull += 1
    if (score.exact) exactFull += 1
  }
  return {
    cases,
    recallFull,
    exactFull,
    recall: recallSum / cases,
    precision: precisionSum / cases,
    exactRate: exactFull / cases,
  }
}
