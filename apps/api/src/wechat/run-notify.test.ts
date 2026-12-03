import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import { createDeliveryLedger } from "../butler/presentation-audit.js"
import {
  formatSubagentCompletionNotify,
  isRunNotifyEnabled,
  sendWechatProactiveNotify,
  subagentDeliveryKey,
  taskRunDeliveryKey,
} from "./run-notify.js"

describe("wechat-run-notify", () => {
  it("formats subagent completion message", () => {
    const text = formatSubagentCompletionNotify({
      role: "general",
      task: "summarize README",
      reply: "Done.",
      ok: true,
    })
    // 统一出口 present() 负责最终清洗：内部术语「子代理」在用户可见文案里
    // 替换为「执行代理」，与发送前 finalizeReply 的效果一致。
    expect(text).toContain("【执行代理完成】")
    expect(text).toContain("summarize README")
  })

  it("does not append a redundant role label for the default exec role", () => {
    const text = formatSubagentCompletionNotify({
      role: "exec",
      task: "list directories",
      reply: "执行未完成（达到步数上限，已停止）：已执行 12 步。",
      ok: false,
    })
    expect(text.split("\n")[0]).toBe("【执行代理失败】")
    expect(text).toContain("执行未完成")
  })

  it("isRunNotifyEnabled respects env", () => {
    expect(isRunNotifyEnabled({})).toBe(false)
    expect(isRunNotifyEnabled({ BUTLER_V5_RUN_NOTIFY_ENABLED: "1" })).toBe(true)
  })

  it("sendWechatProactiveNotify writes mock outbox when configured", async () => {
    const path = `/tmp/butler-notify-test-${Date.now()}.jsonl`
    const result = await sendWechatProactiveNotify({
      to: "u-mock",
      text: "hello",
      env: {
        BUTLER_V5_RUN_NOTIFY_ENABLED: "1",
        BUTLER_V5_RUN_NOTIFY_MOCK_OUTBOX: path,
      },
    })
    expect(result.ok).toBe(true)
    const { readFileSync, rmSync } = await import("node:fs")
    const line = readFileSync(path, "utf8").trim()
    expect(line).toContain("u-mock")
    rmSync(path, { force: true })
  })

  it("sendWechatProactiveNotify skips when disabled", async () => {
    const result = await sendWechatProactiveNotify({
      to: "u1",
      text: "hello",
      env: {},
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("disabled")
  })

  it("P4：deliveryKey 区分结果类型与任务运行版本", () => {
    expect(taskRunDeliveryKey({ taskId: "t-1", ok: true, revision: 5 })).toBe("t-1:result:5")
    expect(taskRunDeliveryKey({ taskId: "t-1", ok: false })).toBe("t-1:failure:0")
    expect(subagentDeliveryKey({ role: "exec", task: "x", ok: true, runId: "run-1" })).toBe(
      "run-1:result:0",
    )
    expect(subagentDeliveryKey({ role: "exec", task: "整理报告", ok: false })).toBe(
      "整理报告:failure:0",
    )
  })

  it("P4：并发同一 deliveryKey 只投递一次", async () => {
    const path = `/tmp/butler-notify-dedupe-${Date.now()}.jsonl`
    const auditIds = new Set<string>()
    type AppendInput = Parameters<RuntimeStore["appendAuditEvent"]>[0]
    const store = {
      async appendAuditEvent(input: AppendInput) {
        if (auditIds.has(input.auditId)) {
          throw Object.assign(new Error("duplicate key value violates unique constraint"), {
            code: "23505",
          })
        }
        auditIds.add(input.auditId)
      },
      async listRecentAuditEvents() {
        return []
      },
    }
    const ledger = createDeliveryLedger(store)
    const env = {
      BUTLER_V5_RUN_NOTIFY_ENABLED: "1",
      BUTLER_V5_RUN_NOTIFY_MOCK_OUTBOX: path,
    }
    const results = await Promise.all([
      sendWechatProactiveNotify({
        to: "u-mock",
        text: "hello",
        env,
        deliveryKey: "task-1:result:7",
        ledger,
      }),
      sendWechatProactiveNotify({
        to: "u-mock",
        text: "hello",
        env,
        deliveryKey: "task-1:result:7",
        ledger,
      }),
    ])
    // 一路抢到并发送；另一路判定 in-flight，不重复推送。
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    const { readFileSync, rmSync } = await import("node:fs")
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
    expect(lines).toHaveLength(1)
    rmSync(path, { force: true })
  })
})

// D59 T5 (audit #3 F-07): each silent push-notify failure mode must leave
// a structured stderr line so operators can diagnose from logs alone.
// Without these logs the only signal is a boolean false return — owners
// (and operators) cannot tell WHY their push notification didn't arrive.
describe("wechat-run-notify observability (D59 T5 audit #3 F-07)", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    stderrSpy.mockRestore()
  })

  it("logs structured line when BUTLER_V5_RUN_NOTIFY_ENABLED=0", async () => {
    const result = await sendWechatProactiveNotify({
      to: "u1",
      text: "hello",
      env: {},
    })
    expect(result.ok).toBe(false)
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\[wechat-run-notify\] skipped reason=run_notify_disabled/),
    )
  })

  it("logs structured line when recipient or message is empty", async () => {
    const result = await sendWechatProactiveNotify({
      to: "  ",
      text: "hello",
      env: { BUTLER_V5_RUN_NOTIFY_ENABLED: "1" },
    })
    expect(result.ok).toBe(false)
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\[wechat-run-notify\] skipped reason=empty_recipient_or_message/),
    )
  })

  it("logs structured line when iLink not configured", async () => {
    const result = await sendWechatProactiveNotify({
      to: "u1",
      text: "hello",
      env: { BUTLER_V5_RUN_NOTIFY_ENABLED: "1" },
    })
    expect(result.ok).toBe(false)
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\[wechat-run-notify\] skipped reason=ilink_not_configured/),
    )
  })
})
