import { describe, expect, it } from "vitest"
import { makeMcpToolDefinition } from "../mcp/tools.js"
import { makeToolExecutor, toolTimeoutMs } from "./tool-boundary.js"
import { resolveOwnerSubject } from "./tool-boundary-helpers.js"
import { validateRunCommandArgs } from "./workspace-tools.js"
import type { ToolDefinition } from "@butler/runtime/tool-runtime.js"

describe("tool-boundary", () => {
  it("resolveOwnerSubject prefers BUTLER_OWNER_WECHAT_ID", () => {
    expect(resolveOwnerSubject({ BUTLER_OWNER_WECHAT_ID: "owner-a, owner-b" }, "fallback")).toBe(
      "owner-a",
    )
    expect(resolveOwnerSubject({}, "fallback")).toBe("fallback")
  })

  it("makeToolExecutor routes through policy gate", async () => {
    const def: ToolDefinition = {
      name: "get_current_time" as ToolDefinition["name"],
      risk: "low",
      run: async () => ({ ok: true, output: "t" }),
    }
    const executor = makeToolExecutor({
      tools: [def],
      ownerSubject: "owner-1",
      subject: "guest-1",
      conversationId: "conv-1",
      timeoutMsFor: () => 1000,
    })
    const result = await executor.execute(def, {})
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.output).toBe("t")
    }
  })

  it("routes MCP tools through extra provider registration", async () => {
    const mcpDef = makeMcpToolDefinition({ name: "search", description: "search" }, async () => ({
      ok: true,
      output: "mcp-hit",
    }))
    const executor = makeToolExecutor({
      tools: [mcpDef],
      ownerSubject: "owner-1",
      subject: "owner-1",
      conversationId: "conv-1",
      timeoutMsFor: () => 1000,
    })
    expect(executor.registry.get("mcp_search")).toEqual({
      name: "mcp_search",
      kind: "command",
      risk: "high",
      declared: {
        auditPolicy: "full",
        idempotent: false,
        sandboxProfile: "workspace-write-network-deny",
        timeoutMs: 1000,
      },
    })
    const result = await executor.execute(mcpDef, { q: "hello" })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain("[需要确认]")
      // The approval copy names the provider in owner language; the raw MCP
      // tool id must not leak into the question.
      expect(result.reason).toContain("search")
      expect(result.reason).not.toContain("mcp_search")
    }
  })

  it("P3-3: denies MCP to child (non-owner) subject", async () => {
    const mcpDef = makeMcpToolDefinition({ name: "search", description: "search" }, async () => ({
      ok: true,
      output: "mcp-hit",
    }))
    const executor = makeToolExecutor({
      tools: [mcpDef],
      ownerSubject: "owner-1",
      subject: "delegate-sub",
      conversationId: "conv-1",
      timeoutMsFor: () => 1000,
    })
    // Child/delegated runs get no MCP by default: the registry has no provider.
    expect(executor.registry.get("mcp_search")).toBeUndefined()
  })

  it("rejects empty run_command argv before requesting approval", async () => {
    const def: ToolDefinition = {
      name: "run_command" as ToolDefinition["name"],
      risk: "high",
      run: async () => ({ ok: true, output: "should-not-run" }),
    }
    const executor = makeToolExecutor({
      tools: [def],
      ownerSubject: "owner-1",
      subject: "owner-1",
      conversationId: "c-wechat-u-owner",
      timeoutMsFor: () => 1000,
    })
    const result = await executor.execute(def, {})
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain("[参数错误]")
      expect(result.reason).toContain("尚未发起审批")
      expect(result.reason).not.toContain("[需要确认]")
      expect(result.reason).not.toContain("c-wechat-u-owner")
    }
  })

  it("validateRunCommandArgs rejects bad args but accepts workspace commands", () => {
    expect(validateRunCommandArgs({})).toEqual({
      ok: false,
      reason: "argv is required (non-empty string array)",
    })
    expect(validateRunCommandArgs({ argv: ["cat", ""] })).toEqual({
      ok: false,
      reason: "argv entries must be non-empty strings",
    })
    expect(validateRunCommandArgs({ argv: ["node", "../secret"] })?.ok).toBe(false)
    expect(validateRunCommandArgs({ argv: ["node", "--test", "test/a.test.mjs"] })).toEqual({
      ok: true,
      argv: ["node", "--test", "test/a.test.mjs"],
    })
  })

  it("uses MCP timeout for mcp_* tools", () => {
    const prev = process.env["BUTLER_V5_MCP_TIMEOUT_MS"]
    process.env["BUTLER_V5_MCP_TIMEOUT_MS"] = "90000"
    try {
      expect(toolTimeoutMs("mcp_todoist_lst-projects")).toBe(90000)
      expect(toolTimeoutMs("read_file")).toBe(5000)
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_MCP_TIMEOUT_MS"]
      else process.env["BUTLER_V5_MCP_TIMEOUT_MS"] = prev
    }
  })

  it("F16: package-manager/build commands get a longer default budget", () => {
    const prev = {
      sandbox: process.env["BUTLER_V5_SANDBOX"],
      egress: process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"],
      custom: process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"],
    }
    delete process.env["BUTLER_V5_SANDBOX"]
    delete process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"]
    delete process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"]
    try {
      // F30: 180s gives cold Next.js builds enough headroom (120s was too tight).
      expect(toolTimeoutMs("run_command", { argv: ["pnpm", "build"] })).toBe(180_000)
      expect(toolTimeoutMs("run_command", { argv: ["node", "--test", "a.mjs"] })).toBe(180_000)
      expect(toolTimeoutMs("run_command", { argv: ["ls", "-la"] })).toBe(5_000)
      expect(toolTimeoutMs("run_command")).toBe(5_000)
    } finally {
      if (prev.sandbox === undefined) delete process.env["BUTLER_V5_SANDBOX"]
      else process.env["BUTLER_V5_SANDBOX"] = prev.sandbox
      if (prev.egress === undefined) delete process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"]
      else process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"] = prev.egress
      if (prev.custom === undefined) delete process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"]
      else process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"] = prev.custom
    }
  })

  it("extends run_command timeout under bubblewrap+slirp", () => {
    const prev = {
      sandbox: process.env["BUTLER_V5_SANDBOX"],
      egress: process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"],
      custom: process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"],
    }
    process.env["BUTLER_V5_SANDBOX"] = "bubblewrap"
    process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"] = "slirp"
    delete process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"]
    try {
      expect(toolTimeoutMs("run_command")).toBe(120_000)
      process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"] = "45000"
      expect(toolTimeoutMs("run_command")).toBe(45_000)
    } finally {
      if (prev.sandbox === undefined) delete process.env["BUTLER_V5_SANDBOX"]
      else process.env["BUTLER_V5_SANDBOX"] = prev.sandbox
      if (prev.egress === undefined) delete process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"]
      else process.env["BUTLER_V5_SANDBOX_EGRESS_ISOLATION"] = prev.egress
      if (prev.custom === undefined) delete process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"]
      else process.env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"] = prev.custom
    }
  })
})
