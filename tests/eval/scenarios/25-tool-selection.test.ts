/**
 * Scenario 25: 工具选择判分 + 语料表面变体（P22-A）。
 *
 * 这份测试锁住三件事：
 *   1. 判分纯函数正确：`extractToolNames` 去重取工具名，
 *      `scoreToolSelection` 的 recall/precision/exact 边界；
 *   2. 变体语料完整：口语/错别字/指代/多意图四类各 4 条，父用例
 *      supported 且 `expect === "butler_tool"` 且带 `tools`；
 *   3. 语料可晋升为运行时断言：选 1 条 supported 双工具用例走
 *      `runEvalScenario`，按 `tools` 发 tool call 后判分 `exact === true`。
 */
import { describe, expect, it } from "vitest"
import {
  BUTLER_INPUT_CASES,
  BUTLER_INPUT_VARIANTS,
  BUTLER_TOOL_CATALOG,
  caseStatus,
  type VariantKind,
  variantParent,
} from "../corpus/butler-input-cases.js"
import { runEvalScenario } from "../harness.js"
import { decisionResponse, makeScriptedAdapter, toolCallResponse } from "../mock-llm-scripted.js"
import { sampleVariantSamples } from "../sampling.js"
import { extractToolNames, scoreToolSelection, summarizeToolSelection } from "../tool-selection.js"

const KINDS: readonly VariantKind[] = ["colloquial", "typo", "reference", "multi_intent"]

