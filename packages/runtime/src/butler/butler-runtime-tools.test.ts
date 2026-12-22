import { describe, expect, it } from "vitest"
import type { ButlerTaskPort, ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import { ButlerRuntime, type ButlerModelPort, type ButlerModelReply } from "./index.js"

const clock = () => "2026-12-16T02:00:00.000Z"

function scriptedModel(replies: readonly ButlerModelReply[]): ButlerModelPort & {
  readonly requests: number
} {
  let index = 0
  const state = {
    requests: 0,
    async complete(): Promise<ButlerModelReply> {
      const reply = replies[Math.min(index, replies.length - 1)] ?? { content: "收到" }
      index += 1
      state.requests += 1
      return reply
    },
  }
  return state
}

function ref(overrides: Partial<ButlerTaskRef> & { taskId: string }): ButlerTaskRef {
  return { projectId: "WFXM", status: "idle", ...overrides }
}

function fakeTasks(initial: readonly ButlerTaskRef[]): ButlerTaskPort & {
  readonly cancelled: string[]
} {
  const items = new Map(initial.map((task) => [task.taskId, task]))
  const cancelled: string[] = []
  return {
    cancelled,
    async start() {
      throw new Error("not used")
    },
    async status(taskId) {
      return items.get(taskId) ?? null
    },
    async list(projectId) {
      const all = [...items.values()]
      return projectId === undefined ? all : all.filter((task) => task.projectId === projectId)
    },
    async cancel(taskId) {
      cancelled.push(taskId)
      const current = items.get(taskId)
      if (!current) return null
      const closed = { ...current, status: "closed" as const, outcome: "dropped" as const }
      items.set(taskId, closed)
      return closed
    },
    async continue(taskId) {
      return items.get(taskId) ?? null
    },
  }
}

describe("agent loop guards (P19-C)", () => {
  it("rejects a duplicate same-name same-args tool call", async () => {
    const tasks = fakeTasks([ref({ taskId: "t1" })])
    const model = scriptedModel([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "list_tasks", args: {} },
          { id: "c2", name: "list_tasks", args: {} },
        ],
      },
      { content: "任务列完了。" },
    ])
    const runtime = new ButlerRuntime({ model, tasks, clock })

    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "帮我查一下所有任务",
    })

    expect(result.reply).toBe("任务列完了。")
    expect(result.traces).toContain("tool:list_tasks:duplicate")
  })

  it("lets a beforeTool hook veto a tool call", async () => {
    const tasks = fakeTasks([ref({ taskId: "t1" })])
    const model = scriptedModel([
      { content: "", toolCalls: [{ id: "c1", name: "list_tasks", args: {} }] },
      { content: "先不查了。" },
    ])
    const runtime = new ButlerRuntime({
      model,
      tasks,
      clock,
      hooks: [
        {
          name: "deny-list",
          beforeTool(_ctx, call) {
            return call.name === "list_tasks" ? { reason: "暂时不能查任务" } : null
          },
        },
      ],
    })

    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "列任务" })

    expect(result.reply).toBe("先不查了。")
    expect(result.traces).toContain("tool:list_tasks:error")
  })

  it("short-circuits a turn when a beforeTurn hook vetoes", async () => {
    const model = scriptedModel([{ content: "不该被调用" }])
    const runtime = new ButlerRuntime({
      model,
      clock,
      hooks: [
        {
          name: "spam-guard",
          beforeTurn() {
            return { reply: "消息太像刷屏了，请发具体需求。", rule: "spam-guard" }
          },
        },
      ],
    })

    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "啊啊啊啊" })

    expect(result.route).toBe("rule")
    expect(result.rule).toBe("spam-guard")
    expect(result.reply).toContain("刷屏")
    expect(model.requests).toBe(0)
  })

  it("rejects a concurrent turn on the same conversation", async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const model: ButlerModelPort = {
      async complete() {
        await gate
        return { content: "完成" }
      },
    }
    const runtime = new ButlerRuntime({ model, clock })

    const first = runtime.handle({ conversationId: "c1", userId: "u1", content: "第一句" })
    const second = await runtime.handle({ conversationId: "c1", userId: "u1", content: "第二句" })
    release?.()
    await first

    expect(second.route).toBe("rule")
    expect(second.rule).toBe("run-conflict")
    expect(second.reply).toContain("未完成")
  })

  it("replays the reply for a duplicate message id without calling the model again", async () => {
    const model = scriptedModel([{ content: "只处理一次" }])
    const runtime = new ButlerRuntime({ model, clock })

    const first = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      messageId: "m1",
      content: "你好",
    })
    const second = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      messageId: "m1",
      content: "你好",
    })

    expect(first.reply).toBe("只处理一次")
    expect(second.rule).toBe("run-replay")
    expect(second.reply).toBe("只处理一次")
    expect(model.requests).toBe(1)
  })
})

describe("memory recall isolation (P19-E4)", () => {
  it("passes the active project to recall and does not share cache across projects", async () => {
    const seen: (string | undefined)[] = []
    const runtime = new ButlerRuntime({
      model: scriptedModel([{ content: "好的" }]),
      clock,
      memory: {
        async recordSessionSummary() {},
        async recallUserMemory(_query, _limit, _userId, projectId) {
          seen.push(projectId)
          return []
        },
      },
    })

    await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "你好",
      projectId: "A",
      projectAuthoritative: true,
    })
    await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "你好",
      projectId: "B",
      projectAuthoritative: true,
    })

    expect(new Set(seen)).toEqual(new Set(["A", "B"]))
    // 切到 B 之后不应再用 A 的召回结果（缓存按项目隔离）。
    expect(seen.at(-1)).toBe("B")
  })
})

