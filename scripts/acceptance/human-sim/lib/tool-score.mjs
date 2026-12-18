/**
 * P22-D：human-sim 侧的工具选择判分（与 `tests/eval/tool-selection.ts` 同口径）。
 *
 * human-sim 是纯 Node 运行的 `.mjs` 套件，不能直接 import TS；这里保留一份
 * 等价实现，由 `scripts/acceptance/human-sim-adaptive.test.mjs` 做一致性测试，
 * 防止两套口径漂移。
 */
const TOOL_TRACE_RE = /^tool:([a-z][a-z_0-9]*):[a-z_]+$/

export function extractToolNames(traces = []) {
  const names = new Set()
  for (const trace of traces) {
    const match = TOOL_TRACE_RE.exec(String(trace))
    if (match?.[1]) names.add(match[1])
  }
  return [...names].sort()
}

export function scoreToolSelection(expected = [], actual = [], options = {}) {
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

export function summarizeToolSelection(scores = []) {
  const totalRecall = scores.reduce((sum, score) => sum + score.recall, 0)
  const totalPrecision = scores.reduce((sum, score) => sum + score.precision, 0)
  const exactFull = scores.filter((score) => score.exact).length
  const strictExactFull = scores.filter((score) => score.strictExact).length
  const recallFull = scores.filter((score) => score.recall === 1).length
  const cases = scores.length
  return {
    cases,
    recallFull,
    exactFull,
    strictExactFull,
    recall: cases === 0 ? 1 : totalRecall / cases,
    precision: cases === 0 ? 1 : totalPrecision / cases,
    exactRate: cases === 0 ? 1 : exactFull / cases,
    strictExactRate: cases === 0 ? 1 : strictExactFull / cases,
  }
}
