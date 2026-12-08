import { describe, expect, it } from "vitest"
import { resolvePiModelFromEnv } from "./pi-model.js"

describe("resolvePiModelFromEnv", () => {
  it("uses DeepSeek exec/plan without requiring MiniMax settings", () => {
    const config = resolvePiModelFromEnv({
      DEEPSEEK_API_KEY: "sk-test",
      BUTLER_V5_MODEL_EXEC: "deepseek-chat",
    })
    expect(config.model.provider).toBe("deepseek")
    expect(config.model.id).toBe("deepseek-chat")
    expect(config.model.baseUrl).toBe("https://api.deepseek.com")
    expect(config.apiKey).toBe("sk-test")
  })

  it("keeps MiniMax CN defaults and explicit base URL compatibility", () => {
    const config = resolvePiModelFromEnv({
      MINIMAX_CN_API_KEY: "minimax-test",
      MINIMAX_BASE_URL: "https://api.minimaxi.com/v1",
      MINIMAX_MODEL: "MiniMax-M3.1-Flash",
    })
    expect(config.model.provider).toBe("minimax")
    expect(config.model.baseUrl).toBe("https://api.minimaxi.com")
    expect(config.apiKey).toBe("minimax-test")
  })

  it("pairs an explicit CN base URL with the CN key even when a placeholder intl key exists", () => {
    const config = resolvePiModelFromEnv({
      MINIMAX_CN_API_KEY: "cn-real-key",
      MINIMAX_API_KEY: "test-minimax-key",
      MINIMAX_BASE_URL: "https://api.minimaxi.com/v1",
      BUTLER_V5_MODEL_EXEC: "MiniMax-M3.1-Flash",
    })
    expect(config.apiKey).toBe("cn-real-key")
    expect(config.model.baseUrl).toBe("https://api.minimaxi.com")
  })

  it("fails clearly when no model provider is configured", () => {
    expect(() => resolvePiModelFromEnv({})).toThrow(/At least one DeepSeek/)
  })
})
