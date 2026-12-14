import { describe, expect, it } from "vitest"
import { formatTurnTraces, isTurnTraceLogEnabled, logTurnTraces } from "./turn-trace-log.js"

describe("isTurnTraceLogEnabled", () => {
  it("识别常见的真值写法", () => {
    for (const value of ["1", "true", "TRUE", " yes ", "on"]) {
      expect(isTurnTraceLogEnabled({ BUTLER_V5_TURN_TRACES: value })).toBe(true)
    }
  })

  it("默认关闭，其余值一律视为关闭", () => {
    expect(isTurnTraceLogEnabled({})).toBe(false)
    expect(isTurnTraceLogEnabled({ BUTLER_V5_TURN_TRACES: "0" })).toBe(false)
    expect(isTurnTraceLogEnabled({ BUTLER_V5_TURN_TRACES: "off" })).toBe(false)
  })
})

describe("logTurnTraces", () => {
  it("开关关闭时不写任何日志", () => {
    const lines: string[] = []
    logTurnTraces({ warn: (line) => lines.push(line) }, "c1", ["agent:iteration:1"], {})
    expect(lines).toEqual([])
  })

  it("开关打开时优先用 info 输出完整 traces", () => {
    const info: string[] = []
    const warn: string[] = []
    logTurnTraces(
      { info: (line) => info.push(line), warn: (line) => warn.push(line) },
      "c1",
      ["agent:iteration:1", "tool:image_generate:ok"],
      { BUTLER_V5_TURN_TRACES: "1" },
    )
    expect(info).toEqual(["[butler] c1 traces=agent:iteration:1 tool:image_generate:ok"])
    expect(warn).toEqual([])
  })

  it("logger 没有 info 时退回 warn", () => {
    const warn: string[] = []
    logTurnTraces({ warn: (line) => warn.push(line) }, "c2", ["agent:final-iteration"], {
      BUTLER_V5_TURN_TRACES: "1",
    })
    expect(warn).toEqual(["[butler] c2 traces=agent:final-iteration"])
  })
})

describe("formatTurnTraces", () => {
  it("用空格拼接 traces 便于 grep", () => {
    expect(formatTurnTraces("c3", ["a", "b"])).toBe("[butler] c3 traces=a b")
  })
})
