import { describe, expect, it, vi } from "vitest"
import type { CapabilityManifest, CapabilityRecord } from "@butler/domain/capability.js"
import type { McpToolBundle } from "./bootstrap.js"
import { createMcpSupervisor } from "./supervisor.js"

const base: McpToolBundle = {
  runtimeTools: [],
  llmTools: [],
  mode: "off",
  discovered: [],
  servers: [],
  serverIdByCapability: {},
}

function manifest(
  serverId: string,
  url = `https://${serverId}.example.com/mcp`,
): CapabilityManifest {
  return {
    schemaVersion: 1,
    kind: "mcp",
    name: serverId,
    version: "1.0.0",
    description: serverId,
    exposure: "task",
    mcp: { serverId, transport: "http", url, tools: [{ name: "echo" }] },
  }
}

function bundle(serverId: string, close = vi.fn()): McpToolBundle {
  return {
    runtimeTools: [{ name: `mcp_${serverId}_echo` } as never],
    llmTools: [],
    mode: "http",
    discovered: [{ name: "echo" }],
    servers: [{ serverId, mode: "http", discovered: [{ name: "echo" }] }],
    serverIdByCapability: { [`mcp_${serverId}_echo`]: serverId },
    close,
  }
}

function record(source: CapabilityManifest): CapabilityRecord {
  return {
    id: `mcp:${source.name}`,
    kind: "mcp",
    name: source.name,
    version: source.version,
    description: source.description,
    source: { kind: "inline", content: "{}" },
    scope: { kind: "project", projectId: "DemoPilot" },
    status: "enabled",
    exposure: "task",
    manifest: source,
    digest: "d",
    installedAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    installedBy: "owner",
  }
}

describe("McpSupervisor", () => {
  it("installs, merges and removes a dynamic server", async () => {
    const close = vi.fn()
    const bootstrap = vi.fn(async (serverId: string) => bundle(serverId, close))
    const supervisor = createMcpSupervisor({ env: {}, base, bootstrap: bootstrap as never })

    await supervisor.install(manifest("alpha"), { kind: "project", projectId: "A" })
    expect(bootstrap).toHaveBeenCalledWith(
      "alpha",
      {},
      expect.objectContaining({
        skipConsent: true,
        namespaced: true,
        connection: expect.objectContaining({ kind: "http" }),
      }),
    )
    const current = supervisor.current()
    expect(current.runtimeTools.map((tool) => tool.name)).toContain("mcp_alpha_echo")
    expect(current.serverIdByCapability["mcp_alpha_echo"]).toBe("alpha")

    await supervisor.remove("alpha")
    expect(close).toHaveBeenCalled()
    expect(supervisor.current().runtimeTools).toHaveLength(0)
  })

  it("replaces a server with the same id and closes the old transport", async () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const closures = [firstClose, secondClose]
    const bootstrap = vi.fn(async (serverId: string) =>
      bundle(serverId, closures.shift() ?? vi.fn()),
    )
    const supervisor = createMcpSupervisor({ env: {}, base, bootstrap: bootstrap as never })

    await supervisor.install(manifest("alpha"), { kind: "project", projectId: "A" })
    await supervisor.install(manifest("alpha", "https://other.example.com/mcp"), {
      kind: "project",
      projectId: "A",
    })
    expect(firstClose).toHaveBeenCalled()
    expect(secondClose).not.toHaveBeenCalled()
    await supervisor.close()
    expect(secondClose).toHaveBeenCalled()
  })

  it("scopes dynamic servers to their project", async () => {
    const bootstrap = vi.fn(async (serverId: string) => bundle(serverId))
    const supervisor = createMcpSupervisor({ env: {}, base, bootstrap: bootstrap as never })

    await supervisor.install(manifest("alpha"), { kind: "project", projectId: "A" })
    await supervisor.install(manifest("beta"), { kind: "project", projectId: "B" })
    await supervisor.install(manifest("shared"), { kind: "global" })

    const names = (projectId?: string) =>
      supervisor.bundleFor(projectId).runtimeTools.map((tool) => tool.name)
    expect(names("A")).toEqual(["mcp_alpha_echo", "mcp_shared_echo"])
    expect(names("B")).toEqual(["mcp_beta_echo", "mcp_shared_echo"])
    expect(names()).toEqual(["mcp_shared_echo"])
    expect(supervisor.current().runtimeTools).toHaveLength(3)
  })

  it("reloads only enabled records and reports failures", async () => {
    const bootstrap = vi.fn(async (serverId: string) => {
      if (serverId === "broken") throw new Error("boom")
      return bundle(serverId)
    })
    const supervisor = createMcpSupervisor({ env: {}, base, bootstrap: bootstrap as never })
    const errors = await supervisor.reload([
      record(manifest("alpha")),
      record(manifest("broken")),
      { ...record(manifest("disabled")), status: "disabled" },
    ])
    expect(bootstrap).toHaveBeenCalledTimes(2)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("broken")
    expect(supervisor.current().runtimeTools.map((tool) => tool.name)).toEqual(["mcp_alpha_echo"])
  })

  it("reports connection status and reconnects a failed server", async () => {
    let fail = true
    const bootstrap = vi.fn(async (serverId: string) => {
      if (fail) throw new Error("boom")
      return bundle(serverId)
    })
    const supervisor = createMcpSupervisor({ env: {}, base, bootstrap: bootstrap as never })

    const errors = await supervisor.reload([record(manifest("alpha"))])
    expect(errors).toHaveLength(1)
    expect(supervisor.status()).toEqual([
      {
        serverId: "alpha",
        scope: { kind: "project", projectId: "DemoPilot" },
        connected: false,
        toolCount: 0,
        lastError: "boom",
      },
    ])

    fail = false
    await supervisor.reconnect("alpha")
    const [status] = supervisor.status()
    expect(status).toMatchObject({ serverId: "alpha", connected: true, toolCount: 1 })
    expect(status?.lastError).toBeUndefined()
    await expect(supervisor.reconnect("missing")).rejects.toThrow("未知")
  })

  it("surfaces a failed connection instead of silently merging nothing", async () => {
    const supervisor = createMcpSupervisor({
      env: {},
      base,
      bootstrap: (async () => base) as never,
    })
    await expect(
      supervisor.install(manifest("alpha"), { kind: "project", projectId: "A" }),
    ).rejects.toThrow("未连接成功")
  })
})
