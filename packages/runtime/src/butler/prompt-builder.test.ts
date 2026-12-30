import { describe, expect, it } from "vitest"
import {
  DEFAULT_BUTLER_CONTRACT,
  DEFAULT_BUTLER_IDENTITY,
  PROMPT_SECTION_BUDGETS,
  buildSystemPrompt,
  describeCapabilityCatalog,
} from "./prompt-builder.js"

const NOW = "2026-12-16T02:00:00.000Z"

describe("prompt builder (P19-B)", () => {
  it("keeps the stable prefix first and ordered S0 → S5 → S1 → S2 → S3 → S4", () => {
    const built = buildSystemPrompt({
      now: NOW,
      projectId: "WFXM",
      capabilityCatalog: "本轮可用工具：\n- list_tasks",
      memoryBlock: "已知长期记忆（用户与项目，仅供参考）：\n- 偏好：中文",
      summary: "用户问过登录超时。",
    })

    expect(built.text.startsWith(DEFAULT_BUTLER_IDENTITY)).toBe(true)
    const positions = [
      DEFAULT_BUTLER_IDENTITY,
      DEFAULT_BUTLER_CONTRACT,
      "当前时间（Asia/Shanghai）",
      "本轮可用工具",
      "已知长期记忆",
      "[此前对话摘要]",
    ].map((needle) => built.text.indexOf(needle))
    for (const [index, position] of positions.entries()) {
      expect(position, `section ${index} present`).toBeGreaterThanOrEqual(0)
      if (index > 0) expect(position).toBeGreaterThan(positions[index - 1] ?? -1)
    }
  })

  it("omits empty sections instead of leaving blank blocks", () => {
    const built = buildSystemPrompt({ now: NOW })

    expect(built.text).toContain(DEFAULT_BUTLER_IDENTITY)
    expect(built.text).not.toContain("本轮可用工具")
    expect(built.text).not.toContain("[此前对话摘要]")
    expect(built.sections.map((section) => section.id)).toEqual(["S0", "S5", "S1"])
  })

  it("clips an over-budget memory block instead of dropping the section", () => {
    const memoryBlock = `已知长期记忆（用户与项目，仅供参考）：\n${"- 很长的记忆条目\n".repeat(200)}`
    const built = buildSystemPrompt({ now: NOW, memoryBlock })

    expect(built.traces).toContain("prompt:truncate:S3")
    expect(built.text).toContain("已知长期记忆")
    expect(built.text.endsWith("…")).toBe(true)
    const memory = built.sections.find((section) => section.id === "S3")
    expect(memory?.truncated).toBe(true)
    expect(memory?.chars).toBeLessThanOrEqual(PROMPT_SECTION_BUDGETS.S3)
  })

  it("keeps the newest summary tail when S4 overflows", () => {
    const summary = `${"旧内容".repeat(800)}最新结论：发布前必须先跑测试`
    const built = buildSystemPrompt({ now: NOW, summary })

    expect(built.traces).toContain("prompt:truncate:S4")
    expect(built.text).toContain("最新结论")
    // 摘要截尾：开头用省略号表示旧内容被丢弃，最新内容保留。
    expect(built.text).toContain("…内容")
    const s4 = built.sections.find((section) => section.id === "S4")
    expect(s4?.truncated).toBe(true)
    expect(s4?.chars).toBeLessThanOrEqual(PROMPT_SECTION_BUDGETS.S4)
  })

  it("keeps the stable prefix identical when only volatile sections change", () => {
    const first = buildSystemPrompt({ now: NOW, memoryBlock: "记忆 A", summary: "摘要 A" })
    const second = buildSystemPrompt({ now: NOW, memoryBlock: "记忆 B", summary: "摘要 B" })
    const stable = `${DEFAULT_BUTLER_IDENTITY}\n\n${DEFAULT_BUTLER_CONTRACT}`

    expect(first.text.startsWith(stable)).toBe(true)
    expect(second.text.startsWith(stable)).toBe(true)
    expect(first.text.slice(0, stable.length)).toBe(second.text.slice(0, stable.length))
  })

  it("lets a project override replace S0 and drop the default contract only", () => {
    const built = buildSystemPrompt({
      now: NOW,
      projectId: "WFXM",
      override: "你是 WFXM 项目专属管家，只处理本项目事务。",
    })

    expect(built.text).toContain("项目专属管家")
    expect(built.text).not.toContain(DEFAULT_BUTLER_IDENTITY)
    expect(built.text).not.toContain(DEFAULT_BUTLER_CONTRACT)
    expect(built.text).toContain("当前项目：WFXM")
    expect(built.traces).toContain("prompt:override")
  })

  it("honours per-section budget overrides", () => {
    const built = buildSystemPrompt({
      now: NOW,
      memoryBlock: "已知长期记忆（用户与项目，仅供参考）：\n- 条目",
      budgets: { S3: 10 },
    })

    expect(built.sections.find((section) => section.id === "S3")?.budget).toBe(10)
    expect(built.traces).toContain("prompt:truncate:S3")
  })

  it("directs explicit coding requests to start_task before local exploration", () => {
    expect(DEFAULT_BUTLER_CONTRACT).toContain("直接调用 start_task")
    expect(DEFAULT_BUTLER_CONTRACT).toContain("不要先做长链只读排查或反复追问")
    expect(DEFAULT_BUTLER_CONTRACT).toContain("没有写文件/命令工具不是拒绝理由")
    expect(DEFAULT_BUTLER_CONTRACT).toContain("即使工作区为空或上下文不完整")
    expect(DEFAULT_BUTLER_CONTRACT).toContain("调用次数已达上限")
  })

  it("keeps the latest user correction authoritative for final drafts", () => {
    expect(DEFAULT_BUTLER_CONTRACT).toContain("以最新说法为准")
    expect(DEFAULT_BUTLER_CONTRACT).toContain("不要回退到旧草稿")
    const built = buildSystemPrompt({ now: NOW })
    const contract = built.sections.find((section) => section.id === "S5")
    expect(contract?.truncated).toBe(false)
    expect(built.text).toContain("以最新说法为准")
  })

  it("keeps only-read-code tasks that need tests on execute with constraints", () => {
    expect(DEFAULT_BUTLER_CONTRACT).toContain("plan/read_only 无命令能力")
    expect(DEFAULT_BUTLER_CONTRACT).toContain("只是不改代码但要跑测试/检查时用 execute")
    const built = buildSystemPrompt({ now: NOW })
    const contract = built.sections.find((section) => section.id === "S5")
    expect(contract?.truncated).toBe(false)
  })

  it("keeps extracted deadlines faithful and does not invent exact times", () => {
    expect(DEFAULT_BUTLER_CONTRACT).toContain("不同截止时间的事项不要合并")
    expect(DEFAULT_BUTLER_CONTRACT).toContain("不要编造原文未给出的具体时刻")
    const built = buildSystemPrompt({ now: NOW })
    const contract = built.sections.find((section) => section.id === "S5")
    expect(contract?.truncated).toBe(false)
    expect(built.text).toContain("不同截止时间的事项不要合并")
  })
})

describe("capability catalog (P19-B)", () => {
  it("lists tool names with a one-line summary", () => {
    const catalog = describeCapabilityCatalog([
      { name: "list_tasks", summary: "列出当前项目的任务及状态。" },
      { name: "send_wechat_file" },
    ])

    expect(catalog).toContain("- list_tasks：列出当前项目的任务及状态。")
    expect(catalog).toContain("- send_wechat_file")
  })

  it("returns an empty string when no tools are exposed", () => {
    expect(describeCapabilityCatalog([])).toBe("")
  })
})
