import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  addDays,
  formatDateISO,
  formatLongDate,
  hasConflictingDate,
  includesDate,
  mentionsExpectedDateOrRelative,
  nextWeekWeekday,
  shanghaiToday,
} from "./human-sim/lib/dates.mjs"
import { parseJudgeContent } from "./human-sim/lib/judge.mjs"
import {
  cleanText,
  includesAll,
  isErrorFallback,
  noRemainingReminderReply,
  replyIsUsable,
} from "./human-sim/lib/text.mjs"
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

  it("取消后确认无提醒允许提及已取消实体词", () => {
    expect(noRemainingReminderReply("现在没有提醒了，交房租那条已经取消。")).toBe(true)
    expect(noRemainingReminderReply("暂无提醒，0 条待提醒")).toBe(true)
    expect(noRemainingReminderReply("你目前还有 1 条提醒：交房租")).toBe(false)
    expect(noRemainingReminderReply("还有交房租提醒")).toBe(false)
    expect(noRemainingReminderReply("1. 交房租（明天 9:00）")).toBe(false)
    expect(noRemainingReminderReply("没有提醒了，不过交房租那条还在")).toBe(false)
  })
})

describe("human-sim 日期工具（Asia/Shanghai）", () => {
  it("按上海时区取当天并识别跨日边界", () => {
    // UTC 2026-12-20 16:30 = 上海 2026-12-21 00:30（周一）
    expect(shanghaiToday(new Date("2026-12-20T16:30:00.000Z"))).toEqual({
      year: 2026,
      month: 12,
      day: 21,
      weekday: 1,
    })
    // UTC 2026-12-20 15:59 = 上海 2026-12-20 23:59（周日）
    expect(shanghaiToday(new Date("2026-12-20T15:59:00.000Z"))).toEqual({
      year: 2026,
      month: 12,
      day: 20,
      weekday: 7,
    })
  })

  it("计算下周三、跨周、跨月和跨年", () => {
    const monday = shanghaiToday(new Date("2026-12-21T01:00:00.000Z"))
    expect(formatDateISO(nextWeekWeekday(monday, 3))).toBe("2026-12-30")
    const sunday = shanghaiToday(new Date("2026-12-27T04:00:00.000Z"))
    expect(formatDateISO(nextWeekWeekday(sunday, 3))).toBe("2026-12-30")
    const nextMonday = addDays(monday, 7)
    expect(formatLongDate(nextWeekWeekday(nextMonday, 3))).toBe("2027年1月6日（周三）")
    expect(formatDateISO(addDays({ year: 2026, month: 12, day: 31 }, 1))).toBe("2027-01-01")
  })

  it("匹配日期格式并识别冲突日期", () => {
    const target = { year: 2026, month: 12, day: 30 }
    expect(includesDate("已创建：12月30日（周三）15:00", target)).toBe(true)
    expect(includesDate("改到 12/30 下午4点", target)).toBe(true)
    expect(includesDate("2026-12-30 16:00", target)).toBe(true)
    expect(includesDate("12月23日", target)).toBe(false)
    expect(includesDate("12:30 开始", target)).toBe(false)
    expect(hasConflictingDate("12月30日（周三）", target)).toBe(false)
    expect(hasConflictingDate("12月23日", target)).toBe(true)
    expect(mentionsExpectedDateOrRelative("下周三下午3点", target, "下周三")).toBe(true)
    expect(mentionsExpectedDateOrRelative("下周三 12月23日", target, "下周三")).toBe(false)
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

  it("场景源文件不写死绝对日期", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "human-sim/scenarios")
    const offenders = []
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".mjs"))) {
      const source = readFileSync(join(dir, file), "utf8")
      const dates = source.match(/\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/g)
      if (dates) offenders.push(`${file}: ${dates.join(", ")}`)
    }
    expect(offenders).toEqual([])
  })
})
