import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AgentTool } from "@butler/pi-agent"
import { createPiNativeTools, resolveInsideWorkspace } from "./pi-native-tools.js"

let root: string
let outside: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-tools-"))
  outside = mkdtempSync(join(tmpdir(), "pi-outside-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

function tool(tools: readonly AgentTool[], name: string): AgentTool {
  const found = tools.find((entry) => entry.name === name)
  if (!found) throw new Error(`missing tool: ${name}`)
  return found
}

function textOf(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("")
}

async function call(
  tools: readonly AgentTool[],
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return tool(tools, name).execute("call-1", args, signal)
}

describe("resolveInsideWorkspace", () => {
  it("allows relative and absolute paths inside the workspace", async () => {
    writeFileSync(join(root, "a.txt"), "a")
    expect(await resolveInsideWorkspace(root, "a.txt")).toMatchObject({ ok: true })
    expect(await resolveInsideWorkspace(root, join(root, "a.txt"))).toMatchObject({ ok: true })
  })

  it("rejects parent traversal and absolute paths outside", async () => {
    expect((await resolveInsideWorkspace(root, "../escape.txt")).ok).toBe(false)
    expect((await resolveInsideWorkspace(root, "/etc/passwd")).ok).toBe(false)
  })

  it("rejects a symlink that points outside the workspace", async () => {
    writeFileSync(join(outside, "secret.txt"), "secret")
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"))
    expect((await resolveInsideWorkspace(root, "link.txt")).ok).toBe(false)
  })

  it("rejects a dangling symlink", async () => {
    symlinkSync(join(outside, "missing.txt"), join(root, "dangling.txt"))
    expect((await resolveInsideWorkspace(root, "dangling.txt")).ok).toBe(false)
  })
})

describe("native tools stay inside the workspace", () => {
  it("does not read through an out-of-workspace symlink", async () => {
    writeFileSync(join(outside, "secret.txt"), "secret")
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"))

    const result = await call(createPiNativeTools({ cwd: root }), "read", { path: "link.txt" })
    expect(result.isError).toBe(true)
    expect(textOf(result)).not.toContain("secret")
  })

  it("does not write through a dangling symlink", async () => {
    symlinkSync(join(outside, "new.txt"), join(root, "dangling.txt"))

    const result = await call(createPiNativeTools({ cwd: root }), "write", {
      path: "dangling.txt",
      content: "x",
    })
    expect(result.isError).toBe(true)
    expect(existsSync(join(outside, "new.txt"))).toBe(false)
  })

  it("does not create directories through a dangling symlink parent", async () => {
    symlinkSync(join(outside, "dir"), join(root, "dangling-dir"))

    const result = await call(createPiNativeTools({ cwd: root }), "write", {
      path: "dangling-dir/new.txt",
      content: "x",
    })
    expect(result.isError).toBe(true)
    expect(existsSync(join(outside, "dir"))).toBe(false)
  })

  it("creates new nested directories inside the workspace", async () => {
    const result = await call(createPiNativeTools({ cwd: root }), "write", {
      path: "a/b/c.txt",
      content: "ok",
    })
    expect(result.isError).toBe(false)
    expect(readFileSync(join(root, "a/b/c.txt"), "utf8")).toBe("ok")
  })

  it("does not follow symlinks while searching", async () => {
    mkdirSync(join(outside, "sub"))
    writeFileSync(join(outside, "sub", "x.ts"), "export {}")
    symlinkSync(join(outside, "sub"), join(root, "escape"))

    const result = await call(createPiNativeTools({ cwd: root }), "find", {
      pattern: "**/*.ts",
    })
    expect(textOf(result)).not.toContain("escape")
  })
})

describe("resource limits", () => {
  it("paginates oversized reads and rejects oversized writes", async () => {
    const tools = createPiNativeTools({ cwd: root, maxReadBytes: 8, maxWriteBytes: 8 })
    writeFileSync(join(root, "big.txt"), "0123456789")
    writeFileSync(join(root, "small.txt"), "ok")

    const read = await call(tools, "read", { path: "big.txt" })
    expect(read.isError).toBe(false)
    expect(textOf(read)).toContain("1 |")
    expect(textOf(read)).toContain("truncated at 8 bytes")
    expect(read.details).toMatchObject({ truncated: true, nextOffset: 2 })
    expect((await call(tools, "write", { path: "new.txt", content: "0123456789" })).isError).toBe(
      true,
    )
    expect((await call(tools, "read", { path: "small.txt" })).isError).toBe(false)
  })

  it("reads and edits large files in fragments", async () => {
    const lines = Array.from({ length: 5000 }, (_, index) => `line ${index + 1} ${"x".repeat(40)}`)
    writeFileSync(join(root, "large.ts"), `${lines.join("\n")}\n`)
    const tools = createPiNativeTools({ cwd: root })

    const page = await call(tools, "read", { path: "large.ts", offset: 4200, limit: 3 })
    expect(page.isError).toBe(false)
    expect(textOf(page)).toContain("4200 | line 4200")
    expect(textOf(page)).toContain("4202 | line 4202")
    expect(textOf(page)).not.toContain("4199 |")

    const edited = await call(tools, "edit", {
      path: "large.ts",
      oldText: "line 4990 ",
      newText: "line 4990 edited ",
    })
    expect(edited.isError).toBe(false)
    expect(readFileSync(join(root, "large.ts"), "utf8")).toContain("line 4990 edited ")

    const first = await call(tools, "read", { path: "large.ts" })
    expect(first.isError).toBe(false)
    expect(textOf(first)).toContain("truncated at 65536 bytes")
    expect(first.details).toMatchObject({ truncated: true })
  })

  it("rejects oversized edit fragments", async () => {
    const tools = createPiNativeTools({ cwd: root, maxWriteBytes: 8 })
    writeFileSync(join(root, "a.txt"), "hello")
    const result = await call(tools, "edit", {
      path: "a.txt",
      oldText: "hello",
      newText: "0123456789",
    })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("exceeds 8 bytes")
  })

  it("applies multiple edits to the same file atomically in one call", async () => {
    const tools = createPiNativeTools({ cwd: root })
    writeFileSync(join(root, "multi.ts"), "const a = 1\nconst b = 2\nconst c = 2\n")
    const result = await call(tools, "edit", {
      path: "multi.ts",
      edits: [
        { oldText: "const a = 1", newText: "const a = 10" },
        { oldText: "= 2", newText: "= 20", replaceAll: true },
      ],
    })
    expect(result.isError).toBe(false)
    expect(textOf(result)).toContain("2 edits")
    expect(textOf(result)).toContain("3 replacement(s)")
    expect(result.details).toMatchObject({ edits: 2, replacements: 3 })
    expect(readFileSync(join(root, "multi.ts"), "utf8")).toBe(
      "const a = 10\nconst b = 20\nconst c = 20\n",
    )
  })

  it("leaves the file untouched if any hunk in multi-edit fails", async () => {
    const tools = createPiNativeTools({ cwd: root })
    const original = "line one\nline two\n"
    writeFileSync(join(root, "atomic.ts"), original)
    const result = await call(tools, "edit", {
      path: "atomic.ts",
      edits: [
        { oldText: "line one", newText: "LINE ONE" },
        { oldText: "missing", newText: "nope" },
      ],
    })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("edits[1]: oldText was not found")
    expect(readFileSync(join(root, "atomic.ts"), "utf8")).toBe(original)
  })

  it("rejects empty edits arrays and oversized combined multi-edit payloads", async () => {
    const tools = createPiNativeTools({ cwd: root, maxWriteBytes: 10 })
    writeFileSync(join(root, "budget.ts"), "aaaa\nbbbb\n")
    const empty = await call(tools, "edit", { path: "budget.ts", edits: [] })
    expect(empty.isError).toBe(true)
    expect(textOf(empty)).toContain("non-empty array")

    const oversized = await call(tools, "edit", {
      path: "budget.ts",
      edits: [
        { oldText: "aaaa", newText: "123456" },
        { oldText: "bbbb", newText: "789012" },
      ],
    })
    expect(oversized.isError).toBe(true)
    expect(textOf(oversized)).toContain("exceeds 10 bytes")
    expect(readFileSync(join(root, "budget.ts"), "utf8")).toBe("aaaa\nbbbb\n")
  })

  it("truncates bash output at the configured limit", async () => {
    const tools = createPiNativeTools({ cwd: root, maxOutputBytes: 16 })
    const result = await call(tools, "bash", { command: "printf abcdefghijklmnopqrstuvwxyz" })
    expect(result.isError).toBe(false)
    expect(textOf(result)).toContain("truncated")
  })

  it("spills full bash output and keeps a bounded preview", async () => {
    const tools = createPiNativeTools({ cwd: root, maxOutputBytes: 16 })
    const result = await call(tools, "bash", {
      command: "printf 'line-%s\\n' $(seq 1 200)",
    })
    const text = textOf(result)
    expect(result.isError).toBe(false)
    expect(text).toContain("full output:")
    expect(text).toContain(".butler/spill")
    expect(text.length).toBeLessThan(9_000)

    const spillDir = join(root, ".butler", "spill")
    const files = readdirSync(spillDir)
    expect(files).toHaveLength(1)
    const file = files[0]
    if (!file) throw new Error("spill file missing")
    const full = readFileSync(join(spillDir, file), "utf8")
    expect(full).toContain("line-200")
  })

  it("prunes spill files older than the retention window", async () => {
    const spillDir = join(root, ".butler", "spill")
    mkdirSync(spillDir, { recursive: true })
    const old = join(spillDir, "old.log")
    writeFileSync(old, "old")
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000)
    utimesSync(old, twoDaysAgo, twoDaysAgo)

    const tools = createPiNativeTools({ cwd: root, spillRetentionMs: 60 * 60_000 })
    await call(tools, "bash", { command: "printf ok" })
    expect(existsSync(old)).toBe(false)
  })
})

describe("bash containment", () => {
  it("times out and reports an error", async () => {
    const tools = createPiNativeTools({ cwd: root, timeoutMs: 100 })
    const result = await call(tools, "bash", { command: "sleep 5" })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/timeout/)
  }, 3_000)

  it("kills the process when the tool signal aborts", async () => {
    const tools = createPiNativeTools({ cwd: root })
    const controller = new AbortController()
    const pending = call(tools, "bash", { command: "sleep 5" }, controller.signal)
    setTimeout(() => controller.abort(), 50)

    const result = await pending
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("aborted")
  }, 3_000)

  it("only exposes whitelisted and explicitly injected env vars", async () => {
    process.env["WFXM_TEST_SECRET"] = "leak"
    try {
      const tools = createPiNativeTools({ cwd: root })
      const result = await call(tools, "bash", {
        command: 'printf "%s|%s" "${WFXM_TEST_SECRET:-none}" "${INJECTED:-none}"',
      })
      expect(textOf(result)).toBe("none|none")
    } finally {
      delete process.env["WFXM_TEST_SECRET"]
    }
  })

  it("passes explicitly injected env vars", async () => {
    const tools = createPiNativeTools({ cwd: root, env: { INJECTED: "yes" } })
    const result = await call(tools, "bash", { command: 'printf "%s" "${INJECTED:-none}"' })
    expect(textOf(result)).toBe("yes")
  })
})

