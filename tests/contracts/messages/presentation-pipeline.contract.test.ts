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
  SUMMARY_TIMEOUT_MS,
  WECHAT_PROFILE,
  present,
  presentAsync,
  type MessageKind,
  type OutboundSummarizer,
  type RawOutbound,
} from "../../../packages/runtime/src/butler/presentation-pipeline.js"
import {
  formatSubagentCompletionNotify,
  formatTaskRunCompletionNotify,
} from "../../../apps/api/src/wechat/run-notify.js"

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
    const wechat = present(chatRaw(body), { profile: WECHAT_PROFILE })
    const demo = present(chatRaw(body), { profile: DEMO_PROFILE })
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

// ---------------------------------------------------------------------------
// Phase 9 P2：预算 + 确定性压缩 + /详情 引用 + 呈现指标。
// 决策：只压缩通知类（result/failure/...）；chat 与确定性命令输出保持 P1。
// ---------------------------------------------------------------------------

const noisyLines = (count: number): string[] =>
  Array.from({ length: count }, (_unused, index) => `- 第 ${index + 1} 项处理细节说明文字`)

describe("present P2：通知类预算与确定性压缩", () => {
  it("result 超预算时保留首段 + 要点 + 末段 + /详情 入口，且不超预算", () => {
    const out = present({
      kind: "result",
      title: "【待办完成】task-abc 修复登录",
      body: ["已完成登录跳转修复", ...noisyLines(60), "结论：登录恢复，测试 18 通过 / 0 失败"].join(
        "\n",
      ),
      correlationId: "task-abcdefghij",
      detailRef: "task-abc",
    })
    const text = out.parts.join("")
    expect(text.length).toBeLessThanOrEqual(600)
    expect(text).toContain("已完成登录跳转修复")
    expect(text).toContain("回复 /详情 task-abc 查看全文")
    expect(out.degraded).toBe("truncated")
  })

  it("failure 保留末尾错误段，不被前面内容挤掉", () => {
    const out = present({
      kind: "failure",
      title: "【待办失败】task-abc 部署",
      body: ["任务：部署到预发", ...noisyLines(60), "错误：数据库连接超时（已重试 3 次）"].join(
        "\n",
      ),
      correlationId: "task-abcdefghij",
      detailRef: "task-abc",
    })
    const text = out.parts.join("")
    expect(text.length).toBeLessThanOrEqual(500)
    expect(text).toContain("错误：数据库连接超时（已重试 3 次）")
    expect(text).toContain("回复 /详情 task-abc 查看全文")
  })

  it("没有 detailRef 时用固定「已精简」尾巴，不编造 id", () => {
    const out = present({
      kind: "result",
      title: "【子代理完成】",
      body: ["开头摘要", ...noisyLines(60)].join("\n"),
      correlationId: "sub-1",
    })
    const text = out.parts.join("")
    expect(text.length).toBeLessThanOrEqual(600)
    expect(text).toContain("（内容较长，已精简）")
    expect(text).not.toContain("/详情")
  })

  it("confirm 永不压缩：选项完整保留", () => {
    const body = ["请选择部署环境：", "1) 预发", "2) 生产"].join("\n").repeat(40)
    const out = present({ kind: "confirm", body, correlationId: "c-1" })
    expect(out.parts.join("")).toContain("2) 生产")
    expect(out.degraded).toBe("none")
  })

  it("chat 在 P2 保持原行为：不压缩、不附 /详情", () => {
    const body = "很长的对话回复。".repeat(200) // 1600 字
    const out = present(chatRaw(body, "conv-1"))
    expect(out.parts.join("")).toBe(finalizeReply(body))
    expect(out.parts.join("")).not.toContain("/详情")
    expect(out.degraded).toBe("none")
  })
})

