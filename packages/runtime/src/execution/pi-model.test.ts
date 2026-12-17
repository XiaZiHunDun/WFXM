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
    expect(config.model.baseUrl).toBe("https://api.deepseek.com/v1")
    expect(config.apiKey).toBe("sk-test")
  })

  it("keeps MiniMax CN defaults and explicit base URL compatibility", () => {
    const config = resolvePiModelFromEnv({
      MINIMAX_CN_API_KEY: "minimax-test",
      MINIMAX_BASE_URL: "https://api.minimaxi.com/v1",
      MINIMAX_MODEL: "MiniMax-M3.1-Flash",
    })
    expect(config.model.provider).toBe("minimax")
    expect(config.model.baseUrl).toBe("https://api.minimaxi.com/v1")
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
    expect(config.model.baseUrl).toBe("https://api.minimaxi.com/v1")
  })

  it("keeps custom chatPath providers without adding /v1", () => {
    const runtime = {
      providers: {
        zhipu: {
          api: "openai",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          apiKey: "zhipu-test",
          models: [{ id: "glm-4-plus" }],
        },
      },
      roles: { exec: { provider: "zhipu", model: "glm-4-plus" } },
    }
    const config = resolvePiModelFromEnv({
      BUTLER_V5_MODEL_CONFIG: JSON.stringify(runtime),
    })
    expect(config.model.provider).toBe("zhipu")
    expect(config.model.baseUrl).toBe("https://open.bigmodel.cn/api/paas/v4")
  })

  it("adds /v1 for a custom OpenAI-compatible gateway", () => {
    const runtime = {
      providers: {
        relay: {
          api: "openai",
          baseUrl: "https://gw.example.com/openai",
          apiKey: "relay-test",
          models: [{ id: "custom-model" }],
        },
      },
      roles: { exec: { provider: "relay", model: "custom-model" } },
    }
    const config = resolvePiModelFromEnv({
      BUTLER_V5_MODEL_CONFIG: JSON.stringify(runtime),
    })
    expect(config.model.baseUrl).toBe("https://gw.example.com/openai/v1")
  })

  it("keeps a gateway base URL that already ends with /api/v1", () => {
    const runtime = {
      providers: {
        relay: {
          api: "openai",
          baseUrl: "https://gw.example.com/api/v1/",
          apiKey: "relay-test",
          models: [{ id: "custom-model" }],
        },
      },
      roles: { exec: { provider: "relay", model: "custom-model" } },
    }
    const config = resolvePiModelFromEnv({
      BUTLER_V5_MODEL_CONFIG: JSON.stringify(runtime),
    })
    expect(config.model.baseUrl).toBe("https://gw.example.com/api/v1")
  })

  it("fails clearly when no model provider is configured", () => {
    expect(() => resolvePiModelFromEnv({})).toThrow(/未配置可用模型/)
  })
})
