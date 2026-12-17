import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { resolveVerifyConfig, runVerify } from "./write-verify.js"

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-verify-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("resolveVerifyConfig", () => {
  it("is disabled by the env gate", () => {
    expect(resolveVerifyConfig(tempDir(), { BUTLER_V5_TASK_VERIFY: "off" })).toBeNull()
  })

  it("reads commands from env, split by semicolon or newline", () => {
    const config = resolveVerifyConfig(tempDir(), {
      BUTLER_V5_TASK_VERIFY_COMMANDS: "pnpm typecheck;\npnpm lint",
    })
    expect(config?.commands).toEqual(["pnpm typecheck", "pnpm lint"])
  })

  it("reads commands from .butler/verify.json", () => {
    const cwd = tempDir()
    mkdirSync(join(cwd, ".butler"), { recursive: true })
    writeFileSync(join(cwd, ".butler", "verify.json"), JSON.stringify({ commands: ["echo ok"] }))
    expect(resolveVerifyConfig(cwd)?.commands).toEqual(["echo ok"])
  })

  it("returns null when no commands are configured", () => {
    expect(resolveVerifyConfig(tempDir())).toBeNull()
  })
})

describe("runVerify", () => {
  it("returns ok and no output when commands pass", async () => {
    const result = await runVerify(
      { commands: ["echo fine"], timeoutMs: 5_000, maxLines: 10 },
      tempDir(),
    )
    expect(result.ok).toBe(true)
    expect(result.output).toBe("")
  })

  it("returns the failing command output", async () => {
    const result = await runVerify(
      { commands: ["echo boom && exit 1"], timeoutMs: 5_000, maxLines: 10 },
      tempDir(),
    )
    expect(result.ok).toBe(false)
    expect(result.output).toContain("$ echo boom && exit 1")
    expect(result.output).toContain("boom")
  })

  it("stops at the first failure and truncates long output", async () => {
    const command = "for i in 1 2 3 4 5; do echo line$i; done; exit 1"
    const result = await runVerify(
      { commands: [command, "echo should-not-run"], timeoutMs: 5_000, maxLines: 2 },
      tempDir(),
    )
    expect(result.ok).toBe(false)
    expect(result.output).toContain("line1")
    expect(result.output).toContain("省略 3 行")
    expect(result.output).not.toContain("should-not-run")
  })

  it("does not expose host secrets to verify commands", async () => {
    process.env["WFXM_VERIFY_SECRET"] = "leak"
    try {
      const result = await runVerify(
        {
          commands: ['printf "SECRET=%s" "${WFXM_VERIFY_SECRET:-none}"; exit 1'],
          timeoutMs: 5_000,
          maxLines: 10,
        },
        tempDir(),
      )
      expect(result.ok).toBe(false)
      expect(result.output).toContain("SECRET=none")
      expect(result.output).not.toContain("SECRET=leak")
    } finally {
      delete process.env["WFXM_VERIFY_SECRET"]
    }
  })

  it("fails closed when the injected sandbox is unavailable", async () => {
    const result = await runVerify(
      { commands: ["echo ok"], timeoutMs: 5_000, maxLines: 10 },
      tempDir(),
      { sandbox: () => ({ error: "bubblewrap unavailable" }) },
    )
    expect(result.ok).toBe(false)
    expect(result.output).toContain("bubblewrap unavailable")
  })
})
