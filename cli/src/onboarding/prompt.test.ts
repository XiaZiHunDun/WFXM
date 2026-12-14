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
  it("builds a preset-backed config with plan/exec/vision/image roles", () => {
    const { config, credentials } = buildInitConfig(
      {
        providerId: "minimax",
        apiKey: "sk-mm",
        planModel: "MiniMax-M3.1-Flash",
        visionMode: "reuse-plan",
        imageModel: "image-01",
        enableWechat: false,
      },
      base,
    )
    expect(config.providers["minimax"]?.api).toBe("openai")
    expect(config.providers["minimax"]?.baseUrl).toBe("https://api.minimaxi.com")
    expect(config.model.plan).toEqual({ provider: "minimax", model: "MiniMax-M3.1-Flash" })
    expect(config.model.exec).toEqual(config.model.plan)
    expect(config.model.vision).toEqual(config.model.plan)
    expect(config.model.image).toEqual({ provider: "minimax", model: "image-01" })
    expect(config.server.dataDir).toBe("/tmp/wfxm-data")
    expect(credentials.providers["minimax"]?.apiKey).toBe("sk-mm")
    expect(credentials.server?.inboundSecret).toBe("secret")
  })

  it("supports a custom OpenAI-compatible gateway", () => {
    const { config } = buildInitConfig(
      {
        providerId: "company-gw",
        apiKey: "gw-1",
        baseUrl: "https://gw.example.com/v1",
        planModel: "company-large",
        execModel: "company-small",
        visionMode: "explicit",
        visionModel: "company-vl",
        enableWechat: false,
      },
      base,
    )
    expect(config.providers["company-gw"]).toMatchObject({
      api: "openai",
      baseUrl: "https://gw.example.com/v1",
    })
    expect(config.model.plan).toEqual({ provider: "company-gw", model: "company-large" })
    expect(config.model.exec).toEqual({ provider: "company-gw", model: "company-small" })
    expect(config.model.vision).toEqual({ provider: "company-gw", model: "company-vl" })
    expect(config.model.image).toBeUndefined()
  })
})

describe("collectInitSelection", () => {
  it("walks through a custom gateway with media and WeChat", async () => {
    const selection = await collectInitSelection(
      scriptedIo(["5", "company-gw", "https://gw.example.com/v1", "", "", "3", "", "2"], ["gw-1"]),
    )
    expect(selection.providerId).toBe("company-gw")
    expect(selection.baseUrl).toBe("https://gw.example.com/v1")
    expect(selection.apiKey).toBe("gw-1")
    expect(selection.visionMode).toBe("reuse-plan")
    expect(selection.imageModel).toBe("gpt-image-1")
    expect(selection.enableWechat).toBe(true)
  })

  it("disables vision when a text-only plan model has no vision model", async () => {
    const selection = await collectInitSelection(
      scriptedIo(["1", "deepseek-reasoner", "", "2", "", "1"], ["sk-1"]),
    )
    expect(selection.providerId).toBe("deepseek")
    expect(selection.planModel).toBe("deepseek-reasoner")
    expect(selection.visionMode).toBe("off")
    expect(selection.enableWechat).toBe(false)
  })
})
