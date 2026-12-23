import { describe, expect, it } from "vitest"
import {
  ToolCallLedger,
  boundToolOutput,
  createToolGateway,
  validateToolArgs,
} from "./tool-gateway.js"
import {
  BUTLER_FORBIDDEN_TOOLS,
  BUTLER_TOOL_DESCRIPTORS,
  descriptorOf,
  isForbiddenButlerTool,
} from "./tool-descriptor.js"

const CALL = { id: "call-1", name: "list_tasks", args: {} }

describe("tool gateway (P19-D)", () => {
  it("refuses write-workspace tools that must never reach the butler", () => {
    const gateway = createToolGateway()
    const authorized = gateway.authorize(
      { id: "c", name: "write_file", args: { path: "a", content: "b" } },
      new ToolCallLedger(),
    )

    expect(authorized.reason).toContain("不提供写工作区工具")
    expect(isForbiddenButlerTool("write_file")).toBe(true)
    expect(isForbiddenButlerTool("run_command")).toBe(true)
  })

  it("explains that plan/read_only cannot run commands for verification tasks", () => {
    const descriptor = descriptorOf("start_task")
    expect(descriptor.description).toContain("plan/read_only 不含命令能力")
    expect(descriptor.description).toContain("用户只是「不要改代码」但仍要求跑测试/检查命令时")
    const mode = descriptor.parameters.properties?.["mode"]
    expect(JSON.stringify(mode)).toContain("只要求不改代码但要跑测试/检查时用 execute")
  })

  it("rejects a missing required parameter with a readable reason", () => {
    const gateway = createToolGateway()
    const authorized = gateway.authorize(
      { id: "c", name: "read_file", args: {} },
      new ToolCallLedger(),
    )

    expect(authorized.reason).toContain("path")
    expect(validateToolArgs(descriptorOf("read_file"), { path: "src/index.ts" })).toBeNull()
  })

  it("accepts a union type (health_log value as number or string)", () => {
    expect(
      validateToolArgs(descriptorOf("health_log"), { kind: "blood_pressure", value: "120/80" }),
    ).toBeNull()
    expect(
      validateToolArgs(descriptorOf("health_log"), { kind: "water", value: 300, unit: "ml" }),
    ).toBeNull()
    expect(validateToolArgs(descriptorOf("health_log"), { kind: "weight", value: true })).toContain(
      "value 类型不对",
    )
  })

  it("enforces maxCallsPerTurn from the descriptor", () => {
    const gateway = createToolGateway()
    const ledger = new ToolCallLedger()
    // list_tasks 没有单轮上限。
    expect(gateway.authorize(CALL, ledger).reason).toBeNull()
    expect(gateway.authorize(CALL, ledger).reason).toBeNull()

    const capped = { id: "c", name: "start_task", args: { goal: "x" } }
    const twice = new ToolCallLedger()
    expect(gateway.authorize(capped, twice).reason).toBeNull()
    const secondReason = gateway.authorize(capped, twice).reason
    expect(secondReason).toContain("已达上限")
    expect(secondReason).toContain("单轮仅限 1 次")
    expect(secondReason).toContain("不要再调用该工具")
    expect(secondReason).toContain("不要当作系统故障")
  })

  it("exposes no write-workspace tool in the descriptor table (D5)", () => {
    for (const name of BUTLER_FORBIDDEN_TOOLS) {
      expect(BUTLER_TOOL_DESCRIPTORS[name], name).toBeUndefined()
    }
    // 任务路由 / 外发工具允许存在，但必须声明副作用，才能被门禁 hook 识别。
    for (const [name, descriptor] of Object.entries(BUTLER_TOOL_DESCRIPTORS)) {
      expect(descriptor.sideEffect, name).toBeDefined()
    }
  })

  it("bounds tool output by keeping head and tail", () => {
    const bounded = boundToolOutput(`${"a".repeat(100)}${"b".repeat(100)}`, 60)

    expect(bounded.truncated).toBe(true)
    expect(bounded.text.startsWith("a")).toBe(true)
    expect(bounded.text.endsWith("b")).toBe(true)
    expect(bounded.text).toContain("省略")
    expect(bounded.text.length).toBeLessThan(200)
  })

  it("truncates output through run() and reports the flag", async () => {
    const gateway = createToolGateway({ outputBudgetChars: 20 })
    const outcome = await gateway.run(CALL, async () => ({ output: "x".repeat(120) }))

    expect(outcome.truncated).toBe(true)
    expect(outcome.output.length).toBeLessThan(120)
  })

  it("turns a per-call timeout into a readable failure", async () => {
    const gateway = createToolGateway({ timeoutMs: 5 })
    const outcome = await gateway.run(CALL, async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return { output: "late" }
    })

    expect(outcome.timedOut).toBe(true)
    expect(outcome.failed).toBe(true)
    expect(outcome.output).toContain("执行超时")
  })

  it("aborts the signal handed to execute when a call times out", async () => {
    const gateway = createToolGateway({ timeoutMs: 5 })
    let seenSignal: AbortSignal | undefined
    await gateway.run(CALL, (signal) => {
      seenSignal = signal
      return new Promise((resolve) => setTimeout(() => resolve({ output: "late" }), 50))
    })

    expect(seenSignal).toBeDefined()
    expect(seenSignal?.aborted).toBe(true)
  })
})
