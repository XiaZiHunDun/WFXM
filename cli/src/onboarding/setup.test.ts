import { describe, expect, it } from "vitest"
import type { Credentials, WechatConfig, WfxmConfig } from "../config/index.js"
import {
  applyWechatAnswers,
  askOwnerFallback,
  collectSetupAnswers,
  type SetupAnswers,
  type SetupIo,
} from "./setup.js"

function fakeIo(inputs: readonly string[], hidden: readonly string[] = []): SetupIo {
  const answers = [...inputs]
  const secrets = [...hidden]
  return {
    ask: async () => answers.shift() ?? "",
    askHidden: async () => secrets.shift() ?? "",
    print: () => {},
  }
}

const baseAnswers: SetupAnswers = {
  wechatMode: "keep",
  wechatToken: "",
  wechatOwner: "",
}

function wechat(overrides: Partial<WechatConfig> = {}): WechatConfig {
  return {
    enabled: false,
    baseUrl: "https://ilinkai.weixin.qq.com",
    dmPolicy: "allowlist",
    groupPolicy: "disabled",
    allowedUsers: [],
    ...overrides,
  }
}

function config(overrides: Partial<WechatConfig> = {}): WfxmConfig {
  return {
    version: 1,
    server: {
      host: "127.0.0.1",
      port: 3000,
      wsHost: "127.0.0.1",
      wsPort: 3001,
      dataDir: "~/.butler/v5-data",
      database: "pglite",
    },
    providers: { deepseek: { apiKey: "sk-1" } },
    model: { plan: { provider: "deepseek", model: "deepseek-flash" }, planVisionInput: "auto" },
    wechat: wechat(overrides),
    paths: {},
    runtime: { env: {} },
  }
}

describe("collectSetupAnswers", () => {
  it("asks only about WeChat and keeps the current config on enter", async () => {
    const answers = await collectSetupAnswers(fakeIo([""]), wechat())
    expect(answers).toEqual({ wechatMode: "keep", wechatToken: "", wechatOwner: "" })
  })

  it("collects an existing token and owner for upgrades", async () => {
    const answers = await collectSetupAnswers(fakeIo(["3", "owner-1"], ["tok"]), wechat())
    expect(answers).toEqual({ wechatMode: "token", wechatToken: "tok", wechatOwner: "owner-1" })
  })

  it("does not ask for the owner id before scanning a QR code", async () => {
    const answers = await collectSetupAnswers(fakeIo(["2"]), wechat())
    expect(answers).toEqual({ wechatMode: "qr", wechatToken: "", wechatOwner: "" })
  })

  it("never asks for model or image settings", async () => {
    const answers = await collectSetupAnswers(fakeIo([""]), wechat())
    expect(Object.keys(answers).sort()).toEqual(["wechatMode", "wechatOwner", "wechatToken"])
  })

  it("asks for the owner id only as a scan fallback", async () => {
    await expect(askOwnerFallback(fakeIo(["owner-3"]))).resolves.toBe("owner-3")
  })
})

describe("applyWechatAnswers", () => {
  const credentials: Credentials = { providers: { deepseek: { apiKey: "sk-1" } } }

  it("keeps existing config when every answer is keep", () => {
    const result = applyWechatAnswers(
      config({ enabled: true, token: "tok" }),
      credentials,
      baseAnswers,
    )
    expect(result.config.wechat.enabled).toBe(true)
    expect(result.credentials.wechat?.token).toBe("tok")
  })

  it("writes an existing token to credentials", () => {
    const result = applyWechatAnswers(config(), credentials, {
      ...baseAnswers,
      wechatMode: "token",
      wechatToken: "tok",
      wechatOwner: "owner-1",
    })
    expect(result.config.wechat.enabled).toBe(true)
    expect(result.config.wechat.ownerId).toBe("owner-1")
    expect(result.credentials.wechat?.token).toBe("tok")
    expect(result.credentials.providers["deepseek"]?.apiKey).toBe("sk-1")
  })

  it("only enables iLink for QR login", () => {
    const result = applyWechatAnswers(config(), credentials, { ...baseAnswers, wechatMode: "qr" })
    expect(result.config.wechat.enabled).toBe(true)
    expect(result.credentials.wechat).toBeUndefined()
  })

  it("writes the owner id collected during QR login", () => {
    const result = applyWechatAnswers(config(), credentials, {
      ...baseAnswers,
      wechatMode: "qr",
      wechatOwner: "owner-2",
    })
    expect(result.config.wechat.enabled).toBe(true)
    expect(result.config.wechat.ownerId).toBe("owner-2")
  })

  it("disables WeChat without touching other settings", () => {
    const result = applyWechatAnswers(config({ enabled: true, dmPolicy: "open" }), credentials, {
      ...baseAnswers,
      wechatMode: "off",
    })
    expect(result.config.wechat.enabled).toBe(false)
    expect(result.config.wechat.dmPolicy).toBe("open")
  })
})
