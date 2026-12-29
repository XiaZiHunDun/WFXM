import { describe, expect, it } from "vitest"
import type {
  ButlerMemoryPort,
  ButlerSessionSummaryEvent,
} from "@butler/ports/core/butler-memory.js"
import {
  ButlerTaskAdmissionError,
  type ButlerTaskPort,
  type ButlerTaskRef,
} from "@butler/ports/core/butler-task.js"
import {
  ButlerRuntime,
  MemoryButlerSessionStore,
  matchButlerRule,
  type ButlerModelPort,
  type ButlerModelReply,
} from "./index.js"

interface ModelRequest {
  readonly messages: readonly { role: string; content: string }[]
  readonly tools?: readonly { name: string }[]
}

function fakeModel(replies: readonly ButlerModelReply[] = []): ButlerModelPort & {
  readonly requests: ModelRequest[]
} {
  const requests: ModelRequest[] = []
  let index = 0
  return {
    requests,
    async complete(request) {
      requests.push({
        messages: request.messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
        ...(request.tools === undefined ? {} : { tools: request.tools }),
      })
      const reply = replies[Math.min(index, replies.length - 1)] ?? { content: "好的" }
      index += 1
      return reply
    },
  }
}

function fakeTasks(initial: readonly ButlerTaskRef[] = []): ButlerTaskPort & {
  readonly started: { projectId: string; goal: string }[]
  readonly approvals: { taskId: string; approved: boolean }[]
  readonly retries: string[]
  readonly continued: { taskId: string; goal: string }[]
} {
  const tasks = [...initial]
  const started: { projectId: string; goal: string }[] = []
  const approvals: { taskId: string; approved: boolean }[] = []
  const retries: string[] = []
  const continued: { taskId: string; goal: string }[] = []
  return {
    started,
    approvals,
    retries,
    continued,
    async start(input) {
      started.push({ projectId: input.projectId, goal: input.goal })
      const task: ButlerTaskRef = {
        taskId: `task-${started.length}`,
        projectId: input.projectId,
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        status: "idle",
        summary: input.goal,
      }
      tasks.push(task)
      return task
    },
    async status(taskId) {
      return tasks.find((task) => task.taskId === taskId) ?? null
    },
    async list(projectId) {
      return projectId ? tasks.filter((task) => task.projectId === projectId) : tasks
    },
    async approve(taskId, approved) {
      approvals.push({ taskId, approved })
      const task = tasks.find((entry) => entry.taskId === taskId)
      return task ? { ...task, status: "idle" } : null
    },
    async continue(taskId, goal) {
      continued.push({ taskId, goal })
      const index = tasks.findIndex((task) => task.taskId === taskId)
      const task = tasks[index]
      if (!task) return null
      const updated: ButlerTaskRef = { ...task, status: "idle", lastReply: `已继续：${goal}` }
      tasks[index] = updated
      return updated
    },
    async retry(taskId) {
      retries.push(taskId)
      const index = tasks.findIndex((task) => task.taskId === taskId)
      const task = tasks[index]
      if (!task) return null
      const updated: ButlerTaskRef = { ...task, status: "idle" }
      tasks[index] = updated
      return updated
    },
  }
}

function fakeMemory(): ButlerMemoryPort & { readonly events: ButlerSessionSummaryEvent[] } {
  const events: ButlerSessionSummaryEvent[] = []
  return {
    events,
    async recordSessionSummary(event) {
      events.push(event)
    },
    async recallUserMemory() {
      return [{ title: "用户画像", text: "偏好先结论后细节" }]
    },
  }
}

let clockTick = 0
const clock = () => `2026-11-17T10:00:0${Math.min(clockTick++, 9)}Z`

describe("matchButlerRule", () => {
  it("matches explicit commands only", () => {
    expect(matchButlerRule({ content: "/help" })).toMatchObject({ kind: "reply", name: "help" })
    expect(matchButlerRule({ content: "帮助" })).toMatchObject({ kind: "reply", name: "help" })
    expect(matchButlerRule({ content: "/new 修复登录超时" })).toMatchObject({
      kind: "start_task",
      goal: "修复登录超时",
    })
    expect(matchButlerRule({ content: "新任务：补一版 README" })).toMatchObject({
      kind: "start_task",
      goal: "补一版 README",
    })
    expect(matchButlerRule({ content: "/new" })).toMatchObject({ kind: "reply", name: "new-usage" })
    expect(matchButlerRule({ content: "/tasks" })).toMatchObject({ kind: "list_tasks" })
    expect(matchButlerRule({ content: "状态" })).toMatchObject({ kind: "list_tasks" })
    expect(matchButlerRule({ content: "状态", activeTaskId: "t1" })).toMatchObject({
      kind: "task_status",
      taskId: "t1",
    })
    expect(matchButlerRule({ content: "确认", activeTaskId: "t1" })).toMatchObject({
      kind: "approve",
      approved: true,
    })
    expect(matchButlerRule({ content: "拒绝", activeTaskId: "t1" })).toMatchObject({
      kind: "approve",
      approved: false,
    })
    expect(matchButlerRule({ content: "/remember 我偏好要点式" })).toMatchObject({
      kind: "remember",
      text: "我偏好要点式",
    })
    expect(matchButlerRule({ content: "记住：先结论后细节" })).toMatchObject({
      kind: "remember",
      text: "先结论后细节",
    })
    expect(matchButlerRule({ content: "/remember" })).toMatchObject({
      kind: "reply",
      name: "remember-usage",
    })
    expect(matchButlerRule({ content: "/project" })).toMatchObject({ kind: "project" })
    expect(matchButlerRule({ content: "/project lingwen" })).toMatchObject({
      kind: "project",
      projectId: "lingwen",
    })
    expect(matchButlerRule({ content: "/retry" })).toMatchObject({ kind: "retry" })
    expect(matchButlerRule({ content: "/retry task-1" })).toMatchObject({
      kind: "retry",
      taskId: "task-1",
    })
    expect(matchButlerRule({ content: "重试" })).toMatchObject({ kind: "retry" })
    expect(matchButlerRule({ content: "重试上一个任务" })).toMatchObject({ kind: "retry" })
    expect(matchButlerRule({ content: "诊断" })).toMatchObject({ kind: "diagnose" })
    expect(matchButlerRule({ content: "/diagnose" })).toMatchObject({ kind: "diagnose" })
    expect(matchButlerRule({ content: "撤销" })).toMatchObject({ kind: "undo" })
    expect(matchButlerRule({ content: "/undo" })).toMatchObject({ kind: "undo" })
    expect(matchButlerRule({ content: "/验" })).toMatchObject({ kind: "quality" })
    expect(matchButlerRule({ content: "/验 lint" })).toMatchObject({
      kind: "quality",
      nameFilter: "lint",
    })
    expect(matchButlerRule({ content: "质量门禁" })).toMatchObject({ kind: "quality" })
    expect(matchButlerRule({ content: "/门禁" })).toMatchObject({ kind: "quality" })
    expect(matchButlerRule({ content: "切换项目 灵文" })).toMatchObject({
      kind: "project",
      projectId: "灵文",
    })
    expect(matchButlerRule({ content: "项目" })).toMatchObject({ kind: "project" })
    expect(matchButlerRule({ content: "记住昨天说的吗？" })).toBeNull()
    expect(matchButlerRule({ content: "确认" })).toBeNull()
    expect(matchButlerRule({ content: "帮我看看登录为什么超时" })).toBeNull()
  })
})

