/**
 * 验收：`/待办` + `/运行` 后台任务完成后的主动通知 mock outbox。
 *
 * 用脚本化任务层 runner 替代真实模型，走真实入站命令、任务存储、后台运行与
 * 通知出口，验证 outbox 内出现【待办…】通知；不依赖真实 LLM / 微信。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createScriptedTaskRunner } from "../../apps/api/src/acceptance/scripted-task.js"
import { makeAcceptanceApp, sendWechatMessage, type AcceptanceApp } from "./harness.js"

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readOutbox(path: string): { to?: string; text?: string }[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { to?: string; text?: string })
  } catch {
    return []
  }
}

describe("acceptance/notify-outbox（/待办 运行完成后主动通知）", () => {
  let app: AcceptanceApp
  let workspaceRoot: string
  let outbox: string

  beforeAll(async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), "notify-outbox-ws-"))
    outbox = join(workspaceRoot, "outbox.jsonl")
    app = await makeAcceptanceApp({
      workspaceRoot,
      overrides: {
        BUTLER_V5_PROJECT_ROOTS: JSON.stringify({ wechat: workspaceRoot }),
        BUTLER_V5_TASK_RUN_ASYNC: "1",
        BUTLER_V5_RUN_NOTIFY_ENABLED: "1",
        BUTLER_V5_RUN_NOTIFY_MOCK_OUTBOX: outbox,
      },
      createTaskRunner: (wiring) =>
        createScriptedTaskRunner({
          db: wiring.db,
          steps: [{ text: "已完成通知验收" }],
        }),
    })
  })

  afterAll(async () => {
    await app.close()
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it("writes a task completion notification to the mock outbox", async () => {
    const added = await sendWechatMessage(app, {
      content: "/待办 新增 整理周报 | 只回复完成",
    })
    expect(added.status).toBe(201)
    expect(added.reply).toContain("已添加待办")
    const token = /([0-9a-f]{8})/.exec(added.reply ?? "")?.[1]
    expect(token).toBeTruthy()

    const run = await sendWechatMessage(app, { content: `/运行 ${token}` })
    expect(run.status).toBe(201)
    expect(run.reply).toContain("后台运行")

    const deadline = Date.now() + 20_000
    let match: { to?: string; text?: string } | undefined
    while (Date.now() < deadline) {
      match = readOutbox(outbox).find(
        (row) => row.to === "u-owner" && String(row.text ?? "").includes("【待办"),
      )
      if (match !== undefined) break
      await sleep(100)
    }
    expect(match).toBeDefined()
    expect(match?.text).toContain("整理周报")
  }, 30_000)
})
