/**
 * 验收：任务层审批整链（当前 C 入口架构）。
 *
 * 旧验收在入口直接执行 `write_file`（P19-C 已退役），这里把同一批关键链路
 * 接回真实任务层：`/new` → 真实 `PiTaskRunner`（脚本化 streamFn）→ 任务层
 * 真实原生工具 → 审批暂停 → 微信「确认 / 拒绝 / 审批卡片载荷」→ 文件落盘
 * 与否 → 任务终态。全程走真实 `/v1/wechat/inbound`、真实 Drizzle 任务会话
 * 存储与真实临时工作区，不调真模型、不联网、不改宿主机。
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { taskSessions } from "@butler/persistence/schema.js"
import {
  createScriptedTaskRunner,
  type ScriptedTaskStep,
} from "../../apps/api/src/acceptance/scripted-task.js"
import { makeAcceptanceApp, sendWechatMessage, textEntry, type AcceptanceApp } from "./harness.js"

const DETACHED_OFF = { BUTLER_V5_DETACHED_TASKS: "0" } as const

async function makeTaskApp(
  steps: readonly ScriptedTaskStep[],
  overrides: Readonly<Record<string, string>> = {},
): Promise<AcceptanceApp> {
  return makeAcceptanceApp({
    overrides: { ...DETACHED_OFF, ...overrides },
    createTaskRunner: (wiring) => createScriptedTaskRunner({ db: wiring.db, steps }),
  })
}

async function taskRows(app: AcceptanceApp) {
  return app.db.select().from(taskSessions)
}

describe("acceptance/task-approval (任务层审批整链)", () => {
  it("「确认」整链：/new 写文件 → 暂停待确认 → 确认 → 真实落盘 → 任务完成；重复确认不重跑", async () => {
    const app = await makeTaskApp([
      {
        tools: [
          {
            id: "call-write-1",
            name: "write",
            args: { path: "notes.txt", content: "hello from acceptance" },
          },
        ],
      },
      { text: "已写入 notes.txt" },
    ])
    try {
      const convId = "c-task-approval-approve"
      const notesPath = join(app.workspaceRoot, "notes.txt")

      const first = await sendWechatMessage(app, {
        content: "/new 写文件 notes.txt，内容是 hello from acceptance",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("需要确认")
      expect(first.reply).toContain("回复「确认」继续")
      expect(existsSync(notesPath)).toBe(false)

      const pausedRows = await taskRows(app)
      expect(pausedRows).toHaveLength(1)
      expect(pausedRows[0]?.status).toBe("paused")
      expect(pausedRows[0]?.pendingStep).toMatchObject({
        toolName: "write",
        args: { path: "notes.txt", content: "hello from acceptance" },
      })

      const approved = await sendWechatMessage(app, { content: "确认", conversationId: convId })
      expect(approved.status).toBe(201)
      expect(approved.reply).toContain("已确认")
      expect(approved.reply).toContain("已写入 notes.txt")
      expect(readFileSync(notesPath, "utf8")).toBe("hello from acceptance")

      const doneRows = await taskRows(app)
      expect(doneRows[0]?.status).toBe("idle")
      expect(doneRows[0]?.pendingStep).toBeNull()

      const duplicated = await sendWechatMessage(app, { content: "确认", conversationId: convId })
      expect(duplicated.status).toBe(201)
      expect(duplicated.reply).toContain("没有待确认")
      expect(readFileSync(notesPath, "utf8")).toBe("hello from acceptance")
      expect((await taskRows(app))[0]?.status).toBe("idle")
    } finally {
      await app.close()
    }
  }, 60_000)

  it("「拒绝」整链：审批拒绝后文件不落盘、任务 closed，再发「确认」不会复活", async () => {
    const app = await makeTaskApp([
      {
        tools: [
          {
            id: "call-write-deny",
            name: "write",
            args: { path: "denied.txt", content: "must not be written" },
          },
        ],
      },
      { text: "不应执行到这里" },
    ])
    try {
      const convId = "c-task-approval-deny"
      const deniedPath = join(app.workspaceRoot, "denied.txt")

      const first = await sendWechatMessage(app, {
        content: "/new 写文件 denied.txt",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("需要确认")
      expect(existsSync(deniedPath)).toBe(false)

      const denied = await sendWechatMessage(app, { content: "拒绝", conversationId: convId })
      expect(denied.status).toBe(201)
      expect(denied.reply).toContain("已拒绝")
      expect(existsSync(deniedPath)).toBe(false)
      const closedRows = await taskRows(app)
      expect(closedRows[0]?.status).toBe("closed")
      expect(closedRows[0]?.pendingStep).toBeNull()

      const confirmAgain = await sendWechatMessage(app, {
        content: "确认",
        conversationId: convId,
      })
      expect(confirmAgain.status).toBe(201)
      expect(confirmAgain.reply).toContain("没有待确认")
      expect(existsSync(deniedPath)).toBe(false)
      expect((await taskRows(app))[0]?.status).toBe("closed")
    } finally {
      await app.close()
    }
  }, 60_000)

  it("任务层 bash 写命令：重定向需审批，确认后真实执行落盘", async () => {
    const app = await makeTaskApp(
      [
        {
          tools: [
            {
              id: "call-bash-write",
              name: "bash",
              args: { command: "echo bash-ok > bash-out.txt" },
            },
          ],
        },
        { text: "命令已执行" },
      ],
      { BUTLER_V5_SANDBOX: "none" },
    )
    try {
      const convId = "c-task-approval-bash"
      const outPath = join(app.workspaceRoot, "bash-out.txt")

      const first = await sendWechatMessage(app, {
        content: "/new 用命令生成 bash-out.txt",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("需要确认")
      expect(existsSync(outPath)).toBe(false)

      const approved = await sendWechatMessage(app, { content: "确认", conversationId: convId })
      expect(approved.status).toBe(201)
      expect(approved.reply).toContain("已确认")
      expect(readFileSync(outPath, "utf8").trim()).toBe("bash-ok")
      expect((await taskRows(app))[0]?.status).toBe("idle")
    } finally {
      await app.close()
    }
  }, 60_000)

  it("审批卡片载荷 approve:<taskId>：绕过文本规则直接恢复任务并落盘", async () => {
    const app = await makeTaskApp([
      {
        tools: [
          {
            id: "call-card-write",
            name: "write",
            args: { path: "card.txt", content: "approved via card" },
          },
        ],
      },
      { text: "卡片审批写入完成" },
    ])
    try {
      const convId = "c-task-approval-card"
      const cardPath = join(app.workspaceRoot, "card.txt")

      const first = await sendWechatMessage(app, {
        content: "/new 写文件 card.txt",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("需要确认")
      const paused = (await taskRows(app))[0]
      expect(paused?.status).toBe("paused")

      const approved = await sendWechatMessage(app, {
        content: "",
        approvalPayload: `approve:${paused?.taskId ?? ""}`,
        conversationId: convId,
      })
      expect(approved.status).toBe(201)
      expect(approved.reply).toContain("已确认")
      expect(readFileSync(cardPath, "utf8")).toBe("approved via card")
      expect((await taskRows(app))[0]?.status).toBe("idle")
    } finally {
      await app.close()
    }
  }, 60_000)

  it("待审批任务不会被同一会话的普通入站消息绕过：不执行写入，任务保持 paused", async () => {
    const app = await makeTaskApp([
      {
        tools: [
          {
            id: "call-write-race",
            name: "write",
            args: { path: "race.txt", content: "must wait for approval" },
          },
        ],
      },
      { text: "已写入 race.txt" },
    ])
    try {
      const convId = "c-task-approval-no-bypass"
      const racePath = join(app.workspaceRoot, "race.txt")
      const first = await sendWechatMessage(app, {
        content: "/new 写文件 race.txt",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("需要确认")

      app.setFixtures({ plan: [textEntry("先处理你的新消息")] })
      const other = await sendWechatMessage(app, {
        content: "顺便帮我看看别的事情",
        conversationId: convId,
      })
      expect(other.status).toBe(201)
      expect(other.reply).toContain("先处理你的新消息")
      expect(existsSync(racePath)).toBe(false)
      const rows = await taskRows(app)
      expect(rows[0]?.status).toBe("paused")
      expect(rows[0]?.pendingStep).not.toBeNull()
    } finally {
      await app.close()
    }
  }, 60_000)

  it("撤销边界：任务层写入后「撤销刚才」/「/undo」说明不支持自动撤销，/undo <path> 不谎称已还原", async () => {
    const app = await makeTaskApp([
      {
        tools: [
          {
            id: "call-write-undo",
            name: "write",
            args: { path: "undo-notes.txt", content: "after" },
          },
        ],
      },
      { text: "已写入 undo-notes.txt" },
    ])
    try {
      const convId = "c-task-approval-undo"
      const undoPath = join(app.workspaceRoot, "undo-notes.txt")
      const first = await sendWechatMessage(app, {
        content: "/new 写文件 undo-notes.txt",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      const approved = await sendWechatMessage(app, { content: "确认", conversationId: convId })
      expect(approved.status).toBe(201)
      expect(readFileSync(undoPath, "utf8")).toBe("after")

      const undoWord = await sendWechatMessage(app, {
        content: "撤销刚才",
        conversationId: convId,
      })
      expect(undoWord.status).toBe(201)
      expect(undoWord.reply).toContain("暂不支持自动撤销")
      expect(readFileSync(undoPath, "utf8")).toBe("after")

      const undoSlash = await sendWechatMessage(app, {
        content: "/undo",
        conversationId: convId,
      })
      expect(undoSlash.status).toBe(201)
      expect(undoSlash.reply).toContain("暂不支持自动撤销")
      expect(readFileSync(undoPath, "utf8")).toBe("after")

      const undoPathCmd = await sendWechatMessage(app, {
        content: "/undo undo-notes.txt",
        conversationId: convId,
      })
      expect(undoPathCmd.status).toBe(201)
      expect(undoPathCmd.reply).toMatch(/无 .* 的撤销记录|没有可撤销/)
      expect(undoPathCmd.reply).not.toContain("已还原")
      expect(readFileSync(undoPath, "utf8")).toBe("after")
    } finally {
      await app.close()
    }
  }, 60_000)
})