describe("ButlerRuntime", () => {
  it("answers help without calling the model", async () => {
    const model = fakeModel()
    const runtime = new ButlerRuntime({ model, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "/help",
    })
    expect(result.route).toBe("rule")
    expect(result.rule).toBe("help")
    expect(result.reply).toContain("直接用中文吩咐")
    expect(result.reply).toContain("/status [任务ID]")
    expect(result.reply).not.toContain("/remember")
    expect(result.reply).not.toContain("/project")
    expect(result.usage.totalTokens).toBe(0)
    expect(model.requests).toHaveLength(0)
  })

  it("starts a task from a /new rule", async () => {
    const model = fakeModel()
    const tasks = fakeTasks()
    const runtime = new ButlerRuntime({ model, tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 修复登录超时",
    })
    expect(result.route).toBe("rule")
    expect(result.taskId).toBe("task-1")
    expect(tasks.started).toEqual([{ projectId: "p1", goal: "修复登录超时" }])
    expect(model.requests).toHaveLength(0)
  })

  it("allows another project while one project already has a running task", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "running" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c2",
      userId: "u1",
      projectId: "p2",
      content: "/new 先处理另一个项目",
    })

    expect(result.taskId).toBe("task-1")
    expect(tasks.started).toEqual([{ projectId: "p2", goal: "先处理另一个项目" }])
  })

  it("blocks a second task in the same project", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "running" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c2",
      userId: "u1",
      projectId: "p1",
      content: "/new 再开一个",
    })

    expect(tasks.started).toEqual([])
    expect(result.reply).toContain("正在执行")
  })

  it("turns an admission rejection into a clear message", async () => {
    const tasks = fakeTasks()
    tasks.start = async () => {
      throw new ButlerTaskAdmissionError("global-limit", "p1")
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 检查构建",
    })

    expect(result.reply).toContain("并行任务已达上限")
    expect(result.reply).not.toContain("暂时没完成")
  })

  it("continues the latest task from /continue", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "idle" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/continue 再补一行日志",
    })

    expect(result.route).toBe("rule")
    expect(result.rule).toBe("continue")
    expect(tasks.continued).toEqual([{ taskId: "t1", goal: "再补一行日志" }])
    expect(result.reply).toContain("已继续任务 t1")
  })

  it("refuses a new task while another one is running", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "running" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 另一个任务",
    })

    expect(tasks.started).toEqual([])
    expect(result.reply).toContain("正在执行")
  })

  it("forwards approval decisions to the task layer", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
      activeTaskId: "t1",
    })
    expect(result.rule).toBe("approve")
    expect(tasks.approvals).toEqual([{ taskId: "t1", approved: true }])
  })

  it("approves a paused task bound to the conversation even when project ids differ", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "task",
        conversationId: "c1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
    })
    expect(result.rule).toBe("approve")
    expect(tasks.approvals).toEqual([{ taskId: "t1", approved: true }])
  })

  it("approves the owner's paused task after switching to another project", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "alpha",
        conversationId: "c-alpha-u1",
        userId: "u1",
        status: "paused",
        pending: { toolName: "write", reason: "修改文件前需要你确认。" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c-beta-u1",
      userId: "u1",
      projectId: "beta",
      content: "确认",
    })
    expect(result.rule).toBe("approve")
    expect(tasks.approvals).toEqual([{ taskId: "t1", approved: true }])
  })

  it("asks for a number when several tasks await approval and honors 确认 2", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "alpha",
        conversationId: "c-alpha-u1",
        userId: "u1",
        status: "paused",
        summary: "第一个任务",
        pending: { toolName: "write", reason: "需要确认" },
      },
      {
        taskId: "t2",
        projectId: "beta",
        conversationId: "c-beta-u1",
        userId: "u1",
        status: "paused",
        summary: "第二个任务",
        pending: { toolName: "write", reason: "需要确认" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const many = await runtime.handle({
      conversationId: "c-beta-u1",
      userId: "u1",
      projectId: "beta",
      content: "确认",
    })
    expect(many.reply).toContain("确认 序号")
    expect(tasks.approvals).toHaveLength(0)

    const second = await runtime.handle({
      conversationId: "c-beta-u1",
      userId: "u1",
      projectId: "beta",
      content: "确认 2",
    })
    expect(second.rule).toBe("approve")
    expect(tasks.approvals).toEqual([{ taskId: "t2", approved: true }])
  })

  it("honors numbered approval even when an activeTaskId is present", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "alpha",
        conversationId: "c-alpha-u1",
        userId: "u1",
        status: "paused",
        summary: "第一个任务",
        pending: { toolName: "write", reason: "需要确认" },
      },
      {
        taskId: "t2",
        projectId: "beta",
        conversationId: "c-beta-u1",
        userId: "u1",
        status: "paused",
        summary: "第二个任务",
        pending: { toolName: "write", reason: "需要确认" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const second = await runtime.handle({
      conversationId: "c-beta-u1",
      userId: "u1",
      projectId: "beta",
      activeTaskId: "t1",
      content: "确认 2",
    })
    expect(second.rule).toBe("approve")
    expect(tasks.approvals).toEqual([{ taskId: "t2", approved: true }])
  })

  it("turns a failed media send into an owner-visible error, never a fake success", async () => {
    const model = fakeModel([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "send_wechat_file", args: { path: "a.png" } }],
      },
      { content: "已发给你了" },
    ])
    const runtime = new ButlerRuntime({
      model,
      extraTools: () => [
        {
          spec: {
            name: "send_wechat_file",
            description: "send a file",
            parameters: { type: "object", properties: {} },
          },
          async execute() {
            return "[error] 发送失败（已重试 1 次）：sendmessage ret=11004"
          },
        },
      ],
      clock,
    })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "把图发我",
    })
    expect(result.reply).toContain("发送失败")
    expect(result.reply).not.toContain("已发给你了")
    expect(result.traces).toContain("agent:delivery-failed")
  })

  it("迭代耗尽但媒体已送达时收尾为“已发送”，不让主人以为没发出去", async () => {
    // 模型每一轮都只想再发一次文件，始终不给最终文本。
    const model = fakeModel(
      Array.from({ length: 8 }, (_, index) => ({
        content: "",
        toolCalls: [{ id: `call-${index}`, name: "send_wechat_file", args: { path: "a.png" } }],
      })),
    )
    const runtime = new ButlerRuntime({
      model,
      extraTools: () => [
        {
          spec: {
            name: "send_wechat_file",
            description: "send a file",
            parameters: { type: "object", properties: {} },
          },
          async execute() {
            return "已发送图片 a.png"
          },
        },
      ],
      clock,
    })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "把图发我",
    })
    expect(result.reply).toBe("已发送。")
    expect(result.traces).toContain("agent:iteration-limit-delivered")
    expect(result.traces).not.toContain("agent:iteration-limit")
    expect(model.requests.length).toBeGreaterThanOrEqual(4)
    // 最后一轮会把工具收掉，逼模型给出文本结论。
    const lastRequest = model.requests[model.requests.length - 1]
    expect(
      lastRequest?.messages.some(
        (message) => message.role === "system" && message.content.includes("最后一轮"),
      ),
    ).toBe(true)
  })

  it("notifies onApprovalSettled when approval closes the task", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const rawApprove = tasks.approve.bind(tasks)
    tasks.approve = async (taskId, approved) => {
      const result = await rawApprove(taskId, approved)
      return result === null
        ? null
        : {
            ...result,
            status: "idle" as const,
            lastReply: "已修复登录跳转",
            approvalOutcome: "approved" as const,
          }
    }
    const settled: string[] = []
    const procedureSettled: string[] = []
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      tasks,
      clock,
      onApprovalSettled: (ref) => {
        settled.push(ref.status)
      },
      onProcedureSettled: (ref) => {
        procedureSettled.push(ref.taskId)
        throw new Error("procedure store unavailable")
      },
    })
    const approved = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
      activeTaskId: "t1",
    })
    expect(settled).toEqual(["idle"])
    expect(procedureSettled).toEqual(["t1"])
    expect(approved.reply).toContain("待办步骤同步失败")
  })

  it("runs the agent channel and keeps the transcript", async () => {
    const model = fakeModel([
      { content: "登录超时通常是网关超时设置过短。" },
      { content: "建议先看网关日志。" },
    ])
    const runtime = new ButlerRuntime({ model, clock })
    await runtime.handle({ conversationId: "c1", userId: "u1", content: "登录为什么超时？" })
    const second = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "那我该看哪里？",
    })

    expect(second.route).toBe("agent")
    expect(model.requests).toHaveLength(2)
    const secondRequest = model.requests[1]?.messages ?? []
    expect(secondRequest[0]?.role).toBe("system")
    expect(secondRequest.some((message) => message.content === "登录为什么超时？")).toBe(true)
    expect(
      secondRequest.some((message) => message.content === "登录超时通常是网关超时设置过短。"),
    ).toBe(true)
  })

  it("executes start_task through the butler tool loop", async () => {
    const model = fakeModel([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "start_task", args: { goal: "补一版 README" } }],
      },
      { content: "已交给任务层。" },
    ])
    const tasks = fakeTasks()
    const runtime = new ButlerRuntime({ model, tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "顺手补一版 README 吧",
    })

    expect(result.route).toBe("agent")
    expect(result.taskId).toBe("task-1")
    expect(result.reply).toBe("已交给任务层。")
    expect(tasks.started).toEqual([{ projectId: "p1", goal: "补一版 README" }])
    expect(result.traces).toContain("tool:start_task:ok")
  })

  it("acks a detached background task without continuing the model loop", async () => {
    const model = fakeModel([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "start_task", args: { goal: "补一版 README" } }],
      },
      { content: "不应再调用模型" },
    ])
    const base = fakeTasks()
    const tasks: ButlerTaskPort = {
      ...base,
      async start(input) {
        const task = await base.start(input)
        return { ...task, status: "running", outcome: "progress" }
      },
    }
    const runtime = new ButlerRuntime({ model, tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "顺手补一版 README 吧",
    })

    expect(model.requests).toHaveLength(1)
    expect(result.taskId).toBe("task-1")
    expect(result.reply).toContain("task-1")
    expect(result.reply).toContain("后台执行")
    expect(result.traces).toContain("agent:background-task")
  })

  it("rejects delegate_to_subagent: subagents belong to the task layer", async () => {
    const model = fakeModel([
      {
        content: "",
        toolCalls: [
          {
            id: "call-1",
            name: "delegate_to_subagent",
            args: { task: "调研登录超时", role: "researcher" },
          },
        ],
      },
      { content: "已创建任务。" },
    ])
    const tasks = fakeTasks()
    const runtime = new ButlerRuntime({ model, tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "让子代理调研一下登录超时",
    })

    expect(tasks.started).toEqual([])
    expect(result.taskId).toBeUndefined()
    expect(result.traces).toContain("tool:delegate_to_subagent:error")
  })

  it("exposes extra tools and executes them with turn context", async () => {
    const model = fakeModel([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "send_wechat_file", args: { path: "a.txt" } }],
      },
      { content: "已发送。" },
    ])
    const executed: { args: unknown; userId: string }[] = []
    const runtime = new ButlerRuntime({
      model,
      clock,
      extraTools: (_input) => [
        {
          spec: {
            name: "send_wechat_file",
            description: "send a workspace file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
          async execute(args, turn) {
            executed.push({ args, userId: turn.userId })
            return "sent"
          },
        },
      ],
    })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "把 a.txt 发我",
    })

    expect(model.requests[0]?.tools?.map((tool) => tool.name)).toContain("send_wechat_file")
    expect(executed).toEqual([{ args: { path: "a.txt" }, userId: "u1" }])
    expect(result.traces).toContain("tool:send_wechat_file:ok")
  })

  it("searches past sessions for the same owner only", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "old-1",
      userId: "u1",
      messages: [
        { role: "user", content: "登录一直超时怎么排查" },
        { role: "assistant", content: "先看网关超时配置。" },
      ],
      createdAt: "2026-11-17T00:00:00.000Z",
      updatedAt: "2026-11-17T00:05:00.000Z",
    })
    await store.save({
      conversationId: "old-other",
      userId: "u2",
      messages: [{ role: "user", content: "登录超时" }],
      createdAt: "2026-11-17T00:00:00.000Z",
      updatedAt: "2026-11-17T00:05:00.000Z",
    })
    const model = fakeModel([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "session_search", args: { query: "登录" } }],
      },
      { content: "上次看的是网关超时配置。" },
    ])
    const runtime = new ButlerRuntime({ model, store, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "上次登录问题怎么处理的？",
    })

    expect(model.requests[0]?.tools?.map((tool) => tool.name)).toContain("session_search")
    const toolMessage = model.requests[1]?.messages.find((message) => message.role === "tool")
    expect(toolMessage?.content).toContain("old-1")
    expect(toolMessage?.content).toContain("登录一直超时怎么排查")
    expect(toolMessage?.content).not.toContain("old-other")
    expect(result.reply).toBe("上次看的是网关超时配置。")
  })

  it("caps injected history snippets to a total budget", async () => {
    const store = new MemoryButlerSessionStore()
    for (let index = 0; index < 10; index += 1) {
      await store.save({
        conversationId: `old-${index}`,
        userId: "u1",
        messages: [{ role: "user", content: `登录问题 ${"细节".repeat(200)}` }],
        createdAt: "2026-11-17T00:00:00.000Z",
        updatedAt: `2026-11-17T00:00:${String(index).padStart(2, "0")}.000Z`,
      })
    }
    const model = fakeModel([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "session_search", args: { query: "登录", limit: 10 } }],
      },
      { content: "好的" },
    ])
    const runtime = new ButlerRuntime({ model, store, clock })
    await runtime.handle({ conversationId: "c1", userId: "u1", content: "查一下历史" })

    const toolMessage = model.requests[1]?.messages.find((message) => message.role === "tool")
    expect((toolMessage?.content ?? "").length).toBeLessThan(2_000)
  })

  it("dry-run delegates no writes, tasks or persistence", async () => {
    const model = fakeModel([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "start_task", args: { goal: "补一版 README" } }],
      },
      { content: "已计划。" },
    ])
    const tasks = fakeTasks()
    const store = new MemoryButlerSessionStore()
    const runtime = new ButlerRuntime({ model, tasks, store, clock })

    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "创建任务",
      dryRun: true,
    })

    expect(result.route).toBe("agent")
    expect(result.reply).toBe("已计划。")
    expect(tasks.started).toHaveLength(0)
    expect(await store.load("c1")).toBeNull()
  })

  it("dry-run reports mutating rules without running them", async () => {
    const model = fakeModel([{ content: "不应调用" }])
    const tasks = fakeTasks()
    const store = new MemoryButlerSessionStore()
    const runtime = new ButlerRuntime({ model, tasks, store, clock })

    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 补一版 README",
      dryRun: true,
    })

    expect(result.reply).toContain("[dry-run]")
    expect(tasks.started).toHaveLength(0)
    expect(await store.load("c1")).toBeNull()
  })

  it("dry-run blocks mutating extra tools but still runs read-only ones", async () => {
    const model = fakeModel([
      {
        content: "",
        toolCalls: [
          { id: "call-1", name: "todo_create", args: { titles: ["买菜"] } },
          { id: "call-2", name: "todo_list", args: {} },
        ],
      },
      { content: "已计划。" },
    ])
    const executed: string[] = []
    const tool = (name: string) => ({
      spec: { name, description: name, parameters: { type: "object" } },
      async execute() {
        executed.push(name)
        return "ok"
      },
    })
    const runtime = new ButlerRuntime({
      model,
      clock,
      extraTools: () => [tool("todo_create"), tool("todo_list")],
    })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "记一下买菜",
      dryRun: true,
    })
    expect(executed).toEqual(["todo_list"])
    expect(result.reply).toBe("已计划。")
  })

  it("dry-run reports /continue without continuing the task", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        conversationId: "c1",
        userId: "u1",
        status: "idle",
        summary: "旧任务",
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/continue 继续",
      dryRun: true,
    })
    expect(result.reply).toContain("[dry-run]")
    expect(tasks.continued).toHaveLength(0)
  })

  it("dispatches the project quality gate as a task", async () => {
    const tasks = fakeTasks()
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      tasks,
      clock,
    })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/验 lint",
    })

    expect(result.route).toBe("rule")
    expect(result.rule).toBe("quality")
    expect(tasks.started).toEqual([
      {
        projectId: "p1",
        goal: "运行项目质量门禁（lint），汇总通过/失败项与关键日志。",
      },
    ])
    expect(result.reply).toContain("门禁任务")
  })

  it("explains when the task layer is missing or no project is bound", async () => {
    const withoutTasks = new ButlerRuntime({ model: fakeModel(), clock })
    const missing = await withoutTasks.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/门禁",
    })
    expect(missing.reply).toContain("任务层尚未接入")

    const withTasks = new ButlerRuntime({
      model: fakeModel(),
      tasks: fakeTasks(),
      clock,
    })
    const noProject = await withTasks.handle({
      conversationId: "c1",
      userId: "u1",
      content: "质量门禁",
    })
    expect(noProject.reply).toContain("请先选择项目")
  })

  it("injects recalled user memory into the system prompt", async () => {
    const model = fakeModel([{ content: "明白。" }])
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({ model, memory, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "以后回答我时注意格式",
    })

    expect(model.requests[0]?.messages[0]?.content).toContain("偏好先结论后细节")
    expect(result.traces).toContain("memory:recall:1")
  })

  it("records an explicit 记住 command as a memory candidate", async () => {
    const staged: { userId: string; text: string }[] = []
    const model = fakeModel()
    const runtime = new ButlerRuntime({
      model,
      clock,
      stageMemory: async (input) => {
        staged.push({ userId: input.userId, text: input.text })
        return { id: "candidate-12345678" }
      },
    })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "/remember 我偏好先结论后细节",
    })

    expect(result.route).toBe("rule")
    expect(result.rule).toBe("remember")
    expect(result.reply).toContain("已记录候选记忆（candidat")
    expect(result.reply).toContain("/确认记忆")
    expect(staged).toEqual([{ userId: "u1", text: "我偏好先结论后细节" }])
    expect(model.requests).toHaveLength(0)
  })

  it("explains when explicit memory writes are not wired", async () => {
    const runtime = new ButlerRuntime({ model: fakeModel(), clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "记住：有事提前说",
    })

    expect(result.route).toBe("rule")
    expect(result.reply).toContain("没有接入记忆候选队列")
  })

  it("turns a failing memory write into a readable reply", async () => {
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      clock,
      stageMemory: async () => {
        throw new Error("db down")
      },
    })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "/remember 周报周五交",
    })

    expect(result.rule).toBe("remember")
    expect(result.reply).toContain("保存这条记忆时出错")
  })

  it("switches the conversation project and keeps it across restarts", async () => {
    const store = new MemoryButlerSessionStore()
    const tasks = fakeTasks([{ taskId: "t9", projectId: "LingWen1", status: "idle" }])
    const options = {
      model: fakeModel(),
      tasks,
      store,
      clock,
      resolveProjectName: (raw: string) => (raw === "灵文" ? "LingWen1" : null),
    }
    const runtime = new ButlerRuntime(options)

    const switched = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "wechat",
      content: "/project 灵文",
    })
    expect(switched.reply).toContain("已切换到项目 LingWen1")

    const listed = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "wechat",
      content: "/tasks",
    })
    expect(listed.reply).toContain("t9")

    const restarted = new ButlerRuntime(options)
    const again = await restarted.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "wechat",
      content: "/tasks",
    })
    expect(again.reply).toContain("t9")
  })

  it("keeps the current project when the requested one is unknown", async () => {
    const tasks = fakeTasks([{ taskId: "t1", projectId: "p1", status: "idle" }])
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      tasks,
      clock,
      resolveProjectName: () => null,
    })

    const switched = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/project nope",
    })
    expect(switched.reply).toContain("没有找到项目 nope")

    const listed = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/tasks",
    })
    expect(listed.reply).toContain("t1")
  })

  it("shows the current project", async () => {
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      clock,
      resolveProjectName: (raw: string) => (raw === "灵文" ? "LingWen1" : null),
    })
    await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "wechat",
      content: "/project 灵文",
    })

    const current = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "wechat",
      content: "/project",
    })
    expect(current.reply).toContain("当前项目：LingWen1")
  })

  it("summarizes a session into structured user memory", async () => {
    const model = fakeModel([
      { content: "好的，以后都用要点回答。" },
      {
        content:
          '```json\n{"summary":"用户要求用要点回答","profile":{"communicationStyle":"要点式"},"facts":[{"kind":"preference","title":"回答格式","text":"用户偏好要点式回答"}]}\n```',
      },
    ])
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({ model, memory, clock })
    await runtime.handle({ conversationId: "c1", userId: "u1", content: "以后都用要点回答" })

    const event = await runtime.summarize("c1")
    expect(event).not.toBeNull()
    expect(event?.summary).toBe("用户要求用要点回答")
    expect(event?.profile?.communicationStyle).toBe("要点式")
    expect(event?.facts?.[0]).toMatchObject({ kind: "preference", title: "回答格式" })
    expect(memory.events).toHaveLength(1)
  })

  it("feeds existing memories into the intake prompt to suppress paraphrase proposals", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "c-existing",
      userId: "u1",
      projectId: "wechat",
      messages: [
        { role: "user", content: "以后讲方案先给一句话结论，再列两点。" },
        { role: "assistant", content: "好的，记住了。" },
      ],
      createdAt: "2026-11-17T10:00:00.000Z",
      updatedAt: "2026-11-17T10:00:00.000Z",
    })
    const model = fakeModel([{ content: '{"summary":"用户确认了沟通偏好","proposals":[]}' }])
    const calls: unknown[] = []
    const memory: ButlerMemoryPort = {
      async recordSessionSummary() {},
      async listExistingMemories(input) {
        calls.push(input)
        return [
          {
            content: "讲方案时的表达偏好：先给一句话结论，再列两点。",
            memoryKind: "preference",
            status: "confirmed",
          },
        ]
      },
    }
    const runtime = new ButlerRuntime({
      model,
      store,
      memory,
      clock,
      memoryLlmIntakeEnabled: true,
    })
    const event = await runtime.summarize("c-existing")
    expect(calls).toEqual([{ userId: "u1", projectId: "wechat", limit: 40 }])
    const system = model.requests[0]?.messages[0]?.content ?? ""
    expect(system).toContain("已有长期记忆")
    expect(system).toContain("讲方案时的表达偏好")
    expect(event?.structuredProposals).toEqual([])
  })

  it("falls back to a deterministic summary when the model output is not JSON", async () => {
    const model = fakeModel([
      { content: "这个问题需要看日志。" },
      { content: "抱歉，我无法总结。" },
    ])
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({ model, memory, clock })
    await runtime.handle({ conversationId: "c1", userId: "u1", content: "登录为什么超时？" })

    const event = await runtime.summarize("c1")
    expect(event?.summary).toBe("这个问题需要看日志。")
    expect(event?.profile).toBeUndefined()
    expect(memory.events).toHaveLength(1)
  })

  it("skips session intake for memory-command-only sessions", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "c-cmd",
      userId: "u1",
      projectId: "wechat",
      messages: [
        { role: "user", content: "/记住：橘猫验证口令是 ZX-2026。" },
        { role: "assistant", content: "已记录候选记忆（12345678）：\n回复「/确认记忆」后生效。" },
        { role: "user", content: "/确认记忆 12345678" },
        { role: "assistant", content: "已确认记忆 12345678。" },
      ],
      createdAt: "2026-11-17T10:00:00.000Z",
      updatedAt: "2026-11-17T10:00:00.000Z",
    })
    const model = fakeModel([{ content: '{"summary":"记忆命令","proposals":[]}' }])
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({
      model,
      memory,
      store,
      clock,
      memoryLlmIntakeEnabled: true,
    })

    expect(await runtime.summarize("c-cmd")).toBeNull()
    expect(memory.events).toHaveLength(0)
    expect(model.requests).toHaveLength(0)
  })

  it("filters command turns from intake transcript but keeps substantive turns", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "c-mix",
      userId: "u1",
      projectId: "wechat",
      messages: [
        { role: "user", content: "/记住：橘猫验证口令是 ZX-2026。" },
        { role: "assistant", content: "已记录候选记忆（12345678）：\n回复「/确认记忆」后生效。" },
        { role: "user", content: "以后周报都用表格发，别写长篇。" },
        { role: "assistant", content: "好的，以后周报用表格。" },
      ],
      createdAt: "2026-11-17T10:00:00.000Z",
      updatedAt: "2026-11-17T10:00:00.000Z",
    })
    const model = fakeModel([
      {
        content:
          '{"summary":"用户偏好周报用表格","proposals":[{"memoryKind":"preference","title":"周报格式","content":"周报用表格发，别写长篇"}]}',
      },
    ])
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({
      model,
      memory,
      store,
      clock,
      memoryLlmIntakeEnabled: true,
    })

    const event = await runtime.summarize("c-mix")
    const promptTranscript = model.requests[0]?.messages[1]?.content ?? ""
    expect(promptTranscript).toContain("以后周报都用表格发")
    expect(promptTranscript).not.toContain("ZX-2026")
    expect(promptTranscript).not.toContain("已记录候选记忆")
    expect(promptTranscript).not.toContain("回复「/确认记忆」后生效")
    expect(event?.structuredProposals).toHaveLength(1)
    expect(memory.events).toHaveLength(1)
  })

  it("does not project fallback summary when LLM intake fails", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "c-fail",
      userId: "u1",
      projectId: "wechat",
      messages: [
        { role: "user", content: "今天先聊到这里。" },
        { role: "assistant", content: "好的，有需要再叫我。" },
      ],
      createdAt: "2026-11-17T10:00:00.000Z",
      updatedAt: "2026-11-17T10:00:00.000Z",
    })
    const model: ButlerModelPort = {
      async complete() {
        throw new Error("model timeout")
      },
    }
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({
      model,
      memory,
      store,
      clock,
      memoryLlmIntakeEnabled: true,
    })

    const event = await runtime.summarize("c-fail")
    expect(event?.summary).toBe("好的，有需要再叫我。")
    expect(event?.structuredProposals).toEqual([])
    expect(memory.events).toHaveLength(0)
  })

  it("does not project fallback summary when intake JSON parse fails", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "c-badjson",
      userId: "u1",
      projectId: "wechat",
      messages: [
        { role: "user", content: "今天先聊到这里。" },
        { role: "assistant", content: "好的，有需要再叫我。" },
      ],
      createdAt: "2026-11-17T10:00:00.000Z",
      updatedAt: "2026-11-17T10:00:00.000Z",
    })
    const model = fakeModel([{ content: "抱歉，我无法总结。" }])
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({
      model,
      memory,
      store,
      clock,
      memoryLlmIntakeEnabled: true,
    })

    const event = await runtime.summarize("c-badjson")
    expect(event?.summary).toBe("好的，有需要再叫我。")
    expect(event?.structuredProposals).toEqual([])
    expect(memory.events).toHaveLength(0)
  })

  it("skips memory projection when intake returns no proposals or profile", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "c-empty",
      userId: "u1",
      projectId: "wechat",
      messages: [
        { role: "user", content: "今天先这样。" },
        { role: "assistant", content: "好的。" },
      ],
      createdAt: "2026-11-17T10:00:00.000Z",
      updatedAt: "2026-11-17T10:00:00.000Z",
    })
    const model = fakeModel([{ content: '{"summary":"用户结束会话","proposals":[]}' }])
    const memory = fakeMemory()
    const runtime = new ButlerRuntime({
      model,
      memory,
      store,
      clock,
      memoryLlmIntakeEnabled: true,
    })

    const event = await runtime.summarize("c-empty")
    expect(event?.summary).toBe("用户结束会话")
    expect(event?.structuredProposals).toEqual([])
    expect(memory.events).toHaveLength(0)
  })

  it("redacts matching conversation turns and summary when preTurn forgets a memory", async () => {
    const store = new MemoryButlerSessionStore()
    await store.save({
      conversationId: "c-forget",
      userId: "u1",
      projectId: "wechat",
      summary: "用户之前说真实微信验收口令是星云-R59，还聊了别的事。",
      messages: [
        { role: "user", content: "记住：真实微信验收口令是星云-R59。" },
        {
          role: "assistant",
          content:
            "已记录候选记忆（0a26d0b6）：真实微信验收口令是星云-R59。\n回复「/确认记忆」后生效。",
        },
        { role: "user", content: "确认这条记忆 0a26d0b6" },
        { role: "assistant", content: "已确认记忆 0a26d0b6。" },
        { role: "user", content: "口令是什么？" },
        { role: "assistant", content: "你的口令是星云-R59。" },
        { role: "user", content: "今天天气怎么样？" },
        { role: "assistant", content: "今天晴。" },
      ],
      createdAt: "2026-11-17T10:00:00.000Z",
      updatedAt: "2026-11-17T10:00:00.000Z",
    })
    const model = fakeModel([{ content: "晴天。" }])
    const runtime = new ButlerRuntime({
      model,
      store,
      clock,
      preTurn: async (input) =>
        input.content.startsWith("/忘记")
          ? {
              reply: "已忘记记忆 0a26d0b6。",
              route: "rule",
              rule: "command",
              traces: ["wechat-memory: forget 0a26d0b6-0000-0000-0000-000000000000"],
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              memoryRedaction: {
                memoryId: "0a26d0b6-0000-0000-0000-000000000000",
                content: "真实微信验收口令是星云-R59",
              },
            }
          : null,
    })

    const result = await runtime.handle({
      conversationId: "c-forget",
      userId: "u1",
      content: "/忘记 0a26d0b6",
    })
    expect(result.reply).toBe("已忘记记忆 0a26d0b6。")
    expect(result.traces).toContain("session:forget-redact:6")
    const saved = await store.load("c-forget")
    expect(saved?.summary).toBeUndefined()
    const joined = saved?.messages.map((message) => message.content).join("\n") ?? ""
    expect(joined).not.toContain("星云-R59")
    expect(joined).not.toContain("已记录候选记忆")
    expect(joined).not.toContain("确认这条记忆")
    expect(joined).toContain("今天天气怎么样？")
    expect(saved?.messages.at(-2)?.content).toBe("/忘记 0a26d0b6")

    await runtime.handle({
      conversationId: "c-forget",
      userId: "u1",
      content: "口令是什么？",
    })
    const prompt =
      model.requests
        .at(-1)
        ?.messages.map((message) => message.content)
        .join("\n") ?? ""
    expect(prompt).not.toContain("星云-R59")
  })

  it("keeps messages that arrive while a summary model call is in flight", async () => {
    const store = new MemoryButlerSessionStore()
    let releaseSummary: (() => void) | undefined
    let summaryStarted: (() => void) | undefined
    const summaryGate = new Promise<void>((resolve) => {
      releaseSummary = resolve
    })
    const summaryReady = new Promise<void>((resolve) => {
      summaryStarted = resolve
    })
    const requests: ModelRequest[] = []
    const model: ButlerModelPort = {
      async complete(request) {
        requests.push({
          messages: request.messages.map((message) => ({
            role: message.role,
            content: message.content,
          })),
        })
        const first = request.messages[0]
        if (
          request.tools === undefined &&
          first?.role === "system" &&
          first.content.includes("会话复盘")
        ) {
          summaryStarted?.()
          await summaryGate
          return { content: '{"summary":"用户把地点改成公司一楼大厅"}' }
        }
        const lastUser = [...request.messages].reverse().find((message) => message.role === "user")
        return { content: `回复：${lastUser?.content ?? ""}` }
      },
    }
    const runtime = new ButlerRuntime({ model, store, clock })
    await runtime.handle({ conversationId: "c1", userId: "u1", content: "第一轮" })
    const summary = runtime.summarize("c1")
    await summaryReady
    await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "把地点改成公司一楼大厅，不是楼下",
    })
    releaseSummary?.()
    await summary

    const loaded = await store.load("c1")
    expect(loaded?.summary).toBe("用户把地点改成公司一楼大厅")
    expect(loaded?.messages.map((message) => message.content)).toEqual([
      "第一轮",
      "回复：第一轮",
      "把地点改成公司一楼大厅，不是楼下",
      "回复：把地点改成公司一楼大厅，不是楼下",
    ])

    await runtime.handle({ conversationId: "c1", userId: "u1", content: "把最终版发我看看" })
    const next = requests.at(-1)?.messages ?? []
    expect(next.some((message) => message.content.includes("公司一楼大厅，不是楼下"))).toBe(true)
    expect(next.some((message) => message.content.includes("回复：把地点改成公司一楼大厅"))).toBe(
      true,
    )
  })

  it("restores a session from the injected store", async () => {
    const store = new MemoryButlerSessionStore()
    const modelA = fakeModel([{ content: "第一轮回复" }])
    const runtimeA = new ButlerRuntime({ model: modelA, store, clock })
    await runtimeA.handle({ conversationId: "c1", userId: "u1", content: "第一轮" })

    const modelB = fakeModel([{ content: "第二轮回复" }])
    const runtimeB = new ButlerRuntime({ model: modelB, store, clock })
    await runtimeB.handle({ conversationId: "c1", userId: "u1", content: "第二轮" })

    const request = modelB.requests[0]?.messages ?? []
    expect(request.some((message) => message.content === "第一轮")).toBe(true)
    expect(request.some((message) => message.content === "第一轮回复")).toBe(true)
  })

  it("rejects a conversation bound to another user", async () => {
    const runtime = new ButlerRuntime({ model: fakeModel([{ content: "好的" }]), clock })
    await runtime.handle({ conversationId: "c1", userId: "u1", content: "你好" })
    await expect(
      runtime.handle({ conversationId: "c1", userId: "u2", content: "你好" }),
    ).rejects.toThrow(/belongs to another user/)
  })

  it("includes the approval notice when a /new task pauses", async () => {
    const pausedRef: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      status: "paused",
      summary: "写 a.txt",
      pending: { toolName: "write", reason: "需要审批" },
    }
    const tasks: ButlerTaskPort = {
      async start() {
        return pausedRef
      },
      async status() {
        return pausedRef
      },
      async list() {
        return [pausedRef]
      },
      async approve() {
        return pausedRef
      },
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 写 a.txt",
    })
    expect(result.reply).toContain("需要确认")
    expect(result.reply).toContain("回复「确认」继续")
    expect(result.reply).toContain("待执行：修改文件")
  })

  it("surfaces a completed task result instead of only the creation notice", async () => {
    const ref: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      status: "idle",
      summary: "写 README",
      lastReply: "已补好 README。",
    }
    const tasks: ButlerTaskPort = {
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 写 README",
    })
    expect(result.reply).toContain("已补好 README")
  })

  it("surfaces a failed task reason", async () => {
    const ref: ButlerTaskRef = {
      taskId: "t2",
      projectId: "p1",
      status: "failed",
      summary: "写 README",
      error: "模型超时",
    }
    const tasks: ButlerTaskPort = {
      async start() {
        return ref
      },
      async status() {
        return ref
      },
      async list() {
        return [ref]
      },
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 写 README",
    })
    expect(result.reply).toContain("模型超时")
  })

  it("shows the pending step from /status", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        status: "paused",
        summary: "写 a.txt",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "状态",
      activeTaskId: "t1",
    })
    expect(result.reply).toContain("需要确认")
  })

  it("handles a card callback without calling the model", async () => {
    const model = fakeModel()
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        status: "paused",
        summary: "写 a.txt",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const store = new MemoryButlerSessionStore()
    const runtime = new ButlerRuntime({ model, tasks, store, clock })
    const result = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })

    expect(result.route).toBe("rule")
    expect(result.rule).toBe("approval-card")
    expect(result.taskId).toBe("t1")
    expect(result.reply).toContain("已确认")
    expect(tasks.approvals).toEqual([{ taskId: "t1", approved: true }])
    expect(model.requests).toHaveLength(0)

    const session = await store.load("c1")
    expect(session?.messages.at(-2)?.content).toBe("确认")
    expect(session?.messages.at(-1)?.content).toContain("已确认")
  })

  it("does not claim an expired card approval was confirmed", async () => {
    const paused: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      conversationId: "c1",
      status: "paused",
      summary: "写 a.txt",
      pending: { toolName: "write", reason: "需要审批" },
    }
    const tasks = fakeTasks([paused])
    tasks.approve = async () => ({ ...paused, status: "idle", approvalOutcome: "expired" })
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      tasks,
      store: new MemoryButlerSessionStore(),
      clock,
    })

    const result = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })

    expect(result.reply).toContain("过期")
    expect(result.reply).not.toContain("已确认")
  })

  it("guides a soft-paused task to continue or retry instead of claiming duplicate", async () => {
    const paused: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      conversationId: "c1",
      status: "paused",
      summary: "写 a.txt",
    }
    const tasks = fakeTasks([paused])
    let approveCalls = 0
    tasks.approve = async () => {
      approveCalls += 1
      return { ...paused, approvalOutcome: "duplicate" }
    }
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      tasks,
      store: new MemoryButlerSessionStore(),
      clock,
    })

    const result = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })

    expect(result.reply).toContain("继续")
    expect(result.reply).toContain("重试")
    expect(result.reply).not.toContain("已确认")
    expect(approveCalls).toBe(0)
  })

  it("does not confirm an expired rule approval", async () => {
    const paused: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      conversationId: "c1",
      status: "paused",
      summary: "写 a.txt",
      pending: { toolName: "write", reason: "需要审批" },
    }
    const tasks = fakeTasks([paused])
    tasks.approve = async () => ({ ...paused, status: "idle", approvalOutcome: "expired" })
    const runtime = new ButlerRuntime({
      model: fakeModel(),
      tasks,
      store: new MemoryButlerSessionStore(),
      clock,
    })

    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
    })

    expect(result.reply).toContain("过期")
    expect(result.reply).not.toContain("已确认")
  })

  it("marks a settled approval reply with the unified task result markers", async () => {
    const paused: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      conversationId: "c1",
      status: "paused",
      summary: "写 a.txt",
      pending: { toolName: "write", reason: "需要审批" },
    }
    const tasks = fakeTasks([paused])
    tasks.approve = async () => ({
      ...paused,
      status: "idle",
      approvalOutcome: "approved",
      lastReply: "已写入 a.txt",
    })
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const ok = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })
    expect(ok.reply).toContain("已确认，继续执行 t1。")
    expect(ok.reply).toContain("【任务完成】\n已写入 a.txt")

    tasks.approve = async () => ({
      ...paused,
      status: "failed",
      approvalOutcome: "approved",
      error: "模型只给出了执行计划",
    })
    const failed = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })
    expect(failed.reply).toContain("【任务失败】")
    expect(failed.reply).toContain("模型只给出了执行计划")
  })

  it("returns the next notice when approval pauses on another step", async () => {
    const nextPaused: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      status: "paused",
      summary: "写 b.txt\n\n约束：\n- 只改必要文件",
      pending: {
        toolName: "write",
        reason: "还需要审批",
        preview: "src/b.txt（约 2 行）",
      },
    }
    const tasks: ButlerTaskPort = {
      async start() {
        return nextPaused
      },
      async status() {
        return nextPaused
      },
      async list() {
        return [nextPaused]
      },
      async approve() {
        return nextPaused
      },
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })
    expect(result.reply).toContain("已确认上一步，下一步仍需确认")
    expect(result.reply).toContain("还需要审批")
    expect(result.reply).toContain("预览：src/b.txt（约 2 行）")
    expect(result.reply).toContain("回复「确认」继续")
    expect(result.reply).not.toContain("约束：")
  })

  it("reports unavailable tasks on a callback", async () => {
    const withoutTasks = new ButlerRuntime({ model: fakeModel(), clock })
    const missing = await withoutTasks.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: false,
    })
    expect(missing.reply).toContain("任务层尚未接入")

    const withTasks = new ButlerRuntime({ model: fakeModel(), tasks: fakeTasks(), clock })
    const unknown = await withTasks.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "nope",
      approved: true,
    })
    expect(unknown.reply).toContain("没有找到任务")
  })

  it("rejects an approval from another conversation", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        conversationId: "c2",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })

    expect(result.reply).toContain("不属于当前会话")
    expect(tasks.approvals).toHaveLength(0)
  })

  it("rejects a rule approval from another conversation", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        conversationId: "c2",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
      activeTaskId: "t1",
    })

    expect(result.reply).toContain("不属于当前会话")
    expect(tasks.approvals).toHaveLength(0)
  })

  it("distinguishes an already handled approval", async () => {
    const tasks = fakeTasks([{ taskId: "t1", projectId: "p1", status: "idle" }])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })

    expect(result.reply).toContain("可能已处理")
    expect(tasks.approvals).toHaveLength(0)
  })

  it("binds a newly created task to the conversation", async () => {
    const tasks = fakeTasks()
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 写 README",
    })

    expect((await tasks.list())[0]?.conversationId).toBe("c1")
  })

  it("derives the paused task from the conversation for a bare approval", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        conversationId: "c1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
    })

    expect(result.reply).toContain("已确认")
    expect(tasks.approvals).toEqual([{ taskId: "t1", approved: true }])
  })

  it("asks which task when several are pending", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        conversationId: "c1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
      {
        taskId: "t2",
        projectId: "p1",
        conversationId: "c1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
    })

    expect(result.reply).toContain("2 个待确认的任务")
    expect(result.reply).toContain("确认 序号")
    expect(tasks.approvals).toHaveLength(0)
  })

  it("replies when nothing is pending", async () => {
    const model = fakeModel()
    const runtime = new ButlerRuntime({ model, tasks: fakeTasks(), clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
    })

    expect(result.reply).toContain("没有待确认")
    expect(model.requests).toHaveLength(0)
  })

  it("hides tasks from another project in status", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t2",
        projectId: "p2",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "状态",
      activeTaskId: "t2",
    })

    expect(result.reply).toContain("没有找到任务")
  })

  it("lets /status target an explicit task id", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "idle" },
      {
        taskId: "t2",
        projectId: "p1",
        conversationId: "c1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/status t2",
      activeTaskId: "t1",
    })

    expect(result.rule).toBe("status")
    expect(result.reply).toContain("t2")
  })

  it("points to the natural-language task list when the explicit task id is unknown", async () => {
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks: fakeTasks(), clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/status nope",
    })

    expect(result.reply).toContain("没有找到任务 nope")
    expect(result.reply).toContain("「任务列表」")
  })

  it("documents the optional task id in help", async () => {
    const runtime = new ButlerRuntime({ model: fakeModel(), clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "/help",
    })

    expect(result.reply).toContain("直接用中文吩咐")
    expect(result.reply).toContain("/status [任务ID]")
  })

  it("scopes recalled memory and its cache by user", async () => {
    const calls: { query: string; userId?: string }[] = []
    const memory: ButlerMemoryPort = {
      async recordSessionSummary() {},
      async recallUserMemory(query, _limit, userId) {
        calls.push({ query, ...(userId === undefined ? {} : { userId }) })
        return [{ title: `m-${userId ?? "none"}`, text: "x" }]
      },
    }
    const model = fakeModel([{ content: "a" }, { content: "b" }, { content: "c" }])
    const runtime = new ButlerRuntime({ model, memory, clock })

    await runtime.handle({ conversationId: "c1", userId: "u1", content: "部署进度" })
    await runtime.handle({ conversationId: "c2", userId: "u2", content: "部署进度" })
    expect(calls.map((call) => call.userId)).toEqual(["u1", "u2"])

    await runtime.handle({ conversationId: "c1", userId: "u1", content: "部署进度" })
    expect(calls).toHaveLength(2)
  })

  it("projects memory on a message cadence", async () => {
    const events: ButlerSessionSummaryEvent[] = []
    const memory: ButlerMemoryPort = {
      async recordSessionSummary(event) {
        events.push(event)
      },
      async recallUserMemory() {
        return []
      },
    }
    const runtime = new ButlerRuntime({
      model: fakeModel([{ content: "一" }, { content: "二" }, { content: "summary" }]),
      memory,
      clock,
      summaryEveryMessages: 4,
    })

    await runtime.handle({ conversationId: "c1", userId: "u1", content: "你好" })
    expect(await runtime.summarizeIfDue("c1")).toBeNull()

    await runtime.handle({ conversationId: "c1", userId: "u1", content: "再说一句" })
    const event = await runtime.summarizeIfDue("c1")
    expect(event?.userId).toBe("u1")
    expect(events).toHaveLength(1)
    expect(await runtime.summarizeIfDue("c1")).toBeNull()
  })

  it("keeps the projected summary when memory write fails", async () => {
    const memory: ButlerMemoryPort = {
      async recordSessionSummary() {
        throw new Error("memory down")
      },
      async recallUserMemory() {
        return []
      },
    }
    const runtime = new ButlerRuntime({
      model: fakeModel([{ content: "一" }, { content: "二" }, { content: "summary" }]),
      memory,
      clock,
      summaryEveryMessages: 4,
    })

    await runtime.handle({ conversationId: "c1", userId: "u1", content: "你好" })
    await runtime.handle({ conversationId: "c1", userId: "u1", content: "再来" })
    const event = await runtime.summarizeIfDue("c1")

    expect(event).not.toBeNull()
    expect(event?.userId).toBe("u1")
  })

  it("returns a readable reply when the task layer fails", async () => {
    const tasks: ButlerTaskPort = {
      async start() {
        throw new Error("task layer down")
      },
      async status() {
        return null
      },
      async list() {
        return []
      },
    }
    const store = new MemoryButlerSessionStore()
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, store, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/new 写 README",
    })

    expect(result.reply).toContain("暂时没完成")
    const session = await store.load("c1")
    expect(session?.messages.at(-2)?.content).toBe("/new 写 README")
    expect(session?.messages.at(-1)?.content).toContain("暂时没完成")
  })

  it("returns a readable reply when pending lookup fails", async () => {
    const tasks: ButlerTaskPort = {
      async start() {
        throw new Error("unused")
      },
      async status() {
        return null
      },
      async list() {
        throw new Error("list down")
      },
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "确认",
    })

    expect(result.reply).toContain("暂时无法查询")
  })

  it("returns a readable reply when approval forwarding fails", async () => {
    const paused: ButlerTaskRef = {
      taskId: "t1",
      projectId: "p1",
      conversationId: "c1",
      status: "paused",
      pending: { toolName: "write", reason: "需要审批" },
    }
    const tasks: ButlerTaskPort = {
      async start() {
        return paused
      },
      async status() {
        return paused
      },
      async list() {
        return [paused]
      },
      async approve() {
        throw new Error("task layer down")
      },
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handleApprovalCallback({
      conversationId: "c1",
      userId: "u1",
      taskId: "t1",
      approved: true,
    })

    expect(result.reply).toContain("审批暂时没提交成功")
  })

  it("still replies when the session store fails", async () => {
    class FailingStore extends MemoryButlerSessionStore {
      override async save(): Promise<void> {
        throw new Error("db down")
      }
    }
    const runtime = new ButlerRuntime({
      model: fakeModel([{ content: "收到" }]),
      store: new FailingStore(),
      clock,
    })

    const rule = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "/help",
    })
    expect(rule.reply).toContain("直接用中文吩咐")

    const agent = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      content: "随便聊聊",
    })
    expect(agent.reply).toBe("收到")
  })

  it("exposes the notice for a paused task", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        status: "paused",
        summary: "写 a.txt",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const notice = await runtime.approvalNotice("t1")
    expect(notice?.actions.map((action) => action.payload)).toEqual(["approve:t1", "reject:t1"])
    expect(await runtime.approvalNotice("missing")).toBeNull()
  })
})