describe("tool protocol", () => {
  it("exposes the seven pi-shaped tools with non-empty results", async () => {
    const tools = createPiNativeTools({ cwd: root })
    expect(tools.map((entry) => entry.name).sort()).toEqual([
      "bash",
      "edit",
      "find",
      "grep",
      "ls",
      "read",
      "write",
    ])

    writeFileSync(join(root, "a.txt"), "hello\n")
    const results = [
      await call(tools, "read", { path: "a.txt" }),
      await call(tools, "write", { path: "b.txt", content: "b" }),
      await call(tools, "edit", { path: "b.txt", oldText: "b", newText: "bb" }),
      await call(tools, "bash", { command: "printf ok" }),
      await call(tools, "grep", { pattern: "hello" }),
      await call(tools, "find", { pattern: "*.txt" }),
      await call(tools, "ls", { path: "." }),
    ]
    for (const result of results) {
      expect(result.isError).toBe(false)
      expect(textOf(result).length).toBeGreaterThan(0)
    }
  })

  it("writes literal $ replacement patterns on single edit", async () => {
    const tools = createPiNativeTools({ cwd: root })
    writeFileSync(join(root, "dollar.txt"), "foo\n")
    const result = await call(tools, "edit", {
      path: "dollar.txt",
      oldText: "foo",
      newText: "a$&b$'c",
    })
    expect(result.isError).toBe(false)
    expect(readFileSync(join(root, "dollar.txt"), "utf8")).toBe("a$&b$'c\n")
  })

  it("returns failures as isError results and keeps working", async () => {
    const tools = createPiNativeTools({ cwd: root })

    const missing = await call(tools, "read", { path: "missing.txt" })
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toContain("error")

    const badGrep = await call(tools, "grep", { pattern: "(" })
    expect(badGrep.isError).toBe(true)

    writeFileSync(join(root, "ok.txt"), "ok")
    const works = await call(tools, "read", { path: "ok.txt" })
    expect(works.isError).toBe(false)
    expect(textOf(works)).toContain("ok")
  })
})

