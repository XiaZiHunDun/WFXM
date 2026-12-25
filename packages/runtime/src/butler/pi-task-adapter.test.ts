import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { StreamFn } from "@butler/pi-agent"
import type { PiTaskSessionRecord, PiTaskSessionStore } from "@butler/ports/core/pi-task-session.js"
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai"
import {
  createDefaultApprovalPolicy,
  GlobalAgentLock,
  MemoryPiTaskSessionStore,
  PiTaskRunner,
  type PiApprovalPolicy,
} from "../execution/pi-task-runner.js"
import { createPiTaskPortAdapter, type PiTaskPortAdapterOptions } from "./pi-task-adapter.js"

const MODEL: Model<"openai-completions"> = {
  id: "fake",
  name: "fake",
  api: "openai-completions",
  provider: "fake",
  baseUrl: "http://127.0.0.1",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4_096,
  reasoning: false,
}

const USAGE: AssistantMessage["usage"] = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

interface Step {
  readonly text?: string
  readonly tools?: readonly { id: string; name: string; args: Record<string, unknown> }[]
}

function assistant(step: Step): AssistantMessage {
  const content: AssistantMessage["content"] = []
  if (step.text) content.push({ type: "text", text: step.text })
  for (const tool of step.tools ?? []) {
    content.push({ type: "toolCall", id: tool.id, name: tool.name, arguments: tool.args })
  }
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "fake",
    model: "fake",
    usage: USAGE,
    stopReason: step.tools?.length ? "toolUse" : "stop",
    timestamp: Date.now(),
  }
}

function scriptedStream(steps: readonly Step[]): StreamFn {
  let index = 0
  return () => {
    const step = steps[Math.min(index, steps.length - 1)] ?? { text: "done" }
    index += 1
    const message = assistant(step)
    const stream = createAssistantMessageEventStream()
    stream.push({ type: "start", partial: message })
    if (step.text) {
      stream.push({ type: "text_start", contentIndex: 0, partial: message })
      stream.push({ type: "text_delta", contentIndex: 0, delta: step.text, partial: message })
      stream.push({ type: "text_end", contentIndex: 0, content: step.text, partial: message })
    }
    stream.push({ type: "done", reason: step.tools?.length ? "toolUse" : "stop", message })
    return stream
  }
}

const autoApprove: PiApprovalPolicy = { check: () => ({ required: false }) }

let root: string
let sequence = 0

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "butler-task-adapter-"))
  sequence = 0
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function setup(
  streamFn: StreamFn,
  options: {
    readonly approvalPolicy?: PiApprovalPolicy
    readonly detached?: boolean
    readonly store?: PiTaskSessionStore
    readonly onSettled?: (ref: ButlerTaskRef) => void | Promise<void>
    readonly maxConcurrentTasks?: number
  } = {},
) {
  const runner = new PiTaskRunner({
    model: MODEL,
    apiKey: "fake",
    streamFn,
    store: options.store ?? new MemoryPiTaskSessionStore(),
    lock: new GlobalAgentLock("adapter-test", options.maxConcurrentTasks ?? 1),
    approvalPolicy: options.approvalPolicy ?? autoApprove,
  })
  const adapterOptions: PiTaskPortAdapterOptions = {
    resolveCwd: () => root,
    newTaskId: () => `t-${++sequence}`,
    ...(options.detached === undefined ? {} : { detached: options.detached }),
    ...(options.onSettled === undefined ? {} : { onSettled: options.onSettled }),
    ...(options.maxConcurrentTasks === undefined
      ? {}
      : { maxConcurrentTasks: options.maxConcurrentTasks }),
  }
  const adapter = createPiTaskPortAdapter(runner, adapterOptions)
  return { runner, adapter }
}