describe("present P2：结构化事实优先", () => {
  it("有 facts 时按事实渲染，正文只留一句引言", () => {
    const out = present({
      kind: "result",
      title: "【待办完成】task-abc 修复登录",
      body: "已经排查并修好登录跳转问题，详细过程见下方。\n后续内容不应该出现在通知里",
      correlationId: "task-abcdefghij",
      facts: {
        changedFiles: ["/repo/src/login.ts", "/repo/src/router.ts", "/repo/src/auth.spec.ts"],
        tests: { passed: 18, failed: 0 },
        durationMs: 130_000,
      },
    })
    const text = out.parts.join("")
    expect(text).toContain("已经排查并修好登录跳转问题")
    expect(text).toContain("改了 3 个文件（login.ts、router.ts、auth.spec.ts）")
    expect(text).toContain("测试 18 通过 / 0 失败")
    expect(text).toContain("用时 2 分 10 秒")
    expect(text).not.toContain("后续内容不应该出现在通知里")
  })

  it("failure facts 渲染错误码与建议动作", () => {
    const text = present({
      kind: "failure",
      title: "【待办失败】task-abc 部署",
      body: "部署失败，需要确认数据库连通性。",
      correlationId: "task-abcdefghij",
      facts: { errorCode: "E-DB-001", nextAction: "检查数据库地址后回复 /重试" },
    }).parts.join("")
    expect(text).toContain("错误码：E-DB-001")
    expect(text).toContain("建议：检查数据库地址后回复 /重试")
  })
})

describe("present P2：呈现指标", () => {
  it("每次呈现都发出结构化事件（不含正文）", () => {
    const events: PresentationEventLike[] = []
    present(
      { kind: "result", body: ["开头", ...noisyLines(60)].join("\n"), correlationId: "task-1" },
      { observer: { observe: (event) => events.push(event) } },
    )
    expect(events).toHaveLength(1)
    const event = events[0]
    expect(event?.kind).toBe("result")
    expect(event?.channel).toBe("wechat")
    expect(event?.correlationId).toBe("task-1")
    expect(event?.summarized).toBe(true)
    expect(event?.degraded).toBe("truncated")
    expect(event?.outputChars).toBeGreaterThan(0)
    expect(JSON.stringify(event)).not.toContain("第 1 项处理细节")
  })

  it("指标出口抛错不影响发送", () => {
    const out = present(chatRaw("正常回复"), {
      observer: {
        observe: () => {
          throw new Error("metrics down")
        },
      },
    })
    expect(out.parts.join("")).toBe("正常回复")
  })
})

interface PresentationEventLike {
  readonly kind: string
  readonly channel: string
  readonly correlationId: string
  readonly inputChars: number
  readonly outputChars: number
  readonly summarized: boolean
  readonly degraded: string
  readonly latencyMs: number
}

describe("通知函数 P2：全文交给 present 压缩", () => {
  it("超长待办回复被压缩并附 /详情 短 id", () => {
    const text = formatTaskRunCompletionNotify({
      taskId: "task-abcdefghij",
      title: "修复登录超时",
      decision: "Respond",
      reply: ["修复完成", ...noisyLines(60), "结论：测试 18 通过 / 0 失败"].join("\n"),
      ok: true,
    })
    expect(text.length).toBeLessThanOrEqual(600)
    expect(text).toContain("回复 /详情 task-abc 查看全文")
    expect(text).not.toContain("第 30 项处理细节说明文字")
  })

  it("子代理回复有 runId 时可用 /详情 回查", () => {
    const runId = "24d244a5-e4ef-4e3e-9d70-80a78f99d437"
    const text = formatSubagentCompletionNotify({
      role: "exec",
      task: "整理测试报告",
      reply: ["报告开头", ...noisyLines(60)].join("\n"),
      ok: true,
      runId,
    })
    expect(text).toContain(`回复 /详情 ${runId} 查看全文`)
  })
})

// ---------------------------------------------------------------------------
// Phase 9 P3：progress / reminder / confirm 专用模板。
// ---------------------------------------------------------------------------