describe("bash sandbox injection", () => {
  it("runs the injected command and marks the result sandboxed", async () => {
    let seen: { command: string; cwd: string } | undefined
    const tools = createPiNativeTools({
      cwd: root,
      bashSandbox: (input) => {
        seen = { command: input.command, cwd: input.cwd }
        return { command: "bash", args: ["-lc", "printf sandboxed"] }
      },
    })
    const result = await call(tools, "bash", { command: "ignored" })
    expect(result.isError).toBe(false)
    expect(textOf(result)).toContain("sandboxed")
    expect(result.details).toMatchObject({ sandboxed: true })
    expect(seen).toMatchObject({ command: "ignored", cwd: root })
  })

  it("fails closed when the sandbox refuses to build a command", async () => {
    const tools = createPiNativeTools({
      cwd: root,
      bashSandbox: () => ({ error: "no bwrap" }),
    })
    const result = await call(tools, "bash", { command: "echo should-not-run" })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("no bwrap")
    expect(textOf(result)).not.toContain("should-not-run")
  })

  it("keeps the host behavior when no sandbox is injected", async () => {
    const tools = createPiNativeTools({ cwd: root })
    const result = await call(tools, "bash", { command: "printf host" })
    expect(result.isError).toBe(false)
    expect(textOf(result)).toContain("host")
    expect(result.details).toMatchObject({ sandboxed: false })
  })
})
