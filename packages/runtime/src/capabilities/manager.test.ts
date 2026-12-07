import { mkdtempSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type {
  CapabilityInstallRequestRecord,
  CapabilityRecord,
  CapabilityRequestStatus,
} from "@butler/domain/capability.js"
import type { CapabilityStore } from "@butler/ports/core/capability-store.js"
import { createCapabilityManager } from "./manager.js"
import { capabilityDigest } from "./digest.js"

function memoryStore(): CapabilityStore {
  const records = new Map<string, CapabilityRecord>()
  const requests = new Map<string, CapabilityInstallRequestRecord>()
  return {
    async list(filter = {}) {
      return [...records.values()].filter((record) => {
        if (filter.kind && record.kind !== filter.kind) return false
        if (filter.status && record.status !== filter.status) return false
        if (
          filter.projectId &&
          record.scope.kind === "project" &&
          record.scope.projectId !== filter.projectId
        ) {
          return false
        }
        return true
      })
    },
    async get(id) {
      return records.get(id) ?? null
    },
    async upsert(record) {
      records.set(record.id, record)
    },
    async delete(id) {
      records.delete(id)
    },
    async createRequest(request) {
      requests.set(request.requestId, request)
    },
    async getRequest(requestId) {
      return requests.get(requestId) ?? null
    },
    async listRequests(status?: CapabilityRequestStatus) {
      return [...requests.values()].filter((request) => (status ? request.status === status : true))
    },
    async decideRequest(input) {
      const request = requests.get(input.requestId)
      if (!request || request.status !== "pending") return
      requests.set(input.requestId, {
        ...request,
        status: input.status,
        decidedAt: input.now.toISOString(),
        decidedBy: input.decidedBy,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      })
    },
  }
}

async function setup(options: { env?: NodeJS.ProcessEnv } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cap-manager-"))
  const projectRoot = join(root, "DemoPilot")
  mkdirSync(projectRoot, { recursive: true })
  const store = memoryStore()
  const manager = createCapabilityManager({
    store,
    projects: { DemoPilot: projectRoot },
    env: options.env ?? {},
    cwd: root,
  })
  await manager.reload()
  return { root, projectRoot, manager, store }
}

const owner = { kind: "owner" as const, subject: "owner-1" }

describe("capability policy editing", () => {
  it("保存合法策略并重新加载", async () => {
    const { root, manager } = await setup()
    const outcome = await manager.updatePolicy(
      {
        version: 1,
        enabledKinds: ["skill"],
        install: { allowSources: ["inline"], requireApproval: false, maxInstalled: 5 },
      },
      owner,
    )
    expect(outcome.ok).toBe(true)
    expect(manager.effectivePolicy().enabledKinds).toEqual(["skill"])
    expect(existsSync(join(root, ".butler", "capabilities.json"))).toBe(true)
  })

  it("非法字段拒绝落库", async () => {
    const { root, manager } = await setup()
    const outcome = await manager.updatePolicy({ enabledKinds: ["bogus"] }, owner)
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.reason).toContain("策略校验失败")
    expect(existsSync(join(root, ".butler", "capabilities.json"))).toBe(false)
  })

  it("回滚恢复上一版策略", async () => {
    const { manager } = await setup()
    await manager.updatePolicy({ enabledKinds: ["skill"] }, owner)
    await manager.updatePolicy({ enabledKinds: ["mcp"] }, owner)
    expect(manager.effectivePolicy().enabledKinds).toEqual(["mcp"])

    const rollback = await manager.rollbackPolicy(owner)
    expect(rollback.ok).toBe(true)
    expect(manager.effectivePolicy().enabledKinds).toEqual(["skill"])
  })

  it("非 Owner 不能修改策略", async () => {
    const { manager } = await setup()
    const outcome = await manager.updatePolicy(
      { enabledKinds: ["skill"] },
      { kind: "butler", subject: "wx-1" },
    )
    expect(outcome.ok).toBe(false)
  })
})

