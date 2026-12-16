import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig, normalizeConfig, projectConfig } from "@butler/adapters/config.js"
import { migrateLegacyEnv } from "./migrate.js"
import { renderConfigYaml, renderCredentialsYaml } from "./template.js"
import { parseModelRuntime } from "@butler/ports/core/model-runtime.js"

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-config-"))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("normalizeConfig", () => {
  it("applies defaults and materializes referenced preset providers", () => {
    const { config, issues } = normalizeConfig({
      model: { plan: { provider: "deepseek", model: "deepseek-flash" } },
    })
    expect(issues).toEqual([])
    expect(config.server.port).toBe(3000)
    expect(config.server.wsPort).toBe(3001)
    expect(config.server.database).toBe("pglite")
    expect(config.model.planVisionInput).toBe("auto")
    expect(config.providers["deepseek"]).toBeDefined()
  })

  it("rejects invalid ports and missing provider references", () => {
    const { issues } = normalizeConfig({
      server: { port: 3000, wsPort: 3000 },
      model: { plan: { provider: "nope", model: "x" } },
    })
    expect(issues.some((issue) => issue.level === "error" && issue.path === "server.wsPort")).toBe(
      true,
    )
    expect(issues.some((issue) => issue.path === "model.plan")).toBe(true)
  })
})

describe("loadConfig", () => {
  it("merges system/user/local layers and expands ${ENV} refs", () => {
    const xdg = tempDir()
    const cwd = tempDir()
    mkdirSync(join(xdg, "wfxm"), { recursive: true })
    writeFileSync(
      join(xdg, "wfxm", "config.yaml"),
      ["version: 1", "providers:", "  deepseek:", "    baseUrl: https://relay.example.com/v1"].join(
        "\n",
      ),
    )
    writeFileSync(
      join(cwd, "wfxm.yaml"),
      [
        "version: 1",
        "server:",
        "  port: 4100",
        "model:",
        "  plan: { provider: deepseek, model: deepseek-flash }",
      ].join("\n"),
    )

    const loaded = loadConfig({ env: { XDG_CONFIG_HOME: xdg, HOME: cwd }, cwd })
    expect(loaded.found).toBe(true)
    expect(loaded.configFiles).toHaveLength(2)
    expect(loaded.config.server.port).toBe(4100)
    expect(loaded.config.providers["deepseek"]?.baseUrl).toBe("https://relay.example.com/v1")
  })

  it("merges credentials and keeps them out of config.yaml", () => {
    const cwd = tempDir()
    writeFileSync(
      join(cwd, "wfxm.yaml"),
      [
        "version: 1",
        "model:",
        "  plan: { provider: deepseek, model: deepseek-flash }",
        "wechat:",
        "  enabled: true",
      ].join("\n"),
    )
    writeFileSync(
      join(cwd, "credentials.yaml"),
      [
        "providers:",
        "  deepseek:",
        "    apiKey: sk-secret",
        "server:",
        "  inboundSecret: abc",
      ].join("\n"),
    )

    const loaded = loadConfig({ env: { XDG_CONFIG_HOME: join(cwd, "missing"), HOME: cwd }, cwd })
    expect(loaded.credentialsFiles).toHaveLength(1)
    expect(loaded.config.providers["deepseek"]?.apiKey).toBe("sk-secret")
    expect(loaded.config.server.inboundSecret).toBe("abc")
    expect(renderConfigYaml(loaded.config)).not.toContain("sk-secret")
  })
})

