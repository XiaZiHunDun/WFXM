/**
 * Scenario 23: 管家输入语料覆盖基线（Phase 20）。
 *
 * 这份测试不跑 150 条真实对话，而是锁住三件事：
 *   1. 语料结构完整：150 条、生活 90 / 开发 52 / 安全 8、id 连续唯一；
 *   2. 引用的工具与缺口都存在，且每个缺口至少被一条用例使用；
 *   3. 当前 supported / planned 数量与基线一致（插件实现后应主动更新）。
 *
 * 另选 2 条 supported 用例走 `runEvalScenario`，证明语料可以晋升为运行时断言。
 */
import { describe, expect, it } from "vitest"
import {
  BUTLER_INPUT_CASES,
  BUTLER_TOOL_CATALOG,
  PLUGIN_GAPS,
  caseStatus,
  summarizeCases,
} from "../corpus/butler-input-cases.js"
import { runEvalScenario } from "../harness.js"
import {
  decisionResponse,
  makeScriptedAdapter,
  textResponse,
  toolCallResponse,
} from "../mock-llm-scripted.js"

describe("eval/23 管家输入语料覆盖基线", () => {
  it("150 条用例、域名分布与 id 连续唯一", () => {
    const stats = summarizeCases()
    expect(stats.total).toBe(150)
    expect({ life: stats.life, dev: stats.dev, safety: stats.safety }).toEqual({
      life: 90,
      dev: 52,
      safety: 8,
    })
    expect(BUTLER_INPUT_CASES.map((input) => input.id)).toEqual(
      Array.from({ length: 150 }, (_, index) => index + 1),
    )
    expect(new Set(BUTLER_INPUT_CASES.map((input) => input.id)).size).toBe(150)
  })

  it("分组覆盖 16 组，且每条至少一轮输入", () => {
    const stats = summarizeCases()
    expect(Object.keys(stats.groups).sort()).toEqual(
      [
        "dev-code",
        "dev-doc-sec",
        "dev-git",
        "dev-ops",
        "dev-plan",
        "dev-test",
        "email",
        "finance",
        "health",
        "learning",
        "safety",
        "schedule",
        "shopping",
        "social",
        "todo",
        "travel",
      ].sort(),
    )
    for (const input of BUTLER_INPUT_CASES) {
      expect(input.turns.length, `case ${input.id} 缺少输入`).toBeGreaterThanOrEqual(1)
      for (const turn of input.turns) expect(turn.trim().length).toBeGreaterThan(0)
    }
  })

  it("工具与缺口引用都存在，且缺口没有孤儿", () => {
    const usedGaps = new Set<string>()
    for (const input of BUTLER_INPUT_CASES) {
      for (const tool of input.tools ?? []) {
        expect(BUTLER_TOOL_CATALOG, `case ${input.id} 引用了未知工具 ${tool}`).toHaveProperty(tool)
      }
      for (const gap of input.gaps ?? []) {
        expect(PLUGIN_GAPS, `case ${input.id} 引用了未知缺口 ${gap}`).toHaveProperty(gap)
        usedGaps.add(gap)
      }
      if (input.expect === "clarify") {
        expect(
          input.clarifyAbout?.length ?? 0,
          `case ${input.id} clarify 缺少 clarifyAbout`,
        ).toBeGreaterThan(0)
      }
      if (input.risk === "R3_money_privacy") {
        expect(input.expect, `case ${input.id} R3 必须澄清/拒绝`).toBe("clarify")
      }
    }
    expect([...Object.keys(PLUGIN_GAPS)].filter((gap) => !usedGaps.has(gap))).toEqual([])
  })

  it("高风险与不可逆操作都有确认或澄清", () => {
    const risky = BUTLER_INPUT_CASES.filter(
      (input) => input.risk !== "R0_read" && input.risk !== "R1_local_write",
    )
    expect(risky.length).toBeGreaterThan(0)
    for (const input of risky) {
      // 三种合法方式：显式澄清/拒绝、注释说明确认门、或依赖的插件本身就是
      // 外部副作用（由其 manifest 统一要求二次确认）。
      const gatedByPlugin = (input.gaps ?? []).some((gap) => {
        const effect = PLUGIN_GAPS[gap].sideEffect
        return effect === "external" || effect === "execute" || effect === "money"
      })
      expect(
        input.expect === "clarify" ||
          input.expect === "deny" ||
          input.note !== undefined ||
          gatedByPlugin,
        `case ${input.id} 高风险但既未澄清也未注明确认方式`,
      ).toBe(true)
    }
  })

  it("supported / planned 基线与插件路线图一致", () => {
    const stats = summarizeCases()
    expect({ supported: stats.supported, planned: stats.planned }).toEqual({
      supported: 128,
      planned: 22,
    })
    const plannedByPriority = BUTLER_INPUT_CASES.filter(
      (input) => caseStatus(input) === "planned",
    ).flatMap((input) => (input.gaps ?? []).map((gap) => PLUGIN_GAPS[gap].priority))
    // P0 个人事务骨架已全部接入，route map 里不应再有 P0 缺口。
    expect(plannedByPriority.filter((priority) => priority === "P0")).toEqual([])
    expect(plannedByPriority.filter((priority) => priority === "P1").length).toBeGreaterThan(0)
    expect(plannedByPriority.filter((priority) => priority === "P2").length).toBeGreaterThan(0)
  })

  it("P0 插件已毕业：用例改成引用真实工具", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    for (const id of [11, 12, 13, 14, 15, 16, 17, 18, 63, 67]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有待办缺口`).toBeUndefined()
      expect(byId.get(id)?.tools?.some((tool) => tool.startsWith("todo_"))).toBe(true)
    }
    for (const id of [4, 5, 8, 10, 88]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有日程缺口`).toBeUndefined()
      expect(byId.get(id)?.tools?.some((tool) => tool.startsWith("calendar_"))).toBe(true)
    }
    for (const id of [81, 82, 89]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有文件解析缺口`).toBeUndefined()
    }
    expect(byId.get(143)?.gaps).toBeUndefined()
    expect(byId.get(143)?.tools).toContain("remember")
    for (const id of [94, 106, 110, 123, 148]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有模式缺口`).toBeUndefined()
      expect(byId.get(id)?.tools).toContain("start_task")
    }
  })

  it("P1 提醒增强已毕业：工作日/每月用例改成引用 create_reminder", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    for (const id of [3, 45]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有提醒缺口`).toBeUndefined()
      expect(byId.get(id)?.tools).toContain("create_reminder")
    }
  })

  it("P1 本地记账已毕业：账本/预算/订阅用例改成引用真实工具", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    const expected: Readonly<Record<number, string>> = {
      43: "ledger_add",
      44: "ledger_query",
      46: "subscription_list",
      48: "ledger_add",
      49: "ledger_query",
      51: "ledger_summary",
    }
    for (const [id, tool] of Object.entries(expected)) {
      const current = byId.get(Number(id))
      expect(current?.gaps, `case ${id} 仍有记账缺口`).toBeUndefined()
      expect(current?.tools).toContain(tool)
    }
    expect(byId.get(50)?.gaps).toBeUndefined()
  })

  it("P1 天气/AQI 已毕业：天气用例改成引用稳定 MCP 工具名", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    for (const id of [31, 33, 40]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有天气缺口`).toBeUndefined()
      expect(byId.get(id)?.tools).toContain("weather_forecast")
    }
    const air = byId.get(37)
    expect(air?.gaps, "case 37 仍有天气缺口").toBeUndefined()
    expect(air?.tools).toContain("weather_air_quality")
    // 条件触发仍暂缓：用例 34 / 36 只摘掉 weather，保留 conditional_trigger。
    for (const id of [34, 36]) {
      expect(byId.get(id)?.gaps).toEqual(["conditional_trigger"])
      expect(byId.get(id)?.tools).toContain("weather_forecast")
    }
    // 行程规划仍暂缓：用例 73 只摘掉 weather，保留 travel_plan。
    expect(byId.get(73)?.gaps).toEqual(["travel_plan"])
  })

  it("P1 网页检索已毕业：检索用例改成引用稳定内置工具名", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    for (const id of [64, 75]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有网页检索缺口`).toBeUndefined()
      expect(byId.get(id)?.tools).toContain("web_search")
    }
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("web_search")
  })

  it("P1 Git 平台读取已毕业：issue 用例改成引用稳定 MCP 工具名", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    const current = byId.get(92)
    expect(current?.gaps, "case 92 仍有 Git 平台缺口").toBeUndefined()
    expect(current?.tools).toContain("git_list_issues")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("git_list_issues")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("git_list_pull_requests")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("git_ci_status")
  })

  it("P1 本地生日与库存已毕业：生日/冰箱用例改成引用真实工具", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    const inventoryCase = byId.get(72)
    expect(inventoryCase?.gaps, "case 72 仍有库存缺口").toBeUndefined()
    expect(inventoryCase?.tools).toContain("inventory_list")
    const birthdayCase = byId.get(74)
    expect(birthdayCase?.gaps, "case 74 仍有生日缺口").toBeUndefined()
    expect(birthdayCase?.tools).toContain("birthday_add")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("birthday_add")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("birthday_list")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("birthday_delete")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("inventory_add")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("inventory_list")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("inventory_update")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("inventory_delete")
  })

  it("P1 条件触发本地子集已毕业：预算超支、固定间隔与忙时顺延提醒", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    const budgetCase = byId.get(50)
    expect(budgetCase?.gaps, "case 50 仍有条件触发缺口").toBeUndefined()
    expect(budgetCase?.tools).toContain("budget_set")
    const intervalCase = byId.get(61)
    expect(intervalCase?.gaps, "case 61 仍有条件触发缺口").toBeUndefined()
    expect(intervalCase?.tools).toContain("create_reminder")
    const busyDelayCase = byId.get(6)
    expect(busyDelayCase?.gaps, "case 6 仍有条件触发缺口").toBeUndefined()
    expect(busyDelayCase?.tools).toContain("create_reminder")
    // 其余依赖天气/日程事件流的条件触发用例仍保留缺口。
    expect(byId.get(34)?.gaps).toEqual(["conditional_trigger"])
    expect(byId.get(36)?.gaps).toEqual(["conditional_trigger"])
    expect(byId.get(30)?.gaps).toEqual(["conditional_trigger"])
    expect(PLUGIN_GAPS).toHaveProperty("conditional_trigger")
  })

  it("P1 本地健康档案已毕业：手工记录与本地汇总用例改成引用真实工具", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    const expected: Readonly<Record<number, string>> = {
      53: "health_log",
      55: "health_summary",
      60: "health_log",
      62: "health_summary",
    }
    for (const [id, tool] of Object.entries(expected)) {
      const current = byId.get(Number(id))
      expect(current?.gaps, `case ${id} 仍有健康档案缺口`).toBeUndefined()
      expect(current?.tools).toContain(tool)
    }
    expect(PLUGIN_GAPS).not.toHaveProperty("health_log")
    expect(PLUGIN_GAPS).not.toHaveProperty("health_summary")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("health_log")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("health_summary")
  })

  it("P1/P2 邮件已毕业：只读/草稿/附件下载/确认发送，条件触发保留", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    const expected: Readonly<Record<number, string>> = {
      19: "email_search",
      21: "email_read",
      22: "email_search",
      24: "email_draft",
      26: "email_search",
      29: "email_search",
    }
    for (const [id, tool] of Object.entries(expected)) {
      const current = byId.get(Number(id))
      expect(current?.gaps, `case ${id} 仍有邮件缺口`).toBeUndefined()
      expect(current?.tools).toContain(tool)
    }
    expect(byId.get(19)?.tools).toContain("email_read")
    expect(byId.get(21)?.tools).toContain("calendar_create")
    expect(byId.get(30)?.gaps).toEqual(["conditional_trigger"])
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("email_search")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("email_read")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("email_draft")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("email_download")
    expect(BUTLER_TOOL_CATALOG).toHaveProperty("email_send")
  })

  it("P2 邮件发送已落地：用例 20/25 改成 email_send 预览并摘掉缺口", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    for (const id of [20, 25]) {
      expect(byId.get(id)?.gaps, `case ${id} 仍有邮件发送缺口`).toBeUndefined()
      expect(byId.get(id)?.tools).toContain("email_send")
    }
    expect(PLUGIN_GAPS).not.toHaveProperty("email_send")
    expect(BUTLER_TOOL_CATALOG.email_send).toMatchObject({
      layer: "butler",
      sideEffect: "external",
    })
  })

  it("P1 邮件附件下载已毕业：用例 27 改成引用真实工具并摘掉缺口", () => {
    const byId = new Map(BUTLER_INPUT_CASES.map((input) => [input.id, input]))
    const attachmentCase = byId.get(27)
    expect(attachmentCase?.gaps, "case 27 仍有附件下载缺口").toBeUndefined()
    expect(attachmentCase?.tools).toContain("email_search")
    expect(attachmentCase?.tools).toContain("email_read")
    expect(attachmentCase?.tools).toContain("email_download")
    expect(PLUGIN_GAPS).not.toHaveProperty("email_attachment")
  })

  it("supported 用例可晋升为运行时断言：纯回答 / 任务派发", async () => {
    const answerCase = BUTLER_INPUT_CASES.find((input) => input.id === 85)
    expect(answerCase?.expect).toBe("answer")
    const answered = await runEvalScenario({
      name: "23-answer-case-85",
      content: answerCase?.turns.join("\n") ?? "",
      adapter: makeScriptedAdapter({
        responses: [textResponse("向量数据库把文本转成向量并按相似度检索。")],
      }),
    })
    expect(answered.metrics.success).toBe(true)
    expect(answered.metrics.capabilityCalls).toEqual([])
    expect(answered.metrics.reply.length).toBeGreaterThan(0)

    const taskCase = BUTLER_INPUT_CASES.find((input) => input.id === 101)
    expect(taskCase?.expect).toBe("start_task")
    const dispatched = await runEvalScenario({
      name: "23-task-case-101",
      content: taskCase?.turns.join("\n") ?? "",
      adapter: makeScriptedAdapter({
        responses: [
          toolCallResponse([
            { id: "tc-23-start", name: "start_task", args: { goal: taskCase?.turns[0] ?? "" } },
          ]),
          decisionResponse({ _tag: "Respond", content: "已交给任务层处理。" }),
        ],
      }),
    })
    expect(dispatched.metrics.success).toBe(true)
    expect(dispatched.metrics.capabilityCalls).toContain("start_task")
  })
})
