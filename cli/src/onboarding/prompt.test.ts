import { describe, expect, it } from "vitest"
import { buildInitConfig, collectInitSelection, type InitBase, type WizardIo } from "./prompt.js"

const base: InitBase = {
  dataDir: "/tmp/wfxm-data",
  port: 3000,
  wsPort: 3001,
  inboundSecret: "secret",
}

function scriptedIo(answers: readonly string[], secrets: readonly string[] = []): WizardIo {
  const queue = [...answers]
  const hidden = [...secrets]
  return {
    ask: async () => queue.shift() ?? "",
    askHidden: async () => hidden.shift() ?? "",
    print: () => {},
  }
}

describe("buildInitConfig", () => {
  it("mixes providers per role and merges credentials", () => {
    const { config, credentials } = buildInitConfig(
      {
        providers: [
          { id: "deepseek", apiKey: "sk-ds" },
          { id: "anthropic", apiKey: "sk-an" },
          { id: "minimax", apiKey: "sk-mm" },
        ],
        plan: { providerId: "deepseek", model: "deepseek-flash" },
        exec: { providerId: "anthropic", model: "claude-sonnet-4-20250514" },
        vision: { providerId: "deepseek", model: "deepseek-flash" },
        image: { providerId: "minimax", model: "image-01" },
        enableWechat: false,
      },
      base,
    )
    expect(config.providers["deepseek"]).toMatchObject({
      api: "openai",
      baseUrl: "https://api.deepseek.com",
    })
    expect(config.providers["anthropic"]?.api).toBe("anthropic")
    expect(config.providers["minimax"]?.baseUrl).toBe("https://api.minimaxi.com")
    expect(config.model.plan).toEqual({ provider: "deepseek", model: "deepseek-flash" })
    expect(config.model.exec).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
    })
    expect(config.model.vision).toEqual({ provider: "deepseek", model: "deepseek-flash" })
    expect(config.model.image).toEqual({ provider: "minimax", model: "image-01" })
    expect(config.server.dataDir).toBe("/tmp/wfxm-data")
    expect(credentials.providers["deepseek"]?.apiKey).toBe("sk-ds")
    expect(credentials.providers["anthropic"]?.apiKey).toBe("sk-an")
    expect(credentials.providers["minimax"]?.apiKey).toBe("sk-mm")
    expect(credentials.server?.inboundSecret).toBe("secret")
  })

  it("supports a custom OpenAI-compatible gateway and records used models", () => {
    const { config } = buildInitConfig(
      {
        providers: [{ id: "company-gw", apiKey: "gw-1", baseUrl: "https://gw.example.com/v1" }],
        plan: { providerId: "company-gw", model: "company-large" },
        exec: { providerId: "company-gw", model: "company-small" },
        vision: { providerId: "company-gw", model: "company-vl" },
        enableWechat: false,
      },
      base,
    )
    expect(config.providers["company-gw"]).toMatchObject({
      api: "openai",
      baseUrl: "https://gw.example.com/v1",
    })
    expect(config.providers["company-gw"]?.models?.map((item) => item.id)).toEqual([
      "company-large",
      "company-small",
      "company-vl",
    ])
    expect(config.providers["company-gw"]?.models?.[2]?.input).toEqual(["text", "image"])
    expect(config.model.plan).toEqual({ provider: "company-gw", model: "company-large" })
    expect(config.model.exec).toEqual({ provider: "company-gw", model: "company-small" })
    expect(config.model.vision).toEqual({ provider: "company-gw", model: "company-vl" })
    expect(config.model.image).toBeUndefined()
  })

  it("writes WeChat-only config when models are skipped", () => {
    const { config, credentials } = buildInitConfig({ providers: [], enableWechat: true }, base)
    expect(config.providers).toEqual({})
    expect(config.model.plan).toBeUndefined()
    expect(config.wechat.enabled).toBe(true)
    expect(credentials.providers).toEqual({})
  })
})

describe("collectInitSelection", () => {
  it("asks WeChat first, then plan/exec/vision/image with model catalog", async () => {
    const selection = await collectInitSelection(
      scriptedIo(["2", "1", "", "1", "1", "1"], ["sk-1"]),
    )
    expect(selection.enableWechat).toBe(true)
    expect(selection.wechatToken).toBeUndefined()
    expect(selection.plan).toEqual({ providerId: "deepseek", model: "deepseek-flash" })
    expect(selection.exec).toEqual(selection.plan)
    expect(selection.vision).toBeUndefined()
    expect(selection.image).toBeUndefined()
    expect(selection.providers).toEqual([{ id: "deepseek", apiKey: "sk-1" }])
  })

  it("allows different providers for plan, exec, vision and image", async () => {
    const selection = await collectInitSelection(
      scriptedIo(
        ["1", "1", "1", "2", "4", "1", "3", "", "1", "2", "2", "1"],
        ["sk-ds", "sk-an", "sk-mm"],
      ),
    )
    expect(selection.plan).toEqual({ providerId: "deepseek", model: "deepseek-flash" })
    expect(selection.exec).toEqual({
      providerId: "anthropic",
      model: "claude-sonnet-4-20250514",
    })
    expect(selection.vision).toEqual({ providerId: "deepseek", model: "deepseek-flash" })
    expect(selection.image).toEqual({ providerId: "minimax", model: "image-01" })
    expect(selection.providers.map((item) => item.id)).toEqual(["deepseek", "anthropic", "minimax"])
  })

  it("supports skipping model configuration", async () => {
    const selection = await collectInitSelection(scriptedIo(["2", "0"]))
    expect(selection.enableWechat).toBe(true)
    expect(selection.plan).toBeUndefined()
    expect(selection.providers).toEqual([])
  })
})
