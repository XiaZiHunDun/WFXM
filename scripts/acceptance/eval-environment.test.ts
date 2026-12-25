import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  createEvalAppEnvironment,
  evalMcpManifest,
  evalMcpStubToolNames,
} from "./eval-environment.js"

describe("eval environment", () => {
  it("builds a two-server MCP manifest with capability tool names", () => {
    const manifest = evalMcpManifest()
    expect(manifest.servers.map((server) => server.id)).toEqual(["open_meteo", "github"])
    expect(evalMcpStubToolNames()).toContain("weather_forecast")
    expect(evalMcpStubToolNames()).toContain("list_issues")
  })

  it("boots stub MCP servers and a fixture workspace", async () => {
    const environment = await createEvalAppEnvironment()
    try {
      expect(readFileSync(join(environment.workspaceRoot, "README.md"), "utf8")).toContain(
        "整理发布说明",
      )
      expect(readFileSync(join(environment.workspaceRoot, "README.md"), "utf8")).toContain(
        "github.com/eval-org/eval-project",
      )
      expect(readFileSync(join(environment.workspaceRoot, "package.json"), "utf8")).toContain(
        "eval-project",
      )
      const mcp = environment.app.wiring.mcp
      expect(mcp.servers.map((server) => server.serverId).sort()).toEqual(["github", "open_meteo"])
      const runtimeNames = mcp.runtimeTools.map((tool) => tool.name as string)
      expect(runtimeNames).toContain("mcp_open_meteo_weather_forecast")
      expect(runtimeNames).toContain("mcp_github_list_issues")

      const search = JSON.parse(
        execFileSync(process.execPath, [environment.mailStubPath], {
          input: JSON.stringify({ action: "search", request: { unread: true } }),
          encoding: "utf8",
        }),
      ) as { ok: boolean; messages: Array<{ uid: number; subject: string }> }
      expect(search.ok).toBe(true)
      expect(search.messages.map((mail) => mail.uid)).toContain(101)
      const read = JSON.parse(
        execFileSync(process.execPath, [environment.mailStubPath], {
          input: JSON.stringify({ action: "read", request: { uid: 102 } }),
          encoding: "utf8",
        }),
      ) as { ok: boolean; attachments: Array<{ name: string }> }
      expect(read.attachments[0]?.name).toBe("发票-202612.pdf")

      const calendarStore = environment.app.wiring.calendarStore
      expect(calendarStore).not.toBeNull()
      const events = await calendarStore?.listRange({
        subject: "u-owner",
        fromMs: Date.now() - 24 * 3600 * 1000,
        toMs: Date.now() + 48 * 3600 * 1000,
      })
      expect(events?.map((event) => event.id)).toEqual(environment.calendarEventIds)
      const todos = await environment.app.wiring.todoStore?.listBySubject({
        subject: "u-owner",
        status: "open",
      })
      expect(todos?.map((todo) => todo.title).sort()).toEqual(
        ["买牛奶", "交房租", "预约体检"].sort(),
      )
      const reminders = await environment.app.wiring.reminderStore?.listActiveBySubject({
        subject: "u-owner",
      })
      expect(reminders?.map((reminder) => reminder.content)).toContain("明天上午9点开会")
      const entries = await environment.app.wiring.ledgerStore?.listEntries({
        subject: "u-owner",
      })
      expect(entries?.map((entry) => entry.category)).toContain("餐饮")
      expect(environment.memoryEnabled).toBe(true)
      expect(environment.memoryMode).toBe("embedded")
      expect(environment.memoryPath).toBeNull()
    } finally {
      const root = join(environment.workspaceRoot, "..")
      await environment.close()
      expect(existsSync(root)).toBe(false)
    }
  })
})