describe("createPiTaskPortAdapter", () => {
  it("opens a pi task, runs a turn and reports the final status", async () => {
    const { adapter, runner } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "a.txt", content: "hi" } }] },
        { text: "已写入" },
      ]),
    )
    const ref = await adapter.start({
      projectId: "p1",
      goal: "写 a.txt",
      conversationId: "c1",
    })

    expect(ref).toMatchObject({ projectId: "p1", status: "idle", summary: "写 a.txt" })
    expect(ref.conversationId).toBe("c1")
    expect(ref.lastReply).toContain("已写入")
    expect((await runner.load(ref.taskId))?.snapshot.lastTurn).toBe("completed")
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hi")

    const status = await adapter.status(ref.taskId)
    expect(status).toMatchObject({ taskId: ref.taskId, status: "idle" })
    expect(status?.lastReply).toContain("已写入")
    expect(status?.conversationId).toBe("c1")

    const list = await adapter.list("p1")
    expect(list.map((task) => task.taskId)).toContain(ref.taskId)
    expect(await adapter.list("p2")).toHaveLength(0)
    expect(await adapter.status("missing")).toBeNull()
  })

  it("forwards lastTrace and tests to the task ref (P21 G1/G2)", async () => {
    writeFileSync(
      join(root, "y.test.mjs"),
      "import { test } from 'node:test'\ntest('ok', () => {})\n",
    )
    const { adapter, runner } = setup(
      scriptedStream([
        {
          tools: [
            { id: "c1", name: "write", args: { path: "y.txt", content: "x" } },
            { id: "c2", name: "bash", args: { command: "node --test y.test.mjs" } },
          ],
        },
        { text: "已完成" },
      ]),
    )
    const ref = await adapter.start({ projectId: "p1", goal: "改 y.txt 并跑测试" })
    expect(ref.lastTrace?.length).toBeGreaterThan(0)
    expect(ref.tests).toEqual({ command: "node --test y.test.mjs", passed: true })
    const record = await runner.load(ref.taskId)
    expect(record?.snapshot.lastTrace).toEqual(ref.lastTrace)
  })

  it("plan 模式只给只读能力并注入计划约束", async () => {
    const { adapter, runner } = setup(scriptedStream([{ text: "方案如下：先读代码再改。" }]))
    const ref = await adapter.start({ projectId: "p1", goal: "先给方案", mode: "plan" })

    const record = await runner.load(ref.taskId)
    expect(record?.snapshot.capabilities).toEqual(["general", "read_file"])
    expect(record?.snapshot.constraints?.join("\n")).toContain("计划模式")
    expect(ref.lastReply).toContain("方案如下")
  })

  it("read_only 模式同样收窄且不写文件", async () => {
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "b.txt", content: "hi" } }] },
        { text: "只读分析完成" },
      ]),
    )
    const ref = await adapter.start({ projectId: "p1", goal: "只读分析脚本", mode: "read_only" })
    expect(ref.lastReply).toContain("只读分析完成")
    expect(() => readFileSync(join(root, "b.txt"), "utf8")).toThrow()
  })

  it("deduplicates one inbound message by idempotency key", async () => {
    let calls = 0
    const base = scriptedStream([{ text: "完成" }])
    const { adapter } = setup(() => {
      calls += 1
      return base()
    })

    const first = await adapter.start({
      projectId: "p1",
      goal: "检查构建",
      conversationId: "c1",
      idempotencyKey: "message-1",
    })
    const duplicate = await adapter.start({
      projectId: "p1",
      goal: "检查构建",
      conversationId: "c1",
      idempotencyKey: "message-1",
    })
    expect(duplicate.taskId).toBe(first.taskId)
    expect(calls).toBe(1)
    expect(first.outcome).toBe("ready")

    const second = await adapter.start({
      projectId: "p1",
      goal: "检查构建",
      conversationId: "c1",
      idempotencyKey: "message-2",
    })
    expect(second.taskId).not.toBe(first.taskId)
    expect(calls).toBe(2)
  })

  it("continues an existing task and keeps its constraints", async () => {
    const { adapter, runner } = setup(
      scriptedStream([{ text: "第一次完成" }, { text: "第二次完成" }]),
    )
    const firstPointer = { procedureId: "proc-1", stepIndex: 0, taskUpdatedAt: 1 }
    const nextPointer = { procedureId: "proc-1", stepIndex: 1, taskUpdatedAt: 2 }
    const first = await adapter.start({
      projectId: "p1",
      goal: "改登录",
      conversationId: "c1",
      constraints: ["不改接口"],
      procedureAdvance: firstPointer,
    })
    const record = await runner.load(first.taskId)
    expect(record?.snapshot.constraints).toEqual(["不改接口"])
    expect(record?.snapshot.procedureAdvance).toEqual(firstPointer)

    const next = await adapter.start({
      taskId: first.taskId,
      projectId: "p1",
      goal: "再加一行日志",
      procedureAdvance: nextPointer,
    })
    expect(next.taskId).toBe(first.taskId)
    expect(next.lastReply).toContain("第二次完成")
    expect(next.procedureAdvance).toEqual(nextPointer)
    expect((await runner.load(first.taskId))?.snapshot.procedureAdvance).toEqual(nextPointer)
  })

  it("does not continue a paused task without approval", async () => {
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "a.txt", content: "hi" } }] },
        { text: "已写入" },
      ]),
      {
        approvalPolicy: {
          check: () => ({ required: true, reason: "write needs approval" }),
        },
      },
    )
    const paused = await adapter.start({
      projectId: "p1",
      goal: "写 a.txt",
      conversationId: "c1",
    })
    expect(paused.status).toBe("paused")
    const next = await adapter.continue?.(paused.taskId, "再改一下")
    expect(next?.status).toBe("paused")
  })

  it("reports the failure reason on the task ref", async () => {
    const { adapter } = setup(() => {
      throw new Error("model down")
    })

    const ref = await adapter.start({ projectId: "p1", goal: "会失败的任务" })
    expect(ref.status).toBe("failed")
    expect(ref.error).toContain("model down")
  })

  it("redacts the workspace path from task results", async () => {
    const { adapter } = setup(scriptedStream([{ text: `写入位置：${root}/a.txt` }]))

    const ref = await adapter.start({ projectId: "p1", goal: "写文件" })
    expect(ref.lastReply).toContain("项目目录")
    expect(ref.lastReply).not.toContain(root)
  })

  it("redacts the workspace path from failure reasons", async () => {
    const { adapter } = setup(() => {
      throw new Error(`boom at ${root}/x`)
    })

    const ref = await adapter.start({ projectId: "p1", goal: "会失败的任务" })
    expect(ref.error).toContain("项目目录")
    expect(ref.error).not.toContain(root)
  })

  it("injects a repository map into the task system prompt", async () => {
    writeFileSync(join(root, "demo.ts"), "export function greet() {}\n")
    const { runner, adapter } = setup(scriptedStream([{ text: "ok" }]))

    const ref = await adapter.start({ projectId: "p1", goal: "看看项目结构" })

    const record = await runner.load(ref.taskId)
    expect(record?.snapshot.systemPrompt).toContain("仓库地图")
    expect(record?.snapshot.systemPrompt).toContain("demo.ts")
    expect(record?.snapshot.systemPrompt).toContain("greet")
    expect(record?.snapshot.systemPrompt).toContain("不要把「项目目录」")
    expect(record?.snapshot.systemPrompt).toContain("临时文件")
    expect(record?.snapshot.systemPrompt).toContain("必须使用 write/edit 文件工具")
    expect(record?.snapshot.systemPrompt).toContain("不要放弃需求")
    expect(record?.snapshot.systemPrompt).toContain("实际完成并验证过的改动")
  })

  it("forwards approval and resumes the paused task", async () => {
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "b.txt", content: "approved" } }] },
        { text: "已写入" },
      ]),
      { approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }) },
    )

    const procedureAdvance = { procedureId: "proc-1", stepIndex: 0, taskUpdatedAt: 1 }
    const paused = await adapter.start({
      projectId: "p1",
      goal: "写 b.txt",
      procedureAdvance,
    })
    expect(paused.status).toBe("paused")
    expect(paused.procedureAdvance).toEqual(procedureAdvance)
    expect(paused.pending).toMatchObject({ toolName: "write" })
    expect(paused.pending?.reason).toBeTruthy()

    const concurrent = await Promise.all(
      Array.from({ length: 8 }, () => adapter.approve(paused.taskId, true)),
    )
    expect(concurrent.filter((ref) => ref?.approvalOutcome === "approved")).toHaveLength(1)
    expect(concurrent.filter((ref) => ref?.approvalOutcome === "duplicate")).toHaveLength(7)
    const resumed = concurrent.find((ref) => ref?.approvalOutcome === "approved")
    expect(resumed).toMatchObject({ taskId: paused.taskId, status: "idle", procedureAdvance })
    expect(resumed?.lastReply).toContain("已写入")
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("approved")

    expect(await adapter.approve(paused.taskId, true)).toMatchObject({
      approvalOutcome: "duplicate",
    })
    expect(await adapter.approve("missing", true)).toBeNull()
  })

  it("reports an expired approval instead of claiming it ran", async () => {
    const store = new MemoryPiTaskSessionStore()
    const first = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "e.txt", content: "x" } }] },
      ]),
      { store, approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }) },
    )
    const paused = await first.adapter.start({ projectId: "p1", goal: "写 e.txt" })
    expect(paused.status).toBe("paused")

    const record = await store.load(paused.taskId)
    if (!record?.pendingStep) throw new Error("expected a pending step")
    await store.save({
      ...record,
      pendingStep: {
        ...record.pendingStep,
        requestedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      },
    })

    const second = setup(scriptedStream([{ text: "不应执行" }]), {
      store,
      approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }),
    })
    const resumed = await second.adapter.approve(paused.taskId, true)

    expect(resumed?.approvalOutcome).toBe("expired")
    expect(resumed?.status).toBe("idle")
    expect(resumed?.pending).toBeUndefined()
    expect(resumed?.lastReply).toContain("过期")
    expect(() => readFileSync(join(root, "e.txt"), "utf8")).toThrow()
    expect((await store.load(paused.taskId))?.pendingStep).toBeNull()
  })

  it("keeps a rejected task unexecuted", async () => {
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "c.txt", content: "x" } }] },
        { text: "已取消" },
      ]),
      { approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }) },
    )

    const paused = await adapter.start({ projectId: "p1", goal: "写 c.txt" })
    const rejected = await adapter.approve(paused.taskId, false)
    expect(rejected?.status).toBe("closed")
    expect(rejected?.lastReply).toContain("已拒绝")
    expect(() => readFileSync(join(root, "c.txt"), "utf8")).toThrow()
  })

  it("supports detached runs and exposes a settle hook", async () => {
    const { adapter } = setup(scriptedStream([{ text: "完成" }]), { detached: true })
    const ref = await adapter.start({ projectId: "p1", goal: "打个招呼" })
    expect(ref.status).toBe("running")

    await adapter.idle()
    const status = await adapter.status(ref.taskId)
    expect(status).toMatchObject({ taskId: ref.taskId, status: "idle" })
  })

  it("calls the settle hook once when a detached turn pauses", async () => {
    const settled: ButlerTaskRef[] = []
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "d.txt", content: "x" } }] },
        { text: "等确认" },
      ]),
      {
        detached: true,
        approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }),
        onSettled: (ref) => {
          settled.push(ref)
        },
      },
    )

    await adapter.start({ projectId: "p1", goal: "写 d.txt" })
    await adapter.idle()

    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ status: "paused", pending: { toolName: "write" } })
  })

  it("detached continue notifies when the new turn pauses for approval", async () => {
    const settled: ButlerTaskRef[] = []
    const { adapter } = setup(
      scriptedStream([
        { text: "初版完成" },
        { tools: [{ id: "c1", name: "write", args: { path: "next.txt", content: "x" } }] },
      ]),
      {
        detached: true,
        approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }),
        onSettled: (ref) => {
          settled.push(ref)
        },
      },
    )

    const first = await adapter.start({ projectId: "p1", goal: "先做一版" })
    await adapter.idle()
    expect((await adapter.status(first.taskId))?.status).toBe("idle")

    settled.length = 0
    const continued = await adapter.continue?.(first.taskId, "再写一份")
    expect(continued?.status).toBe("running")
    await adapter.idle()

    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({
      taskId: first.taskId,
      status: "paused",
      pending: { toolName: "write" },
    })
    expect(settled[0]?.pending?.preview).toContain("next.txt")
  })

  it("detached retry settles asynchronously and notifies", async () => {
    const settled: ButlerTaskRef[] = []
    let calls = 0
    const retryStream = scriptedStream([{ text: "重试成功" }])
    const stream: StreamFn = (model, context) => {
      calls += 1
      if (calls === 1) throw new Error("model down")
      return retryStream(model, context)
    }
    const { adapter } = setup(stream, {
      detached: true,
      onSettled: (ref) => {
        settled.push(ref)
      },
    })

    const failed = await adapter.start({ projectId: "p1", goal: "写 a.txt" })
    await adapter.idle()
    expect((await adapter.status(failed.taskId))?.status).toBe("failed")

    settled.length = 0
    const retried = await adapter.retry?.(failed.taskId)
    expect(retried?.status).toBe("running")
    await adapter.idle()

    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ taskId: failed.taskId, status: "idle" })
    expect(settled[0]?.lastReply).toContain("重试成功")
  })

  it("lists tasks from the durable store after a restart", async () => {
    const store = new MemoryPiTaskSessionStore()
    writeFileSync(join(root, "a.txt"), "x")
    const first = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "read", args: { path: "a.txt" } }] },
        { text: "完成" },
      ]),
      { store },
    )
    const ref = await first.adapter.start({
      projectId: "p1",
      goal: "读 a.txt",
      conversationId: "c1",
    })

    const second = setup(scriptedStream([{ text: "另一个进程" }]), { store })
    const list = await second.adapter.list("p1")
    expect(list.map((task) => task.taskId)).toContain(ref.taskId)
    expect(list.find((task) => task.taskId === ref.taskId)?.conversationId).toBe("c1")
  })

  it("retries a failed task with its original goal", async () => {
    const retryStream = scriptedStream([{ text: "重试成功" }])
    let calls = 0
    const stream: StreamFn = (model, context) => {
      calls += 1
      if (calls === 1) throw new Error("model down")
      return retryStream(model, context)
    }
    const { adapter } = setup(stream)

    const failed = await adapter.start({ projectId: "p1", goal: "写 a.txt" })
    expect(failed.status).toBe("failed")

    const retried = await adapter.retry(failed.taskId)
    expect(retried).toMatchObject({ taskId: failed.taskId, status: "idle" })
    expect(retried?.lastReply).toContain("重试成功")
  })

  it("does not retry a paused task awaiting approval", async () => {
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "r.txt", content: "x" } }] },
      ]),
      { approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }) },
    )

    const paused = await adapter.start({ projectId: "p1", goal: "写 r.txt" })
    expect(paused.status).toBe("paused")

    const retried = await adapter.retry(paused.taskId)
    expect(retried?.status).toBe("paused")
    expect(retried?.pending).toMatchObject({ toolName: "write" })
    expect(() => readFileSync(join(root, "r.txt"), "utf8")).toThrow()
  })

  it("returns null when retrying an unknown task", async () => {
    const { adapter } = setup(scriptedStream([{ text: "ok" }]))
    expect(await adapter.retry("missing")).toBeNull()
  })

  it("取消任务回 idle 且 outcome=dropped，保留转录可继续（P21 G4）", async () => {
    const { adapter, runner } = setup(
      scriptedStream([{ text: "第一阶段结束。" }, { text: "继续后收尾" }]),
    )
    const ref = await adapter.start({ projectId: "p1", goal: "主任务", conversationId: "c1" })
    expect(ref.status).toBe("idle")

    const cancelled = await adapter.cancel?.(ref.taskId)
    expect(cancelled).toMatchObject({ taskId: ref.taskId, status: "idle", outcome: "dropped" })
    expect(cancelled?.lastReply).toContain("已取消")

    const record = await runner.load(ref.taskId)
    expect(record?.status).toBe("idle")
    expect(record?.snapshot.lastTurn).toBe("cancelled")

    // 取消后仍可 /continue，新回合不被误判为取消（cancelRequested 已复位）。
    const continued = await adapter.continue?.(ref.taskId, "继续")
    expect(continued?.status).toBe("idle")
    expect(continued?.outcome).toBe("ready")
    expect(continued?.lastReply).toContain("继续后收尾")
    expect((await runner.load(ref.taskId))?.snapshot.lastTurn).toBe("completed")
  })
})

