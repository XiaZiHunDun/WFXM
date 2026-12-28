import { afterEach, describe, expect, it, vi } from "vitest"
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  applyEnvFile,
  credentialsFromConfig,
  parseEnvFile,
  resolveDataDir,
  resolveEnvFilePath,
  runBackup,
  runDoctor,
  runInit,
  postInitStorageMigrationHintLines,
  runRestore,
  wfxmConfigForSqliteDatabase,
} from "./deploy-ops.js"
import { normalizeConfig } from "./config/index.js"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "butler-deploy-ops-"))
}

const isolatedHome = join(tmpdir(), `butler-deploy-ops-home-${process.pid}`)

function fileEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    BUTLER_V5_DB: "pglite",
    // 隔离宿主 ~/.config/wfxm，避免真实配置泄露进 doctor 断言。
    HOME: isolatedHome,
    XDG_CONFIG_HOME: join(isolatedHome, ".config"),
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

describe("resolveEnvFilePath", () => {
  it("uses BUTLER_ENV_FILE before the legacy alias and resolves ~", () => {
    const cwd = tempDir()
    try {
      expect(
        resolveEnvFilePath({ BUTLER_ENV_FILE: "~/new-env", BUTLER_V5_ENV_PATH: "/old-env" }, cwd),
      ).toBe(join(process.env["HOME"] ?? "", "new-env"))
      expect(resolveEnvFilePath({ BUTLER_V5_ENV_PATH: "./legacy-env" }, cwd)).toBe(
        join(cwd, "legacy-env"),
      )
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it("prefers cwd .env over the native default and falls back cleanly", () => {
    const cwd = tempDir()
    try {
      writeFileSync(join(cwd, ".env"), "BUTLER_V5_DB=pglite\n")
      expect(resolveEnvFilePath({}, cwd)).toBe(join(cwd, ".env"))
      rmSync(join(cwd, ".env"))
      expect(resolveEnvFilePath({}, cwd)).toContain(join(".config", "butler-v5", "env"))
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe("runInit", () => {
  it("creates config.yaml + credentials.yaml with 0600 and data directory", () => {
    const root = tempDir()
    const data = join(root, "data")
    const configPath = join(root, "wfxm.yaml")
    try {
      const env = fileEnv({
        BUTLER_V5_PGLITE_DATA_DIR: data,
        DEEPSEEK_API_KEY: "sk-test",
        BUTLER_V5_MODEL_PLAN: "deepseek-flash",
      })
      const result = runInit({ cwd: root, env, configPath })
      expect(result.created).toBe(true)
      expect(result.configPath).toBe(configPath)
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
      expect(statSync(result.credentialsPath).mode & 0o777).toBe(0o600)

      const config = readFileSync(configPath, "utf8")
      expect(config).toContain("database: pglite")
      expect(config).toMatch(/BUTLER_V5_DURABLE_MEMORY:\s*["']?1["']?/)
      expect(config).toContain("provider: deepseek")
      expect(config).toContain("model: deepseek-flash")
      expect(config).toContain(`dataDir: ${data}`)
      expect(config).not.toContain("sk-test")

      const credentials = readFileSync(result.credentialsPath, "utf8")
      expect(credentials).toContain("sk-test")
      expect(credentials).toContain("inboundSecret")
      expect(() => readFileSync(join(data, "PG_VERSION"))).toThrow()

      expect(runInit({ cwd: root, env, configPath }).created).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("honors explicit data dir and ports from the installer environment", () => {
    const root = tempDir()
    try {
      const result = runInit({
        cwd: root,
        configPath: join(root, "wfxm.yaml"),
        env: fileEnv({
          BUTLER_V5_PGLITE_DATA_DIR: join(root, "custom-data"),
          PORT: "3456",
          WS_PORT: "3457",
        }),
      })
      const config = readFileSync(result.configPath, "utf8")
      expect(config).toContain("port: 3456")
      expect(config).toContain("wsPort: 3457")
      expect(config).toContain("memory: ")
      expect(config).toContain("attachments: ")
      expect(config).toContain("ilinkSync: ")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("writes provider, models and media capabilities from the wizard selection", () => {
    const root = tempDir()
    try {
      const result = runInit({
        cwd: root,
        configPath: join(root, "wfxm.yaml"),
        env: fileEnv({ BUTLER_V5_PGLITE_DATA_DIR: join(root, "data") }),
        selection: {
          providers: [{ id: "minimax", apiKey: "sk-test" }],
          plan: { providerId: "minimax", model: "MiniMax-M3.1-Flash" },
          vision: { providerId: "minimax", model: "MiniMax-M3.1-Flash" },
          image: { providerId: "minimax", model: "image-01" },
          enableWechat: true,
        },
      })
      const config = readFileSync(result.configPath, "utf8")
      expect(config).toContain("provider: minimax")
      expect(config).toContain("model: MiniMax-M3.1-Flash")
      expect(config).toContain("model: image-01")
      expect(config).toContain("enabled: true")
      expect(readFileSync(result.credentialsPath, "utf8")).toContain("sk-test")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("supports a separate task model", () => {
    const root = tempDir()
    try {
      const result = runInit({
        cwd: root,
        configPath: join(root, "wfxm.yaml"),
        env: fileEnv({ BUTLER_V5_PGLITE_DATA_DIR: join(root, "data") }),
        selection: {
          providers: [{ id: "deepseek", apiKey: "sk-model" }],
          plan: { providerId: "deepseek", model: "deepseek-flash" },
          exec: { providerId: "deepseek", model: "deepseek-reasoner" },
          enableWechat: false,
        },
      })
      const config = readFileSync(result.configPath, "utf8")
      expect(config).toContain("model: deepseek-flash")
      expect(config).toContain("model: deepseek-reasoner")
      expect(config).not.toContain("image:")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("postInitStorageMigrationHintLines", () => {
  it("suggests migrate-pglite-to-sqlite when default pglite", () => {
    const lines = postInitStorageMigrationHintLines(fileEnv({}))
    expect(lines.join("\n")).toContain("migrate-pglite-to-sqlite --dry-run")
  })

  it("is empty when database is already sqlite", () => {
    const lines = postInitStorageMigrationHintLines(
      fileEnv({ BUTLER_V5_DB: "sqlite", BUTLER_V5_SQLITE_PATH: "/tmp/v5.sqlite" }),
    )
    expect(lines).toEqual([])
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

  it("warns when manifest project ids diverge from PROJECT_ROOTS", async () => {
    const root = tempDir()
    try {
      mkdirSync(join(root, "config"), { recursive: true })
      writeFileSync(
        join(root, "config/project-knowledge-sources.json"),
        JSON.stringify({ version: 1, projects: { WFXM: { globs: ["DESIGN.md"] } } }),
      )
      const result = await runDoctor({
        cwd: root,
        env: fileEnv({
          BUTLER_V5_PGLITE_DATA_DIR: join(root, "data"),
          DEEPSEEK_API_KEY: "sk-test",
          BUTLER_V5_PROJECT_ROOTS: JSON.stringify({ OTHER: "/tmp/other" }),
        }),
      })
      const pk = result.checks.find((check) => check.id === "project-knowledge")
      expect(pk?.status).toBe("warn")
      expect(pk?.detail ?? "").toMatch(/WFXM|OTHER/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not report an image-only MiniMax key as an LLM key", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: fileEnv({
          BUTLER_V5_PGLITE_DATA_DIR: join(root, "data"),
          DEEPSEEK_API_KEY: "sk-test",
          MINIMAX_CN_API_KEY: "mm-image",
          BUTLER_V5_MODEL_PLAN: "deepseek-flash",
          BUTLER_V5_VISION_PROVIDER: "deepseek",
          MINIMAX_IMAGE_MODEL: "image-01",
        }),
      })
      const llm = result.checks.find((check) => check.id === "llm")
      expect(llm?.status).toBe("ok")
      expect(llm?.detail).toContain("LLM key configured: DEEPSEEK_API_KEY")
      expect(llm?.detail).toContain("仅图片能力: MINIMAX_CN_API_KEY")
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

  it("fails on missing LLM or model roles when requireLLM is set", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: fileEnv({ BUTLER_V5_PGLITE_DATA_DIR: join(root, "data") }),
        requireLLM: true,
      })
      expect(result.ok).toBe(false)
      expect(result.checks.find((check) => check.id === "llm")?.status).toBe("fail")
      expect(result.checks.find((check) => check.id === "model-roles")?.status).toBe("fail")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("passes requireLLM when a key and model roles are configured", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: fileEnv({
          BUTLER_V5_PGLITE_DATA_DIR: join(root, "data"),
          DEEPSEEK_API_KEY: "sk-test",
          BUTLER_V5_MODEL_PLAN: "deepseek-v4-flash",
          BUTLER_V5_MODEL_EXEC: "deepseek-v4-flash",
          BUTLER_V5_MODEL_INTAKE: "deepseek-v4-flash",
        }),
        requireLLM: true,
      })
      expect(result.ok).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("accepts MiniMax deepseek-flash when role provider is explicit", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: fileEnv({
          XDG_CONFIG_HOME: join(root, "xdg"),
          BUTLER_V5_PGLITE_DATA_DIR: join(root, "data"),
          DEEPSEEK_API_KEY: "sk-test",
          MINIMAX_API_KEY: "sk-mm",
          BUTLER_V5_MODEL_PLAN: "deepseek-flash",
          BUTLER_V5_MODEL_PLAN_PROVIDER: "minimax",
          BUTLER_V5_MODEL_EXEC: "deepseek-flash",
          BUTLER_V5_MODEL_EXEC_PROVIDER: "minimax",
          BUTLER_V5_MODEL_INTAKE: "deepseek-flash",
          BUTLER_V5_MODEL_INTAKE_PROVIDER: "minimax",
        }),
        requireLLM: true,
      })
      const roles = result.checks.find((check) => check.id === "model-roles")
      expect(roles?.status).toBe("ok")
      expect(roles?.detail).toContain("plan=minimax/deepseek-flash")
      expect(result.ok).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not probe the model API unless explicitly enabled", async () => {
    const modelProbe = vi.fn(async () => ({ id: "model-api", status: "ok" as const, detail: "ok" }))
    await runDoctor({
      cwd: tempDir(),
      env: fileEnv({ DEEPSEEK_API_KEY: "sk-test" }),
      modelProbe,
    })
    expect(modelProbe).not.toHaveBeenCalled()
  })

  it("uses explicit model probe result and never prints secret-bearing details itself", async () => {
    const modelProbe = vi.fn(async () => ({
      id: "model-api",
      status: "fail" as const,
      detail: "HTTP 401",
    }))
    const result = await runDoctor({
      cwd: tempDir(),
      env: fileEnv({ DEEPSEEK_API_KEY: "sk-test" }),
      checkModelApi: true,
      modelProbe,
    })
    expect(modelProbe).toHaveBeenCalledOnce()
    expect(result.checks.find((check) => check.id === "model-api")?.status).toBe("fail")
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

describe("runDoctor onboarding checks", () => {
  function baseEnv(root: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return fileEnv({
      BUTLER_V5_PGLITE_DATA_DIR: join(root, "data"),
      BUTLER_V5_MEMORY_PATH: join(root, "memory.json"),
      BUTLER_V5_ATTACHMENTS_DIR: join(root, "attachments"),
      BUTLER_V5_ILINK_SYNC_BUF_PATH: join(root, "ilink", "ilink-sync.json"),
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "xdg"),
      DEEPSEEK_API_KEY: "sk-test",
      ...overrides,
    })
  }

  it("includes version and install method in the result", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({ cwd: root, env: baseEnv(root) })
      expect(result.version).toBeTypeOf("string")
      expect(["source", "package", "unknown"]).toContain(result.installMethod)
      expect(result.checks.map((check) => check.id)).toContain("version")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails when WeChat is enabled without token or owner binding", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: baseEnv(root, { BUTLER_V5_ILINK_ENABLED: "1" }),
      })
      const wechat = result.checks.find((check) => check.id === "wechat")
      expect(wechat?.status).toBe("fail")
      expect(wechat?.detail).toContain("wechat-login")
      expect(result.ok).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("passes WeChat checks after token and owner are configured", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: baseEnv(root, {
          BUTLER_V5_ILINK_ENABLED: "1",
          WECHAT_TOKEN: "token-from-login",
          BUTLER_OWNER_WECHAT_ID: "owner-1",
        }),
      })
      expect(result.checks.find((check) => check.id === "wechat")?.status).toBe("ok")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails when OCR is enabled without a usable vision key", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: baseEnv(root, { DEEPSEEK_API_KEY: "", BUTLER_V5_OCR_ENABLED: "1" }),
      })
      expect(result.checks.find((check) => check.id === "media")?.status).toBe("fail")
      expect(result.ok).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails when an explicit MiniMax model has no MiniMax key", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: baseEnv(root, { BUTLER_V5_MODEL_PLAN: "MiniMax-M3.1-Flash" }),
      })
      const roles = result.checks.find((check) => check.id === "model-roles")
      expect(roles?.status).toBe("fail")
      expect(roles?.detail).toContain("BUTLER_V5_MODEL_PLAN")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports DeepSeek vision and warns on the demo inbound secret", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: baseEnv(root, { BUTLER_V5_VISION_PROVIDER: "deepseek" }),
      })
      expect(result.checks.find((check) => check.id === "media")?.detail).toContain(
        "vision=deepseek/deepseek-flash",
      )
      expect(result.checks.find((check) => check.id === "inbound-secret")?.status).toBe("warn")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails when the configured vision model is text-only", async () => {
    const root = tempDir()
    try {
      const result = await runDoctor({
        cwd: root,
        env: baseEnv(root, {
          BUTLER_V5_VISION_PROVIDER: "deepseek",
          DEEPSEEK_VISION_MODEL: "deepseek-v4-pro",
        }),
      })
      const media = result.checks.find((check) => check.id === "media")
      expect(media?.status).toBe("fail")
      expect(media?.detail).toContain("deepseek-flash")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports plan-vision=on for deepseek-flash and off for deepseek-v4-pro", async () => {
    const root = tempDir()
    try {
      const on = await runDoctor({
        cwd: root,
        env: baseEnv(root, { BUTLER_V5_MODEL_PLAN: "deepseek-flash" }),
      })
      expect(on.checks.find((check) => check.id === "media")?.detail).toContain("plan-vision=on")

      const off = await runDoctor({
        cwd: root,
        env: baseEnv(root, {
          BUTLER_V5_MODEL_PLAN: "deepseek-v4-pro",
          BUTLER_V5_VISION_PROVIDER: "minimax",
          MINIMAX_CN_API_KEY: "mm-key",
        }),
      })
      expect(off.checks.find((check) => check.id === "media")?.detail).toContain("plan-vision=off")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("warns when the env file is readable by group or others", async () => {
    const root = tempDir()
    const envPath = join(root, ".env")
    try {
      writeFileSync(envPath, "BUTLER_V5_DB=pglite\n")
      chmodSync(envPath, 0o644)
      const result = await runDoctor({
        cwd: root,
        env: baseEnv(root),
        envFile: envPath,
      })
      const envFile = result.checks.find((check) => check.id === "env-file")
      expect(envFile?.status).toBe("warn")
      expect(envFile?.detail).toContain("600")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports mail configuration status without exposing the auth code", async () => {
    const root = tempDir()
    const isolated = baseEnv(root)
    try {
      const missing = await runDoctor({ cwd: root, env: isolated })
      const missingMail = missing.checks.find((check) => check.id === "mail")
      expect(missingMail?.status).toBe("warn")
      expect(missingMail?.detail).toContain("wfxm mail setup")

      const configured = await runDoctor({
        cwd: root,
        env: {
          ...isolated,
          BUTLER_V5_MAIL_HOST: "imap.163.com",
          BUTLER_V5_MAIL_USER: "me@163.com",
          BUTLER_V5_MAIL_PASSWORD: "auth-code-secret",
          BUTLER_V5_MAIL_SMTP_HOST: "smtp.163.com",
          BUTLER_V5_MAIL_SMTP_PORT: "465",
        },
      })
      const mail = configured.checks.find((check) => check.id === "mail")
      expect(mail?.status).toBe("ok")
      expect(mail?.detail).toContain("me@163.com")
      expect(mail?.detail).toContain("smtp.163.com:465")
      expect(mail?.detail).not.toContain("auth-code-secret")

      const incomplete = await runDoctor({
        cwd: root,
        env: { ...isolated, BUTLER_V5_MAIL_HOST: "imap.163.com" },
      })
      const partial = incomplete.checks.find((check) => check.id === "mail")
      expect(partial?.status).toBe("warn")
      expect(partial?.detail).toContain("缺少 user/授权码")

      const disabled = await runDoctor({
        cwd: root,
        env: { ...isolated, BUTLER_V5_MAIL_ENABLED: "0" },
      })
      expect(disabled.checks.find((check) => check.id === "mail")?.status).toBe("ok")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("credentialsFromConfig", () => {
  it("保留 mail.password，避免 setup 重写凭据时丢掉授权码", () => {
    const { config } = normalizeConfig({
      mail: { host: "imap.163.com", user: "me@163.com", password: "auth-code" },
    })
    const credentials = credentialsFromConfig(config)
    expect(credentials.mail?.password).toBe("auth-code")
  })
})

describe("backup/restore", () => {
  it("copies PGlite directory, memory and attachments and restores with previous snapshot", async () => {
    const root = tempDir()
    const data = join(root, "pglite")
    const memory = join(root, "memory.json")
    const attachments = join(root, "attachments")
    const ilinkSync = join(root, "ilink", "ilink-sync.json")
    const backupRoot = join(root, "backups")
    mkdirSync(data, { recursive: true })
    mkdirSync(attachments, { recursive: true })
    mkdirSync(join(root, "ilink"), { recursive: true })
    writeFileSync(join(data, "PG_VERSION"), "16\n")
    writeFileSync(memory, '{"memories":[]}')
    writeFileSync(join(attachments, "a.txt"), "hello")
    writeFileSync(ilinkSync, '{"get_updates_buf":"cursor-1"}')

    const env = fileEnv({
      BUTLER_V5_PGLITE_DATA_DIR: data,
      BUTLER_V5_MEMORY_PATH: memory,
      BUTLER_V5_ATTACHMENTS_DIR: attachments,
      BUTLER_V5_ILINK_SYNC_BUF_PATH: ilinkSync,
    })

    try {
      const backup = await runBackup({ cwd: root, env, force: true, output: backupRoot })
      expect(readFileSync(join(backup.backupDir, "pglite", "PG_VERSION"), "utf8")).toBe("16\n")
      expect(readFileSync(join(backup.backupDir, "memory.json"), "utf8")).toContain("memories")
      expect(readFileSync(join(backup.backupDir, "attachments", "a.txt"), "utf8")).toBe("hello")
      expect(readFileSync(join(backup.backupDir, "ilink", "ilink-sync.json"), "utf8")).toContain(
        "cursor-1",
      )

      writeFileSync(join(data, "PG_VERSION"), "changed")
      writeFileSync(ilinkSync, '{"get_updates_buf":"cursor-new"}')
      const restored = await runRestore({
        backupDir: backup.backupDir,
        cwd: root,
        env,
        force: true,
        now: new Date("2026-12-07T00:00:00.000Z"),
      })
      expect(readFileSync(join(data, "PG_VERSION"), "utf8")).toBe("16\n")
      expect(readFileSync(ilinkSync, "utf8")).toContain("cursor-1")
      expect(restored.previousPath).toContain("pre-restore-20261207T000000Z")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("copies SQLite file and restores with previous snapshot", async () => {
    const root = tempDir()
    const sqlite = join(root, "v5.sqlite")
    const backupRoot = join(root, "backups")
    writeFileSync(sqlite, "sqlite-db-bytes")
    const env = fileEnv({
      BUTLER_V5_DB: "sqlite",
      BUTLER_V5_SQLITE_PATH: sqlite,
      NODE_ENV: "production",
    })
    try {
      const backup = await runBackup({ cwd: root, env, force: true, output: backupRoot })
      expect(readFileSync(join(backup.backupDir, "v5.sqlite"), "utf8")).toBe("sqlite-db-bytes")
      writeFileSync(sqlite, "mutated")
      const restored = await runRestore({
        backupDir: backup.backupDir,
        cwd: root,
        env,
        force: true,
        now: new Date("2026-12-25T00:00:00.000Z"),
      })
      expect(readFileSync(sqlite, "utf8")).toBe("sqlite-db-bytes")
      expect(restored.previousPath).toContain("pre-restore-20261225T000000Z")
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

describe("wfxmConfigForSqliteDatabase", () => {
  it("sets server.database sqlite and session store to drizzle", () => {
    const { config } = normalizeConfig({
      version: 1,
      server: { database: "pglite", dataDir: "~/.butler/v5-data" },
      providers: {},
      model: { planVisionInput: "auto" },
      wechat: {
        enabled: false,
        baseUrl: "",
        dmPolicy: "allowlist",
        groupPolicy: "disabled",
        allowedUsers: [],
      },
      paths: {},
      runtime: { env: { BUTLER_V5_BUTLER_SESSION_STORE: "sqlite" } },
    })
    const next = wfxmConfigForSqliteDatabase(config, "/home/user/.butler/v5.sqlite", "/home/user")
    expect(next.server.database).toBe("sqlite")
    expect(next.server.sqlitePath).toBe("~/.butler/v5.sqlite")
    expect(next.runtime.env["BUTLER_V5_BUTLER_SESSION_STORE"]).toBe("drizzle")
  })
})

describe("resolveDataDir", () => {
  it("treats memory as in-memory and expands ~", () => {
    expect(resolveDataDir({ BUTLER_V5_PGLITE_DATA_DIR: "memory" })).toBe(":memory:")
    expect(resolveDataDir({ BUTLER_V5_PGLITE_DATA_DIR: "~/x" })).toContain("/x")
  })
})
