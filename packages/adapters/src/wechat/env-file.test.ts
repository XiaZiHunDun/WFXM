import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { upsertWechatEnvFile } from "./env-file.js"

describe("upsertWechatEnvFile", () => {
  it("replaces token keys without dropping unrelated env", () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-env-"))
    const path = join(dir, "env")
    upsertWechatEnvFile(path, {
      token: "old-token",
      accountId: "old-id",
      baseUrl: "https://ilinkai.weixin.qq.com",
    })
    upsertWechatEnvFile(path, {
      token: "new-token",
      accountId: "new-id",
      baseUrl: "https://ilinkai.weixin.qq.com",
    })
    const text = readFileSync(path, "utf8")
    expect(text).toContain("WECHAT_TOKEN=new-token")
    expect(text).not.toContain("old-token")
    expect(text).toContain("BUTLER_V5_ILINK_ENABLED=1")
    expect(text.match(/WECHAT_TOKEN=/g)).toHaveLength(1)
    expect(text).not.toContain("Native iLink credentials")
  })

  it("rewrites the wechat section as one grouped block without duplicate placeholders", () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-env-"))
    const path = join(dir, "env")
    writeFileSync(
      path,
      [
        "PORT=3000",
        "# ── 6. 微信 iLink（可选；扫码或手填） ──────────────",
        "# BUTLER_V5_ILINK_ENABLED=1",
        "# WECHAT_TOKEN=",
        "# BUTLER_OWNER_WECHAT_ID=",
        "# WECHAT_DM_POLICY=allowlist",
        "",
      ].join("\n"),
    )
    upsertWechatEnvFile(path, {
      token: "tok",
      accountId: "bot-id",
      baseUrl: "https://ilinkai.weixin.qq.com",
      ownerUserId: "owner-new",
    })
    const text = readFileSync(path, "utf8")
    expect(text).toContain("PORT=3000")
    expect(text).toContain("# ── 微信 iLink 凭据")
    expect(text).not.toContain("# WECHAT_TOKEN=")
    expect(text).not.toContain("# BUTLER_V5_ILINK_ENABLED=1")
    expect(text.match(/^WECHAT_TOKEN=/gm)).toHaveLength(1)
    expect(text).toContain("WECHAT_ACCOUNT_ID=bot-id")
    expect(text).toContain("BUTLER_OWNER_WECHAT_ID=owner-new")
    expect(text).toContain("WECHAT_DM_POLICY=allowlist")
  })

  it("merges owners and keeps an explicit DM policy", () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-env-"))
    const path = join(dir, "env")
    writeFileSync(
      path,
      ["WECHAT_DM_POLICY=open", "BUTLER_OWNER_WECHAT_ID=owner-old", ""].join("\n"),
    )
    upsertWechatEnvFile(path, {
      token: "tok",
      accountId: "bot-id",
      baseUrl: "https://ilinkai.weixin.qq.com",
      ownerUserId: "owner-new",
    })
    const text = readFileSync(path, "utf8")
    expect(text).toContain("BUTLER_OWNER_WECHAT_ID=owner-old,owner-new")
    expect(text).toContain("WECHAT_DM_POLICY=open")
    expect(text.match(/^WECHAT_DM_POLICY=/gm)).toHaveLength(1)
  })

  it("does not keep an old dm policy when no owner is known", () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-env-"))
    const path = join(dir, "env")
    upsertWechatEnvFile(path, {
      token: "tok",
      accountId: "bot-id",
      baseUrl: "https://ilinkai.weixin.qq.com",
    })
    const text = readFileSync(path, "utf8")
    expect(text).not.toContain("WECHAT_DM_POLICY=")
  })
})
