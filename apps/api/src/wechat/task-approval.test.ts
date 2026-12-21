import { afterEach, describe, expect, it } from "vitest"
import { ButlerTaskAdmissionError, type ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { TaskRecord } from "@butler/domain/knowledge/task-procedure.js"
import { registerTaskLayerPort, resetTaskLayerPortForTests } from "../task/layer.js"
import { tryPiTaskApproval } from "./task-approval.js"
import type { Wiring } from "../bootstrap/wiring.js"

const TASK: TaskRecord = {
  id: "task-1",
  subject: "u1",
  title: "修登录",
  goal: "修登录",
  status: "open",
  conversationId: "c1",
  procedureId: null,
  procedureStepIndex: null,
  createdAt: 0,
  updatedAt: 0,
}

function pausedRef(overrides: Partial<ButlerTaskRef> = {}): ButlerTaskRef {
  return {
    taskId: "task-1",
    projectId: "task",
    conversationId: "c1",
    status: "paused",
    pending: { toolName: "write", reason: "需要确认写入" },
    ...overrides,
  }
}

function wiringFor(task: TaskRecord | null = TASK): Wiring {
  return {
    taskStore: {
      get: async (id: string) => (task !== null && task.id === id ? task : null),
    },
  } as unknown as Wiring
}

describe("wechat-task-approval：M2 审批转发到任务层", () => {
  afterEach(() => {
    resetTaskLayerPortForTests()
  })

  it("确认后按 pi 结果回复，并允许无待办行的 pi-native /new 任务", async () => {
    const calls: { taskId: string; approved: boolean }[] = []
    const ref = pausedRef({ userId: "u1" })
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
      async approve(taskId, approved) {
        calls.push({ taskId, approved })
        return {
          ...ref,
          status: "idle",
          lastReply: "已修复登录跳转",
          approvalOutcome: "approved",
        }
      },
    }))

    const out = await tryPiTaskApproval({
      wiring: wiringFor(),
      conversationId: "c1",
      fromUserId: "u1",
      intent: "approve",
    })

    expect(calls).toEqual([{ taskId: "task-1", approved: true }])
    expect(out?.reply).toBe("已修复登录跳转")

    const nativeOut = await tryPiTaskApproval({
      wiring: wiringFor(null),
      conversationId: "c1",
      fromUserId: "u1",
      intent: "approve",
    })
    expect(nativeOut?.reply).toBe("已修复登录跳转")
    await tryPiTaskApproval({
      wiring: wiringFor(null),
      conversationId: "c1",
      fromUserId: "u2",
      intent: "approve",
    })
    expect(calls).toHaveLength(2)
  })

  it("closed 后向会话事件流写入完成通知（供 WS 推送）", async () => {
    const appended: unknown[] = []
    const ref = pausedRef()
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
      async approve() {
        return {
          ...ref,
          status: "closed",
          lastReply: "已完成",
          approvalOutcome: "approved",
        }
      },
    }))
    const wiring = {
      ...wiringFor(),
      eventBridge: {
        async appendConversationEvent(input: unknown) {
          appended.push(input)
        },
      },
    } as unknown as Wiring

    await tryPiTaskApproval({
      wiring,
      conversationId: "c1",
      fromUserId: "u1",
      intent: "approve",
    })

    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      streamId: "c1",
      eventType: "AssistantMessageProduced",
      event: { _tag: "AssistantMessageProduced" },
    })
  })

  it("拒绝时转发 approved=false", async () => {
    const calls: { taskId: string; approved: boolean }[] = []
    const ref = pausedRef()
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
      async approve(taskId, approved) {
        calls.push({ taskId, approved })
        return { ...ref, status: "failed", approvalOutcome: "denied" }
      },
    }))

    const out = await tryPiTaskApproval({
      wiring: wiringFor(),
      conversationId: "c1",
      fromUserId: "u1",
      intent: "deny",
    })

    expect(calls).toEqual([{ taskId: "task-1", approved: false }])
    expect(out?.reply).toContain("已拒绝")
  })

  it("审批并发准入失败时给出明确提示", async () => {
    const ref = pausedRef()
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
      async approve() {
        throw new ButlerTaskAdmissionError("project-busy", "task", "other-task")
      },
    }))

    const out = await tryPiTaskApproval({
      wiring: wiringFor(),
      conversationId: "c1",
      fromUserId: "u1",
      intent: "approve",
    })

    expect(out?.reply).toContain("已有任务在执行")
    expect(out?.reply).toContain("task")
  })

  it("没有暂停任务时返回 null，交回 legacy 审批", async () => {
    const ref = pausedRef({ status: "closed" })
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
    }))

    expect(
      await tryPiTaskApproval({
        wiring: wiringFor(),
        conversationId: "c1",
        fromUserId: "u1",
        intent: "approve",
      }),
    ).toBeNull()
  })

  it("软暂停任务（无待确认步骤）不提示重复审批，改为引导继续或重试", async () => {
    const ref = pausedRef({ pending: undefined })
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
      async approve() {
        return { ...ref, approvalOutcome: "duplicate" }
      },
    }))

    const out = await tryPiTaskApproval({
      wiring: wiringFor(),
      conversationId: "c1",
      fromUserId: "u1",
      intent: "approve",
    })

    expect(out?.reply).toContain("暂停")
    expect(out?.reply).toContain("继续")
    expect(out?.reply).toContain("重试")
    expect(out?.reply).not.toContain("无需重复审批")
  })

  it("paused 审批后返回下一步预览，不再重复同一提示", async () => {
    const ref = pausedRef({
      pending: { toolName: "edit", reason: "修改文件前需要你确认。", preview: "src/a.ts" },
    })
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
      async approve() {
        return { ...ref, approvalOutcome: "approved" as const }
      },
    }))

    const out = await tryPiTaskApproval({
      wiring: wiringFor(),
      conversationId: "c1",
      fromUserId: "u1",
      intent: "approve",
    })

    expect(out?.reply).toContain("已确认上一步")
    expect(out?.reply).toContain("待执行：修改文件")
    expect(out?.reply).toContain("预览：src/a.ts")
    expect(out?.reply).toContain("回复「确认」继续")
  })

  it("任务归属不匹配时不代为审批", async () => {
    const ref = pausedRef()
    registerTaskLayerPort(async () => ({
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
      async approve() {
        throw new Error("must not approve another subject's task")
      },
    }))

    expect(
      await tryPiTaskApproval({
        wiring: wiringFor(),
        conversationId: "c1",
        fromUserId: "u2",
        intent: "approve",
      }),
    ).toBeNull()
  })
})
