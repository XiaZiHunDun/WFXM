/**
 * Phase 19-0：管家层输入基线。
 *
 * 目标不是锁定文案，而是锁住两件事：
 *   1. 每条语料在 `ButlerRuntime` 的路由（rule / agent）与现状一致；
 *   2. 语料自身的覆盖口径（rule / agent / 入口层命令）可被指标锚定。
 *
 * 文案级 diff 记录在 P19-H 的 diff-report 里；这里只做稳定性基线。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createRuntimeStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { ButlerRuntime, MemoryButlerSessionStore } from "@butler/runtime/butler/index.js"
import type { ButlerTaskPort, ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { tryWechatInboundCommand } from "../wechat/inbound-commands.js"
import {
  BUTLER_COMMAND_CORPUS,
  type ButlerCorpusCase,
} from "./__fixtures__/butler-command-corpus.js"

const PROJECT_ID = "WFXM"
const CONVERSATION_ID = "c-corpus"

/** 固定文案模型：不产生工具调用，让 agent 一轮收口。 */
function textOnlyModel(): { complete: () => Promise<{ content: string }> } {
  return { complete: async () => ({ content: "好的，我记下了。" }) }
}

function memoryPort(): ButlerMemoryPort {
  return {
    async recordSessionSummary() {
      /* no-op */
    },
    async rememberUserMemory() {
      /* no-op */
    },
    async recallUserMemory() {
      return [{ title: "用户画像", text: "偏好先结论后细节" }]
    },
  }
}

function taskPort(pausedTaskId: string | undefined): ButlerTaskPort {
  const tasks: ButlerTaskRef[] =
    pausedTaskId === undefined
      ? []
      : [
          {
            taskId: pausedTaskId,
            projectId: PROJECT_ID,
            conversationId: CONVERSATION_ID,
            status: "paused",
            summary: "等待审批",
          },
        ]
  return {
    async start(input) {
      return { taskId: `task-${tasks.length + 1}`, projectId: input.projectId, status: "idle" }
    },
    async status(taskId) {
      return tasks.find((task) => task.taskId === taskId) ?? null
    },
    async list(projectId) {
      return projectId === undefined ? tasks : tasks.filter((task) => task.projectId === projectId)
    },
    async approve(taskId) {
      return tasks.find((task) => task.taskId === taskId) ?? null
    },
    async continue(taskId) {
      return tasks.find((task) => task.taskId === taskId) ?? null
    },
    async retry(taskId) {
      return tasks.find((task) => task.taskId === taskId) ?? null
    },
  }
}

async function runButlerCase(entry: ButlerCorpusCase): Promise<{ route: string; reply: string }> {
  const butler = new ButlerRuntime({
    model: textOnlyModel(),
    tasks: taskPort(entry.pausedTaskId),
    store: new MemoryButlerSessionStore(),
    memory: memoryPort(),
    resolveProjectName: (raw) => (raw === PROJECT_ID ? PROJECT_ID : null),
    clock: () => "2026-12-16T10:00:00.000Z",
    logger: { warn: () => undefined },
  })
  const result = await butler.handle({
    conversationId: CONVERSATION_ID,
    userId: "u-corpus",
    projectId: PROJECT_ID,
    content: entry.content,
    ...(entry.pausedTaskId === undefined ? {} : { activeTaskId: entry.pausedTaskId }),
  })
  return { route: result.route, reply: result.reply }
}

describe("P19-0 管家层输入语料：butler 轨路由基线", () => {
  it.each(BUTLER_COMMAND_CORPUS)("$id → $butlerRoute", async (entry) => {
    const outcome = await runButlerCase(entry)
    expect(outcome.route).toBe(entry.butlerRoute)
    expect(outcome.reply.trim().length).toBeGreaterThan(0)
  })

  it("语料覆盖口径可被指标锚定", () => {
    const metrics = {
      total: BUTLER_COMMAND_CORPUS.length,
      rule: BUTLER_COMMAND_CORPUS.filter((entry) => entry.butlerRoute === "rule").length,
      agent: BUTLER_COMMAND_CORPUS.filter((entry) => entry.butlerRoute === "agent").length,
      entryCommand: BUTLER_COMMAND_CORPUS.filter((entry) => entry.butlerUnmigrated === true).length,
      channelCommand: BUTLER_COMMAND_CORPUS.filter((entry) => entry.legacy.stage === "command")
        .length,
    }
    expect(metrics).toEqual({
      total: 49,
      rule: 20,
      agent: 29,
      entryCommand: 15,
      channelCommand: 20,
    })
  })
})

describe("P19-0 管家层输入语料：渠道命令不回归", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring

  beforeAll(async () => {
    db = await makeTestDb()
    const bridge = new EventBridge({ db: db.db, workerId: "w-corpus" })
    const runtimeStore = createRuntimeStore(db.db)
    wiring = makeWiring({
      bridge,
      workerId: "w-corpus",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
    })
  })

  afterAll(async () => {
    await db.close()
  })

  it.each(BUTLER_COMMAND_CORPUS.filter((entry) => entry.legacy.stage === "command"))(
    "$id → 渠道命令不抛异常",
    async (entry) => {
      const result = await tryWechatInboundCommand({
        wiring,
        fromUserId: "u-corpus",
        content: entry.content,
        conversationId: `c-corpus-cmd-${entry.id}`,
        env: {},
      })
      if (result !== null) expect(result.reply.trim().length).toBeGreaterThan(0)
    },
  )
})
