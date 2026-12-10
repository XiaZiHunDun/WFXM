import { describe, expect, it, beforeEach, afterEach } from "vitest"
import { eq } from "drizzle-orm"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { runs, steps, messages } from "@butler/persistence/schema.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { approveWaitingStep, createWaitingApprovalStep } from "@butler/runtime/approval-runtime.js"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { DEFAULT_MAX_LOOP_ITERATIONS } from "@butler/runtime/execution/index.js"
import {
  allowCommandToolsAfterApproval,
  allowExecToolsAfterApproval,
  allowWriteToolsAfterApproval,
  buildPostApprovalUserContent,
  capabilityStepOutput,
  formatPriorUserGoals,
  resolvePostApprovalIterations,
  resumeApprovedCapability,
  shouldDeferTesting,
  toRunResult,
} from "./approval-resume.js"
import { makeWiring } from "../bootstrap/wiring.js"

describe("post-approval continuation budget (F15)", () => {
  it("keeps exec tools after an approved write so remaining edits can finish", () => {
    expect(allowExecToolsAfterApproval("edit_file", false)).toBe(true)
    expect(allowExecToolsAfterApproval("write_file", false)).toBe(true)
  })

  it("separates repair writes from repeated shell execution after commands", () => {
    expect(allowWriteToolsAfterApproval("run_command")).toBe(true)
    expect(allowCommandToolsAfterApproval("run_command", false)).toBe(false)
    expect(allowExecToolsAfterApproval("run_command", false)).toBe(false)
    expect(allowCommandToolsAfterApproval("run_command", true)).toBe(true)
    expect(allowExecToolsAfterApproval("run_command", true)).toBe(true)
    expect(allowWriteToolsAfterApproval("edit_file")).toBe(true)
    expect(allowCommandToolsAfterApproval("edit_file", true)).toBe(false)
    expect(allowWriteToolsAfterApproval("send_wechat_file")).toBe(false)
    expect(allowCommandToolsAfterApproval("send_wechat_file", false)).toBe(false)
    expect(allowExecToolsAfterApproval("send_wechat_file", false)).toBe(false)
  })

  it("inherits BUTLER_V5_MAX_LOOP_ITERATIONS instead of hard-coding 5", () => {
    expect(resolvePostApprovalIterations({ BUTLER_V5_MAX_LOOP_ITERATIONS: "18" })).toBe(18)
    expect(resolvePostApprovalIterations({})).toBe(DEFAULT_MAX_LOOP_ITERATIONS)
    expect(resolvePostApprovalIterations({ BUTLER_V5_MAX_LOOP_ITERATIONS: "abc" })).toBe(
      DEFAULT_MAX_LOOP_ITERATIONS,
    )
  })
})

describe("approval resume result mapping", () => {
  it("keeps a non-zero command exit as a tool result", () => {
    const result = toRunResult({ ok: false, reason: "exit 1: boom", exitCode: 1 })
    expect(result).toEqual({ ok: false, reason: "exit 1: boom", exitCode: 1 })
  })

  it("keeps execution errors and redacts secrets before step persistence", () => {
    const result = toRunResult({ ok: false, reason: "path is outside the workspace" })
    expect(result).toEqual({ ok: false, reason: "path is outside the workspace" })
    const failed = capabilityStepOutput({
      ok: false,
      reason: "token=supersecretvalue Bearer abcdefghijklmnopqrstuvwxyz",
    })
    expect(failed.reason).not.toContain("supersecretvalue")
    expect(failed.reason).not.toContain("abcdefghijklmnopqrstuvwxyz")
    expect(failed.reason).toContain("***")
    const succeeded = capabilityStepOutput({ ok: true, output: "sk-abcdefgh12345678 done" })
    expect(succeeded.output).not.toContain("abcdefgh12345678")
  })

  it("defers commands only while the latest goal says not to test yet", () => {
    const initial = ["先读代码定位并修复 src/cache.mjs，暂时不要跑测试。", "确认"]
    expect(shouldDeferTesting(initial)).toBe(true)
    expect(
      shouldDeferTesting([...initial, "修复后请跑 node --test test/cache.test.mjs", "确认"]),
    ).toBe(false)
    expect(shouldDeferTesting(["先运行测试复现失败，再修复。"])).toBe(false)
    expect(shouldDeferTesting(["暂时不要修改测试文件，只修复源码。"])).toBe(false)
    expect(shouldDeferTesting(["先不要修改，先跑测试。"])).toBe(false)
    expect(shouldDeferTesting(["暂时不要运行指定的测试。"])).toBe(true)
    expect(
      shouldDeferTesting([
        "修复后请跑 node --test test/cache.test.mjs",
        "已批准并执行该步，结果：最新用户目标明确要求暂时不要运行测试。",
      ]),
    ).toBe(false)
  })

  it("hands failing test diagnostics and the latest substantive goal to the repair loop", () => {
    const result = toRunResult({
      ok: false,
      reason: "exit 1\nnot ok 1 - report 汇总\nsum is not a function",
      exitCode: 1,
    })
    if (result.ok) throw new Error("expected failed command")
    const prompt = buildPostApprovalUserContent({
      toolOutput: result.reason,
      execFailed: true,
      originalGoal: formatPriorUserGoals([
        "最初目标不应进入最近两条",
        "先定位，暂时不要测试。",
        "确认",
        "修复后运行指定测试。",
        "确认",
      ]),
    })
    expect(prompt).not.toContain("最初目标不应进入最近两条")
    expect(prompt).toContain("not ok 1 - report 汇总")
    expect(prompt).toContain("sum is not a function")
    expect(prompt).toContain("修复后运行指定测试")
    expect(prompt).toContain("最后一条是最新要求")
    expect(prompt).toContain("直接发起 edit_file")
    const writeFailure = buildPostApprovalUserContent({
      toolOutput: "permission denied",
      execFailed: true,
      capability: "write_file",
      commandsAllowed: false,
    })
    expect(writeFailure).toContain("本轮不要申请 run_command")
    expect(writeFailure).not.toContain("重新验证时沿用")
    const success = buildPostApprovalUserContent({
      toolOutput: "1",
      execFailed: false,
      capability: "run_command",
      commandsAllowed: false,
      originalGoal: formatPriorUserGoals(["把 docs/deploy.md 的启动命令改为 pnpm start。"]),
    })
    expect(success).toContain("不等于用户要求的修改")
    expect(success).toContain("不得直接宣称完成")
    expect(success).toContain("docs/deploy.md")
  })
})

