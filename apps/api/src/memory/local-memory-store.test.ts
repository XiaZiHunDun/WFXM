import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createLocalMemoryPorts } from "./local-memory-store.js"

const roots: string[] = []

function tempPath(): string {
  const root = mkdtempSync(join(tmpdir(), "wfxm-local-memory-"))
  roots.push(root)
  return join(root, "nested", "memory.json")
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("bundled local memory", () => {
  it("persists and recalls session memory without agent-rag", async () => {
    const path = tempPath()
    const ports = createLocalMemoryPorts({ path, ownerId: "u1" })
    await ports.butler.recordSessionSummary({
      userId: "u1",
      sessionId: "s1",
      summary: "登录超时先看网关配置。",
      facts: [{ title: "偏好", text: "回答直接给结论" }],
      occurredAt: "2026-12-01T00:00:00.000Z",
    })

    const recalled = await ports.butler.recallUserMemory("登录")
    expect(recalled.map((hit) => hit.text).join("\n")).toContain("登录超时")

    // 新实例从磁盘重读，模拟进程重启。
    const restarted = createLocalMemoryPorts({ path, ownerId: "u1" })
    const afterRestart = await restarted.butler.recallUserMemory("偏好")
    expect(afterRestart.map((hit) => hit.text).join("\n")).toContain("直接给结论")
  })

  it("isolates owners sharing the same file", async () => {
    const path = tempPath()
    const u1 = createLocalMemoryPorts({ path, ownerId: "u1" })
    const u2 = createLocalMemoryPorts({ path, ownerId: "u2" })
    await u1.butler.rememberUserMemory?.({
      userId: "u1",
      fact: { title: "偏好", text: "登录用中文提示" },
    })
    await u2.butler.rememberUserMemory?.({
      userId: "u2",
      fact: { title: "偏好", text: "登录用英文提示" },
    })

    const u1Hits = await createLocalMemoryPorts({ path, ownerId: "u1" }).butler.recallUserMemory(
      "登录",
    )
    expect(u1Hits.map((hit) => hit.text).join("\n")).toContain("中文")
    expect(u1Hits.map((hit) => hit.text).join("\n")).not.toContain("英文")
  })

  it("records task outcomes in the same store", async () => {
    const path = tempPath()
    const ports = createLocalMemoryPorts({ path, ownerId: "u1" })
    await ports.task.recordTaskOutcome({
      taskId: "t1",
      projectId: "p1",
      goal: "修复登录超时",
      summary: "已定位网关配置",
      status: "completed",
      occurredAt: "2026-12-01T00:00:00.000Z",
    })

    const recalled = await ports.butler.recallUserMemory("网关")
    expect(recalled.map((hit) => hit.text).join("\n")).toContain("已定位网关配置")
  })
})
