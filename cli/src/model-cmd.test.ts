import { describe, expect, it } from "vitest"
import { normalizeConfig } from "./config/index.js"
import { applyModelRef, describeModelRoles, isModelRole, parseModelRefInput } from "./model-cmd.js"

function baseConfig() {
  const { config } = normalizeConfig({
    version: 1,
    server: {
      host: "127.0.0.1",
      port: 3010,
      wsHost: "127.0.0.1",
      wsPort: 3011,
      dataDir: "/tmp/wfxm-model-cmd",
      database: "pglite",
    },
    providers: {
      deepseek: {
        api: "openai",
        baseUrl: "https://api.deepseek.com",
        models: [
          { id: "deepseek-flash", input: ["text", "image"] },
          { id: "deepseek-chat", input: ["text"] },
        ],
      },
    },
    model: {
      plan: { provider: "deepseek", model: "deepseek-flash" },
      exec: { provider: "deepseek", model: "deepseek-flash" },
    },
    wechat: { enabled: false },
    paths: {},
  })
  return config
}

describe("parseModelRefInput", () => {
  it("按第一个斜杠切分 provider 与模型名", () => {
    expect(parseModelRefInput("minimax/MiniMax-M4")).toEqual({
      provider: "minimax",
      model: "MiniMax-M4",
    })
    expect(parseModelRefInput("openrouter/meta-llama/llama-3-70b")).toEqual({
      provider: "openrouter",
      model: "meta-llama/llama-3-70b",
    })
  })

  it("拒绝缺少 provider 或模型名的写法", () => {
    expect(parseModelRefInput("deepseek-flash")).toBeUndefined()
    expect(parseModelRefInput("/deepseek-flash")).toBeUndefined()
    expect(parseModelRefInput("deepseek/")).toBeUndefined()
  })
})

describe("applyModelRef", () => {
  it("切换角色模型时保留其他角色", () => {
    const result = applyModelRef(baseConfig(), "exec", {
      provider: "deepseek",
      model: "deepseek-chat",
    })
    expect(result.config.model.exec).toEqual({ provider: "deepseek", model: "deepseek-chat" })
    expect(result.config.model.plan).toEqual({ provider: "deepseek", model: "deepseek-flash" })
    expect(result.warnings).toEqual([])
  })

  it("provider 未声明时按预设自动补全", () => {
    const result = applyModelRef(baseConfig(), "plan", {
      provider: "minimax",
      model: "MiniMax-M4",
    })
    expect(result.config.providers["minimax"]?.baseUrl).toBe("https://api.minimaxi.com")
    expect(result.config.providers["minimax"]?.models?.map((item) => item.id)).toContain(
      "MiniMax-M4",
    )
    expect(result.config.model.plan).toEqual({ provider: "minimax", model: "MiniMax-M4" })
    expect(result.warnings.join()).toContain("已按预设补上 provider")
  })

  it("不在目录里的模型只提示不阻断", () => {
    const result = applyModelRef(baseConfig(), "plan", {
      provider: "deepseek",
      model: "deepseek-private-preview",
    })
    expect(result.config.model.plan).toEqual({
      provider: "deepseek",
      model: "deepseek-private-preview",
    })
    expect(result.warnings.join()).toContain("不在")
  })

  it("未知 provider 直接报错", () => {
    expect(() =>
      applyModelRef(baseConfig(), "plan", { provider: "no-such-gw", model: "x" }),
    ).toThrow(/未知 provider/)
  })
})

describe("describeModelRoles", () => {
  it("列出所有角色及其引用", () => {
    const roles = describeModelRoles(baseConfig())
    expect(roles.map((item) => item.role)).toEqual(["plan", "exec", "intake", "vision", "image"])
    expect(roles[0]?.ref).toEqual({ provider: "deepseek", model: "deepseek-flash" })
    expect(roles[2]?.ref).toBeUndefined()
  })

  it("识别合法角色名", () => {
    expect(isModelRole("vision")).toBe(true)
    expect(isModelRole("main")).toBe(false)
  })
})
