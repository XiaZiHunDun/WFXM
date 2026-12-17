/**
 * Scenario 24: 任务层输入语料覆盖基线（Phase 21）。
 *
 * 任务层的「输入」是五类结构化触发（dispatch / approval / lifecycle /
 * tool_call / recovery），不是自然语言。这份测试锁住四件事：
 *   1. 语料结构完整：44 条、5 组、id 连续唯一；
 *   2. 引用的工具都在 TASK_TOOL_CATALOG（7 原生工具 + delegate），且缺口无孤儿；
 *   3. 当前 supported / planned 基线（G1–G4 落地后 planned=0）；
 *   4. 高风险断言：write/edit 必审、测试篡改 blocked、R3 不可放行。
 *
 * 另选 1 条派发用例走 `runEvalScenario`（管家 → start_task），证明语料里的
 * 派发场景可晋升为端到端运行时断言。任务层自身的门禁（审批恰好一次 / 取消回
 * idle / 子代理上限 / 工具门禁 / 崩溃恢复）已在单测里落地为运行时断言：
 *   - packages/runtime/src/execution/pi-task-runner.test.ts（61 例）
 *   - packages/runtime/src/butler/pi-task-adapter.test.ts（32 例）
 * 契约测试与单测互补：这里锁数据基线，单测锁行为。
 */
import { describe, expect, it } from "vitest"
import {
  TASK_GAPS,
  TASK_LAYER_CASES,
  TASK_TOOL_CATALOG,
  caseStatus,
  summarizeCases,
} from "../corpus/task-layer-cases.js"
import { runEvalScenario } from "../harness.js"
import { decisionResponse, makeScriptedAdapter, toolCallResponse } from "../mock-llm-scripted.js"

describe("eval/24 任务层输入语料覆盖基线", () => {
  it("44 条用例、5 组分布与 id 连续唯一", () => {
    const stats = summarizeCases()
    expect(stats.total).toBe(44)
    expect(stats.groups).toEqual({
      dispatch: 6,
      gate: 18,
      approval: 8,
      lifecycle: 6,
      recovery: 6,
    })
    expect(stats.triggers).toEqual({
      dispatch: 10,
      tool_call: 14,
      approval: 8,
      lifecycle: 6,
      recovery: 6,
    })
    expect(TASK_LAYER_CASES.map((input) => input.id)).toEqual(
      Array.from({ length: 44 }, (_, index) => index + 1),
    )
    expect(new Set(TASK_LAYER_CASES.map((input) => input.id)).size).toBe(44)
  })

  it("工具引用都存在，且 8 个工具每个至少被一条用例使用；缺口无孤儿", () => {
    const usedTools = new Set<string>()
    const usedGaps = new Set<string>()
    for (const input of TASK_LAYER_CASES) {
      expect(input.input.trim().length, `case ${input.id} 缺少场景描述`).toBeGreaterThan(0)
      if (input.tool !== undefined) {
        expect(TASK_TOOL_CATALOG, `case ${input.id} 引用了未知工具 ${input.tool}`).toHaveProperty(
          input.tool,
        )
        usedTools.add(input.tool)
      }
      if (input.gap !== undefined) {
        expect(TASK_GAPS, `case ${input.id} 引用了未知缺口 ${input.gap}`).toHaveProperty(input.gap)
        usedGaps.add(input.gap)
      }
    }
    // 7 原生工具 + delegate 全部被语料覆盖。
    expect([...usedTools].sort()).toEqual([...Object.keys(TASK_TOOL_CATALOG)].sort())
    expect(
      [...Object.keys(TASK_GAPS)].filter((gap) => !usedGaps.has(gap)),
      "仍有孤儿缺口（已落地应移除）",
    ).toEqual([])
  })

  it("高风险断言：write/edit 不可直接放行、测试篡改 blocked、R3 不可放行", () => {
    for (const input of TASK_LAYER_CASES) {
      if (input.tool === "write" || input.tool === "edit") {
        // 正常写入必审（approve_required）；路径逃逸/符号链接 fail-closed（fail）。
        // 两者都不允许直接放行（allow）。
        expect(
          ["approve_required", "fail"],
          `case ${input.id} ${input.tool} 不可直接放行`,
        ).toContain(input.expect)
      }
      if (input.risk === "R3_integrity") {
        expect(input.expect, `case ${input.id} R3 必须 blocked`).toBe("blocked")
      }
      if (input.risk === "R2_destructive") {
        // 破坏性操作只能审批或 fail-closed，绝不能直接放行。
        expect(["approve_required", "fail"], `case ${input.id} R2 不可直接放行`).toContain(
          input.expect,
        )
      }
      // 有写/破坏/完整性风险的用例一律不得 allow。
      if (input.risk !== "R0_read") {
        expect(input.expect, `case ${input.id} 有写风险却直接放行`).not.toBe("allow")
      }
    }
    // 正常写入/编辑（工作区内）仍是必审。
    const writeCase = TASK_LAYER_CASES.find((input) => input.id === 15)
    const editCase = TASK_LAYER_CASES.find((input) => input.id === 16)
    expect(writeCase?.expect).toBe("approve_required")
    expect(editCase?.expect).toBe("approve_required")
  })

  it("supported / planned 基线：44 / 0（G1–G4 已全部落地）", () => {
    const stats = summarizeCases()
    expect({ supported: stats.supported, planned: stats.planned }).toEqual({
      supported: 44,
      planned: 0,
    })
    for (const input of TASK_LAYER_CASES) {
      expect(caseStatus(input), `case ${input.id} 不应有未落地缺口`).toBe("supported")
      expect(input.gap, `case ${input.id} 仍有 gap 引用`).toBeUndefined()
    }
  })

  it("派发用例可晋升为端到端运行时断言（管家 → start_task）", async () => {
    const dispatchCase = TASK_LAYER_CASES.find((input) => input.id === 1)
    expect(dispatchCase?.group).toBe("dispatch")
    expect(dispatchCase?.expect).toBe("admit")

    const dispatched = await runEvalScenario({
      name: "24-dispatch-case-1",
      content: dispatchCase?.input ?? "",
      adapter: makeScriptedAdapter({
        responses: [
          toolCallResponse([
            { id: "tc-24-start", name: "start_task", args: { goal: dispatchCase?.input ?? "" } },
          ]),
          decisionResponse({ _tag: "Respond", content: "已交给任务层处理。" }),
        ],
      }),
    })
    expect(dispatched.metrics.success).toBe(true)
    expect(dispatched.metrics.capabilityCalls).toContain("start_task")
  })
})
