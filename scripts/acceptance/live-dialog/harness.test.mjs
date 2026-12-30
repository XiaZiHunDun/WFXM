import { describe, expect, it } from "vitest"
import {
  createCliHelpers,
  expandHome,
  isApprovalText,
  overrideModelConfig,
  parsePort,
  providerFailureConfig,
  readConfigField,
  resolveDialogOptions,
  summarizeLatencies,
  validateReplyText,
} from "./harness.mjs"

describe("live-dialog harness 纯函数", () => {
  it("解析 CLI 参数与端口校验", () => {
    const { flag, hasFlag } = createCliHelpers([
      "--deploy-dir",
      "/tmp/deploy",
      "--api-port",
      "3380",
      "--keep",
    ])
    expect(flag("deploy-dir", "/fallback")).toBe("/tmp/deploy")
    expect(flag("missing", "fallback")).toBe("fallback")
    expect(hasFlag("keep")).toBe(true)
    expect(hasFlag("out")).toBe(false)
    expect(parsePort("3380", "--api-port", 3360)).toBe(3380)
    expect(parsePort("", "--api-port", 3360)).toBe(3360)
    expect(() => parsePort("0", "--api-port", 3360)).toThrow("1-65535")
    expect(() => parsePort("abc", "--api-port", 3360)).toThrow("1-65535")
  })

  it("读取配置字段并解析隔离选项", () => {
    const text = [
      "server:",
      '  sqlitePath: "/var/lib/butler/v5.sqlite"',
      "wechat:",
      "  ownerId: 'owner-1'",
      "",
    ].join("\n")
    expect(readConfigField(text, /^\s*sqlitePath:\s*(.+?)\s*$/m, "server.sqlitePath")).toBe(
      "/var/lib/butler/v5.sqlite",
    )
    expect(readConfigField(text, /^\s*ownerId:\s*(.+?)\s*$/m, "wechat.ownerId")).toBe("owner-1")
    expect(() => readConfigField(text, /^\s*missing:\s*(.+)$/m, "missing")).toThrow("缺少 missing")

    const opts = resolveDialogOptions({
      argv: ["--deploy-dir", "/tmp/deploy", "--api-port", "3390", "--keep"],
      env: {},
      appName: "test-dialog",
      defaultPorts: { api: 3380, ws: 3381, mock: 9980 },
    })
    expect(opts.keep).toBe(true)
    expect(opts.deployDir).toBe("/tmp/deploy")
    expect(opts.configPath).toBe("/tmp/deploy/config.yaml")
    expect(opts.apiPort).toBe(3390)
    expect(opts.wsPort).toBe(3381)
    expect(opts.mockPort).toBe(9980)
    expect(opts.outRoot.endsWith(".scratch/test-dialog")).toBe(true)
    expect(expandHome("~")).toBe(expandHome(" ~ "))
  })

  it("只覆盖 model.plan/exec 的 provider/model", () => {
    const text = [
      "model:",
      "  plan:",
      "    provider: deepseek",
      "    model: deepseek-flash",
      "  exec:",
      "    provider: deepseek",
      "    model: deepseek-flash",
      "providers:",
      "  deepseek:",
      "    baseUrl: https://api.deepseek.com",
      "",
    ].join("\n")
    const overridden = overrideModelConfig(text, "minimax", "MiniMax-M3.1-Flash")
    expect(overridden).toContain("provider: minimax")
    expect(overridden).toContain("model: MiniMax-M3.1-Flash")
    expect(overridden.match(/provider: minimax/g)).toHaveLength(2)
    expect(overrideModelConfig(text, "", "")).toBe(text)
    expect(overrideModelConfig(text, "deepseek", "")).toContain("model: deepseek-flash")
  })

  it("模型故障配置只替换 providers 下的 baseUrl", () => {
    const text = [
      "providers:",
      "  deepseek:",
      "    baseUrl: https://api.deepseek.com",
      "    apiKey: secret",
      "server:",
      "  baseUrl: https://unrelated.example",
      "",
    ].join("\n")
    const patched = providerFailureConfig(text, "http://127.0.0.1:12345")
    expect(patched).toContain("    baseUrl: http://127.0.0.1:12345")
    expect(patched).toContain("  baseUrl: https://unrelated.example")
    expect(patched).not.toContain("https://api.deepseek.com")
  })

  it("区分审批文本与否定回复", () => {
    expect(isApprovalText("【待办待确认】请回复确认")).toBe(true)
    expect(isApprovalText("任务需要确认：写入文件")).toBe(true)
    expect(isApprovalText("当前没有待确认任务")).toBe(false)
    expect(isApprovalText("已拒绝")).toBe(false)
  })

  it("校验回复长度、内部泄漏、中文与连续重复退化", () => {
    expect(validateReplyText(" 已完成。 ", "reply")).toBe("已完成。")
    expect(() => validateReplyText("   ", "reply")).toThrow("回复为空")
    expect(() => validateReplyText('"summary": "内部摘要"', "reply")).toThrow("泄漏")
    expect(() => validateReplyText("done", "reply")).toThrow("缺少中文")
    expect(validateReplyText("PING-01", "reply", { requireChinese: false })).toBe("PING-01")
    expect(() => validateReplyText("中文", "reply", { maxChars: 1 })).toThrow("过长")

    const history = []
    expect(validateReplyText("同样的回答", "reply", { history })).toBe("同样的回答")
    expect(validateReplyText("同样的回答", "reply", { history })).toBe("同样的回答")
    expect(() => validateReplyText("同样的回答", "reply", { history })).toThrow("连续三次")
  })

  it("统计延迟均值与 p95", () => {
    expect(summarizeLatencies([])).toEqual({ avg: 0, p95: 0 })
    expect(summarizeLatencies([100, 200, 300, 400])).toEqual({ avg: 250, p95: 400 })
    expect(summarizeLatencies([1000, 100, 500])).toEqual({ avg: 533, p95: 1000 })
  })
})