describe("ButlerRuntime retry / diagnose / undo", () => {
  it("retries the latest task bound to the conversation", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "idle" },
      { taskId: "t2", projectId: "p1", conversationId: "c1", status: "failed", summary: "b" },
      { taskId: "t3", projectId: "p1", conversationId: "c2", status: "failed" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/retry",
    })

    expect(result.route).toBe("rule")
    expect(result.rule).toBe("retry")
    expect(result.taskId).toBe("t2")
    expect(tasks.retries).toEqual(["t2"])
    expect(result.reply).toContain("已重新执行任务 t2")
  })

  it("retries an explicit task id", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "failed" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/retry t1",
    })

    expect(result.taskId).toBe("t1")
    expect(result.reply).toContain("已重新执行任务 t1")
  })

  it("explains when there is nothing to retry", async () => {
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks: fakeTasks(), clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "重试",
    })
    expect(result.reply).toContain("当前没有可重试的任务")
  })

  it("reports unknown explicit task ids", async () => {
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks: fakeTasks(), clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/retry nope",
    })
    expect(result.reply).toBe("没有找到任务 nope。")
  })

  it("does not retry a running task", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "running" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/retry",
    })

    expect(result.reply).toContain("正在执行")
    expect(tasks.retries).toHaveLength(0)
  })

  it("does not implicitly approve a paused task", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "paused" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/retry",
    })

    expect(result.reply).toContain("正在等待审批")
    expect(tasks.retries).toHaveLength(0)
    expect(tasks.approvals).toHaveLength(0)
  })

  it("explains when the task layer is missing or has no retry", async () => {
    const withoutTasks = new ButlerRuntime({ model: fakeModel(), clock })
    const missing = await withoutTasks.handle({
      conversationId: "c1",
      userId: "u1",
      content: "/retry",
    })
    expect(missing.reply).toContain("任务层尚未接入")

    const base = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "failed" },
    ])
    const withoutRetry: ButlerTaskPort = {
      start: (input) => base.start(input),
      status: (taskId) => base.status(taskId),
      list: (projectId) => base.list(projectId),
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks: withoutRetry, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/retry t1",
    })
    expect(result.reply).toContain("任务层暂不支持重试")
  })

  it("diagnoses task counts, pending ids and memory wiring", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "running" },
      { taskId: "t2", projectId: "p1", conversationId: "c1", status: "paused" },
      { taskId: "t3", projectId: "p1", conversationId: "c1", status: "failed", error: "boom" },
      { taskId: "t4", projectId: "p1", conversationId: "c1", status: "idle" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, memory: fakeMemory(), clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "/diagnose",
    })

    expect(result.route).toBe("rule")
    expect(result.reply).toContain("【诊断】")
    expect(result.reply).toContain("项目：p1")
    expect(result.reply).toContain("会话：c1")
    expect(result.reply).toContain("执行中 1 / 待审批 1 / 失败 1 / 其他 1")
    expect(result.reply).toContain("待审批：t2")
    expect(result.reply).toContain("boom")
    expect(result.reply).toContain("长期记忆：已接入")
  })

  it("degrades diagnose to a readable line when task lookup fails", async () => {
    const tasks: ButlerTaskPort = {
      async start() {
        throw new Error("unused")
      },
      async status() {
        return null
      },
      async list() {
        throw new Error("list down")
      },
    }
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "诊断一下",
    })

    expect(result.reply).toContain("【诊断】")
    expect(result.reply).toContain("任务层：查询失败")
    expect(result.reply).toContain("长期记忆：未接入")
  })

  it("explains the undo boundary without touching files or tasks", async () => {
    const tasks = fakeTasks([
      { taskId: "t1", projectId: "p1", conversationId: "c1", status: "idle" },
    ])
    const runtime = new ButlerRuntime({ model: fakeModel(), tasks, clock })
    const result = await runtime.handle({
      conversationId: "c1",
      userId: "u1",
      projectId: "p1",
      content: "撤销",
    })

    expect(result.route).toBe("rule")
    expect(result.rule).toBe("undo")
    expect(result.reply).toContain("暂不支持自动撤销")
    expect(result.reply).toContain("git diff")
    expect(tasks.retries).toHaveLength(0)
    expect(tasks.approvals).toHaveLength(0)
  })
})