describe("resumeApprovedCapability (A1 same-Run resume)", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>

  beforeEach(async () => {
    db = await makeTestDb()
  })

  afterEach(async () => {
    await db.close()
  })

  it("resumes the same runId, records capability Step, and does not createRun", async () => {
    const runtimeStore = createRuntimeStore(db.db)
    const wiring = makeWiring({
      bridge: new EventBridge({ db: db.db, workerId: "a1-test" }),
      workerId: "a1-test",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
    })
    const createdAt = new Date("2026-08-20T00:00:00Z")
    const conversationId = "conv-a1-resume"
    await runtimeStore.createConversationWithUserMessage({
      conversationId,
      messageId: crypto.randomUUID(),
      subject: "owner-1",
      content: { text: "send" },
      triggerSource: "channel",
      idempotencyKey: "a1-msg",
      createdAt,
    })
    const run = await runtimeStore.createRun({
      id: crypto.randomUUID(),
      conversationId,
      parentRunId: null,
      triggerSource: "channel",
      idempotencyKey: "a1-run",
      subject: "owner-1",
      goal: "reply",
      budget: { maxSteps: 5 },
      deadline: null,
      createdAt,
    })
    await runtimeStore.transitionRunStatus(run.id, run.version, "running", createdAt)
    const { stepId } = await createWaitingApprovalStep(runtimeStore, {
      runId: run.id,
      conversationId,
      subject: "owner-1",
      capability: "get_current_time",
      resource: conversationId,
      args: {},
      question: "Confirm?",
      expiresAtMs: Date.now() + 60_000,
      digest: "a1-digest",
      kind: "read",
      risk: "low",
    })
    const decision = await approveWaitingStep(runtimeStore, stepId, "owner-1")
    expect(decision._tag).toBe("approved")
    if (decision._tag !== "approved") throw new Error("expected approved")
    const result = await resumeApprovedCapability(wiring, decision, {
      env: {
        ...process.env,
        OPENAI_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        MINIMAX_API_KEY: "",
        DEEPSEEK_API_KEY: "",
        DASHSCOPE_API_KEY: "",
      },
    })
    expect("ok" in result && result.ok).toBe(true)
    if ("ok" in result && result.ok) expect(String(result.output).length).toBeGreaterThan(0)

    const updated = await runtimeStore.getRun(run.id)
    expect(updated?.status).toBe("succeeded")

    const allRuns = await db.db.select().from(runs).where(eq(runs.conversationId, conversationId))
    expect(allRuns).toHaveLength(1)
    expect(allRuns[0]?.runId).toBe(run.id)

    const runSteps = await db.db.select().from(steps).where(eq(steps.runId, run.id))
    expect(runSteps.some((s) => s.kind === "approval")).toBe(true)
    expect(runSteps.some((s) => s.kind === "capability")).toBe(true)
    const resultStep = runSteps.find((s) => s.kind === "result")
    expect(resultStep).toBeTruthy()
    const input = resultStep?.input as { source?: string } | null
    expect(
      input?.source === "tool_fallback" ||
        input?.source === "conversation_loop" ||
        input?.source === "exec_direct",
    ).toBe(true)

    // F-10: the post-approval reply must be replayable as an assistant message.
    const conversationMessages = await db.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
    expect(conversationMessages.some((row) => row.role === "assistant")).toBe(true)
  })
})
