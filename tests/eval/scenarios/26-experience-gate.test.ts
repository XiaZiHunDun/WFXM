/**
 * Scenario 26: 体验指标与采样判分 gate（P22-B）。
 *
 * 锁住：
 *   1. 体验指标提取（重复工具调用、token 透传）与阈值判定；
 *   2. 汇总分位数（P50/P95）与通过数；
 *   3. 合成 gate：工具选择 + 体验阈值一起判；
 *   4. 分层抽样（supported butler_tool 用例按 group 取 N 条 + 全量变体）；
 *   5. eval harness 透传 usage → metrics token 字段。
 */
import { describe, expect, it } from "vitest"
import {
  countDuplicateToolCalls,
  extractExperienceMetrics,
  evaluateExperienceGate,
  summarizeExperience,
  type ExperienceMetrics,
} from "../experience-metrics.js"
import { detectEvalModelKeyName, evaluateEvalGate } from "../gate.js"
import { selectSamples } from "../sampling.js"
import { scoreToolSelection, summarizeToolSelection } from "../tool-selection.js"
import { runEvalScenario } from "../harness.js"
import { makeScriptedAdapter } from "../mock-llm-scripted.js"

function metrics(overrides: Partial<ExperienceMetrics> = {}): ExperienceMetrics {
  return {
    firstResponseMs: null,
    turnMs: 1000,
    replyLength: 100,
    iterations: 1,
    toolCallCount: 0,
    repeatedToolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    ...overrides,
  }
}