describe("P0 tools (P19-G)", () => {
  it("cancels a running task through the task port", async () => {
    const tasks = fakeTasks([ref({ taskId: "t1", status: "running" })])
    const model = scriptedModel([
      { content: "", toolCalls: [{ id: "c1", name: "cancel_task", args: { taskId: "t1" } }] },
      { content: "已经取消了。" },
    ])
    const runtime = new ButlerRuntime({ model, tasks, clock })

    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "取消任务" })

    expect(tasks.cancelled).toEqual(["t1"])
    expect(result.taskId).toBe("t1")
    expect(result.reply).toBe("已经取消了。")
  })

  it("reports project status from the task port", async () => {
    const tasks = fakeTasks([
      ref({ taskId: "t1", status: "running" }),
      ref({ taskId: "t2", status: "paused" }),
      ref({ taskId: "t3", status: "failed", error: "测试失败" }),
    ])
    const model = scriptedModel([
      { content: "", toolCalls: [{ id: "c1", name: "project_status", args: {} }] },
      { content: "概况如上。" },
    ])
    const runtime = new ButlerRuntime({ model, tasks, clock })

    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "现在项目里什么情况",
    })

    expect(result.reply).toBe("概况如上。")
    expect(result.traces).toContain("tool:project_status:ok")
  })

  it("returns the log tail of a task", async () => {
    const tasks = fakeTasks([
      ref({
        taskId: "t1",
        status: "failed",
        lastReply: "第一行\n第二行\n第三行",
        error: "构建失败",
      }),
    ])
    const model = scriptedModel([
      {
        content: "",
        toolCalls: [{ id: "c1", name: "task_log", args: { taskId: "t1", lines: 1 } }],
      },
      { content: "日志如上。" },
    ])
    const runtime = new ButlerRuntime({ model, tasks, clock })

    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "日志" })

    expect(result.reply).toBe("日志如上。")
    expect(result.traces).toContain("tool:task_log:ok")
  })

  it("prefers lastTrace over the lastReply tail in task_log (P21 G1)", async () => {
    const tasks = fakeTasks([
      ref({
        taskId: "t1",
        status: "idle",
        lastReply: "旧正文不应出现",
        lastTrace: ["tool:write:ok", "tool:bash:ok", "approval:required:write"],
      }),
    ])
    let calls = 0
    const model: ButlerModelPort = {
      async complete({ messages }) {
        calls += 1
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c1", name: "task_log", args: { taskId: "t1", lines: 1 } }],
          }
        }
        const tool = [...messages].reverse().find((message) => message.role === "tool")
        return { content: tool?.content ?? "" }
      },
    }
    const runtime = new ButlerRuntime({ model, tasks, clock })

    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "看日志" })

    expect(result.reply).toContain("approval:required:write")
    expect(result.reply).not.toContain("旧正文")
  })
})

describe("continue_task feedback", () => {
  it("rejects continuing a closed task with a clear error", async () => {
    const tasks = fakeTasks([ref({ taskId: "t1", status: "closed" })])
    let calls = 0
    const model: ButlerModelPort = {
      async complete({ messages }) {
        calls += 1
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c1", name: "continue_task", args: { taskId: "t1" } }],
          }
        }
        const tool = [...messages].reverse().find((message) => message.role === "tool")
        return { content: tool?.content ?? "" }
      },
    }
    const runtime = new ButlerRuntime({ model, tasks, clock })
    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "继续 t1" })
    expect(result.traces).toContain("tool:continue_task:error")
    expect(result.reply).toContain("已结束，不能继续")
  })

  it("reports a continued task's failure instead of only saying it continued", async () => {
    const tasks = fakeTasks([ref({ taskId: "t1", status: "idle" })])
    tasks.continue = async () => ({
      taskId: "t1",
      projectId: "WFXM",
      status: "failed",
      error: "模型只给出了执行计划，没有实际执行任何操作",
    })
    let calls = 0
    const model: ButlerModelPort = {
      async complete({ messages }) {
        calls += 1
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c1", name: "continue_task", args: { taskId: "t1" } }],
          }
        }
        const tool = [...messages].reverse().find((message) => message.role === "tool")
        return { content: tool?.content ?? "" }
      },
    }
    const runtime = new ButlerRuntime({ model, tasks, clock })
    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "继续 t1" })
    expect(result.traces).toContain("tool:continue_task:ok")
    expect(result.reply).toContain("【任务失败】")
    expect(result.reply).toContain("只给出了执行计划")
  })

  it("acks a detached continue as background without another model round", async () => {
    const tasks = fakeTasks([ref({ taskId: "t1", status: "failed" })])
    tasks.continue = async () => ({
      taskId: "t1",
      projectId: "WFXM",
      status: "running",
      outcome: "progress",
    })
    const model = scriptedModel([
      {
        content: "",
        toolCalls: [{ id: "c1", name: "continue_task", args: { taskId: "t1", goal: "继续" } }],
      },
      { content: "不应再调用模型" },
    ])
    const runtime = new ButlerRuntime({ model, tasks, clock })
    const result = await runtime.handle({ conversationId: "c1", userId: "u1", content: "继续 t1" })
    expect(model.requests).toBe(1)
    expect(result.taskId).toBe("t1")
    expect(result.reply).toContain("后台执行")
    expect(result.traces).toContain("agent:background-task")
  })
})