describe("projectConfig", () => {
  it("projects roles, providers and legacy keys into env", () => {
    const { config } = normalizeConfig({
      server: { port: 4100, wsPort: 4101 },
      providers: {
        deepseek: { apiKey: "sk-1" },
        "company-gw": { apiKey: "gw-1", baseUrl: "https://gw.example.com/v1" },
      },
      model: {
        plan: { provider: "deepseek", model: "deepseek-flash" },
        exec: { provider: "company-gw", model: "company-large" },
        vision: { provider: "company-gw", model: "company-vl" },
      },
    })
    const { values, runtime } = projectConfig(config, { env: {} })
    expect(values["PORT"]).toBe("4100")
    expect(values["WS_PORT"]).toBe("4101")
    expect(values["BUTLER_V5_MODEL_PLAN"]).toBe("deepseek-flash")
    expect(values["BUTLER_V5_MODEL_PLAN_PROVIDER"]).toBe("deepseek")
    expect(values["BUTLER_V5_MODEL_EXEC_PROVIDER"]).toBe("company-gw")
    expect(values["DEEPSEEK_API_KEY"]).toBe("sk-1")
    expect(values["BUTLER_V5_VISION_PROVIDER"]).toBe("company-gw")
    const parsed = parseModelRuntime(values)
    expect(parsed?.roles.exec).toEqual({ provider: "company-gw", model: "company-large" })
    expect(parsed?.providers["company-gw"]?.apiKey).toBe("gw-1")
    expect(runtime.providers["company-gw"]?.api).toBe("openai")
  })

  it("projects MiniMax deepseek-flash for plan/exec/intake", () => {
    const { config } = normalizeConfig({
      providers: {
        minimax: {
          apiKey: "sk-mm",
          models: [{ id: "deepseek-flash", input: ["text", "image"] }],
        },
      },
      model: {
        plan: { provider: "minimax", model: "deepseek-flash" },
        exec: { provider: "minimax", model: "deepseek-flash" },
        intake: { provider: "minimax", model: "deepseek-flash" },
      },
    })
    const { values, runtime } = projectConfig(config, { env: {} })
    expect(values["BUTLER_V5_MODEL_PLAN_PROVIDER"]).toBe("minimax")
    expect(values["BUTLER_V5_MODEL_PLAN"]).toBe("deepseek-flash")
    expect(values["BUTLER_V5_MODEL_EXEC_PROVIDER"]).toBe("minimax")
    expect(values["BUTLER_V5_MODEL_EXEC"]).toBe("deepseek-flash")
    expect(values["BUTLER_V5_MODEL_INTAKE_PROVIDER"]).toBe("minimax")
    expect(values["BUTLER_V5_MODEL_INTAKE"]).toBe("deepseek-flash")
    expect(values["MINIMAX_CN_API_KEY"]).toBe("sk-mm")
    expect(runtime.roles.plan).toEqual({ provider: "minimax", model: "deepseek-flash" })
    expect(runtime.roles.exec).toEqual({ provider: "minimax", model: "deepseek-flash" })
    expect(runtime.providers["minimax"]?.models.map((item) => item.id)).toContain("deepseek-flash")
  })
})

describe("migrateLegacyEnv", () => {
  it("maps provider keys, roles, wechat and reports unmapped keys", () => {
    const result = migrateLegacyEnv({
      DEEPSEEK_API_KEY: "sk-1",
      BUTLER_V5_MODEL_PLAN: "deepseek-flash",
      BUTLER_V5_MODEL_EXEC: "deepseek-reasoner",
      BUTLER_V5_PGLITE_DATA_DIR: "/tmp/wfxm-data",
      PORT: "3200",
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "wx-token",
      BUTLER_OWNER_WECHAT_ID: "owner-1",
      BUTLER_V5_SANDBOX: "bubblewrap",
    })
    expect(result.config.model.plan).toEqual({ provider: "deepseek", model: "deepseek-flash" })
    expect(result.config.model.exec).toEqual({ provider: "deepseek", model: "deepseek-reasoner" })
    expect(result.config.server.port).toBe(3200)
    expect(result.config.wechat.enabled).toBe(true)
    expect(result.credentials.providers["deepseek"]?.apiKey).toBe("sk-1")
    expect(result.credentials.wechat?.token).toBe("wx-token")
    expect(result.unmapped).toContain("BUTLER_V5_SANDBOX")
    expect(result.unmapped).not.toContain("DEEPSEEK_API_KEY")
  })
})