describe("present P3：专用模板", () => {
  it("progress 单行展示「在做什么 · 到哪一步」", () => {
    const out = present({
      kind: "progress",
      title: "修复登录跳转",
      body: "正在跑测试\n其余步骤不进单行",
      correlationId: "run-1",
    })
    expect(out.parts.join("")).toBe("【进行中】修复登录跳转 · 正在跑测试")
  })

  it("progress 超预算压到 120 字以内", () => {
    const out = present({
      kind: "progress",
      title: "修复登录跳转",
      body: "步骤".repeat(200),
      correlationId: "run-2",
    })
    expect(out.parts.join("").length).toBeLessThanOrEqual(120)
    expect(out.degraded).toBe("truncated")
  })

  it("reminder 保持历史文案「【提醒】事项」", () => {
    expect(
      present({
        kind: "reminder",
        title: "【提醒】",
        body: "交周报",
        correlationId: "rem-1",
      }).parts.join(""),
    ).toBe("【提醒】交周报")
    // 无标题时（reminder-worker 传入完整文案）逐字保留。
    expect(
      present({
        kind: "reminder",
        body: "【提醒】每天提醒交周报\n（原定 09:00，补发）",
        correlationId: "rem-2",
      }).parts.join(""),
    ).toBe("【提醒】每天提醒交周报\n（原定 09:00，补发）")
  })

  it("reminder 超预算压到 300 字以内并保留开头", () => {
    const out = present({
      kind: "reminder",
      title: "【提醒】",
      body: ["交周报", ...noisyLines(40)].join("\n"),
      correlationId: "rem-3",
    })
    const text = out.parts.join("")
    expect(text.length).toBeLessThanOrEqual(300)
    expect(text).toContain("【提醒】交周报")
    expect(out.degraded).toBe("truncated")
  })

  it("confirm 标题与全部选项完整保留，永不压缩", () => {
    const body = ["请选择部署环境：", "1) 预发", "2) 生产"].join("\n").repeat(40)
    const out = present({ kind: "confirm", title: "需要确认", body, correlationId: "c-2" })
    const text = out.parts.join("")
    expect(text.startsWith("需要确认\n请选择部署环境：")).toBe(true)
    expect(text).toContain("2) 生产")
    expect(out.degraded).toBe("none")
  })
})

// ---------------------------------------------------------------------------
// Phase 9 P3：微信 / demo profile 分离（各自快照）。
// ---------------------------------------------------------------------------

describe("present P3：demo Markdown profile", () => {
  const markdown = "## 标题\n\n**完成**：看 `login.ts`"

  it("微信去 Markdown，demo 保留", () => {
    const wechat = present(
      { kind: "chat", body: markdown, correlationId: "conv-1" },
      { profile: WECHAT_PROFILE },
    )
    const demo = present(
      { kind: "chat", body: markdown, correlationId: "conv-1" },
      { profile: DEMO_PROFILE },
    )
    expect(wechat.parts.join("")).toBe("标题\n\n完成：看 login.ts")
    expect(demo.parts.join("")).toBe(markdown)
  })

  it("demo 不做通知预算压缩，微信按预算压缩", () => {
    const body = ["已完成登录跳转修复", ...noisyLines(60)].join("\n")
    const wechat = present(
      { kind: "result", body, correlationId: "task-1" },
      { profile: WECHAT_PROFILE },
    )
    const demo = present(
      { kind: "result", body, correlationId: "task-1" },
      { profile: DEMO_PROFILE },
    )
    expect(wechat.parts.join("").length).toBeLessThanOrEqual(600)
    expect(demo.parts.join("")).toBe(body)
  })

  it("demo 仍做路径与内部术语脱敏", () => {
    const demo = present(
      {
        kind: "chat",
        body: "见 /home/me/repo/login.ts，子代理已完成",
        correlationId: "conv-2",
      },
      { profile: DEMO_PROFILE },
    )
    const text = demo.parts.join("")
    expect(text).toContain("项目目录/login.ts")
    expect(text).not.toContain("子代理")
  })
})

// ---------------------------------------------------------------------------
// Phase 9 P3：可选 LLM 摘要（超时/异常回退确定性压缩）。
// ---------------------------------------------------------------------------

const overBudgetRaw = (): RawOutbound => ({
  kind: "result",
  title: "【待办完成】task-abc 修复登录",
  body: ["已完成登录跳转修复", ...noisyLines(60)].join("\n"),
  correlationId: "task-abcdefghij",
  detailRef: "task-abc",
})

const llmSummarizer = (impl: OutboundSummarizer["summarize"]): OutboundSummarizer => ({
  id: "llm",
  summarize: impl,
})

