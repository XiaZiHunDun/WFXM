/**
 * 微信消息模拟验收 — 审计 + 状态。
 *
 * 覆盖：事件流（event_store）写入、任务审批状态落库（task_sessions）、
 * 跨"重启"恢复（同一 PGlite data dir 重开 harness，pending approval 仍可
 * 通过真实任务层恢复执行并落盘）。
 */
import { describe, expect, it, afterAll, beforeAll } from "vitest"
import { eq } from "drizzle-orm"
import { eventStore, taskSessions } from "@butler/persistence/schema.js"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createScriptedTaskRunner } from "../../apps/api/src/acceptance/scripted-task.js"
import { makeAcceptanceApp, sendWechatMessage, textEntry, type AcceptanceApp } from "./harness.js"

const DETACHED_OFF = { BUTLER_V5_DETACHED_TASKS: "0" } as const

describe("acceptance/audit-state (微信审计 + 跨重启恢复)", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp()
  })
  afterAll(async () => {
    await app.close()
  })

  it("入站 → eventStore 写入 ConversationStarted 行（事件流不断）", async () => {
    app.setFixtures({ plan: [textEntry("audit event ok")] })
    const res = await sendWechatMessage(app, {
      content: "帮我记录一下 audit 事件",
      conversationId: "c-audit-event-store",
    })
    expect(res.status).toBe(201)
    expect(res.conversationId).toBeTypeOf("string")

    const streamId = res.conversationId as string
    const rows = await app.db.select().from(eventStore).where(eq(eventStore.streamId, streamId))
    expect(rows.length).toBeGreaterThan(0)
    // 至少一条 ConversationStarted 事件
    const started = rows.filter((r) => r.eventType === "ConversationStarted")
    expect(started.length).toBeGreaterThan(0)
    // 全部事件都带 correlationId 与 actor（事件流 schema 不变量）
    for (const r of rows) {
      expect(r.correlationId).toBeTypeOf("string")
      expect(r.actorKind).toBeTypeOf("string")
      expect(r.actorId).toBeTypeOf("string")
    }
  }, 30_000)

  it("任务审批产物落 task_sessions：暂停时记录 pending_step，确认后清空并完成", async () => {
    const taskApp = await makeAcceptanceApp({
      overrides: DETACHED_OFF,
      createTaskRunner: (wiring) =>
        createScriptedTaskRunner({
          db: wiring.db,
          steps: [
            {
              tools: [
                {
                  id: "call-audit-write",
                  name: "write",
                  args: { path: "audit-task.txt", content: "audited" },
                },
              ],
            },
            { text: "审计任务已写入 audit-task.txt" },
          ],
        }),
    })
    try {
      const convId = "c-audit-task-sessions"
      const first = await sendWechatMessage(taskApp, {
        content: "/new 写文件 audit-task.txt",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("需要确认")

      const pendingRows = await taskApp.db.select().from(taskSessions)
      expect(pendingRows).toHaveLength(1)
      expect(pendingRows[0]?.status).toBe("paused")
      expect(pendingRows[0]?.pendingStep).toMatchObject({
        toolName: "write",
        args: { path: "audit-task.txt", content: "audited" },
      })
      const snapshot = pendingRows[0]?.snapshot as
        { readonly conversationId?: string; readonly userId?: string } | undefined
      expect(snapshot?.conversationId).toBe(convId)
      expect(snapshot?.userId).toBe("u-owner")

      const approved = await sendWechatMessage(taskApp, { content: "确认", conversationId: convId })
      expect(approved.status).toBe(201)
      expect(approved.reply).toContain("已确认")
      expect(readFileSync(join(taskApp.workspaceRoot, "audit-task.txt"), "utf8")).toBe("audited")

      const doneRows = await taskApp.db.select().from(taskSessions)
      expect(doneRows[0]?.status).toBe("idle")
      expect(doneRows[0]?.pendingStep).toBeNull()
      const doneSnapshot = doneRows[0]?.snapshot as { readonly lastReply?: string } | undefined
      expect(doneSnapshot?.lastReply).toContain("审计任务已写入")
    } finally {
      await taskApp.close()
    }
  }, 60_000)

  it("跨「重启」：close harness → 同 PGlite data dir 重开 → pending approval 仍可恢复并落盘", async () => {
    // 共享 PGlite dir + 工作区，模拟"进程崩溃后重新启动"。
    const sharedDir = mkdtempSync(join(tmpdir(), "wb-accept-restart-"))
    const sharedWorkspace = mkdtempSync(join(tmpdir(), "wb-accept-restart-ws-"))
    const convId = "c-audit-restart"
    const restartPath = join(sharedWorkspace, "restart.txt")

    const appA = await makeAcceptanceApp({
      pgliteDataDir: sharedDir,
      workspaceRoot: sharedWorkspace,
      overrides: DETACHED_OFF,
      createTaskRunner: (wiring) =>
        createScriptedTaskRunner({
          db: wiring.db,
          steps: [
            {
              tools: [
                {
                  id: "call-restart-write",
                  name: "write",
                  args: { path: "restart.txt", content: "survive restart" },
                },
              ],
            },
          ],
        }),
    })
    try {
      const first = await sendWechatMessage(appA, {
        content: "/new 写文件 restart.txt",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("需要确认")
      expect(existsSync(restartPath)).toBe(false)
      const rowsA = await appA.db.select().from(taskSessions)
      expect(rowsA[0]?.status).toBe("paused")
      expect(rowsA[0]?.pendingStep).not.toBeNull()

      // 模拟「重启」：close A → 新建 B 同 data dir / 同工作区
      await appA.close()

      const appB = await makeAcceptanceApp({
        pgliteDataDir: sharedDir,
        workspaceRoot: sharedWorkspace,
        overrides: DETACHED_OFF,
        createTaskRunner: (wiring) =>
          createScriptedTaskRunner({
            db: wiring.db,
            steps: [{ text: "重启后写入完成" }],
          }),
      })
      try {
        // 重启后待审批状态仍在库里，未被恢复扫描误清
        const rowsB = await appB.db.select().from(taskSessions)
        expect(rowsB[0]?.status).toBe("paused")
        expect(rowsB[0]?.pendingStep).not.toBeNull()

        const approved = await sendWechatMessage(appB, {
          content: "确认",
          conversationId: convId,
        })
        expect(approved.status).toBe(201)
        expect(approved.reply).toContain("已确认")
        expect(approved.reply).toContain("重启后写入完成")
        expect(readFileSync(restartPath, "utf8")).toBe("survive restart")

        const doneRows = await appB.db.select().from(taskSessions)
        expect(doneRows[0]?.status).toBe("idle")
        expect(doneRows[0]?.pendingStep).toBeNull()
      } finally {
        await appB.close()
      }
    } finally {
      rmSync(sharedDir, { recursive: true, force: true })
      rmSync(sharedWorkspace, { recursive: true, force: true })
    }
  }, 60_000)
})
