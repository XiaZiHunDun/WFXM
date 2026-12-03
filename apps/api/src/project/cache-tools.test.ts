import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AgentTool } from "@butler/pi-agent"
import { createCacheCleanTools } from "./cache-tools.js"

let tempRoot = ""

async function makeTemp(): Promise<string> {
  tempRoot = await mkdtemp(join(tmpdir(), "cache-tools-"))
  return tempRoot
}

afterEach(async () => {
  if (tempRoot !== "") await rm(tempRoot, { recursive: true, force: true })
  tempRoot = ""
})

function textOf(result: Awaited<ReturnType<AgentTool["execute"]>>): string {
  const first = result.content[0]
  return first !== undefined && first.type === "text" ? first.text : ""
}

function toolAt<T>(tools: readonly T[], index: number): T {
  const tool = tools[index]
  if (tool === undefined) throw new Error(`tool missing at index ${index}`)
  return tool
}

describe("createCacheCleanTools", () => {
  it("清理内置缓存目录并保留源码", async () => {
    const cwd = await makeTemp()
    await mkdir(join(cwd, ".cache"), { recursive: true })
    await writeFile(join(cwd, ".cache", "a.bin"), "x")
    await mkdir(join(cwd, "node_modules", ".cache"), { recursive: true })
    await writeFile(join(cwd, "node_modules", ".cache", "b.bin"), "y")
    await mkdir(join(cwd, "src"), { recursive: true })
    await writeFile(join(cwd, "src", "keep.txt"), "keep")

    const { taskTools } = createCacheCleanTools({ env: {} })
    const tool = toolAt(taskTools({ cwd, taskId: "t1" }), 0)
    const result = await tool.execute("call", {})

    expect(textOf(result)).toContain("已清理 2 个缓存目录")
    await expect(readFile(join(cwd, "src", "keep.txt"), "utf8")).resolves.toBe("keep")
    await expect(readFile(join(cwd, ".cache", "a.bin"), "utf8")).rejects.toThrow()
  })

  it("拒绝非缓存路径与越界路径", async () => {
    const cwd = await makeTemp()
    const { taskTools } = createCacheCleanTools({ env: {} })
    const tool = toolAt(taskTools({ cwd, taskId: "t1" }), 0)

    expect(textOf(await tool.execute("call", { paths: ["src"] }))).toContain("拒绝清理非缓存路径")
    expect(textOf(await tool.execute("call", { paths: ["../outside"] }))).toContain(
      "拒绝清理非缓存路径",
    )
    expect(textOf(await tool.execute("call", { paths: ["node_modules"] }))).toContain(
      "拒绝清理非缓存路径",
    )
  })

  it("支持环境变量覆盖清理列表", async () => {
    const cwd = await makeTemp()
    await mkdir(join(cwd, "tmp", "cache"), { recursive: true })
    const { taskTools } = createCacheCleanTools({
      env: { BUTLER_V5_CACHE_CLEAN_PATHS: "tmp/cache" },
    })
    const tool = toolAt(taskTools({ cwd, taskId: "t1" }), 0)
    const result = await tool.execute("call", {})
    expect(textOf(result)).toContain("tmp/cache")
  })
})