describe("presentAsync P3：LLM 摘要端口", () => {
  it("摘要成功时使用摘要，并附 /详情 入口", async () => {
    const calls: { kind: string; maxChars: number }[] = []
    const out = await presentAsync(overBudgetRaw(), {
      summarizer: llmSummarizer(async (input) => {
        calls.push({ kind: input.kind, maxChars: input.maxChars })
        return "已完成登录修复，测试 18 通过 / 0 失败"
      }),
    })
    const text = out.parts.join("")
    expect(calls).toEqual([{ kind: "result", maxChars: 600 }])
    expect(text).toContain("已完成登录修复，测试 18 通过 / 0 失败")
    expect(text).toContain("回复 /详情 task-abc 查看全文")
    expect(out.degraded).toBe("truncated")
  })

  it("摘要返回 null 时回退确定性压缩", async () => {
    const out = await presentAsync(overBudgetRaw(), {
      summarizer: llmSummarizer(async () => null),
    })
    const text = out.parts.join("")
    expect(text).not.toContain("已完成登录修复，测试 18 通过")
    expect(text).toContain("已完成登录跳转修复")
    expect(text).toContain("回复 /详情 task-abc 查看全文")
  })

  it("摘要抛错时回退确定性压缩，不阻断发送", async () => {
    const out = await presentAsync(overBudgetRaw(), {
      summarizer: llmSummarizer(async () => {
        throw new Error("summary exploded")
      }),
    })
    expect(out.parts.join("")).toContain("回复 /详情 task-abc 查看全文")
    expect(out.parts.length).toBeGreaterThan(0)
  })

  it("摘要超时时回退，不等待挂起的模型调用", async () => {
    const startedAt = Date.now()
    const out = await presentAsync(overBudgetRaw(), {
      summarizer: llmSummarizer(() => new Promise<string | null>(() => undefined)),
      summaryTimeoutMs: 20,
    })
    expect(Date.now() - startedAt).toBeLessThan(SUMMARY_TIMEOUT_MS)
    expect(out.parts.join("")).toContain("已完成登录跳转修复")
    expect(out.parts.join("")).toContain("回复 /详情 task-abc 查看全文")
  })

  it("只有 result / reminder 会调用摘要器", async () => {
    const kinds: string[] = []
    const summarizer = llmSummarizer(async (input) => {
      kinds.push(input.kind)
      return "摘要"
    })
    await presentAsync(
      {
        kind: "failure",
        title: "【失败】",
        body: ["开头", ...noisyLines(60)].join("\n"),
        correlationId: "f-1",
      },
      { summarizer },
    )
    await presentAsync(
      {
        kind: "reminder",
        title: "【提醒】",
        body: ["事项", ...noisyLines(60)].join("\n"),
        correlationId: "r-1",
      },
      { summarizer },
    )
    await presentAsync(
      { kind: "chat", body: "长".repeat(2_000), correlationId: "c-1" },
      { summarizer },
    )
    await presentAsync(
      { kind: "confirm", body: ["选项", ...noisyLines(60)].join("\n"), correlationId: "q-1" },
      { summarizer },
    )
    expect(kinds).toEqual(["reminder"])
  })

  it("未超预算时不调用摘要器", async () => {
    let called = false
    const out = await presentAsync(
      { kind: "result", body: "已完成", correlationId: "task-1" },
      {
        summarizer: llmSummarizer(async () => {
          called = true
          return "摘要"
        }),
      },
    )
    expect(called).toBe(false)
    expect(out.parts.join("")).toBe("已完成")
  })

  it("未配置摘要器时与 present 等价", async () => {
    expect((await presentAsync(overBudgetRaw())).parts).toEqual(present(overBudgetRaw()).parts)
  })
})

// ---------------------------------------------------------------------------
// Phase 9 P4：token / 密钥形态兜底脱敏。
// ---------------------------------------------------------------------------

describe("present P4：密钥形态脱敏", () => {
  it("隐藏 sk- / Bearer / key=value 形态的值，保留键名", () => {
    const body = [
      "key=sk-abcdefghijklmnopqrstuvwx0123",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      "api_key=0123456789abcdefXYZ",
      "普通 token 词不受影响",
    ].join("\n")
    const text = present({ kind: "chat", body, correlationId: "conv-secret" }).parts.join("")
    expect(text).not.toContain("sk-abcdefghijklmnopqrstuvwx0123")
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz")
    expect(text).not.toContain("0123456789abcdefXYZ")
    expect(text).toContain("api_key=[已隐藏]")
    expect(text).toContain("普通 token 词不受影响")
  })

  it("demo profile 同样脱敏密钥", () => {
    const text = present(
      { kind: "chat", body: "secret=abcdefghijklmnopqrst", correlationId: "conv-2" },
      { profile: DEMO_PROFILE },
    ).parts.join("")
    expect(text).not.toContain("abcdefghijklmnopqrst")
    expect(text).toContain("secret=[已隐藏]")
  })
})
