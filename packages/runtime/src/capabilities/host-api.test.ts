import { describe, expect, it, vi } from "vitest"
import { createDeclarativePluginContext } from "./host-api.js"

describe("createDeclarativePluginContext", () => {
  it("registers capabilities and disposes them", () => {
    const audit = vi.fn(async () => undefined)
    const { context, sink } = createDeclarativePluginContext({
      plugin: { name: "combo", version: "1.0.0" },
      audit,
    })
    const disposeTool = context.tools.register({
      name: "hello",
      description: "hello",
      parameters: { type: "object" },
    })
    context.skills.register({ name: "review", description: "review", body: "步骤" })
    context.mcp.registerServer({ server: { id: "srv", transport: "http", url: "https://x" } })

    expect(sink.tools.map((tool) => tool.name)).toEqual(["hello"])
    expect(sink.skills).toHaveLength(1)
    expect(sink.mcpServers).toHaveLength(1)

    disposeTool()
    expect(sink.tools).toHaveLength(0)
    void context.audit.emit("installed", { name: "combo" })
    expect(audit).toHaveBeenCalledWith({ action: "plugin.installed", detail: { name: "combo" } })
  })

  it("isolates storage per plugin", async () => {
    const storage = new Map<string, unknown>()
    const a = createDeclarativePluginContext({ plugin: { name: "a", version: "1" }, storage })
    const b = createDeclarativePluginContext({ plugin: { name: "b", version: "1" }, storage })
    await a.context.storage.set("k", 1)
    expect(await a.context.storage.get("k")).toBe(1)
    expect(await b.context.storage.get("k")).toBeUndefined()
  })
})
