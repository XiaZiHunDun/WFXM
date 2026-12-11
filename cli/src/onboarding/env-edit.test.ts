import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { applyEnvValues, updateEnvContent, writeEnvFileValues } from "./env-edit.js"

describe("updateEnvContent", () => {
  const base = [
    "# 示例配置",
    "PORT=3000",
    "# DEEPSEEK_API_KEY=",
    "BUTLER_V5_MODEL_PLAN=deepseek-flash",
    "",
  ].join("\n")

  it("replaces active assignments and keeps comments", () => {
    const next = updateEnvContent(base, {
      PORT: "3100",
      BUTLER_V5_MODEL_PLAN: "MiniMax-M3.1-Flash",
    })
    expect(next).toContain("PORT=3100")
    expect(next).toContain("BUTLER_V5_MODEL_PLAN=MiniMax-M3.1-Flash")
    expect(next).toContain("# 示例配置")
  })

  it("turns a commented placeholder into an active key", () => {
    const next = updateEnvContent(base, { DEEPSEEK_API_KEY: "sk-test" })
    expect(next).toContain("\nDEEPSEEK_API_KEY=sk-test\n")
    expect(next).not.toContain("# DEEPSEEK_API_KEY=")
  })

  it("appends unknown keys once and keeps export prefixes", () => {
    const next = updateEnvContent("export PORT=3000\n", {
      MINIMAX_IMAGE_MODEL: "image-01",
    })
    expect(next).toContain("export PORT=3000")
    expect(next).toContain("MINIMAX_IMAGE_MODEL=image-01")
    expect(next.match(/MINIMAX_IMAGE_MODEL=/g)).toHaveLength(1)
  })

  it("writes empty values instead of deleting the key", () => {
    const next = updateEnvContent("WECHAT_TOKEN=old\n", { WECHAT_TOKEN: "" })
    expect(next).toContain("WECHAT_TOKEN=\n")
  })
})

describe("writeEnvFileValues", () => {
  it("backs up the previous env and keeps 600 permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-setup-env-"))
    const envPath = join(dir, "env")
    writeFileSync(envPath, "PORT=3000\n", { mode: 0o600 })
    const result = writeEnvFileValues(envPath, { PORT: "3200" })
    expect(readFileSync(envPath, "utf8")).toContain("PORT=3200")
    expect(result.backupPath).toBeDefined()
    expect(readFileSync(result.backupPath ?? "", "utf8")).toContain("PORT=3000")
    expect(statSync(envPath).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir).some((name) => name.includes(".tmp-"))).toBe(false)
  })
})

describe("writeEnvFileValues backup retention", () => {
  it("keeps the newest 3 automatic backups and leaves manual ones alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-setup-env-retention-"))
    const envPath = join(dir, "env")
    writeFileSync(envPath, "PORT=3000\n", { mode: 0o600 })
    for (let i = 1; i <= 5; i += 1) {
      writeEnvFileValues(envPath, { PORT: String(3000 + i) })
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    writeFileSync(join(dir, "env.bak-manual"), "PORT=keep\n")

    const automatic = readdirSync(dir)
      .filter((name) => /^env\.bak-\d{4}-\d{2}-\d{2}T/.test(name))
      .sort()
    expect(automatic).toHaveLength(3)
    expect(readFileSync(join(dir, automatic[0] ?? ""), "utf8")).toContain("PORT=3002")
    expect(readFileSync(join(dir, automatic[2] ?? ""), "utf8")).toContain("PORT=3004")
    expect(existsSync(join(dir, "env.bak-manual"))).toBe(true)
  })
})

describe("updateEnvContent idempotency", () => {
  it("keeps the file byte-identical when setup reuses existing values", () => {
    const base = "PORT=3000\nDEEPSEEK_API_KEY=sk-test\n"
    let next = base
    for (let i = 0; i < 3; i += 1) next = updateEnvContent(next, {})
    expect(next).toBe(base)
  })
})

describe("applyEnvValues", () => {
  it("sets non-empty values and removes empty ones", () => {
    const env: NodeJS.ProcessEnv = { OLD: "keep" }
    applyEnvValues(env, { OLD: "", NEW: "value" })
    expect(env["OLD"]).toBeUndefined()
    expect(env["NEW"]).toBe("value")
  })
})
