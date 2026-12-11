import { describe, expect, it } from "vitest"
import { detectManagerProvider, setupEnvUpdates, type SetupAnswers } from "./setup.js"

const baseAnswers: SetupAnswers = {
  wechatMode: "keep",
  wechatToken: "",
  wechatOwner: "",
  managerProvider: "keep",
  managerApiKey: "",
  execInput: "",
  mediaMode: "keep",
  visionProvider: "minimax",
  visionKey: "",
  minimaxKey: "",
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

  it("clears other provider keys when switching the manager provider", () => {
    const updates = setupEnvUpdates(
      {
        ...baseAnswers,
        managerProvider: "deepseek",
        managerApiKey: "sk-new",
      },
      { ANTHROPIC_API_KEY: "old", MINIMAX_CN_API_KEY: "mini" },
    )
    expect(updates).toMatchObject({
      DEEPSEEK_API_KEY: "sk-new",
      ANTHROPIC_API_KEY: "",
      MINIMAX_CN_API_KEY: "",
      BUTLER_V5_MODEL_PLAN: "deepseek-flash",
      BUTLER_V5_MODEL_EXEC: "deepseek-flash",
      BUTLER_V5_MODEL_INTAKE: "deepseek-flash",
    })
  })

  it("treats - as follow the manager model", () => {
    const updates = setupEnvUpdates(
      { ...baseAnswers, managerProvider: "minimax-cn", execInput: "-" },
      { MINIMAX_CN_API_KEY: "m" },
    )
    expect(updates["BUTLER_V5_MODEL_EXEC"]).toBe("MiniMax-M3.1-Flash")
  })

  it("uses a custom exec model as-is", () => {
    const updates = setupEnvUpdates(
      { ...baseAnswers, execInput: "deepseek-pro" },
      { BUTLER_V5_MODEL_PLAN: "deepseek-flash", DEEPSEEK_API_KEY: "sk" },
    )
    expect(updates["BUTLER_V5_MODEL_EXEC"]).toBe("deepseek-pro")
  })

  it("clears image config when disabled", () => {
    const updates = setupEnvUpdates({ ...baseAnswers, mediaMode: "off" }, {})
    expect(updates).toMatchObject({
      BUTLER_V5_VISION_PROVIDER: "",
      MINIMAX_VISION_MODEL: "",
      MINIMAX_IMAGE_MODEL: "",
      MINIMAX_IMAGE_ENDPOINT: "",
      BUTLER_V5_OCR_ENABLED: "0",
    })
  })

  it("configures vision + generation with the existing MiniMax key", () => {
    const updates = setupEnvUpdates(
      { ...baseAnswers, mediaMode: "generation", visionProvider: "minimax" },
      { MINIMAX_CN_API_KEY: "mini", MINIMAX_VISION_MODEL: "custom-vision" },
    )
    expect(updates).toMatchObject({
      BUTLER_V5_VISION_PROVIDER: "minimax",
      MINIMAX_VISION_MODEL: "custom-vision",
      MINIMAX_IMAGE_MODEL: "image-01",
      MINIMAX_IMAGE_ENDPOINT: "legacy",
    })
  })

  it("stores a new MiniMax key for generation in the CN slot by default", () => {
    const updates = setupEnvUpdates(
      {
        ...baseAnswers,
        mediaMode: "generation",
        visionProvider: "minimax",
        visionKey: "mini-new",
      },
      {},
    )
    expect(updates["MINIMAX_CN_API_KEY"]).toBe("mini-new")
  })

  it("uses DeepSeek vision without leaving MiniMax vision keys active", () => {
    const updates = setupEnvUpdates(
      {
        ...baseAnswers,
        mediaMode: "vision",
        visionProvider: "deepseek",
        visionKey: "ds-key",
      },
      { MINIMAX_VISION_MODEL: "MiniMax-M3.1-Flash" },
    )
    expect(updates).toMatchObject({
      BUTLER_V5_VISION_PROVIDER: "deepseek",
      DEEPSEEK_VISION_MODEL: "deepseek-flash",
      MINIMAX_VISION_MODEL: "",
      DEEPSEEK_API_KEY: "ds-key",
      MINIMAX_IMAGE_MODEL: "",
    })
  })
})