describe("pi-task-adapter M3: 任务层内建子代理", () => {
  it("委派创建带父任务/能力/会话的子任务，并在结束时通知", async () => {
    const settled: ButlerTaskRef[] = []
    const { runner, adapter } = setup(
      scriptedStream([
        {
          tools: [
            {
              id: "d1",
              name: "delegate_to_subagent",
              args: { task: "读 a.txt", role: "developer" },
            },
          ],
        },
        { text: "已委派" },
        { text: "子任务完成" },
      ]),
      {
        onSettled: (ref) => {
          settled.push(ref)
        },
      },
    )

    const parent = await adapter.start({
      projectId: "p1",
      goal: "主任务",
      conversationId: "c1",
    })
    expect(parent.lastReply).toContain("已委派")

    await adapter.idle()

    const tasks = await adapter.list("p1")
    const child = tasks.find((task) => task.taskId !== parent.taskId)
    expect(child).toBeDefined()
    const record = await runner.load(child?.taskId ?? "")
    expect(record?.snapshot.parentTaskId).toBe(parent.taskId)
    expect(record?.snapshot.capabilities).toEqual([
      "read_file",
      "edit_file",
      "write_file",
      "run_command",
    ])
    expect(record?.snapshot.conversationId).toBe("c1")
    expect(settled.map((ref) => ref.taskId)).toContain(child?.taskId)
  })

  it("拒绝非法能力且不创建子任务", async () => {
    const { adapter } = setup(
      scriptedStream([
        {
          tools: [
            {
              id: "d1",
              name: "delegate_to_subagent",
              args: { task: "越权", capabilities: ["root_shell"] },
            },
          ],
        },
        { text: "未能委派" },
      ]),
    )

    const parent = await adapter.start({ projectId: "p1", goal: "主任务", conversationId: "c1" })
    await adapter.idle()

    const tasks = await adapter.list("p1")
    expect(tasks.map((task) => task.taskId)).toEqual([parent.taskId])
    expect(parent.lastReply).toContain("未能委派")
  })

  it("父任务最多委派 3 个子任务，第 4 个被拒（P21 G3）", async () => {
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "d1", name: "delegate_to_subagent", args: { task: "子任务 1" } }] },
        { tools: [{ id: "d2", name: "delegate_to_subagent", args: { task: "子任务 2" } }] },
        { tools: [{ id: "d3", name: "delegate_to_subagent", args: { task: "子任务 3" } }] },
        { tools: [{ id: "d4", name: "delegate_to_subagent", args: { task: "子任务 4" } }] },
        { text: "委派结束" },
      ]),
    )

    const parent = await adapter.start({ projectId: "p1", goal: "主任务" })
    await adapter.idle()

    const tasks = await adapter.list("p1")
    const children = tasks.filter((task) => task.taskId !== parent.taskId)
    expect(children).toHaveLength(3)
    expect(parent.lastTrace).toContain("tool:delegate_to_subagent:error")
  })
})

