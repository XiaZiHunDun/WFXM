import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { makeTestDb } from "@butler/persistence/testing.js"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import {
  createProjectKnowledgeStore,
  createTaskStore,
  DrizzlePiTaskSessionStore,
  type TaskRecord,
} from "@butler/persistence"
import type { PiTaskSessionRecord } from "@butler/ports/core/pi-task-session.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { tryWechatDetailCommand } from "./detail-command.js"

const SUBJECT = "u-detail"

async function appendAssistantReply(
  bridge: EventBridge,
  conversationId: string,
  content: string,
): Promise<void> {
  await bridge.appendConversationEvent({
    streamId: conversationId,
    eventId: randomUUID(),
    eventType: "AssistantMessageProduced",
    correlationId: randomUUID(),
    actor: { kind: "agent", id: "test-agent" },
    event: { _tag: "AssistantMessageProduced", content },
  })
}

describe("tryWechatDetailCommand (/详情)", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let bridge: EventBridge
  let wiring: Wiring

  beforeEach(async () => {
    db = await makeTestDb()
    bridge = new EventBridge({ db: db.db, workerId: "detail-cmd-test" })
    const runtimeStore = createRuntimeStore(db.db)
    wiring = makeWiring({
      bridge,
      workerId: "detail-cmd-test",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      projectKnowledgeStore: createProjectKnowledgeStore(db.db),
      taskStore: createTaskStore(db.db),
    })
  })

  afterEach(async () => {
    await db.close()
  })

  async function seedConversation(conversationId: string, subject = SUBJECT): Promise<void> {
    await wiring.runtimeStore.createConversationWithUserMessage({
      conversationId,
      messageId: randomUUID(),
      subject,
      content: { text: "seed" },
      triggerSource: "channel",
      idempotencyKey: `seed-${conversationId}`,
      createdAt: new Date(),
    })
  }

  it("非 /详情 指令不接管", async () => {
    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: "/待办",
    })
    expect(result).toBeNull()
  })

  it("缺 id 返回用法", async () => {
    const result = await tryWechatDetailCommand({ wiring, fromUserId: SUBJECT, content: "/详情" })
    expect(result?.reply).toContain("用法")
  })

  it("按任务短 id 回查完整回复", async () => {
    const taskId = randomUUID()
    await wiring.taskStore?.create({
      id: taskId,
      subject: SUBJECT,
      title: "修复登录超时",
      goal: "修复登录超时",
      status: "done",
      conversationId: "c-task-detail",
      procedureId: null,
      procedureStepIndex: null,
      createdAt: 0,
      updatedAt: 0,
    } satisfies TaskRecord)
    const full = "完整回复：\n1. 改了 login.ts\n2. 测试 18 通过 / 0 失败"
    await appendAssistantReply(bridge, "c-task-detail", full)

    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${taskId.slice(0, 8)}`,
    })
    expect(result?.reply).toContain("【详情")
    expect(result?.reply).toContain("修复登录超时")
    expect(result?.reply).toContain(full)
    expect(result?.traces).toContain("wechat-detail: task")
  })

  async function seedPiTask(
    overrides: Partial<PiTaskSessionRecord["snapshot"]> & {
      readonly taskId?: string
      readonly cwd?: string
    } = {},
  ): Promise<string> {
    const store = new DrizzlePiTaskSessionStore(db.db)
    const taskId = overrides.taskId ?? "task-433c155b65cb23fb9243"
    const cwd = overrides.cwd ?? "/tmp/lingwen-dev"
    await store.save({
      taskId,
      projectId: "LingWen1",
      cwd,
      status: "idle",
      snapshot: {
        version: 1,
        systemPrompt: "",
        messages: [],
        summary: "只读分析 find-replace.js",
        lastReply: "任务层完整回复",
        userId: SUBJECT,
        conversationId: "c-lingwen-detail",
        ...overrides,
      },
      pendingStep: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    })
    return taskId
  }

  it("按任务层完整 id 与短 id 回查完整回复", async () => {
    const full = `完整回复：\n1. 作用范围四类\n2. 区分大小写的字面量匹配\n${"要点".repeat(220)}`
    const taskId = await seedPiTask({
      lastReply: `${full}\n路径 /tmp/lingwen-dev/src/find-replace.js`,
    })

    const byFull = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${taskId}`,
    })
    expect(byFull?.reply).toContain("【详情 task-433】")
    expect(byFull?.reply).toContain("只读分析 find-replace.js")
    expect(byFull?.reply).toContain(full)
    expect(byFull?.reply).toContain("项目目录/src/find-replace.js")
    expect(byFull?.reply).not.toContain("/tmp/lingwen-dev")
    expect(byFull?.traces).toContain("wechat-detail: task")

    const byShort = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${taskId.slice(0, 8)}`,
    })
    expect(byShort?.reply).toContain(full)
  })

  it("不允许查看他人的任务层任务", async () => {
    const taskId = await seedPiTask({
      userId: "someone-else",
      lastReply: "别人的任务层完整回复",
    })
    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${taskId}`,
    })
    expect(result?.reply).not.toContain("别人的任务层完整回复")
    expect(result?.traces).toContain("wechat-detail: not-found")
  })

  it("旧任务层任务缺少 userId 时按会话归属校验", async () => {
    const taskId = await seedPiTask({
      userId: undefined,
      conversationId: "c-legacy-owner",
      lastReply: "旧任务完整回复",
    })
    const allowed = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      conversationId: "c-legacy-owner",
      content: `/详情 ${taskId}`,
    })
    expect(allowed?.reply).toContain("旧任务完整回复")

    const denied = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      conversationId: "c-other-conversation",
      content: `/详情 ${taskId}`,
    })
    expect(denied?.reply).not.toContain("旧任务完整回复")
    expect(denied?.traces).toContain("wechat-detail: not-found")
  })

  it("任务层任务没有回复时提示完整回复不可用", async () => {
    const taskId = await seedPiTask({ lastReply: undefined })
    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${taskId}`,
    })
    expect(result?.reply).toContain("【详情 task-433】")
    expect(result?.reply).toContain("完整回复已不可用")
  })

  it("按 run id 回查完整回复", async () => {
    const runId = randomUUID()
    await seedConversation("c-run-detail")
    await wiring.runtimeStore.createRun({
      id: runId,
      conversationId: "c-run-detail",
      parentRunId: null,
      triggerSource: "channel",
      idempotencyKey: "idem-run-detail",
      subject: SUBJECT,
      goal: "整理测试报告",
      budget: {},
      deadline: null,
      createdAt: new Date(),
    })
    const full = "报告全文：测试 18 通过 / 0 失败"
    await appendAssistantReply(bridge, "c-run-detail", full)

    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${runId}`,
    })
    expect(result?.reply).toContain("整理测试报告")
    expect(result?.reply).toContain(full)
    expect(result?.traces).toContain("wechat-detail: run")
  })

  it("子代理 run 回退到父 run 的会话取全文", async () => {
    const parentId = randomUUID()
    await seedConversation("c-parent-detail")
    await seedConversation("c-child-detail")
    await wiring.runtimeStore.createRun({
      id: parentId,
      conversationId: "c-parent-detail",
      parentRunId: null,
      triggerSource: "channel",
      idempotencyKey: "idem-parent",
      subject: SUBJECT,
      goal: "主任务",
      budget: {},
      deadline: null,
      createdAt: new Date(),
    })
    const childId = randomUUID()
    await wiring.runtimeStore.createRun({
      id: childId,
      conversationId: "c-child-detail",
      parentRunId: parentId,
      triggerSource: "channel",
      idempotencyKey: "idem-child",
      subject: SUBJECT,
      goal: "子代理任务",
      budget: {},
      deadline: null,
      createdAt: new Date(),
    })
    const full = "子代理完整回复：报告已生成"
    await appendAssistantReply(bridge, "c-parent-detail", full)

    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${childId}`,
    })
    expect(result?.reply).toContain(full)
  })

  it("不允许查看他人的 run", async () => {
    const runId = randomUUID()
    await seedConversation("c-other-detail", "someone-else")
    await wiring.runtimeStore.createRun({
      id: runId,
      conversationId: "c-other-detail",
      parentRunId: null,
      triggerSource: "channel",
      idempotencyKey: "idem-other",
      subject: "someone-else",
      goal: "别人的任务",
      budget: {},
      deadline: null,
      createdAt: new Date(),
    })
    await appendAssistantReply(bridge, "c-other-detail", "别人的完整回复")

    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: `/详情 ${runId}`,
    })
    expect(result?.reply).not.toContain("别人的完整回复")
    expect(result?.traces).toContain("wechat-detail: not-found")
  })

  it("未知 id 返回未找到与用法", async () => {
    const result = await tryWechatDetailCommand({
      wiring,
      fromUserId: SUBJECT,
      content: "/详情 nope-1234",
    })
    expect(result?.reply).toContain("没有找到")
    expect(result?.reply).toContain("用法")
  })
})