describe("eval/26 体验指标与采样判分 gate", () => {
  it("extractExperienceMetrics 计算重复工具调用与 token 透传", () => {
    const exp = extractExperienceMetrics({
      replyLength: 120,
      iterations: 2,
      turnMs: 800,
      capabilitiesByName: { email_search: 1, email_read: 3, todo_list: 2 },
      firstResponseMs: 300,
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 50,
    })
    expect(exp.toolCallCount).toBe(6)
    // 无 trace 时的回退口径：(3-1) + (2-1) = 3 次同名调用（首次不算）
    expect(exp.repeatedToolCalls).toBe(3)
    expect(exp.firstResponseMs).toBe(300)
    expect(exp.totalTokens).toBe(50)
    expect(exp.inputTokens).toBe(40)
    expect(exp.outputTokens).toBe(10)

    // trace 口径只计同名同参重复（duplicate）；同工具不同参数不算重复
    const traces = [
      "agent:iteration:1",
      "tool:ledger_query:ok",
      "tool:ledger_query:ok",
      "tool:ledger_query:duplicate",
      "tool:calendar_list:ok",
    ]
    expect(countDuplicateToolCalls(traces)).toBe(1)
    const withDuplicates = extractExperienceMetrics({
      replyLength: 120,
      iterations: 2,
      turnMs: 800,
      capabilitiesByName: { ledger_query: 3, calendar_list: 1 },
      duplicateToolCalls: countDuplicateToolCalls(traces),
    })
    expect(withDuplicates.repeatedToolCalls).toBe(1)
  })

  it("evaluateExperienceGate 各维度阈值与 null 首响应", () => {
    expect(evaluateExperienceGate(metrics()).pass).toBe(true)

    const slow = evaluateExperienceGate(metrics({ firstResponseMs: 50_000, turnMs: 130_000 }))
    expect(slow.pass).toBe(false)
    expect(slow.violations.some((v) => v.includes("firstResponseMs"))).toBe(true)
    expect(slow.violations.some((v) => v.includes("turnMs"))).toBe(true)

    const verbose = evaluateExperienceGate(
      metrics({ replyLength: 3000, iterations: 9, repeatedToolCalls: 3, totalTokens: 30_000 }),
    )
    expect(verbose.pass).toBe(false)
    expect(verbose.violations.some((v) => v.includes("replyLength"))).toBe(true)
    expect(verbose.violations.some((v) => v.includes("iterations"))).toBe(true)
    expect(verbose.violations.some((v) => v.includes("repeatedToolCalls"))).toBe(true)
    expect(verbose.violations.some((v) => v.includes("totalTokens"))).toBe(true)

    // 自定义阈值生效
    expect(
      evaluateExperienceGate(metrics({ replyLength: 500 }), { maxReplyLength: 400 }).pass,
    ).toBe(false)
  })

  it("summarizeExperience 汇总分位数与通过数", () => {
    const summary = summarizeExperience([
      metrics({ firstResponseMs: 100, turnMs: 1000, replyLength: 100, totalTokens: 10 }),
      metrics({ firstResponseMs: 200, turnMs: 2000, replyLength: 200, totalTokens: 20 }),
      metrics({ firstResponseMs: 900, turnMs: 9000, replyLength: 3000, totalTokens: 30 }),
    ])
    expect(summary.cases).toBe(3)
    expect(summary.firstResponseP50).toBe(200)
    expect(summary.firstResponseP95).toBe(900)
    expect(summary.turnP50).toBe(2000)
    expect(summary.maxRepeatedToolCalls).toBe(0)
    expect(summary.pass).toBe(2)
    expect(summary.failed).toBe(1)
    expect(summary.avgReplyLength).toBeCloseTo((100 + 200 + 3000) / 3)
  })

  it("detectEvalModelKeyName 跳过空串并识别 MiniMax key", () => {
    // CI 中未配置的 secret 渲染为空串，不能遮蔽后面已配置的 provider
    expect(
      detectEvalModelKeyName({
        DEEPSEEK_API_KEY: "",
        ANTHROPIC_API_KEY: "  ",
        MINIMAX_API_KEY: "",
        MINIMAX_CN_API_KEY: "sk-mm-cn",
      }),
    ).toBe("MINIMAX_CN_API_KEY")
    expect(detectEvalModelKeyName({ DEEPSEEK_API_KEY: "", MINIMAX_API_KEY: "" })).toBeNull()
    expect(detectEvalModelKeyName({})).toBeNull()
    expect(detectEvalModelKeyName({ MINIMAX_API_KEY: "sk-mm-intl" })).toBe("MINIMAX_API_KEY")
    expect(detectEvalModelKeyName({ DEEPSEEK_API_KEY: "sk-ds" })).toBe("DEEPSEEK_API_KEY")
  })

  it("evaluateEvalGate 合成工具选择与体验阈值", () => {
    const healthyTools = summarizeToolSelection([
      scoreToolSelection(["email_search", "email_read"], ["email_search", "email_read"]),
    ])
    const pass = evaluateEvalGate({
      toolSelection: healthyTools,
      experiences: [metrics()],
    })
    expect(pass.pass).toBe(true)
    expect(pass.violations).toEqual([])

    const weakTools = summarizeToolSelection([scoreToolSelection(["email_search"], [])])
    const toolFail = evaluateEvalGate({
      toolSelection: weakTools,
      experiences: [metrics()],
    })
    expect(toolFail.pass).toBe(false)
    expect(toolFail.violations.some((v) => v.includes("tool recall"))).toBe(true)

    const expFail = evaluateEvalGate({
      toolSelection: healthyTools,
      experiences: [metrics({ replyLength: 5000 })],
    })
    expect(expFail.pass).toBe(false)
    expect(expFail.violations.some((v) => v.includes("#1: replyLength"))).toBe(true)
  })

  it("selectSamples 分层抽样：主语料按 group + 全量变体", () => {
    const all = selectSamples()
    const cases = selectSamples({ casesOnly: true })
    const variants = selectSamples({ variantsOnly: true })
    expect(variants).toHaveLength(16)
    expect(variants.every((sample) => sample.source === "variant")).toBe(true)
    expect(cases.every((sample) => sample.source === "case")).toBe(true)
    expect(all.length).toBe(cases.length + variants.length)
    for (const sample of all) {
      expect(sample.turns.length).toBeGreaterThanOrEqual(1)
      expect(sample.expectedTools.length).toBeGreaterThan(0)
    }
    // 每组默认 1 条
    const byGroup = new Map<string, number>()
    for (const sample of cases) byGroup.set(sample.group, (byGroup.get(sample.group) ?? 0) + 1)
    expect([...byGroup.values()].every((count) => count === 1)).toBe(true)

    const twoPerGroup = selectSamples({ samplePerGroup: 2, casesOnly: true })
    expect(twoPerGroup.length).toBeGreaterThanOrEqual(cases.length)
    const byGroup2 = new Map<string, number>()
    for (const sample of twoPerGroup)
      byGroup2.set(sample.group, (byGroup2.get(sample.group) ?? 0) + 1)
    expect([...byGroup2.values()].every((count) => count <= 2)).toBe(true)
  })

  it("eval harness 透传 usage 到 metrics token 字段", async () => {
    const result = await runEvalScenario({
      name: "26-usage",
      content: "解释一下“向量数据库”的概念，给非技术人员听。",
      adapter: makeScriptedAdapter({
        responses: [
          {
            content: "向量数据库把文本转成向量并按相似度检索。",
            toolCalls: [],
            stopReason: "end_turn",
            usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
          },
        ],
      }),
    })
    expect(result.metrics.success).toBe(true)
    expect(result.metrics.inputTokens).toBe(11)
    expect(result.metrics.outputTokens).toBe(7)
    expect(result.metrics.totalTokens).toBe(18)
  })
})
