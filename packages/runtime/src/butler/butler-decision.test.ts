import { describe, expect, it } from "vitest"
import {
  buildIdempotencyKey,
  isButlerRoutingTool,
  resolveButlerDecision,
} from "./butler-decision.js"

const CONTEXT = {
  projectId: "p1",
  idempotencyKey: "key-1",
  sourceRef: "conversation:c1",
}

describe("butler decision", () => {
  it("maps start_task to a validated task decision", () => {
    expect(
      resolveButlerDecision(
        { name: "start_task", args: { goal: " 修复登录超时 ", constraints: ["不改接口"] } },
        CONTEXT,
      ),
    ).toEqual({
      kind: "start_task",
      goal: "修复登录超时",
      projectId: "p1",
      idempotencyKey: "key-1",
      constraints: ["不改接口"],
      sourceRef: "conversation:c1",
    })
  })

  it("maps start_task mode to plan / read_only and drops unknown values", () => {
    const plan = resolveButlerDecision(
      { name: "start_task", args: { goal: "先给方案", mode: "plan" } },
      CONTEXT,
    )
    expect(plan?.kind === "start_task" ? plan.mode : undefined).toBe("plan")

    const readOnly = resolveButlerDecision(
      { name: "start_task", args: { goal: "只读分析", mode: "read-only" } },
      CONTEXT,
    )
    expect(readOnly?.kind === "start_task" ? readOnly.mode : undefined).toBe("read_only")

    const bogus = resolveButlerDecision(
      { name: "start_task", args: { goal: "修 bug", mode: "yolo" } },
      CONTEXT,
    )
    expect(bogus?.kind === "start_task" ? bogus.mode : "missing").toBeUndefined()
  })

  it("asks for a project instead of dispatching without one", () => {
    const decision = resolveButlerDecision(
      { name: "start_task", args: { goal: "修复登录超时" } },
      { sourceRef: "conversation:c1" },
    )
    expect(decision?.kind).toBe("clarify")
  })

  it("maps continue_task to a follow-up decision", () => {
    expect(
      resolveButlerDecision(
        { name: "continue_task", args: { goal: "再补日志", taskId: "t1" } },
        { sourceRef: "conversation:c1" },
      ),
    ).toEqual({
      kind: "continue_task",
      goal: "再补日志",
      taskId: "t1",
      sourceRef: "conversation:c1",
    })
  })

  it("rejects execution and subagent tools", () => {
    for (const name of ["read_file", "write_file", "run_command", "delegate_to_subagent"]) {
      expect(resolveButlerDecision({ name, args: { goal: "x", task: "x" } }, CONTEXT)).toBeNull()
      expect(isButlerRoutingTool(name)).toBe(false)
    }
  })

  it("allows only routing tools", () => {
    for (const name of [
      "start_task",
      "continue_task",
      "list_tasks",
      "task_status",
      "reply",
      "clarify",
    ]) {
      expect(isButlerRoutingTool(name)).toBe(true)
    }
  })

  it("builds a stable key only when a message id exists", () => {
    expect(buildIdempotencyKey({ conversationId: "c1", messageId: "m1" })).toBe(
      buildIdempotencyKey({ conversationId: "c1", messageId: "m1" }),
    )
    expect(buildIdempotencyKey({ conversationId: "c1", messageId: "m2" })).not.toBe(
      buildIdempotencyKey({ conversationId: "c1", messageId: "m1" }),
    )
    expect(buildIdempotencyKey({ conversationId: "c1" })).toBeUndefined()
  })
})