describe("registry digest pinning", () => {
  const manifest = {
    schemaVersion: 1 as const,
    kind: "tool" as const,
    name: "demo-pack",
    version: "1.0.0",
    description: "demo",
    exposure: "task" as const,
    tool: { include: ["get_current_time"] },
  }

  it("摘要不匹配时拒绝安装", async () => {
    const { manager } = await setup()
    const outcome = await manager.requestInstall(
      {
        kind: "tool",
        target: { type: "inline", content: "{}" },
        manifest,
        expectedDigest: "deadbeef",
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.reason).toContain("摘要不匹配")
  })

  it("摘要匹配时进入待审批", async () => {
    const { manager } = await setup()
    const digest = capabilityDigest(manifest, null)
    const outcome = await manager.requestInstall(
      {
        kind: "tool",
        target: { type: "inline", content: "{}" },
        manifest,
        expectedDigest: digest,
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(outcome.ok).toBe(true)
  })
})

function skillContent(name: string, body = "按步骤执行。") {
  return `---\nname: ${name}\ndescription: demo skill\n---\n\n# ${name}\n\n${body}`
}

describe("CapabilityManager", () => {
  it("installs a skill after approval and exposes it through the registry", async () => {
    const { projectRoot, manager } = await setup()
    const outcome = await manager.requestInstall(
      {
        kind: "skill",
        target: { type: "inline", content: skillContent("demo") },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.status).toBe("pending")

    const approved = await manager.approve(outcome.requestId, owner)
    expect(approved.ok).toBe(true)
    if (!approved.ok) return
    expect(approved.record?.id).toBe("skill:demo")
    expect(
      existsSync(join(projectRoot, ".butler", "capabilities", "skills", "demo", "SKILL.md")),
    ).toBe(true)

    const names = manager
      .skillRegistryFor(projectRoot)
      .list()
      .map((skill) => skill.name)
    expect(names).toContain("demo")
    expect(manager.get("skill:demo")?.status).toBe("enabled")
  })

  it("upgrades a skill and rolls back to the previous content", async () => {
    const { projectRoot, manager } = await setup()
    const installed = await manager.requestInstall(
      {
        kind: "skill",
        target: { type: "inline", content: skillContent("demo", "v1") },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    if (!installed.ok) throw new Error("install request failed")
    await manager.approve(installed.requestId, owner)

    const upgraded = await manager.upgrade(
      "skill:demo",
      { kind: "skill", target: { type: "inline", content: skillContent("demo", "v2") } },
      owner,
    )
    expect(upgraded.ok).toBe(true)
    if (!upgraded.ok) return
    const upApproved = await manager.approve(upgraded.requestId, owner)
    expect(upApproved.ok).toBe(true)
    const skillFile = join(projectRoot, ".butler", "capabilities", "skills", "demo", "SKILL.md")
    expect(readFileSync(skillFile, "utf8")).toContain("v2")
    expect(manager.get("skill:demo")?.previousDigest).toBeTruthy()

    const rolled = await manager.rollback("skill:demo", owner)
    expect(rolled.ok).toBe(true)
    if (!rolled.ok) return
    const rbApproved = await manager.approve(rolled.requestId, owner)
    expect(rbApproved.ok).toBe(true)
    expect(readFileSync(skillFile, "utf8")).toContain("v1")
    expect(manager.get("skill:demo")?.previousManifest).toBeUndefined()
  })

  it("refuses rollback when there is no previous version", async () => {
    const { manager } = await setup()
    const outcome = await manager.rollback("skill:missing", owner)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.reason).toContain("不存在")
  })

  it("rejects approval when the source file changed", async () => {
    const { projectRoot, manager } = await setup()
    const file = join(projectRoot, "SKILL.md")
    writeFileSync(file, skillContent("demo"))
    const outcome = await manager.requestInstall(
      {
        kind: "skill",
        target: { type: "path", path: "SKILL.md" },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    writeFileSync(file, skillContent("demo", "被替换"))
    const approved = await manager.approve(outcome.requestId, owner)
    expect(approved.ok).toBe(false)
    if (approved.ok) return
    expect(approved.reason).toContain("变化")
  })

  it("uninstalls a skill and removes the managed file", async () => {
    const { projectRoot, manager } = await setup()
    const outcome = await manager.requestInstall(
      {
        kind: "skill",
        target: { type: "inline", content: skillContent("demo") },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    if (!outcome.ok) throw new Error("request failed")
    await manager.approve(outcome.requestId, owner)

    const uninstall = await manager.uninstall("skill:demo", owner)
    expect(uninstall.ok).toBe(true)
    if (!uninstall.ok) return
    const approved = await manager.approve(uninstall.requestId, owner)
    expect(approved.ok).toBe(true)
    expect(manager.get("skill:demo")?.status).toBe("uninstalled")
    expect(existsSync(join(projectRoot, ".butler", "capabilities", "skills", "demo"))).toBe(false)
  })

  it("rejects a path outside the project root", async () => {
    const { manager } = await setup()
    const outcome = await manager.requestInstall(
      {
        kind: "skill",
        target: { type: "path", path: "../../etc/passwd" },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(outcome.ok).toBe(false)
  })

  it("honors disabled kinds from env", async () => {
    const { manager } = await setup({ env: { BUTLER_V5_CAPABILITY_KINDS: "skill" } })
    const outcome = await manager.requestInstall(
      {
        kind: "tool",
        target: { type: "inline", content: "x" },
        manifest: {
          schemaVersion: 1,
          kind: "tool",
          name: "pack",
          version: "1.0.0",
          description: "pack",
          exposure: "task",
          tool: { include: ["read"] },
        },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(outcome.ok).toBe(false)
  })

  it("connects MCP on approval and disconnects on uninstall", async () => {
    const root = mkdtempSync(join(tmpdir(), "cap-mcp-"))
    const projectRoot = join(root, "DemoPilot")
    mkdirSync(projectRoot, { recursive: true })
    const calls: string[] = []
    const manager = createCapabilityManager({
      store: memoryStore(),
      projects: { DemoPilot: projectRoot },
      env: {},
      cwd: root,
      mcpRuntime: {
        install: async ({ serverId }) => {
          calls.push(`install:${serverId}`)
        },
        remove: async (serverId) => {
          calls.push(`remove:${serverId}`)
        },
      },
    })
    await manager.reload()
    const requested = await manager.requestInstall(
      {
        kind: "mcp",
        target: { type: "inline", content: "{}" },
        manifest: {
          schemaVersion: 1,
          kind: "mcp",
          name: "alpha",
          version: "1.0.0",
          description: "alpha",
          exposure: "task",
          mcp: { serverId: "alpha", transport: "http", url: "https://alpha.example.com/mcp" },
        },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    if (!requested.ok) throw new Error(requested.reason)
    expect(requested.status).toBe("pending")

    const approved = await manager.approve(requested.requestId, owner)
    expect(approved.ok).toBe(true)
    expect(calls).toEqual(["install:alpha"])

    const uninstall = await manager.uninstall("mcp:alpha", owner)
    if (!uninstall.ok) throw new Error(uninstall.reason)
    await manager.approve(uninstall.requestId, owner)
    expect(calls).toEqual(["install:alpha", "remove:alpha"])
    expect(manager.get("mcp:alpha")?.status).toBe("uninstalled")

    // 对话路径：manifest JSON 文件也应可安装。
    writeFileSync(
      join(projectRoot, "alpha.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "mcp",
        name: "alpha",
        version: "1.0.0",
        description: "alpha",
        exposure: "task",
        mcp: { serverId: "alpha", transport: "http", url: "https://alpha.example.com/mcp" },
      }),
    )
    const viaFile = await manager.requestInstall(
      {
        kind: "mcp",
        target: { type: "path", path: "alpha.json" },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(viaFile.ok).toBe(true)
  })

  it("scopes exposure by project and hides non-delegatable packs from subagents", async () => {
    const root = mkdtempSync(join(tmpdir(), "cap-scope-"))
    const a = join(root, "A")
    const b = join(root, "B")
    mkdirSync(a, { recursive: true })
    mkdirSync(b, { recursive: true })
    const manager = createCapabilityManager({
      store: memoryStore(),
      projects: { A: a, B: b },
      env: {},
      cwd: root,
    })
    await manager.reload()

    const install = async (
      name: string,
      projectId: string,
      include: string[],
      delegatable?: boolean,
    ) => {
      const requested = await manager.requestInstall(
        {
          kind: "tool",
          target: { type: "inline", content: "{}" },
          manifest: {
            schemaVersion: 1,
            kind: "tool",
            name,
            version: "1.0.0",
            description: name,
            exposure: "task",
            ...(delegatable === undefined ? {} : { delegatable }),
            tool: { include },
          },
          scope: { kind: "project", projectId },
        },
        owner,
      )
      if (!requested.ok) throw new Error(requested.reason)
      const approved = await manager.approve(requested.requestId, owner)
      if (!approved.ok) throw new Error(approved.reason)
    }

    await install("pack-a", "A", ["read"])
    await install("pack-b", "B", ["write"], true)

    expect(manager.exposure({ layer: "task", projectId: "A" }).toolNames).toEqual(["read"])
    expect(manager.exposure({ layer: "task", projectId: "B" }).toolNames).toEqual(["write"])
    expect(manager.exposure({ layer: "task", projectId: "A", subagent: true }).toolNames).toEqual(
      [],
    )
    expect(manager.exposure({ layer: "task", projectId: "B", subagent: true }).toolNames).toEqual([
      "write",
    ])
  })

  it("rejects tool packs that reference unknown tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "cap-pack-"))
    const projectRoot = join(root, "DemoPilot")
    mkdirSync(projectRoot, { recursive: true })
    const manager = createCapabilityManager({
      store: memoryStore(),
      projects: { DemoPilot: projectRoot },
      env: {},
      cwd: root,
      knownToolNames: () => ["read", "write"],
    })
    await manager.reload()
    const requested = await manager.requestInstall(
      {
        kind: "tool",
        target: { type: "inline", content: "{}" },
        manifest: {
          schemaVersion: 1,
          kind: "tool",
          name: "pack",
          version: "1.0.0",
          description: "pack",
          exposure: "task",
          tool: { include: ["bash"] },
        },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    expect(requested.ok).toBe(false)
    if (!requested.ok) expect(requested.reason).toContain("未知工具")
  })

  it("computes exposure per layer/project with a cap", async () => {
    const { manager } = await setup()
    const pack = {
      schemaVersion: 1 as const,
      kind: "tool" as const,
      name: "pack",
      version: "1.0.0",
      description: "pack",
      exposure: "task" as const,
      tool: { include: ["b", "a", "c"] },
    }
    const requested = await manager.requestInstall(
      {
        kind: "tool",
        target: { type: "inline", content: "x" },
        manifest: pack,
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      owner,
    )
    if (!requested.ok) throw new Error(requested.reason)
    await manager.approve(requested.requestId, owner)

    expect(manager.exposure({ layer: "task", projectId: "DemoPilot" }).toolNames).toEqual([
      "a",
      "b",
      "c",
    ])
    expect(manager.exposure({ layer: "butler", projectId: "DemoPilot" }).toolNames).toEqual([])
  })
})
