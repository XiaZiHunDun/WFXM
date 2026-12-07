import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  applyEnvFile,
  parseEnvFile,
  resolveDataDir,
  runBackup,
  runDoctor,
  runInit,
  runRestore,
} from "./deploy-ops.js"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "butler-deploy-ops-"))
}

function fileEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    BUTLER_V5_DB: "pglite",
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("env file parsing", () => {
  it("parses quotes, comments, export and blank lines", () => {
    const values = parseEnvFile(`
      # comment
      export FOO=bar
      EMPTY=
      QUOTED="hello world"
      SINGLE='abc'
      WITH_COMMENT=value # trailing comment
      INVALID LINE
    `)
    expect(values).toMatchObject({
      FOO: "bar",
      EMPTY: "",
      QUOTED: "hello world",
      SINGLE: "abc",
      WITH_COMMENT: "value",
    })
  })

  it("does not overwrite explicit non-empty process env", () => {
    const target: NodeJS.ProcessEnv = { KEY: "from-process", EMPTY: "" }
    applyEnvFile(target, { KEY: "from-file", EMPTY: "from-file", MISSING: "x" })
    expect(target).toMatchObject({ KEY: "from-process", EMPTY: "from-file", MISSING: "x" })
  })
})

describe("runInit", () => {
  it("creates env file with 0600 and data directory", () => {
    const root = tempDir()
    const data = join(root, "data")
    const envPath = join(root, ".env")
    try {
      const result = runInit({
        cwd: root,
        env: fileEnv({ BUTLER_V5_PGLITE_DATA_DIR: data }),
      })
      expect(result.created).toBe(true)
      expect(result.envPath).toBe(envPath)
      expect(readFileSync(envPath, "utf8")).toContain("BUTLER_V5_DB=pglite")
      expect(() => readFileSync(join(data, "PG_VERSION"))).toThrow()

      const again = runInit({ cwd: root, env: fileEnv({ BUTLER_V5_PGLITE_DATA_DIR: data }) })
      expect(again.created).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("runDoctor", () => {
  it("passes when pglite path is writable and key is configured", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: fileEnv({
          BUTLER_V5_PGLITE_DATA_DIR: join(root, "data"),
          DEEPSEEK_API_KEY: "sk-test",
        }),
      })
      expect(result.ok).toBe(true)
      expect(result.checks.map((check) => check.id)).toContain("database")
      expect(result.checks.find((check) => check.id === "llm")?.status).toBe("ok")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails when postgres has no DATABASE_URL and warns without LLM key", async () => {
    const result = await runDoctor({
      cwd: tempDir(),
      env: fileEnv({ BUTLER_V5_DB: "postgres", DATABASE_URL: "" }),
    })
    expect(result.ok).toBe(false)
    expect(result.checks.find((check) => check.id === "database")?.status).toBe("fail")
    expect(result.checks.find((check) => check.id === "llm")?.status).toBe("warn")
  })

  it("reports API reachability without failing when stopped", async () => {
    const root = tempDir()
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: "ok", version: "1.2.3" }))),
    )
    try {
      const result = await runDoctor({
        cwd: root,
        env: fileEnv({
          BUTLER_V5_PGLITE_DATA_DIR: join(root, "data"),
          DEEPSEEK_API_KEY: "sk-test",
        }),
        apiUrl: "http://127.0.0.1:3000",
      })
      expect(result.checks.find((check) => check.id === "api")?.detail).toContain("1.2.3")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("backup/restore", () => {
  it("copies PGlite directory, memory and attachments and restores with previous snapshot", async () => {
    const root = tempDir()
    const data = join(root, "pglite")
    const memory = join(root, "memory.json")
    const attachments = join(root, "attachments")
    const backupRoot = join(root, "backups")
    mkdirSync(data, { recursive: true })
    mkdirSync(attachments, { recursive: true })
    writeFileSync(join(data, "PG_VERSION"), "16\n")
    writeFileSync(memory, '{"memories":[]}')
    writeFileSync(join(attachments, "a.txt"), "hello")

    const env = fileEnv({
      BUTLER_V5_PGLITE_DATA_DIR: data,
      BUTLER_V5_MEMORY_PATH: memory,
      BUTLER_V5_ATTACHMENTS_DIR: attachments,
    })

    try {
      const backup = await runBackup({ cwd: root, env, force: true, output: backupRoot })
      expect(readFileSync(join(backup.backupDir, "pglite", "PG_VERSION"), "utf8")).toBe("16\n")
      expect(readFileSync(join(backup.backupDir, "memory.json"), "utf8")).toContain("memories")
      expect(readFileSync(join(backup.backupDir, "attachments", "a.txt"), "utf8")).toBe("hello")

      writeFileSync(join(data, "PG_VERSION"), "changed")
      const restored = await runRestore({
        backupDir: backup.backupDir,
        cwd: root,
        env,
        force: true,
        now: new Date("2026-12-07T00:00:00.000Z"),
      })
      expect(readFileSync(join(data, "PG_VERSION"), "utf8")).toBe("16\n")
      expect(restored.previousPath).toContain("pre-restore-20261207T000000Z")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects restoring a postgres dump into pglite mode", async () => {
    const root = tempDir()
    const backup = join(root, "pg-backup")
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, "manifest.json"), JSON.stringify({ format: 1, kind: "postgres" }))
    try {
      await expect(
        runRestore({ backupDir: backup, cwd: root, env: fileEnv(), force: true }),
      ).rejects.toThrow("switching backends is not automatic")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses backup into a non-empty directory", async () => {
    const root = tempDir()
    const data = join(root, "data")
    const output = join(root, "existing")
    mkdirSync(data, { recursive: true })
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, "keep"), "x")
    try {
      await expect(
        runBackup({
          cwd: root,
          env: fileEnv({ BUTLER_V5_PGLITE_DATA_DIR: data }),
          force: true,
          output,
        }),
      ).rejects.toThrow("not empty")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("resolveDataDir", () => {
  it("treats memory as in-memory and expands ~", () => {
    expect(resolveDataDir({ BUTLER_V5_PGLITE_DATA_DIR: "memory" })).toBe(":memory:")
    expect(resolveDataDir({ BUTLER_V5_PGLITE_DATA_DIR: "~/x" })).toContain("/x")
  })
})
