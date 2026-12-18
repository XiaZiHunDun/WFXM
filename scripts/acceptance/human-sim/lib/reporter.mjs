import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

function percentile(sorted, p) {
  if (sorted.length === 0) return null
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
}

export function createReporter({ tmpDir, log }) {
  const results = []
  const timings = []
  let judgeCalls = 0

  function record(id, input, expected, actual, pass, kind = "deterministic") {
    const item = { id, input, expected, actual, pass: Boolean(pass), kind }
    results.push(item)
    appendFileSync(join(tmpDir, "results.jsonl"), `${JSON.stringify(item)}\n`)
    log(
      `${item.pass ? "PASS" : "FAIL"} ${id} [${kind}] input=${JSON.stringify(input).slice(0, 80)} => ${JSON.stringify(actual).slice(0, 260)}`,
    )
    return item
  }

  function addTiming(timing) {
    timings.push(timing)
  }

  function countJudgeCall() {
    judgeCalls += 1
  }

  function summarize(meta = {}) {
    const passed = results.filter((item) => item.pass).length
    const elapsedList = timings.map((item) => item.elapsedMs).sort((a, b) => a - b)
    const firstList = timings
      .map((item) => item.firstResponseMs)
      .filter((value) => typeof value === "number")
      .sort((a, b) => a - b)
    const byKind = {}
    for (const item of results) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1
    const judgeResults = results.filter((item) => item.kind === "semantic-judge")
    const judgePassed = judgeResults.filter((item) => item.pass).length
    const summary = {
      ...meta,
      tmpDir,
      passed,
      failed: results.length - passed,
      total: results.length,
      byKind,
      judgeCalls,
      judgePass: {
        passed: judgePassed,
        total: judgeResults.length,
        passRate: judgeResults.length === 0 ? null : judgePassed / judgeResults.length,
      },
      timingsCount: timings.length,
      elapsedMs: elapsedList.reduce((sum, value) => sum + value, 0),
      firstResponseMs: {
        min: firstList[0] ?? null,
        median: percentile(firstList, 0.5),
        p95: percentile(firstList, 0.95),
        max: firstList[firstList.length - 1] ?? null,
      },
      results,
    }
    writeFileSync(join(tmpDir, "results.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8")
    log(
      `SUMMARY passed=${passed}/${results.length} failed=${results.length - passed} kind=${JSON.stringify(byKind)} judgeCalls=${judgeCalls} firstResponseP50=${summary.firstResponseMs.median}ms P95=${summary.firstResponseMs.p95}ms`,
    )
    return summary
  }

  return {
    results,
    timings,
    record,
    addTiming,
    countJudgeCall,
    summarize,
  }
}
