import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { runWechatLogin } from "./wechat-login.js"

describe("runWechatLogin", () => {
  it("stops with a clear message when the wechat account is already binded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-login-binded-"))
    const envPath = join(dir, "env")
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes("get_bot_qrcode")) {
        return new Response(
          JSON.stringify({ qrcode: "hex-b", qrcode_img_content: "https://scan.example/qr" }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ status: "binded_redirect" }), { status: 200 })
    })
    const logs: string[] = []
    const result = await runWechatLogin({
      envPath,
      fetch: fetchMock as unknown as typeof fetch,
      timeoutMs: 5_000,
      pollMs: 1,
      sleep: async () => undefined,
      log: (msg) => logs.push(msg),
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.code).toBe("binded")
    expect(result.ok === false && result.reason).toContain("已绑定")
    expect(logs.join("\n")).toContain("保持现状")
    expect(existsSync(envPath)).toBe(false)
  })

  it("writes env after QR confirmed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-login-"))
    const envPath = join(dir, "env")
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url)
      if (href.includes("get_bot_qrcode")) {
        return new Response(
          JSON.stringify({ qrcode: "hex-1", qrcode_img_content: "https://scan.example/qr" }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          status: "confirmed",
          ilink_bot_id: "bot-acc",
          bot_token: "tok-acc",
          baseurl: "https://ilinkai.weixin.qq.com",
          ilink_user_id: "u-1",
        }),
        { status: 200 },
      )
    })
    const logs: string[] = []
    const result = await runWechatLogin({
      envPath,
      fetch: fetchMock as unknown as typeof fetch,
      timeoutMs: 5_000,
      pollMs: 1,
      sleep: async () => undefined,
      log: (msg) => logs.push(msg),
    })
    expect(result).toEqual({ ok: true, accountId: "bot-acc" })
    expect(logs.join("\n")).toContain("https://scan.example/qr")
    expect(logs.join("\n")).toContain("二维码已保存")
    // 终端二维码：ANSI 白底黑块，SSH 下可直接扫
    expect(logs.join("\n")).toContain("\u001b[47m\u001b[30m")
    const qrPath = join(dir, "wechat-login-qr.png")
    expect(existsSync(qrPath)).toBe(true)
    expect(statSync(qrPath).size).toBeGreaterThan(0)
    expect(logs.join("\n")).not.toContain("tok-acc")
    expect(logs.join("\n")).not.toContain("bot-acc")
    expect(readFileSync(envPath, "utf8")).toContain("WECHAT_TOKEN=tok-acc")
    expect(readFileSync(envPath, "utf8")).toContain("WECHAT_ACCOUNT_ID=bot-acc")
  })

  it("backs up the previous env with private permissions before rotating token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-login-backup-"))
    const envPath = join(dir, "env")
    writeFileSync(envPath, "WECHAT_TOKEN=old-secret\nWECHAT_ACCOUNT_ID=old-bot\n", {
      mode: 0o600,
    })
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url)
      if (href.includes("get_bot_qrcode")) {
        return new Response(JSON.stringify({ qrcode: "hex-2", qrcode_img_content: "qr-2" }))
      }
      return new Response(
        JSON.stringify({
          status: "confirmed",
          ilink_bot_id: "bot-new",
          bot_token: "tok-new",
          baseurl: "https://ilinkai.weixin.qq.com",
          ilink_user_id: "wx-owner-new",
        }),
      )
    })
    const logs: string[] = []
    const result = await runWechatLogin({
      envPath,
      fetch: fetchMock as unknown as typeof fetch,
      timeoutMs: 5_000,
      pollMs: 1,
      sleep: async () => undefined,
      now: () => Date.parse("2026-12-08T00:00:00.000Z"),
      log: (msg) => logs.push(msg),
    })
    expect(result.ok).toBe(true)
    const backupName = readdirSync(dir).find((name) => name.startsWith("env.bak-"))
    expect(backupName).toBeDefined()
    const backupPath = join(dir, backupName!)
    expect(readFileSync(backupPath, "utf8")).toContain("WECHAT_TOKEN=old-secret")
    expect(statSync(backupPath).mode & 0o777).toBe(0o600)
    expect(readFileSync(envPath, "utf8")).toContain("WECHAT_TOKEN=tok-new")
    expect(readFileSync(envPath, "utf8")).toContain("BUTLER_OWNER_WECHAT_ID=wx-owner-new")
    expect(readFileSync(envPath, "utf8")).toContain("WECHAT_DM_POLICY=allowlist")
    expect(logs.join("\n")).toContain("已将扫码确认用户设置为微信 owner")
    expect(logs.join("\n")).not.toContain("old-secret")
    expect(logs.join("\n")).not.toContain("wx-owner-new")
  })

  it("merges new owner with existing owner and preserves explicit open policy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "butler-v5-login-merge-"))
    const envPath = join(dir, "env")
    writeFileSync(
      envPath,
      [
        "BUTLER_OWNER_WECHAT_ID=wx-old",
        "WECHAT_DM_POLICY=open",
        "WECHAT_ALLOWED_USERS=wx-extra",
      ].join("\n"),
    )
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes("get_bot_qrcode")) {
        return new Response(JSON.stringify({ qrcode: "hex-3", qrcode_img_content: "qr-3" }))
      }
      return new Response(
        JSON.stringify({
          status: "confirmed",
          ilink_bot_id: "bot-3",
          bot_token: "tok-3",
          baseurl: "https://ilinkai.weixin.qq.com",
          ilink_user_id: "wx-new",
        }),
      )
    })
    const result = await runWechatLogin({
      envPath,
      fetch: fetchMock as unknown as typeof fetch,
      timeoutMs: 5_000,
      pollMs: 1,
      sleep: async () => undefined,
      log: () => undefined,
    })
    expect(result.ok).toBe(true)
    const raw = readFileSync(envPath, "utf8")
    expect(raw).toContain("BUTLER_OWNER_WECHAT_ID=wx-old,wx-new")
    expect(raw.match(/WECHAT_DM_POLICY=open/g)).toHaveLength(1)
    expect(raw).toContain("WECHAT_ALLOWED_USERS=wx-extra")
  })
})
