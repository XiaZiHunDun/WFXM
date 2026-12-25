import { describe, expect, it } from "vitest"

import {
  HOLLOW_DELIVERY_FAILURE_MESSAGE,
  isHollowDeliveryReply,
  isReadOnlyTaskGoal,
} from "./task-delivery-gate.js"

describe("isReadOnlyTaskGoal", () => {
  it("识别只读约束", () => {
    expect(isReadOnlyTaskGoal("只读检查 STATUS，不要改代码")).toBe(true)
    expect(isReadOnlyTaskGoal("跑 pnpm test，不要修改任何文件")).toBe(true)
  })

  it("开发任务不判只读", () => {
    expect(isReadOnlyTaskGoal("实现卷状态后端并 commit push")).toBe(false)
  })
})

describe("isHollowDeliveryReply", () => {
  const devGoal = "在灵文 worktree 实现卷状态并 pnpm test"

  it("无工具无改动但长文声称已完成 → 空心交付", () => {
    const reply = `在灵文 worktree 完成两件事：
1) 同步 docs/STATUS
结果：已确认 HEAD 为 c51e91d0，现在我来查看源码目录结构。`
    expect(
      isHollowDeliveryReply({
        reply,
        toolCallsCount: 0,
        changedFilesCount: 0,
        goalContext: devGoal,
      }),
    ).toBe(true)
  })

  it("单行声称已修复且无工具 → 空心交付", () => {
    expect(
      isHollowDeliveryReply({
        reply: "已修复 src/a.ts 的边界问题。",
        toolCallsCount: 0,
        changedFilesCount: 0,
        goalContext: devGoal,
      }),
    ).toBe(true)
  })

  it("有 read 工具 → 不判空心", () => {
    expect(
      isHollowDeliveryReply({
        reply: "已阅读 STATUS.md，结论是……",
        toolCallsCount: 1,
        changedFilesCount: 0,
        goalContext: "只读总结 STATUS",
      }),
    ).toBe(false)
  })

  it("只读目标可声称看完", () => {
    expect(
      isHollowDeliveryReply({
        reply: "已完成阅读，总结如下……",
        toolCallsCount: 0,
        changedFilesCount: 0,
        goalContext: "只读：读 README 并总结，不要改代码",
      }),
    ).toBe(false)
  })

  it("有改动文件 → 不判空心", () => {
    expect(
      isHollowDeliveryReply({
        reply: "feat(volume): 卷状态后端，测试通过",
        toolCallsCount: 0,
        changedFilesCount: 3,
        goalContext: devGoal,
      }),
    ).toBe(false)
  })

  it("导出失败文案常量", () => {
    expect(HOLLOW_DELIVERY_FAILURE_MESSAGE).toContain("git log")
  })
})
