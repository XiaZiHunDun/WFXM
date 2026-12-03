import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { makeTestDb } from "@butler/persistence/testing.js"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createProjectKnowledgeStore, createTaskStore, type TaskRecord } from "@butler/persistence"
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
