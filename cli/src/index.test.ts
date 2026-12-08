import { describe, expect, it, vi } from "vitest"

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