describe("mail config（163 邮箱 / IMAP 只读 + 草稿）", () => {
  it("normalizes mail fields and validates port/incomplete config", () => {
    const { config, issues } = normalizeConfig({
      mail: {
        host: "imap.163.com",
        port: "993",
        secure: true,
        user: "me@163.com",
        draftFolder: "草稿箱",
      },
    })
    expect(issues).toEqual([])
    expect(config.mail).toEqual({
      host: "imap.163.com",
      port: 993,
      secure: true,
      user: "me@163.com",
      draftFolder: "草稿箱",
    })

    const smtp = normalizeConfig({
      mail: {
        host: "imap.example.com",
        user: "me@example.com",
        smtpHost: "smtp.example.com",
        smtpPort: "587",
        smtpSecure: false,
      },
    })
    expect(smtp.issues).toEqual([])
    expect(smtp.config.mail).toEqual({
      host: "imap.example.com",
      user: "me@example.com",
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpSecure: false,
    })

    const badSmtpPort = normalizeConfig({
      mail: { host: "imap.163.com", user: "me@163.com", smtpPort: 99999 },
    })
    expect(
      badSmtpPort.issues.some((issue) => issue.level === "error" && issue.path === "mail.smtpPort"),
    ).toBe(true)

    const badPort = normalizeConfig({
      mail: { host: "imap.163.com", user: "me@163.com", port: 99999 },
    })
    expect(
      badPort.issues.some((issue) => issue.level === "error" && issue.path === "mail.port"),
    ).toBe(true)

    const incomplete = normalizeConfig({ mail: { host: "imap.163.com" } })
    expect(
      incomplete.issues.some((issue) => issue.level === "warning" && issue.path === "mail.user"),
    ).toBe(true)
  })

  it("merges credentials mail.password and never renders it into config.yaml", () => {
    const cwd = tempDir()
    writeFileSync(
      join(cwd, "wfxm.yaml"),
      [
        "version: 1",
        "mail:",
        "  host: imap.163.com",
        "  port: 993",
        "  user: me@163.com",
        "  smtpHost: smtp.163.com",
        "  smtpPort: 465",
        "  smtpSecure: true",
      ].join("\n"),
    )
    writeFileSync(join(cwd, "credentials.yaml"), "mail:\n  password: auth-code-163\n")
    const loaded = loadConfig({ env: { XDG_CONFIG_HOME: join(cwd, "missing"), HOME: cwd }, cwd })
    expect(loaded.config.mail?.password).toBe("auth-code-163")
    const configText = renderConfigYaml(loaded.config)
    expect(configText).toContain("imap.163.com")
    expect(configText).toContain("smtpHost: smtp.163.com")
    expect(configText).toContain("smtpPort: 465")
    expect(configText).not.toContain("auth-code-163")
    const credentialsText = renderCredentialsYaml({
      providers: {},
      mail: { password: "auth-code-163" },
    })
    expect(credentialsText).toContain("mail:")
    expect(credentialsText).toContain("auth-code-163")
  })

  it("projects mail into BUTLER_V5_MAIL_* env", () => {
    const { config } = normalizeConfig({
      mail: {
        host: "imap.163.com",
        port: 993,
        secure: false,
        user: "me@163.com",
        password: "auth-code",
        draftFolder: "草稿箱",
        smtpHost: "smtp.163.com",
        smtpPort: 465,
        smtpSecure: true,
      },
    })
    const { values } = projectConfig(config, { env: {} })
    expect(values["BUTLER_V5_MAIL_HOST"]).toBe("imap.163.com")
    expect(values["BUTLER_V5_MAIL_PORT"]).toBe("993")
    expect(values["BUTLER_V5_MAIL_SECURE"]).toBe("0")
    expect(values["BUTLER_V5_MAIL_USER"]).toBe("me@163.com")
    expect(values["BUTLER_V5_MAIL_PASSWORD"]).toBe("auth-code")
    expect(values["BUTLER_V5_MAIL_DRAFT_FOLDER"]).toBe("草稿箱")
    expect(values["BUTLER_V5_MAIL_SMTP_HOST"]).toBe("smtp.163.com")
    expect(values["BUTLER_V5_MAIL_SMTP_PORT"]).toBe("465")
    expect(values["BUTLER_V5_MAIL_SMTP_SECURE"]).toBe("1")
  })

  it("migrates BUTLER_V5_MAIL_* env into config.mail + credentials.mail.password", () => {
    const result = migrateLegacyEnv({
      BUTLER_V5_MAIL_HOST: "imap.163.com",
      BUTLER_V5_MAIL_PORT: "993",
      BUTLER_V5_MAIL_SECURE: "1",
      BUTLER_V5_MAIL_USER: "me@163.com",
      BUTLER_V5_MAIL_PASSWORD: "auth-code",
      BUTLER_V5_MAIL_DRAFT_FOLDER: "草稿箱",
      BUTLER_V5_MAIL_SMTP_HOST: "smtp.163.com",
      BUTLER_V5_MAIL_SMTP_PORT: "465",
      BUTLER_V5_MAIL_SMTP_SECURE: "1",
    })
    expect(result.config.mail).toEqual({
      host: "imap.163.com",
      port: 993,
      secure: true,
      user: "me@163.com",
      draftFolder: "草稿箱",
      smtpHost: "smtp.163.com",
      smtpPort: 465,
      smtpSecure: true,
    })
    expect(result.credentials.mail?.password).toBe("auth-code")
    expect(result.applied).toContain("BUTLER_V5_MAIL_PASSWORD")
    expect(result.applied).toContain("BUTLER_V5_MAIL_SMTP_HOST")
    expect(result.unmapped).not.toContain("BUTLER_V5_MAIL_HOST")
  })
})
