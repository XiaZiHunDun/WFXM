// Phase 9 P1 统一出口契约：所有用户可见消息都经 present() 成型。
// 本文件锁定三类已落地版式（chat / result / failure）的 golden 输出，
// 并锚定「与旧出站路径逐字等价」这一迁移前提，防止 P1 顺手改文案。
import { describe, expect, it } from "vitest"
import {
  FALLBACK_REPLY,
  MAX_REPLY_CHARS,
  MAX_WECHAT_MESSAGE_CHARS,
  TRUNCATION_NOTICE,
  finalizeReply,
} from "../../../packages/runtime/src/butler/presentation.js"
import {
  DEMO_PROFILE,
  WECHAT_PROFILE,
  present,
  type MessageKind,
  type RawOutbound,
} from "../../../packages/runtime/src/butler/presentation-pipeline.js"
import {
  formatSubagentCompletionNotify,
  formatTaskRunCompletionNotify,
} from "../../../apps/api/src/wechat-run-notify.js"

const chatRaw = (body: string, correlationId = "conv-1"): RawOutbound => ({
  kind: "chat",
  body,
  correlationId,
})

describe("present：chat 版式（对话回复）", () => {
  it("golden：清洗后按微信纯文本输出", () => {
    const out = present(chatRaw("## 完成\n\n**要点**：看 `gateway.log`"))
    expect(out.parts.join("")).toBe("完成\n\n要点：看 gateway.log")
    expect(out.kind).toBe("chat")
    expect(out.degraded).toBe("none")
    expect(out.meta.outputChars).toBe("完成\n\n要点：看 gateway.log".length)
  })

  it("与旧出口等价：结果等于 finalizeReply", () => {
    const sample = "- 改了 3 个文件\n- 测试 18 通过 / 0 失败\n\n见 /home/me/repo/login.ts"
    expect(present(chatRaw(sample)).parts.join("")).toBe(finalizeReply(sample))
  })

  it("空正文走固定兜底，仍可发送", () => {
    const out = present(chatRaw(" \n\t "))
    expect(out.parts).toEqual([FALLBACK_REPLY])
    expect(out.degraded).toBe("fallback")
    expect(out.meta.outputChars).toBe(FALLBACK_REPLY.length)
  })

  it("超长正文受硬上限约束并标记 truncated", () => {
    const out = present(chatRaw("哈".repeat(MAX_REPLY_CHARS + 500)))
    const text = out.parts.join("")
    expect(out.degraded).toBe("truncated")
    expect(text).toContain("已截断")
    expect(text.length).toBeLessThanOrEqual(MAX_REPLY_CHARS + TRUNCATION_NOTICE.length + 1)
  })

  it("每段不超过渠道单条上限，且拼接后不丢字符", () => {
    const body = "行内容".repeat(1_000)
    const out = present(chatRaw(body))
    expect(out.parts.length).toBeGreaterThan(1)
    for (const part of out.parts) {
      expect(part.length).toBeLessThanOrEqual(MAX_WECHAT_MESSAGE_CHARS)
      expect(part.trim().length).toBeGreaterThan(0)
    }
    expect(out.parts.join("")).toBe(body)
  })

  it("emoji 分条不在代理对中间切断", () => {
    const body = "a" + "🚀".repeat(2_000)
    const out = present(chatRaw(body))
    for (const part of out.parts) {
      const last = part.charCodeAt(part.length - 1)
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
    }
    expect(out.parts.join("")).toBe(body)
  })

  it("deliveryKey 由 correlationId + kind + revision 组成", () => {
    expect(present({ ...chatRaw("x", "run-9"), revision: 3 }).deliveryKey).toBe("run-9:chat:3")
    expect(present(chatRaw("x", "run-9")).deliveryKey).toBe("run-9:chat:0")
  })
})

describe("present：result / failure 通知版式", () => {
  it("golden：待办完成通知逐字保持现状", () => {
    const text = present({
      kind: "result",
      title: "【待办完成】task-abc 修复登录超时",
      body: "决策：已回复\n回复：已完成",
      correlationId: "task-abcdefghij",
    }).parts.join("")
    expect(text).toBe("【待办完成】task-abc 修复登录超时\n决策：已回复\n回复：已完成")
  })

  it("golden：失败通知保留标题与明细行（内部术语已替换）", () => {
    const text = present({
      kind: "failure",
      title: "【子代理失败】",
      body: "任务：整理测试报告\n回复：测试 18 通过 / 2 失败",
      correlationId: "task-x",
    }).parts.join("")
    expect(text).toBe("【执行代理失败】\n任务：整理测试报告\n回复：测试 18 通过 / 2 失败")
  })

  it("只有标题或只有正文时都不产生空行", () => {
    const onlyTitle = present({
      kind: "failure",
      title: "【任务失败】",
      body: "   ",
      correlationId: "t1",
    })
    const onlyBody = present({
      kind: "result",
      title: "",
      body: "已处理完",
      correlationId: "t2",
    })
    expect(onlyTitle.parts.join("")).toBe("【任务失败】")
    expect(onlyBody.parts.join("")).toBe("已处理完")
  })

  it("未知 kind 不抛错，降级为兜底文案", () => {
    const out = present({
      kind: "not-a-kind" as MessageKind,
      body: "x",
      correlationId: "t3",
    })
    expect(out.parts).toEqual([FALLBACK_REPLY])
    expect(out.degraded).toBe("fallback")
  })
})

describe("present：渠道 profile", () => {
  it("同一输入在 demo 下不分条、在微信下按 1800 分条", () => {
    const body = "内容".repeat(1_500) // 3000 字
    const wechat = present(chatRaw(body), WECHAT_PROFILE)
    const demo = present(chatRaw(body), DEMO_PROFILE)
    expect(wechat.parts.length).toBeGreaterThan(1)
    expect(demo.parts).toEqual([body])
    expect(demo.parts.join("")).toBe(wechat.parts.join(""))
  })
})

describe("present：通知函数已接入统一出口（P1 等价）", () => {
  it("待办通知 golden", () => {
    expect(
      formatTaskRunCompletionNotify({
        taskId: "task-abcdefghij",
        title: "修复登录超时",
        decision: "Respond",
        reply: "已完成",
        ok: true,
      }),
    ).toBe("【待办完成】task-abc 修复登录超时\n决策：已回复\n回复：已完成")
  })

  it("子代理失败通知 golden（exec 不追加角色后缀）", () => {
    expect(
      formatSubagentCompletionNotify({
        role: "exec",
        task: "整理测试报告",
        reply: "连接超时",
        ok: false,
      }),
    ).toBe("【执行代理失败】\n任务：整理测试报告\n回复：连接超时")
  })

  it("回复正文同样经过清洗（不泄漏 markdown）", () => {
    const text = formatSubagentCompletionNotify({
      role: "developer",
      task: "修 bug",
      reply: "**完成**：改了 `login.ts`",
      ok: true,
    })
    expect(text).toContain("【执行代理完成】开发")
    expect(text).toContain("回复：完成：改了 login.ts")
    expect(text).not.toContain("**")
    expect(text).not.toContain("`")
  })
})
