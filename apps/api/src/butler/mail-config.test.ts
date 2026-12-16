import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { isMailToolsEnabled, readMailAccount, resolveSecretRef } from "./mail-config.js"

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-mail-config-"))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("mail-config", () => {
  it("reads native BUTLER_V5_MAIL_* env and parses port/secure/draftFolder", () => {
    const result = readMailAccount({
      env: {
        BUTLER_V5_MAIL_HOST: "imap.163.com",
        BUTLER_V5_MAIL_PORT: "993",
        BUTLER_V5_MAIL_SECURE: "1",
        BUTLER_V5_MAIL_USER: "me@163.com",
        BUTLER_V5_MAIL_PASSWORD: "auth-code",
        BUTLER_V5_MAIL_DRAFT_FOLDER: "草稿箱",
      },
      homeDir: tempDir(),
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.source).toBe("env")
      expect(result.account).toEqual({
        host: "imap.163.com",
        port: 993,
        secure: true,
        user: "me@163.com",
        password: "auth-code",
        draftFolder: "草稿箱",
      })
    }
  })

  it("falls back to legacy DSH_WFXM_MAIL_* env and honors secure=0", () => {
    const result = readMailAccount({
      env: {
        DSH_WFXM_MAIL_HOST: "imap.163.com",
        DSH_WFXM_MAIL_USER: "me@163.com",
        DSH_WFXM_MAIL_PASSWORD: "legacy-auth",
        DSH_WFXM_MAIL_SECURE: "0",
      },
      homeDir: tempDir(),
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.source).toBe("dsh-env")
      expect(result.account.port).toBe(993)
      expect(result.account.secure).toBe(false)
      expect(result.account.password).toBe("legacy-auth")
    }
  })

  it("loads legacy ~/.dsh/integrations/dsh-mail config + credentials refs", () => {
    const home = tempDir()
    const dir = join(home, ".dsh/integrations/dsh-mail")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        account: {
          host: "imap.163.com",
          port: 993,
          secure: true,
          user: "me@163.com",
          secretRef: "mail/163",
        },
      }),
    )
    writeFileSync(join(dir, "credentials.yaml"), "refs:\n  mail/163: auth-code-163\n")
    const result = readMailAccount({ env: {}, homeDir: home })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.source).toBe("file")
      expect(result.account.host).toBe("imap.163.com")
      expect(result.account.password).toBe("auth-code-163")
    }
    expect(resolveSecretRef("mail/163", join(dir, "credentials.yaml"))).toEqual({
      ok: true,
      value: "auth-code-163",
    })
  })

  it("returns readable errors when missing or malformed", () => {
    const home = tempDir()
    const missing = readMailAccount({ env: {}, homeDir: home })
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.code).toBe("config")
      expect(missing.message).toContain("未配置邮箱")
      expect(missing.message).toContain("credentials.yaml")
    }

    const dir = join(home, ".dsh/integrations/dsh-mail")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "config.json"), "{not-json")
    const malformed = readMailAccount({ env: {}, homeDir: home })
    expect(malformed.ok).toBe(false)
    if (!malformed.ok) expect(malformed.message).toContain("不是合法 JSON")

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        account: { host: "imap.163.com", user: "me@163.com", secretRef: "mail/163" },
      }),
    )
    writeFileSync(join(dir, "credentials.yaml"), "refs:\n  other: x\n")
    const noSecret = readMailAccount({ env: {}, homeDir: home })
    expect(noSecret.ok).toBe(false)
    if (!noSecret.ok) expect(noSecret.message).toContain("secretRef mail/163 not found")
  })

  it("reads optional SMTP overrides from env and legacy config file", () => {
    const fromEnv = readMailAccount({
      env: {
        BUTLER_V5_MAIL_HOST: "imap.163.com",
        BUTLER_V5_MAIL_USER: "me@163.com",
        BUTLER_V5_MAIL_PASSWORD: "auth-code",
        BUTLER_V5_MAIL_SMTP_HOST: "smtp.custom.example",
        BUTLER_V5_MAIL_SMTP_PORT: "587",
        BUTLER_V5_MAIL_SMTP_SECURE: "0",
      },
      homeDir: tempDir(),
    })
    expect(fromEnv.ok).toBe(true)
    if (fromEnv.ok) {
      expect(fromEnv.account.smtpHost).toBe("smtp.custom.example")
      expect(fromEnv.account.smtpPort).toBe(587)
      expect(fromEnv.account.smtpSecure).toBe(false)
    }

    const home = tempDir()
    const dir = join(home, ".dsh/integrations/dsh-mail")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        account: {
          host: "imap.163.com",
          user: "me@163.com",
          secretRef: "mail/163",
          smtpHost: "smtp.163.com",
          smtpPort: 465,
          smtpSecure: true,
        },
      }),
    )
    writeFileSync(join(dir, "credentials.yaml"), "refs:\n  mail/163: auth-code-163\n")
    const fromFile = readMailAccount({ env: {}, homeDir: home })
    expect(fromFile.ok).toBe(true)
    if (fromFile.ok) {
      expect(fromFile.account.smtpHost).toBe("smtp.163.com")
      expect(fromFile.account.smtpPort).toBe(465)
      expect(fromFile.account.smtpSecure).toBe(true)
    }
  })

  it("can be disabled explicitly", () => {
    expect(isMailToolsEnabled({})).toBe(true)
    expect(isMailToolsEnabled({ BUTLER_V5_MAIL_ENABLED: "1" })).toBe(true)
    expect(isMailToolsEnabled({ BUTLER_V5_MAIL_ENABLED: "0" })).toBe(false)
    expect(isMailToolsEnabled({ BUTLER_V5_MAIL_ENABLED: "off" })).toBe(false)
  })
})