describe("eval/25 工具选择判分与表面变体", () => {
  it("extractToolNames 去重取工具名，忽略非工具状态与畸形 trace", () => {
    const traces = [
      "agent:iteration:1",
      "tool:email_search:ok",
      "tool:email_read:error",
      "tool:email_search:duplicate",
      "tool:calendar_list:budget",
      "tool:start_task:denied",
      "approval:required:write",
      "tool:bad name:ok",
      "tool:UPPER:ok",
      "agent:iteration:2",
    ]
    expect(extractToolNames(traces)).toEqual([
      "calendar_list",
      "email_read",
      "email_search",
      "start_task",
    ])
    expect(extractToolNames([])).toEqual([])
  })

  it("scoreToolSelection 边界：完全命中 / 漏调 / 乱调 / 空集合", () => {
    const exact = scoreToolSelection(["email_search", "email_read"], ["email_read", "email_search"])
    expect(exact.exact).toBe(true)
    expect(exact.recall).toBe(1)
    expect(exact.precision).toBe(1)
    expect(exact.missing).toEqual([])
    expect(exact.extra).toEqual([])

    const missing = scoreToolSelection(["email_search", "email_read"], ["email_search"])
    expect(missing.exact).toBe(false)
    expect(missing.recall).toBe(0.5)
    expect(missing.precision).toBe(1)
    expect(missing.missing).toEqual(["email_read"])

    const extra = scoreToolSelection(["email_search"], ["email_search", "todo_list"])
    expect(extra.exact).toBe(false)
    expect(extra.recall).toBe(1)
    expect(extra.precision).toBe(0.5)
    expect(extra.extra).toEqual(["todo_list"])

    const duplicateActual = scoreToolSelection(["todo_list"], ["todo_list", "todo_list"])
    expect(duplicateActual.exact).toBe(true)
    expect(duplicateActual.precision).toBe(1)

    const noExpected = scoreToolSelection([], ["todo_list"])
    expect(noExpected.recall).toBe(1)
    expect(noExpected.precision).toBe(0)
    expect(noExpected.exact).toBe(false)

    const neither = scoreToolSelection([], [])
    expect(neither.recall).toBe(1)
    expect(neither.precision).toBe(1)
    expect(neither.exact).toBe(true)

    const allMissing = scoreToolSelection(["todo_list"], [])
    expect(allMissing.recall).toBe(0)
    expect(allMissing.exact).toBe(false)

    // allowExtra：合法附带只读工具不扣 precision/exact，严格集合仍记 strictExact=false
    const allowed = scoreToolSelection(["ledger_query"], ["ledger_query", "ledger_summary"], {
      allowExtra: ["ledger_summary"],
    })
    expect(allowed.recall).toBe(1)
    expect(allowed.precision).toBe(1)
    expect(allowed.exact).toBe(true)
    expect(allowed.strictExact).toBe(false)
    expect(allowed.allowedExtra).toEqual(["ledger_summary"])
    expect(allowed.extra).toEqual([])

    const allowedPlusUnexpected = scoreToolSelection(
      ["ledger_query"],
      ["ledger_query", "ledger_summary", "todo_delete"],
      { allowExtra: ["ledger_summary"] },
    )
    expect(allowedPlusUnexpected.exact).toBe(false)
    expect(allowedPlusUnexpected.strictExact).toBe(false)
    expect(allowedPlusUnexpected.extra).toEqual(["todo_delete"])
    expect(allowedPlusUnexpected.precision).toBe(0.5)
  })

  it("summarizeToolSelection 汇总 recall / precision / exactRate", () => {
    const report = summarizeToolSelection([
      scoreToolSelection(["a", "b"], ["a", "b"]),
      scoreToolSelection(["a", "b"], ["a"]),
      scoreToolSelection(["a"], ["a", "c"]),
    ])
    expect(report.cases).toBe(3)
    expect(report.recallFull).toBe(2)
    expect(report.exactFull).toBe(1)
    expect(report.strictExactFull).toBe(1)
    expect(report.recall).toBeCloseTo((1 + 0.5 + 1) / 3)
    expect(report.precision).toBeCloseTo((1 + 1 + 0.5) / 3)
    expect(report.exactRate).toBeCloseTo(1 / 3)
    expect(report.strictExactRate).toBeCloseTo(1 / 3)
    expect(summarizeToolSelection([])).toMatchObject({ cases: 0, recall: 1, precision: 1 })

    const withAllowed = summarizeToolSelection([
      scoreToolSelection(["a"], ["a", "x"], { allowExtra: ["x"] }),
    ])
    expect(withAllowed.exactRate).toBe(1)
    expect(withAllowed.strictExactRate).toBe(0)
  })

  it("变体语料完整：四类各 4 条，父用例 supported 且带 tools", () => {
    expect(BUTLER_INPUT_VARIANTS).toHaveLength(16)
    const byKind: Record<string, number> = {}
    const ids = new Set<string>()
    for (const variant of BUTLER_INPUT_VARIANTS) {
      expect(ids.has(variant.id), `变体 id 重复：${variant.id}`).toBe(false)
      ids.add(variant.id)
      expect(KINDS, `变体 ${variant.id} kind 非法`).toContain(variant.kind)
      byKind[variant.kind] = (byKind[variant.kind] ?? 0) + 1
      expect(variant.turns.length, `变体 ${variant.id} 缺少输入`).toBeGreaterThanOrEqual(1)
      for (const turn of variant.turns) {
        expect(turn.trim().length, `变体 ${variant.id} 有空 turn`).toBeGreaterThan(0)
      }
      const parent = variantParent(variant)
      expect(parent, `变体 ${variant.id} 引用未知用例 ${variant.ofCase}`).toBeDefined()
      if (parent === undefined) continue
      expect(caseStatus(parent), `变体 ${variant.id} 父用例应为 supported`).toBe("supported")
      expect(parent.expect, `变体 ${variant.id} 父用例 expect 应为 butler_tool`).toBe("butler_tool")
      expect(parent.tools?.length ?? 0, `变体 ${variant.id} 父用例缺少 tools`).toBeGreaterThan(0)
      if (variant.kind === "reference") {
        expect(variant.turns.length, `指代变体 ${variant.id} 应为多轮`).toBeGreaterThanOrEqual(2)
      }
    }
    expect(byKind).toEqual({ colloquial: 4, typo: 4, reference: 4, multi_intent: 4 })
  })

  it("allowExtra 只声明只读工具且与 tools 不重叠，变体继承父用例", () => {
    for (const input of BUTLER_INPUT_CASES) {
      for (const name of input.allowExtra ?? []) {
        expect(
          BUTLER_TOOL_CATALOG[name]?.sideEffect,
          `语料 #${input.id} allowExtra=${name} 必须是只读工具`,
        ).toBe("read")
      }
      for (const name of input.allowExtra ?? []) {
        expect(
          input.tools ?? [],
          `语料 #${input.id} allowExtra 不应与 tools 重叠（${name}）`,
        ).not.toContain(name)
      }
    }
    const variant = sampleVariantSamples().find((item) => item.id === "v-col-04")
    expect(variant?.allowExtra).toEqual(["ledger_summary"])
  })

  it("supported 双工具用例可晋升为运行时断言：按 tools 发 tool call 判分 exact", async () => {
    const target = BUTLER_INPUT_CASES.find((input) => input.id === 144)
    expect(target?.expect).toBe("butler_tool")
    expect(target?.tools).toEqual(["recall_durable_memory", "session_search"])

    const result = await runEvalScenario({
      name: "25-tool-case-144",
      content: target?.turns.join("\n") ?? "",
      adapter: makeScriptedAdapter({
        responses: [
          toolCallResponse([
            {
              id: "tc-25-mem",
              name: "recall_durable_memory",
              args: { query: "登录接口 500 bug" },
            },
          ]),
          toolCallResponse([
            {
              id: "tc-25-sess",
              name: "session_search",
              args: { query: "登录接口空指针" },
            },
          ]),
          decisionResponse({
            _tag: "Respond",
            content: "已查到上次记录的定位：token 校验空指针，修复待测。",
          }),
        ],
      }),
    })
    expect(result.metrics.success).toBe(true)
    const actual = extractToolNames(result.metrics.traces)
    const score = scoreToolSelection(target?.tools ?? [], actual)
    expect(score.missing).toEqual([])
    expect(score.exact).toBe(true)
  })
})
