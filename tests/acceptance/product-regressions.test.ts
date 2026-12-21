/**
 * 微信消息模拟验收 — 产品层回归锁（撤销边界 + 垃圾消息护栏 + LLM 遥测 +
 * run_command read-only bypass）。
 *
 * 脚本化 LLM(fixture) 驱动真实 `/v1/wechat/inbound`，不调真模型/真微信/真服务。
 *
 * 覆盖以下产品层真实修复的回归锁：
 *   1. 撤销边界：任务层架构下 `/undo` 与「撤销刚才」明确返回「暂不支持自动撤销」，
 *      不谎称已还原；任务层写入后的审批整链与撤销边界实测见
 *      tests/acceptance/task-approval.test.ts。
 *   2. 垃圾消息护栏：发 `"请".repeat(80)`（单字符重复 80 次）必须被
 *      `detectSpam` 短路，回复命中 `消息过长|重复|具体需求`，且不消耗 LLM
 *      fixture（toolCalls=0，不含 fixture marker `SHOULD_NOT_BE_USED`）。
 *   3. LLM 遥测：跑通一次普通对话后，本地 tracer 必须记录到至少一条
 *      `kind=step, name=llm_call` 事件，且所有匹配事件的 status 为 `ok`，
 *      证明 §14 observability 的 llm_call 埋点没有断流。
 *   4. run_command read-only argv（`ls`）：d226f33f owner bypass 命中，
 *      finalDecision 不能是 WaitForApproval。
 *
 * P19-C 退役的入口直执行 write_file 用例（`/undo` 还原、emoji inline intent、
 * `pnpm install` 审批、inline deny）已由当前任务层整链验收承接：
 * tests/acceptance/task-approval.test.ts 与 tests/acceptance/audit-state.test.ts。
 *
 * 每个用例独立 conversationId，避免跨用例状态污染。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { resetSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import { resetUndoStack } from "@butler/api/project/workspace-tools.js"
import {
  makeAcceptanceApp,
  sendWechatMessage,
  textEntry,
  toolCallEntry,
  type AcceptanceApp,
} from "./harness.js"

describe("acceptance/product-regressions (微信产品层回归：撤销边界 + 垃圾护栏)", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp()
  })

  afterAll(async () => {
    await app.close()
  })

  it("垃圾消息护栏（spam guard）：`请`.repeat(80) 短路 LLM，命中重复字符提示", async () => {
    // fixture marker：若护栏失效让 LLM 跑了一次，回复里就会出现这条文案；
    // 用例断言 `not.toContain("SHOULD_NOT_BE_USED")` 即可证明 fixture 未被
    // 消费、护栏短路有效。
    app.setFixtures({
      plan: [textEntry("SHOULD_NOT_BE_USED fixture reply")],
    })

    // "请".repeat(80) = 80 个相同 CJK 字符（maxCount=80 > 30 && 占比=1.0 ≥ 0.3），
    // 命中 detectSpam 的"重复字符"分支：`检测到字符「请」重复 80
    // 次。请发具体需求。`
    const res = await sendWechatMessage(app, {
      content: "请".repeat(80),
      conversationId: "c-product-spam-guard-regression",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toMatch(/消息过长|重复|具体需求/)
    expect(res.toolCalls).toBe(0)
    expect(res.reply).not.toContain("SHOULD_NOT_BE_USED")
  }, 30_000)

  it("LLM 遥测（llm_call tracer）：普通对话产生 step/llm_call 且 status=ok", async () => {
    // 独立 conversationId 隔离前两个用例的 waiting_approval / spam short
    // circuit 状态污染。resetSharedLocalTracer 在用例入口重置 process-wide
    // tracer，注入 BUTLER_V5_TRACE=1 强制开启（默认已开启，显式更稳）。
    const convId = "c-product-llm-telemetry-regression"
    app.setFixtures({
      plan: [textEntry("telemetry reply")],
    })
    const tracer = resetSharedLocalTracer({
      ...process.env,
      BUTLER_V5_TRACE: "1",
      // 强制关闭 OTEL stdout exporter：若父环境开了 stdout，本用例会向
      // stderr 喷 OTLP JSON 行污染 acceptance 输出；显式 pin off 保持
      // 验收日志确定性。
      BUTLER_V5_OTEL_EXPORTER: "off",
    })

    // 普通 inbound → runButlerLoop → executeInbound → plan LLM 调用一次，
    // wechat-inbound-butler.ts 的 Effect.match onSuccess 分支会
    // tracer.record({ kind: "step", name: "llm_call", status: "ok", ... })
    const res = await sendWechatMessage(app, {
      content: "随便打个招呼测遥测",
      conversationId: convId,
    })
    expect(res.status).toBe(201)
    expect(res.reply).toContain("telemetry reply")
    expect(res.conversationId).toBe(convId)

    // 用返回的 conversationId 过滤 tracer：至少一条 step/llm_call 事件，
    // 且所有匹配事件的 status 都是 ok。fixture 不携带 usage，故不验证
    // `token` 字段（D23 §14 observability 留口，legacy fixture 可 null）。
    const events = tracer.list({ conversationId: convId })
    const llmCalls = events.filter((event) => event.kind === "step" && event.name === "llm_call")
    expect(llmCalls.length).toBeGreaterThan(0)
    expect(llmCalls.every((event) => event.status === "ok")).toBe(true)
  }, 30_000)

  it("run_command read-only argv (`ls`): 不触发审批，finish", async () => {
    // read-only → policy Allow → run actually executes (sandboxed ls is OK)
    app.setFixtures({
      plan: [toolCallEntry("run_command", { argv: ["ls"] })],
    })
    const res = await sendWechatMessage(app, {
      content: "列一下当前目录",
      conversationId: "c-run-command-readonly-ls",
    })
    expect(res.status).toBe(201)
    // 不是 WaitForApproval：read-only argv 跳过 approval
    expect(res.finalDecision).not.toBe("WaitForApproval")
  }, 30_000)
})

// ============================================================================
// P2 batch v2 (2026-09-08): 「撤销 空承诺」+「长消息 spam」多信号护栏
// ============================================================================

describe("acceptance/product-regressions P2 batch (撤销空承诺 + 多信号 spam)", () => {
  let p2App: AcceptanceApp

  beforeAll(async () => {
    resetUndoStack()
    p2App = await makeAcceptanceApp()
  })

  afterAll(async () => {
    await p2App.close()
  })

  it("F1-A 「撤销刚才」无 undoable op：graceful reply", async () => {
    p2App.setFixtures({
      plan: [textEntry("SHOULD_NOT_BE_USED fixture reply")],
    })
    const res = await sendWechatMessage(p2App, {
      content: "撤销刚才",
      conversationId: "c-p2-undo-cn-noop",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toMatch(/暂不支持自动撤销|没有可撤销|指定.*路径/)
    expect(res.toolCalls).toBe(0)
    expect(res.reply).not.toContain("SHOULD_NOT_BE_USED")
  }, 30_000)

  // F1-B（任务层写入后 3-turn 真还原）已退役：当前架构不支持自动撤销任务层写入，
  // 撤销边界实测见 tests/acceptance/task-approval.test.ts。
  it("F2 /undo 无 path：graceful fallback 返路径提示", async () => {
    // 显式 /undo 无 path 应返 graceful "请用 /undo <path>"，不走 LLM
    p2App.setFixtures({
      plan: [textEntry("SHOULD_NOT_BE_USED fixture reply")],
    })
    const res = await sendWechatMessage(p2App, {
      content: "/undo",
      conversationId: "c-p2-undo-no-path",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toMatch(/暂不支持自动撤销|指定.*路径/)
    expect(res.toolCalls).toBe(0)
    expect(res.reply).not.toContain("SHOULD_NOT_BE_USED")
  }, 30_000)

  it("F2b /撤销 无 path：graceful fallback 返路径提示", async () => {
    p2App.setFixtures({
      plan: [textEntry("SHOULD_NOT_BE_USED fixture reply")],
    })
    const res = await sendWechatMessage(p2App, {
      content: "/撤销",
      conversationId: "c-p2-chexiao-no-path",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toMatch(/暂不支持自动撤销|指定.*路径/)
    expect(res.toolCalls).toBe(0)
    expect(res.reply).not.toContain("SHOULD_NOT_BE_USED")
  }, 30_000)

  it("F3 Per-line 重复（多字行）：abcdefghij\\n × 25 命中 per-line flag", async () => {
    p2App.setFixtures({
      plan: [textEntry("SHOULD_NOT_BE_USED fixture reply")],
    })
    // 275 chars, 25 lines "abcdefghij" (10 distinct chars + \n per line);
    // each char count = 25 < 30 (existing char repeat threshold) so existing
    // flag does NOT trigger; per-line unique_ratio = 1/25 = 0.04 < 0.3 →
    // triggers F3.
    const res = await sendWechatMessage(p2App, {
      content: "abcdefghij\n".repeat(25),
      conversationId: "c-p2-spam-per-line",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toMatch(/行.*种|重复内容/)
    expect(res.toolCalls).toBe(0)
    expect(res.reply).not.toContain("SHOULD_NOT_BE_USED")
  }, 30_000)

  it("F4 Whitespace-token 重复（英文）：hello world × 40 命中 token flag", async () => {
    p2App.setFixtures({
      plan: [textEntry("SHOULD_NOT_BE_USED fixture reply")],
    })
    // 480 chars, 80 tokens; char 'l' appears 40 times but ratio 40/480=0.083 < 0.3
    // so existing char repeat does NOT trigger; token 'hello' count = 40 > 20,
    // ratio 40/80 = 0.5 > 0.3 → triggers F4.
    const res = await sendWechatMessage(p2App, {
      content: "hello world ".repeat(40),
      conversationId: "c-p2-spam-token",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toMatch(/token|重复.*次/)
    expect(res.toolCalls).toBe(0)
    expect(res.reply).not.toContain("SHOULD_NOT_BE_USED")
  }, 30_000)

  it("F5 Length+structure（1500-2000 字符无标点无换行）：命中 structure flag", async () => {
    p2App.setFixtures({
      plan: [textEntry("SHOULD_NOT_BE_USED fixture reply")],
    })
    // 100 unique CJK chars each repeated 17 times = 1700 chars total.
    // Each char count = 17 < 30 (existing char repeat threshold) so existing
    // flag does NOT trigger; length 1700 ∈ (1500, 2000], no \n, no punctuation
    // → triggers F5.
    const chars: string[] = []
    for (let i = 0; i < 100; i++) {
      chars.push(String.fromCharCode(0x4e00 + i))
    }
    const content = chars.map((c) => c.repeat(17)).join("")
    expect(content.length).toBe(1700)
    const res = await sendWechatMessage(p2App, {
      content,
      conversationId: "c-p2-spam-structure",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toMatch(/结构异常|无标点/)
    expect(res.toolCalls).toBe(0)
    expect(res.reply).not.toContain("SHOULD_NOT_BE_USED")
  }, 30_000)
})
