import { describe, expect, it } from "vitest"
import { createTraceEvent } from "@butler/domain/observability/local-trace.js"
import {
  buildScenarioDraft,
  parseTraceToScenarioArgs,
  renderDraftTest,
  slugify,
} from "./trace-to-scenario.js"

describe("parseTraceToScenarioArgs", () => {
  it("requires --turn", () => {
    expect(() => parseTraceToScenarioArgs([])).toThrow(/缺少 --turn/)
    expect(() => parseTraceToScenarioArgs(["--turn"])).toThrow(/缺少取值/)
  })

  it("accepts --turn / --out / --name", () => {
    const parsed = parseTraceToScenarioArgs([
      "--turn",
      "turn-172",
      "--out",
      "/tmp/drafts",
      "--name",
      "Wechat Failure",
    ])
    expect(parsed).toEqual({
      turnId: "turn-172",
      outDir: "/tmp/drafts",
      slug: "wechat-failure",
      input: [],
    })
  })

  it("accepts repeated --input for multi-turn regression injection", () => {
    const parsed = parseTraceToScenarioArgs([
      "--turn",
      "turn-172",
      "--input",
      "帮我明天提醒我开会",
      "--input",
      "顺便看看日历",
    ])
    expect(parsed).toMatchObject({
      turnId: "turn-172",
      input: ["帮我明天提醒我开会", "顺便看看日历"],
    })
  })

  it("returns help without touching the database", () => {
    expect(parseTraceToScenarioArgs(["-h"])).toEqual({ help: true })
    expect(parseTraceToScenarioArgs(["--help"])).toEqual({ help: true })
  })

  it("rejects unknown flags", () => {
    expect(() => parseTraceToScenarioArgs(["--turn", "t", "--nope"])).toThrow(/未知参数/)
  })
})

describe("buildScenarioDraft", () => {
  it("projects the observed outcome from real trace shapes", () => {
    const events = [
      createTraceEvent({
        kind: "run",
        name: "start",
        status: "ok",
        turnId: "turn-9",
        conversationId: "c-1",
        runId: "run-1",
        nowMs: 1_000,
      }),
      createTraceEvent({
        kind: "step",
        name: "tool_write_file",
        status: "ok",
        turnId: "turn-9",
        detail: { tool: "write_file" },
        nowMs: 1_100,
      }),
      createTraceEvent({
        kind: "run",
        name: "finish",
        status: "error",
        turnId: "turn-9",
        detail: { error: "boom" },
        nowMs: 1_200,
      }),
    ]
    const draft = buildScenarioDraft(events, {
      turnId: "turn-9",
      generatedAt: "2026-11-25T00:00:00Z",
    })
    expect(draft.turnId).toBe("turn-9")
    expect(draft.conversationId).toBe("c-1")
    expect(draft.runId).toBe("run-1")
    expect(draft.observed.runStatus).toBe("failed")
    expect(draft.observed.toolCalls).toEqual(["write_file"])
    expect(draft.events).toHaveLength(3)
    expect(draft.note).toContain("草稿")
  })

  it("records optional input and renders it in the draft header", () => {
    const draft = buildScenarioDraft([], {
      turnId: "turn-9",
      input: [" 提醒我明天开会 ", ""],
      generatedAt: "2026-11-25T00:00:00Z",
    })
    expect(draft.input).toEqual(["提醒我明天开会"])
    expect(renderDraftTest(draft)).toContain("用户输入: 提醒我明天开会")
    const empty = buildScenarioDraft([], { turnId: "turn-10" })
    expect(empty.input).toBeNull()
    expect(renderDraftTest(empty)).toContain("未记录")
  })

  it("handles a turn with no terminal event", () => {
    const draft = buildScenarioDraft(
      [createTraceEvent({ kind: "step", name: "llm_call", status: "ok", nowMs: 1 })],
      { turnId: "turn-empty", generatedAt: "2026-11-25T00:00:00Z" },
    )
    expect(draft.observed.runStatus).toBeNull()
    expect(draft.observed.toolCalls).toEqual([])
    expect(draft.observed.clusterKey).toBeNull()
    expect(draft.observed.painPoints).toEqual([])
  })

  it("extracts evidence: tool trajectory, cluster key, pain points, error message", () => {
    const events = [
      createTraceEvent({
        kind: "capability",
        name: "email_search",
        status: "ok",
        turnId: "turn-9",
        detail: { route: "agent" },
        nowMs: 1_000,
      }),
      createTraceEvent({
        kind: "capability",
        name: "email_read",
        status: "error",
        turnId: "turn-9",
        nowMs: 1_100,
      }),
      createTraceEvent({
        kind: "capability",
        name: "email_read",
        status: "ok",
        turnId: "turn-9",
        nowMs: 1_200,
      }),
      createTraceEvent({
        kind: "run",
        name: "finish",
        status: "error",
        turnId: "turn-9",
        detail: {
          code: "E-TOOL-02",
          tool: "email_read",
          decision: "Respond",
          error: "read failed",
        },
        nowMs: 1_300,
      }),
    ]
    const draft = buildScenarioDraft(events, {
      turnId: "turn-9",
      generatedAt: "2026-11-25T00:00:00Z",
    })
    expect(draft.observed.toolTrajectory).toEqual([
      "email_search:ok",
      "email_read:error",
      "email_read:ok",
    ])
    expect(draft.observed.toolCalls).toEqual(["email_search", "email_read", "email_read"])
    expect(draft.observed.clusterKey).toBe("E-TOOL-02 × email_read")
    expect(draft.observed.errorCode).toBe("E-TOOL-02")
    expect(draft.observed.errorMessage).toBe("read failed")
    expect(draft.observed.route).toBe("agent")
    expect(draft.observed.finalDecision).toBe("Respond")
    expect(draft.observed.painPoints).toEqual([
      "tool-error: email_read",
      "tool-retry: email_read ×2",
      "run-failed: E-TOOL-02",
    ])
  })
})

describe("renderDraftTest", () => {
  it("is skipped by default so drafts never break CI", () => {
    const draft = buildScenarioDraft([], { turnId: "turn-3", generatedAt: "2026-11-25T00:00:00Z" })
    const code = renderDraftTest(draft)
    expect(code).toContain('describe.skip("[draft] turn-3"')
    expect(code).toContain("TODO")
  })

  it("emits evidence assertions (clusterKey / tool trajectory / pain points)", () => {
    const events = [
      createTraceEvent({
        kind: "capability",
        name: "todo_list",
        status: "ok",
        turnId: "turn-4",
        nowMs: 10,
      }),
      createTraceEvent({
        kind: "run",
        name: "finish",
        status: "error",
        turnId: "turn-4",
        detail: { code: "E-LLM-01", tool: "todo_list" },
        nowMs: 20,
      }),
    ]
    const draft = buildScenarioDraft(events, {
      turnId: "turn-4",
      generatedAt: "2026-11-25T00:00:00Z",
    })
    const code = renderDraftTest(draft)
    expect(code).toContain("expect(evidence.clusterKey).toBe")
    expect(code).toContain("E-LLM-01 × todo_list")
    expect(code).toContain("expect(evidence.toolTrajectory).toEqual")
    expect(code).toContain('"todo_list:ok"')
    expect(code).toContain("expect(evidence.painPoints).toEqual")
    expect(code).toContain("run-failed: E-LLM-01")
  })
})

describe("slugify", () => {
  it("keeps it filesystem-safe", () => {
    expect(slugify("Turn 172 / 微信")).toBe("turn-172")
    expect(slugify("///")).toBe("turn")
  })
})
