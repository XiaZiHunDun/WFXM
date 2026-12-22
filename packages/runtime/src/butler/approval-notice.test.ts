import { describe, expect, it } from "vitest"
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import {
  approvalDecisionText,
  buildApprovalNotice,
  continueTaskOutcome,
  parseApprovalPayload,
  taskResultBlock,
} from "./approval-notice.js"

const paused: ButlerTaskRef = {
  taskId: "task-1",
  projectId: "p1",
  status: "paused",
  summary: "修复登录超时",
  pending: { toolName: "write", reason: "需要审批", requestedAt: "2026-11-17T10:00:00Z" },
}

describe("buildApprovalNotice", () => {
  it("renders text and card actions for a paused task", () => {
    const notice = buildApprovalNotice(paused)
    expect(notice?.title).toBe("任务 task-1 需要确认")
    expect(notice?.text).toContain("目标：修复登录超时")
    expect(notice?.text).toContain("待执行：修改文件")
    expect(notice?.text).toContain("回复「确认」继续")
    expect(notice?.actions.map((action) => action.payload)).toEqual([
      "approve:task-1",
      "reject:task-1",
    ])
    expect(notice?.actions[0]?.label).toBe("确认")
  })

  it("returns null unless the task is paused with a pending step", () => {
    expect(buildApprovalNotice({ ...paused, status: "idle" })).toBeNull()
    expect(buildApprovalNotice({ ...paused, pending: undefined })).toBeNull()
  })

  it("keeps workspace paths and raw tool ids out of the notice", () => {
    const notice = buildApprovalNotice({
      ...paused,
      summary: "修改 /home/ailearn/projects/WFXM/src/a.ts",
      pending: {
        toolName: "write",
        reason: "write_file 要写入 /home/ailearn/projects/WFXM/src/a.ts，需要确认",
        requestedAt: "2026-11-17T10:00:00Z",
      },
    })

    expect(notice?.text).toContain("待执行：修改文件")
    expect(notice?.text).toContain("项目目录")
    expect(notice?.text).not.toContain("/home/")
    expect(notice?.text).not.toContain("write_file")
  })

  it("keeps only the first summary line and clips very long goals", () => {
    const multi = buildApprovalNotice({
      ...paused,
      summary: "修复登录超时\n\n约束：\n- 只改必要文件",
    })
    expect(multi?.text).toContain("目标：修复登录超时")
    expect(multi?.text).not.toContain("只改必要文件")

    const long = buildApprovalNotice({ ...paused, summary: "长".repeat(200) })
    expect(long?.text).toContain(`目标：${"长".repeat(119)}…`)
    expect(long?.text).not.toContain("长".repeat(120))
  })

  it("distinguishes confirming the last step from confirming a step that pauses again", () => {
    expect(approvalDecisionText(true, "t1", null)).toBe("已确认，继续执行 t1。")
    expect(approvalDecisionText(true, "t1", buildApprovalNotice(paused))).toBe(
      "已确认上一步，下一步仍需确认。",
    )
    expect(approvalDecisionText(false, "t1", null)).toBe("已拒绝 t1 的待执行步骤。")
  })
})

describe("task result markers", () => {
  it("wraps settled results in completion or failure markers", () => {
    expect(
      taskResultBlock({ taskId: "t1", projectId: "p1", status: "idle", lastReply: "改好了" }),
    ).toBe("\n【任务完成】\n改好了")
    expect(
      taskResultBlock({
        taskId: "t1",
        projectId: "p1",
        status: "failed",
        error: "模型只给出了执行计划",
      }),
    ).toBe("\n【任务失败】\n原因：模型只给出了执行计划")
    expect(taskResultBlock({ taskId: "t1", projectId: "p1", status: "paused" })).toBe("")
    expect(taskResultBlock({ taskId: "t1", projectId: "p1", status: "closed" })).toBe("")
  })

  it("reports closed tasks as a clear failure and includes final results", () => {
    const closed = continueTaskOutcome({ taskId: "t1", projectId: "p1", status: "closed" })
    expect(closed.failed).toBe(true)
    expect(closed.output).toContain("已结束，不能继续")
    const done = continueTaskOutcome({
      taskId: "t1",
      projectId: "p1",
      status: "idle",
      lastReply: "继续完成",
    })
    expect(done.failed).toBeUndefined()
    expect(done.output).toContain("已继续任务 t1（idle）")
    expect(done.output).toContain("【任务完成】")
  })

  it("shows the next approval notice when continue pauses and marks running as background", () => {
    const pausedOutcome = continueTaskOutcome({
      ...paused,
      pending: {
        toolName: "edit",
        reason: "修改文件前需要你确认。",
        requestedAt: "2026-11-17T10:00:00Z",
        preview: "src/a.ts（约 2 行）",
      },
    })
    expect(pausedOutcome.output).toContain("正在等待审批")
    expect(pausedOutcome.output).toContain("预览：src/a.ts（约 2 行）")
    expect(pausedOutcome.output).toContain("回复「确认」继续")

    const running = continueTaskOutcome({ taskId: "t1", projectId: "p1", status: "running" })
    expect(running.background).toBe(true)
    expect(running.output).toContain("后台继续执行")
  })
})

describe("parseApprovalPayload", () => {
  it("parses card payloads", () => {
    expect(parseApprovalPayload({ payload: "approve:task-1" })).toEqual({
      taskId: "task-1",
      approved: true,
    })
    expect(parseApprovalPayload({ payload: "reject:task-1" })).toEqual({
      taskId: "task-1",
      approved: false,
    })
  })

  it("falls back to a bare action plus the active task", () => {
    expect(parseApprovalPayload({ action: "approve", activeTaskId: "t1" })).toEqual({
      taskId: "t1",
      approved: true,
    })
    expect(parseApprovalPayload({ action: "reject" })).toBeNull()
    expect(parseApprovalPayload({ payload: "confirm:t1" })).toBeNull()
    expect(parseApprovalPayload({})).toBeNull()
  })
})
