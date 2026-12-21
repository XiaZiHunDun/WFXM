import { describe, expect, it } from "vitest"
import {
  buildMcpCapabilityManifest,
  normalizeMcpTransport,
  parseMcpServersConfig,
} from "./mcp-servers.js"

describe("normalizeMcpTransport", () => {
  it("normalizes common transport aliases and rejects unknown values", () => {
    expect(normalizeMcpTransport("streamable-http")).toBe("http")
    expect(normalizeMcpTransport("streamablehttp")).toBe("http")
    expect(normalizeMcpTransport("HTTP")).toBe("http")
    expect(normalizeMcpTransport("sse")).toBe("sse")
    expect(normalizeMcpTransport("stdio")).toBe("stdio")
    expect(normalizeMcpTransport("websocket")).toBeNull()
    expect(normalizeMcpTransport(undefined)).toBeNull()
  })
})

describe("buildMcpCapabilityManifest", () => {
  it("infers transport from url/command and fills manifest defaults", () => {
    const http = buildMcpCapabilityManifest({
      serverId: "echo",
      url: "https://echo.example.com/mcp",
      headers: { Authorization: "Bearer ${TOKEN}" },
    })
    expect(http.ok).toBe(true)
    if (http.ok) {
      expect(http.manifest).toMatchObject({
        kind: "mcp",
        name: "echo",
        version: "1.0.0",
        description: "MCP server echo",
        exposure: "both",
        mcp: {
          serverId: "echo",
          transport: "http",
          url: "https://echo.example.com/mcp",
          headers: { Authorization: "Bearer ${TOKEN}" },
        },
      })
    }

    const stdio = buildMcpCapabilityManifest({
      serverId: "local",
      command: "node",
      args: ["server.js"],
      env: { API_KEY: "${API_KEY}" },
      cwd: "sub",
      exposure: "task",
    })
    expect(stdio.ok).toBe(true)
    if (stdio.ok) {
      expect(stdio.manifest.mcp).toMatchObject({
        serverId: "local",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { API_KEY: "${API_KEY}" },
        cwd: "sub",
      })
      expect(stdio.manifest.exposure).toBe("task")
    }
  })

  it("rejects plaintext credentials and missing endpoint", () => {
    const plaintext = buildMcpCapabilityManifest({
      serverId: "echo",
      url: "https://echo.example.com/mcp",
      headers: { Authorization: "Bearer secret" },
    })
    expect(plaintext.ok).toBe(false)

    const empty = buildMcpCapabilityManifest({ serverId: "echo" })
    expect(empty.ok).toBe(false)
  })
})

describe("parseMcpServersConfig", () => {
  it("compiles mcpServers entries and collects skipped/errors", () => {
    const result = parseMcpServersConfig({
      mcpServers: {
        remote: {
          type: "streamable-http",
          url: "https://remote.example.com/mcp",
          headers: { Authorization: "Bearer ${TOKEN}" },
          tools: ["echo"],
          exposure: "task",
        },
        local: {
          command: "node",
          args: ["server.js"],
          env: { API_KEY: "${API_KEY}" },
          cwd: "mcp",
          includeTools: [{ name: "ping", risk: "low" }],
          description: "本地服务",
          version: "2.0.0",
        },
        disabledOne: { url: "https://x.example.com/mcp", disabled: true },
        broken: { command: "node", env: { API_KEY: "plaintext" } },
        noEndpoint: {},
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.servers.map((server) => server.id).sort()).toEqual(["local", "remote"])
    const remote = result.servers.find((server) => server.id === "remote")
    expect(remote?.manifest.mcp).toMatchObject({
      serverId: "remote",
      transport: "http",
      headers: { Authorization: "Bearer ${TOKEN}" },
      tools: [{ name: "echo" }],
    })
    expect(remote?.manifest.exposure).toBe("task")
    const local = result.servers.find((server) => server.id === "local")
    expect(local?.manifest).toMatchObject({
      description: "本地服务",
      version: "2.0.0",
      mcp: {
        serverId: "local",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        cwd: "mcp",
        tools: [{ name: "ping", risk: "low" }],
      },
    })
    expect(result.skipped).toEqual(["disabledOne"])
    expect(result.errors).toHaveLength(2)
    expect(result.errors.join("\n")).toContain("broken")
    expect(result.errors.join("\n")).toContain("noEndpoint")
  })

  it("rejects malformed top-level config", () => {
    expect(parseMcpServersConfig(null).ok).toBe(false)
    expect(parseMcpServersConfig([]).ok).toBe(false)
    expect(parseMcpServersConfig({}).ok).toBe(false)
    expect(parseMcpServersConfig({ mcpServers: [] }).ok).toBe(false)
  })
})
