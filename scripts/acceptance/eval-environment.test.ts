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
      const mcp = environment.app.wiring.mcp
      expect(mcp.servers.map((server) => server.serverId).sort()).toEqual(["github", "open_meteo"])
      const runtimeNames = mcp.runtimeTools.map((tool) => tool.name as string)
      expect(runtimeNames).toContain("mcp_open_meteo_weather_forecast")
      expect(runtimeNames).toContain("mcp_github_list_issues")
    } finally {
      const root = join(environment.workspaceRoot, "..")
      await environment.close()
      expect(existsSync(root)).toBe(false)
    }
  })
})
