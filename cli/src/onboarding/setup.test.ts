import { describe, expect, it } from "vitest"
import {
  collectSetupAnswers,
  detectManagerProvider,
  setupEnvUpdates,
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

describe("detectManagerProvider", () => {
  it("prefers Anthropic, then model-name ownership, then available keys", () => {
    expect(detectManagerProvider({ ANTHROPIC_API_KEY: "a" })).toBe("anthropic")
    expect(
      detectManagerProvider({
        BUTLER_V5_MODEL_PLAN: "MiniMax-M3.1-Flash",
        MINIMAX_CN_API_KEY: "m",
      }),
    ).toBe("minimax-cn")
    expect(detectManagerProvider({ BUTLER_V5_MODEL_PLAN: "deepseek-flash" })).toBe("deepseek")
    expect(detectManagerProvider({ MINIMAX_API_KEY: "m" })).toBe("minimax-intl")
    expect(detectManagerProvider({})).toBeUndefined()
  })
})

describe("collectSetupAnswers", () => {
  it("asks only about WeChat and keeps the current config on enter", async () => {
    const answers = await collectSetupAnswers(fakeIo([""]), {})
    expect(answers).toEqual({ wechatMode: "keep", wechatToken: "", wechatOwner: "" })
  })

  it("collects an existing token and owner for upgrades", async () => {
    const answers = await collectSetupAnswers(fakeIo(["3", "owner-1"], ["tok"]), {})
    expect(answers).toEqual({ wechatMode: "token", wechatToken: "tok", wechatOwner: "owner-1" })
  })

  it("never asks for model or image settings", async () => {
    const answers = await collectSetupAnswers(fakeIo([""]), {})
    expect(Object.keys(answers).sort()).toEqual(["wechatMode", "wechatOwner", "wechatToken"])
  })
})

describe("setupEnvUpdates", () => {
  it("keeps existing config when every answer is keep", () => {
    expect(
      setupEnvUpdates(baseAnswers, { PORT: "3000", BUTLER_V5_MODEL_PLAN: "deepseek-flash" }),
    ).toEqual({})
  })

  it("writes an existing token without asking for QR", () => {
    const updates = setupEnvUpdates(
      { ...baseAnswers, wechatMode: "token", wechatToken: "tok", wechatOwner: "owner-1" },
      {},
    )
    expect(updates).toMatchObject({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      WECHAT_DM_POLICY: "allowlist",
      BUTLER_OWNER_WECHAT_ID: "owner-1",
    })
  })

  it("keeps an explicit DM policy when filling an existing token", () => {
    const updates = setupEnvUpdates(
      { ...baseAnswers, wechatMode: "token", wechatToken: "tok" },
      { WECHAT_DM_POLICY: "open" },
    )
    expect(updates).not.toHaveProperty("WECHAT_DM_POLICY")
  })

  it("only enables iLink for QR login", () => {
    expect(setupEnvUpdates({ ...baseAnswers, wechatMode: "qr" }, {})).toEqual({
      BUTLER_V5_ILINK_ENABLED: "1",
    })
  })

  it("disables WeChat without touching other keys", () => {
    expect(setupEnvUpdates({ ...baseAnswers, wechatMode: "off" }, {})).toEqual({
      BUTLER_V5_ILINK_ENABLED: "0",
    })
  })

  it("does not write model or media keys from the wizard", () => {
    const updates = setupEnvUpdates(
      { ...baseAnswers, wechatMode: "token", wechatToken: "tok", wechatOwner: "owner" },
      {},
    )
    expect(updates).not.toHaveProperty("DEEPSEEK_API_KEY")
    expect(updates).not.toHaveProperty("BUTLER_V5_MODEL_PLAN")
    expect(updates).not.toHaveProperty("MINIMAX_IMAGE_MODEL")
  })
})