describe("pi-task-adapter M2: 稳定 taskId 复用", () => {
  function record(overrides: Partial<PiTaskSessionRecord> = {}): PiTaskSessionRecord {
    return {
      taskId: "task-1",
      projectId: "task",
      cwd: "/tmp",
      status: "idle",
      snapshot: { version: 1, systemPrompt: "x", messages: [] },
      pendingStep: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      ...overrides,
    }
  }

  function fakeRunner(records: Map<string, PiTaskSessionRecord>) {
    const calls = { open: 0, start: 0 }
    const runner = {
      async load(taskId: string) {
        return records.get(taskId) ?? null
      },
      async open(input: { taskId: string; projectId: string; cwd: string }) {
        calls.open += 1
        const next = record({
          taskId: input.taskId,
          projectId: input.projectId,
          cwd: input.cwd,
        })
        records.set(input.taskId, next)
        return next
      },
      async start() {
        calls.start += 1
        return {}
      },
      async listStored() {
        return [...records.values()]
      },
    }
    return { runner: runner as unknown as PiTaskRunner, calls }
  }

  function adapterFor(runner: PiTaskRunner) {
    return createPiTaskPortAdapter(runner, { resolveCwd: () => "/tmp", repoMap: false })
  }

  it("暂停会话按 taskId 返回 paused，不覆盖也不启动新轮", async () => {
    const records = new Map<string, PiTaskSessionRecord>([
      [
        "task-1",
        record({
          status: "paused",
          pendingStep: {
            toolCallId: "c1",
            toolName: "write",
            args: {},
            reason: "需要确认写入",
            requestedAt: "2026-12-01T00:00:00.000Z",
          },
        }),
      ],
    ])
    const { runner, calls } = fakeRunner(records)
    const ref = await adapterFor(runner).start({
      projectId: "task",
      goal: "写文件",
      taskId: "task-1",
    })
    expect(ref.status).toBe("paused")
    expect(ref.pending).toMatchObject({ reason: "需要确认写入" })
    expect(calls.start).toBe(0)
    expect(calls.open).toBe(0)
  })

  it("软暂停会话审批返回 paused 且无 pending，供上层引导继续", async () => {
    const records = new Map<string, PiTaskSessionRecord>([
      ["task-1", record({ status: "paused", pendingStep: null })],
    ])
    const { runner } = fakeRunner(records)
    const result = await adapterFor(runner).approve?.("task-1", true)
    expect(result).toMatchObject({
      taskId: "task-1",
      status: "paused",
      approvalOutcome: "duplicate",
    })
    expect(result?.pending).toBeUndefined()
  })

  it("已关闭会话不再启动新轮", async () => {
    const records = new Map<string, PiTaskSessionRecord>([["task-1", record({ status: "closed" })]])
    const { runner, calls } = fakeRunner(records)
    const ref = await adapterFor(runner).start({
      projectId: "task",
      goal: "再跑一次",
      taskId: "task-1",
    })
    expect(ref.status).toBe("closed")
    expect(calls.start).toBe(0)
  })

  it("新 taskId 直接沿用调用方 id 打开会话", async () => {
    const records = new Map<string, PiTaskSessionRecord>()
    const { runner, calls } = fakeRunner(records)
    const ref = await adapterFor(runner).start({
      projectId: "task",
      goal: "做点什么",
      taskId: "task-42",
    })
    expect(ref.taskId).toBe("task-42")
    expect(records.has("task-42")).toBe(true)
    expect(calls.open).toBe(1)
    expect(calls.start).toBe(1)
  })
})

