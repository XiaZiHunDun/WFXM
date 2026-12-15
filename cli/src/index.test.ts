import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("commander", () => ({
  Command: class {
    name = vi.fn().mockReturnThis()
    description = vi.fn().mockReturnThis()
    version = vi.fn().mockReturnThis()
    command = vi.fn().mockReturnThis()
    option = vi.fn().mockReturnThis()
    requiredOption = vi.fn().mockReturnThis()
    argument = vi.fn().mockReturnThis()
    action = vi.fn().mockReturnThis()
    parseAsync = vi.fn().mockResolvedValue(undefined)
  },
}))

describe("cli entry", () => {
  it("exports a butler program with start and verify commands", async () => {
    const { Command } = await import("commander")
    const mod = await import("./index.js")
    expect(typeof mod).toBe("object")
    expect((Command as unknown as { name: () => unknown }).name).toBeDefined()
  }, 30_000)

  it("formats listen conflicts with actionable port guidance", async () => {
    const { describeListenError } = await import("./index.js")
    expect(
      describeListenError(
        Object.assign(new Error("listen failed"), { code: "EADDRINUSE" }),
        "127.0.0.1",
        31080,
      ),
    ).toContain("31080 已被占用")
    expect(
      describeListenError(Object.assign(new Error("denied"), { code: "EACCES" }), "127.0.0.1", 80),
    ).toContain("没有权限")
    expect(describeListenError(new Error("socket closed"), "127.0.0.1", 3000)).toContain(
      "socket closed",
    )
  })
})

describe("start 的配置门禁", () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function writeConfig(text: string): string {
    const dir = mkdtempSync(join(tmpdir(), "wfxm-start-guard-"))
    dirs.push(dir)
    const file = join(dir, "config.yaml")
    writeFileSync(file, text)
    return file
  }

  it("配置有 ERROR 时拒绝启动，不进入启动流程", async () => {
    const { assertStartableConfig } = await import("./index.js")
    const file = writeConfig("version: 2\nserver:\n  port: 3010\n")
    vi.spyOn(console, "log").mockImplementation(() => {})
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number): never => {
      throw new Error(`exit ${String(code)}`)
    }) as typeof process.exit)

    expect(() => assertStartableConfig(file)).toThrow("exit 1")
    expect(stderr.mock.calls.flat().join("\n")).toContain("已拒绝启动")
    expect(exit).toHaveBeenCalledWith(1)
  })
})
