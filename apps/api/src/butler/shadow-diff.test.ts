/**
 * Phase 19-H1：双跑 harness。
 *
 * 同一份语料并行跑 butler 轨与 legacy command 轨，产出可逐条归因的 diff：
 *   - `equivalent`：规范化后文案一致；
 *   - `butler-only`：legacy 不处理（该命令已迁入注册表 / 管家轨）；
 *   - `intentional`：已知且已决的差异（Q3 记忆候选化等），登记在 KNOWN_DIFFS；
 *   - `regression`：butler 回复为空或异常而 legacy 正常 —— 必须为 0。
 *
 * legacy loop 轨需要完整 RunEngine，已在 `corpus-baseline.test.ts` 覆盖；
 * 这里只对比确定性的 command 轨，保证差异可解释而不是概率性抖动。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Effect } from "effect"
import type { LLMAdapter } from "@butler/adapters"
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
const CONVERSATION_ID = "c-shadow"

/**
 * 已决差异白名单：key = 语料 id，值 = 差异类别与结论。
 * 新增条目必须同时更新 `docs/plans/active/phase19-butler-preset-2026-12-16/diff-report.md`。
 */
const KNOWN_DIFFS: Readonly<Record<string, "intentional" | "butler-only">> = {
  // Q3：显式记忆候选化，管家轨回执编号而不是直接“已记住”。
  "memory-remember": "intentional",
  "memory-remember-colon": "intentional",
}

function textOnlyModel(): { complete: () => Promise<{ content: string }> } {
  return { complete: async () => ({ content: "好的，我记下了。" }) }
}

function memoryPort(): ButlerMemoryPort {
  return {
    async recordSessionSummary() {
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

/** 只抹掉不影响语义的差异：空白、markdown 装饰。 */
function normalize(reply: string): string {
  return reply
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, "")
    .trim()
}

/**
 * legacy 在本 harness 里缺 store 时的降级文案。
 * 这些回复说明 legacy **没有完成**该命令，不能当作对照基线。
 */
const LEGACY_DEGRADED =
  /^(?:记忆存储不可用|任务存储暂不可用|周报生成失败|没有找到 .*任务或运行记录)/u

type DiffKind = "equivalent" | "butler-only" | "intentional" | "regression"

interface DiffRow {
  readonly id: string
  readonly kind: DiffKind
  readonly butler: string
  readonly legacy: string
}

async function runButler(entry: ButlerCorpusCase): Promise<string> {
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
    userId: "u-shadow",
    projectId: PROJECT_ID,
    content: entry.content,
    ...(entry.pausedTaskId === undefined ? {} : { activeTaskId: entry.pausedTaskId }),
  })
  return result.reply
}

describe("P19-H1 双跑对比：butler vs legacy command", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring

  beforeAll(async () => {
    db = await makeTestDb()
    const bridge = new EventBridge({ db: db.db, workerId: "w-shadow" })
    wiring = makeWiring({
      bridge,
      workerId: "w-shadow",
      runtimeStore: createRuntimeStore(db.db),
      runEngine: new RunEngine(createRuntimeStore(db.db)),
      db: db.db,
      backfillConversation: async () => undefined,
    })
  })

  afterAll(async () => {
    await db.close()
  })

  const adapter: LLMAdapter = {
    complete: () => Effect.succeed({ content: "收到", toolCalls: [], stopReason: "end_turn" }),
  }
  void adapter

  it("每条 command 语料都可归因，且没有回归", async () => {
    const rows: DiffRow[] = []
    for (const entry of BUTLER_COMMAND_CORPUS.filter((item) => item.legacy.stage === "command")) {
      const butlerReply = await runButler(entry)
      const legacy = await tryWechatInboundCommand({
        wiring,
        fromUserId: "u-shadow",
        content: entry.content,
        conversationId: `c-shadow-${entry.id}`,
        env: {},
      })
      const legacyReply = legacy?.reply ?? ""
      const legacyDegraded = LEGACY_DEGRADED.test(legacyReply.trim())
      let kind: DiffKind
      if (butlerReply.trim().length === 0) {
        kind = legacyReply.trim().length > 0 && !legacyDegraded ? "regression" : "equivalent"
      } else if (legacy === null || legacyReply.trim().length === 0 || legacyDegraded) {
        kind = "butler-only"
      } else if (normalize(butlerReply) === normalize(legacyReply)) {
        kind = "equivalent"
      } else {
        kind = KNOWN_DIFFS[entry.id] ?? "regression"
      }
      rows.push({ id: entry.id, kind, butler: butlerReply, legacy: legacyReply })
    }

    // 逐条归因落在报告里；这里只锚定“没有回归”与总量。

    const regressions = rows.filter((row) => row.kind === "regression")
    expect(
      regressions.map((row) => `${row.id}: butler=${row.butler} legacy=${row.legacy}`),
      "双跑出现未归因差异",
    ).toEqual([])

    const summary = {
      total: rows.length,
      equivalent: rows.filter((row) => row.kind === "equivalent").length,
      butlerOnly: rows.filter((row) => row.kind === "butler-only").length,
      intentional: rows.filter((row) => row.kind === "intentional").length,
      regression: regressions.length,
    }
    expect(summary.regression).toBe(0)
    // 指标锚定：改动语料或路由后这里会失败，提示同步 diff-report.md。
    expect(summary.total).toBe(20)
    expect(summary.equivalent + summary.butlerOnly + summary.intentional).toBe(20)
  })
})
