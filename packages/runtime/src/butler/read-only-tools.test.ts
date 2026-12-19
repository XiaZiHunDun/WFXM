import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { isReadOnlyButlerTool, isSensitivePath, runReadOnlyButlerTool } from "./read-only-tools.js"
import { buildButlerToolSpecs } from "./tool-descriptor.js"

let root = ""
let outside = ""

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "butler-ro-"))
  outside = await mkdtemp(join(tmpdir(), "butler-outside-"))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

const deps = () => ({ workspaceRoot: root, userId: "u1" })

describe("read-only tool guards (P19-D / Q4)", () => {
  it("rejects sensitive file names before touching the disk", () => {
    for (const path of [
      ".env",
      ".env.local",
      "certs/server.pem",
      "id_rsa",
      ".butler/credentials.json",
    ]) {
      expect(isSensitivePath(path), path).toBe(true)
    }
    expect(isSensitivePath("src/index.ts")).toBe(false)
  })

  it("refuses to read a .env file", async () => {
    await writeFile(join(root, ".env"), "SECRET=1\n")

    const output = await runReadOnlyButlerTool("read_file", { path: ".env" }, deps())

    expect(output).toContain("敏感文件")
    expect(output).not.toContain("SECRET")
  })

  it("blocks workspace escape through a symlink", async () => {
    await writeFile(join(outside, "secret.txt"), "outside\n")
    await symlink(join(outside, "secret.txt"), join(root, "link.txt"))

    const output = await runReadOnlyButlerTool("read_file", { path: "link.txt" }, deps())

    expect(output).toContain("超出项目工作区")
    expect(output).not.toContain("outside")
  })

  it("rejects absolute paths", async () => {
    const output = await runReadOnlyButlerTool("read_file", { path: "/etc/passwd" }, deps())
    expect(output).toContain("相对项目工作区")
  })

  it("refuses files above the size cap", async () => {
    await writeFile(join(root, "big.txt"), "x".repeat(1_000_001))

    const output = await runReadOnlyButlerTool("read_file", { path: "big.txt" }, deps())

    expect(output).toContain("文件过大")
  })

  it("reads a line range", async () => {
    await writeFile(join(root, "a.txt"), "l1\nl2\nl3\nl4")

    const output = await runReadOnlyButlerTool(
      "read_file",
      { path: "a.txt", offset: 1, limit: 2 },
      deps(),
    )

    expect(output).toContain("l2\nl3")
    expect(output).not.toContain("l1")
    expect(output).not.toContain("l4")
    expect(output).toContain("共 4 行")
  })

  it("lists directories first and hides dotfiles / build output", async () => {
    await mkdir(join(root, "packages"))
    await mkdir(join(root, "node_modules"))
    await writeFile(join(root, "package.json"), "{}")
    await writeFile(join(root, ".hidden"), "x")

    const output = await runReadOnlyButlerTool("list_dir", {}, deps())

    const lines = output.split("\n")
    expect(output).toContain("packages/")
    expect(output).not.toContain("node_modules")
    expect(output).not.toContain(".hidden")
    expect(lines.findIndex((line) => line === "packages/")).toBeLessThan(
      lines.findIndex((line) => line === "package.json"),
    )
  })

  it("returns a readable error when no workspace is bound", async () => {
    const output = await runReadOnlyButlerTool("read_file", { path: "a.txt" }, { userId: "u1" })
    expect(output).toContain("没有绑定项目工作区")
  })
})

describe("read-only recall tools (P19-D)", () => {
  it("模型工具面只暴露 session_search，recall_history 保留兼容分发但已隐藏", () => {
    const names = buildButlerToolSpecs({
      hasTasks: false,
      memoryRecall: true,
      workspaceRead: false,
      documentRecall: false,
      projectKnowledgeRecall: false,
    }).map((spec) => spec.name)
    expect(names).toContain("session_search")
    expect(names).toContain("recall_durable_memory")
    expect(names).not.toContain("recall_history")
    expect(isReadOnlyButlerTool("recall_history")).toBe(true)
  })

  it("formats durable memory hits", async () => {
    const output = await runReadOnlyButlerTool(
      "recall_durable_memory",
      { query: "限流" },
      {
        userId: "u1",
        recallMemory: async () => [{ title: "限流方案", text: "令牌桶" }],
      },
    )

    expect(output).toContain("限流方案")
    expect(output).toContain("令牌桶")
  })

  it("explains when a recall source is not wired", async () => {
    expect(
      await runReadOnlyButlerTool("recall_document", { query: "x" }, { userId: "u1" }),
    ).toContain("未接入")
  })

  it("returns the Shanghai time line", async () => {
    const output = await runReadOnlyButlerTool(
      "get_current_time",
      {},
      { userId: "u1", now: () => "2026-12-16T02:00:00.000Z" },
    )

    expect(output).toContain("当前时间（Asia/Shanghai）：2026/12/16")
  })
})