describe("pi-task-adapter Phase 11: 按项目准入与改动文件", () => {
  function gatedStream() {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const streamFn: StreamFn = () => gate.then(() => scriptedStream([{ text: "完成" }])())
    return { streamFn, release }
  }

  it("同一项目已有任务时拒绝第二个任务", async () => {
    const { streamFn, release } = gatedStream()
    const { adapter } = setup(streamFn, { detached: true })

    const first = await adapter.start({ projectId: "p1", goal: "第一个任务" })
    expect(first.status).toBe("running")

    await expect(adapter.start({ projectId: "p1", goal: "第二个任务" })).rejects.toMatchObject({
      reason: "project-busy",
      projectId: "p1",
      runningTaskId: first.taskId,
    })

    release()
    await adapter.idle()
  })

  it("不同项目可同时准入，超出全局上限时拒绝", async () => {
    const { streamFn, release } = gatedStream()
    const { adapter } = setup(streamFn, { detached: true, maxConcurrentTasks: 2 })

    await expect(adapter.start({ projectId: "p1", goal: "任务一" })).resolves.toMatchObject({
      status: "running",
    })
    await expect(adapter.start({ projectId: "p2", goal: "任务二" })).resolves.toMatchObject({
      status: "running",
    })
    await expect(adapter.start({ projectId: "p3", goal: "任务三" })).rejects.toMatchObject({
      reason: "global-limit",
    })

    release()
    await adapter.idle()
  })

  it("审批恢复遇并发上限时抛准入错误，而不是返回 duplicate", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const streamFn: StreamFn = () => {
      calls += 1
      if (calls === 1) {
        return scriptedStream([
          { tools: [{ id: "c1", name: "write", args: { path: "a.txt", content: "x" } }] },
        ])()
      }
      return gate.then(() => scriptedStream([{ text: "完成" }])())
    }
    const { adapter } = setup(streamFn, {
      detached: true,
      maxConcurrentTasks: 1,
      approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }),
    })

    const first = await adapter.start({ projectId: "p1", goal: "写 a.txt" })
    await adapter.idle()
    expect((await adapter.status(first.taskId))?.status).toBe("paused")

    const running = await adapter.start({ projectId: "p2", goal: "长任务" })
    expect(running.status).toBe("running")

    await expect(adapter.approve(first.taskId, true)).rejects.toMatchObject({
      reason: "global-limit",
    })

    release()
    await adapter.idle()
  })

  it("近同时的同一条消息只创建一个任务", async () => {
    const { streamFn, release } = gatedStream()
    let calls = 0
    const { adapter } = setup(
      () => {
        calls += 1
        return streamFn()
      },
      { detached: true },
    )
    const input = { projectId: "p1", goal: "检查构建", idempotencyKey: "msg-1" } as const
    const [first, second] = await Promise.all([adapter.start(input), adapter.start(input)])

    expect(second.taskId).toBe(first.taskId)
    expect(await adapter.list("p1")).toHaveLength(1)

    release()
    await adapter.idle()
    expect(calls).toBe(1)
  })

  it("任务结束后释放项目槽位", async () => {
    const { adapter } = setup(scriptedStream([{ text: "第一次完成" }, { text: "第二次完成" }]), {
      detached: true,
    })

    const first = await adapter.start({ projectId: "p1", goal: "第一轮" })
    await adapter.idle()

    const second = await adapter.start({ projectId: "p1", goal: "第二轮" })
    expect(second.taskId).not.toBe(first.taskId)
    await adapter.idle()
  })

  it("以项目相对路径暴露改动文件", async () => {
    const target = join(root, "note.txt")
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: target, content: "x" } }] },
        { text: "已写入" },
      ]),
    )

    const ref = await adapter.start({ projectId: "p1", goal: "写 note.txt" })
    expect(ref.changedFiles).toEqual(["note.txt"])
    expect(ref.changedFiles?.join(",")).not.toContain(root)
  })

  it("detached 模式下确认审批立即返回 running 并在后台完成后触发 onSettled", async () => {
    const { streamFn: waitTurn, release } = gatedStream()
    let turn = 0
    const settled: ButlerTaskRef[] = []
    const { adapter } = setup(
      (model, context, options) => {
        turn += 1
        if (turn === 1) {
          return scriptedStream([
            { tools: [{ id: "c1", name: "write", args: { path: "a.txt", content: "ok" } }] },
          ])(model, context, options)
        }
        return waitTurn()
      },
      {
        detached: true,
        approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }),
        onSettled: (ref) => {
          settled.push(ref)
        },
      },
    )

    const started = await adapter.start({ projectId: "p1", goal: "写 a.txt" })
    await adapter.idle()
    expect(settled).toHaveLength(1)
    expect(settled[0]?.status).toBe("paused")

    const approved = await adapter.approve(started.taskId, true)
    expect(approved?.status).toBe("running")
    expect(approved?.pending).toBeUndefined()
    expect(approved?.approvalOutcome).toBe("approved")
    expect(settled).toHaveLength(1)

    release()
    await adapter.idle()
    expect(settled).toHaveLength(2)
    expect(settled[1]?.status).toBe("idle")
    expect(settled[1]?.lastReply).toContain("完成")
  })

  it("detached 模式下拒绝审批保持同步返回 closed 且不重复触发 onSettled", async () => {
    const settled: ButlerTaskRef[] = []
    const { adapter } = setup(
      scriptedStream([
        { tools: [{ id: "c1", name: "write", args: { path: "a.txt", content: "ok" } }] },
      ]),
      {
        detached: true,
        approvalPolicy: createDefaultApprovalPolicy({ BUTLER_V5_PI_APPROVAL: "always" }),
        onSettled: (ref) => {
          settled.push(ref)
        },
      },
    )

    const started = await adapter.start({ projectId: "p1", goal: "写 a.txt" })
    await adapter.idle()
    expect(settled).toHaveLength(1)

    const denied = await adapter.approve(started.taskId, false)
    expect(denied?.status).toBe("closed")
    expect(denied?.approvalOutcome).toBe("denied")
    expect(settled).toHaveLength(1)
  })
})
