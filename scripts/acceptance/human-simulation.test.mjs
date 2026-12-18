import { describe, expect, it } from "vitest"
import { parseJudgeContent } from "./human-sim/lib/judge.mjs"
import { cleanText, includesAll, isErrorFallback, replyIsUsable } from "./human-sim/lib/text.mjs"
import { scenarios, selectScenarios, validateScenarios } from "./human-sim/scenarios/index.mjs"

describe("human-sim 工具函数", () => {
  it("清洗空白并识别错误降级文案", () => {
    expect(cleanText("  你 好\n\t世界  ")).toBe("你 好 世界")
    expect(isErrorFallback("模型调用失败，请稍后再试")).toBe(true)
    expect(isErrorFallback("正常回复")).toBe(false)
    expect(replyIsUsable({ text: "正常", timedOut: false })).toBe(true)
    expect(replyIsUsable({ text: "正常", timedOut: true })).toBe(false)
    expect(replyIsUsable({ text: "模型调用失败" })).toBe(false)
    expect(includesAll("12月22日与12月29日", ["22", "29"])).toBe(true)
    expect(includesAll("12月22日", ["22", "29"])).toBe(false)
  })

  it("解析语义评审判定 JSON", () => {
    expect(parseJudgeContent('{"pass": true, "reason": "符合要求"}')).toEqual({
      pass: true,
      reason: "符合要求",
    })
    expect(parseJudgeContent('```json\n{"pass": false, "reason": "缺少日期"}\n```')).toEqual({
      pass: false,
      reason: "缺少日期",
    })
    expect(parseJudgeContent("不是 JSON")).toBeNull()
    expect(parseJudgeContent('{"reason": "缺少 pass"}')).toBeNull()
  })
})

describe("human-sim 场景注册表", () => {
  it("场景 id 唯一且结构完整", () => {
    const list = validateScenarios(scenarios)
    const ids = list.map((scenario) => scenario.id)
    expect(ids).toEqual([
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "h7",
      "h8",
      "h9",
      "h10",
      "h11",
      "h12",
      "h13",
    ])
  })

  it("按 id 过滤场景", () => {
    expect(selectScenarios(scenarios, ["h6", "h10"]).map((scenario) => scenario.id)).toEqual([
      "h6",
      "h10",
    ])
    expect(selectScenarios(scenarios, []).map((scenario) => scenario.id)).toEqual(
      scenarios.map((scenario) => scenario.id),
    )
  })

  it("拒绝重复 id", () => {
    expect(() =>
      validateScenarios([
        { id: "x", title: "a", run: () => {} },
        { id: "x", title: "b", run: () => {} },
      ]),
    ).toThrow(/重复/)
  })
})
