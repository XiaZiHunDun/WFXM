import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  applyWechatModelChange,
  formatConfigOverview,
  parseWechatConfigCommand,
  tryWechatConfigCommand,
} from "./config-commands.js"

const OWNER = "wxid-owner-1"

const CONFIG = `# 管家配置：注释要保住
version: 1
server:
  host: 127.0.0.1
  port: 3010
  wsPort: 3011
model:
  plan: deepseek/deepseek-flash
  exec: deepseek/deepseek-flash
  planVisionInput: auto
providers:
  deepseek:
    api: openai
    apiKey: \${DEEPSEEK_API_KEY}
wechat:
  enabled: true
`

function sandbox(): { dir: string; configPath: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-wechat-config-"))
  const configPath = join(dir, "config.yaml")
  writeFileSync(configPath, CONFIG)
  const env: NodeJS.ProcessEnv = {
    WFXM_CONFIG: configPath,
    BUTLER_OWNER_WECHAT_ID: OWNER,
  }
  return { dir, configPath, env }
}

const cleanups: string[] = []

afterEach(() => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe("parseWechatConfigCommand", () => {
  it("识别查看与用法", () => {
    expect(parseWechatConfigCommand("/config")).toEqual({ kind: "show" })
    expect(parseWechatConfigCommand("/配置")).toEqual({ kind: "show" })
    expect(parseWechatConfigCommand("/set")).toEqual({ kind: "usage" })
  })

  it("识别模型切换（含角色与口语写法）", () => {
    expect(parseWechatConfigCommand("/set model minimax/MiniMax-M4")).toEqual({
      kind: "set-model",
      role: "plan",
      ref: { provider: "minimax", model: "MiniMax-M4" },
    })
    expect(parseWechatConfigCommand("/set model exec minimax/MiniMax-M4")).toEqual({
      kind: "set-model",
      role: "exec",
      ref: { provider: "minimax", model: "MiniMax-M4" },
    })
    expect(parseWechatConfigCommand("换模型 deepseek/deepseek-chat")).toEqual({
      kind: "set-model",
      role: "plan",
      ref: { provider: "deepseek", model: "deepseek-chat" },
    })
  })

  it("不支持的键与普通消息分开处理", () => {
    expect(parseWechatConfigCommand("/set server.port 3012")).toEqual({
      kind: "unsupported",
      key: "server.port",
    })
    // 缺模型名 / 角色写错都算用法错误，不会误切模型
    expect(parseWechatConfigCommand("/set model minimax")).toEqual({
      kind: "unsupported",
      key: "model",
    })
    expect(parseWechatConfigCommand("/set model boss minimax/MiniMax-M4")).toEqual({
      kind: "unsupported",
      key: "model",
    })
    expect(parseWechatConfigCommand("今天天气怎么样")).toBeNull()
  })
})

describe("applyWechatModelChange", () => {
  it("切模型后写盘、注释保留、回复说明立即生效", () => {
    const { dir, configPath, env } = sandbox()
    cleanups.push(dir)
    const result = applyWechatModelChange({
      role: "plan",
      ref: { provider: "deepseek", model: "deepseek-chat" },
      env,
    })
    expect(result.ok).toBe(true)
    expect(result.reply).toContain("deepseek/deepseek-chat")
    expect(result.reply).toContain("立即生效")
    const text = readFileSync(configPath, "utf8")
    expect(text).toContain("# 管家配置：注释要保住")
    expect(text).toContain("plan: deepseek/deepseek-chat")
    expect(text).toContain("apiKey: ${DEEPSEEK_API_KEY}")
    // 热生效靠 env 重投影：管家层读的是这个 key
    expect(env["BUTLER_V5_MODEL_PLAN"]).toBe("deepseek-chat")
  })

  it("连续切换两次都按最后一次生效", () => {
    const { dir, configPath, env } = sandbox()
    cleanups.push(dir)
    applyWechatModelChange({
      role: "exec",
      ref: { provider: "deepseek", model: "deepseek-chat" },
      env,
    })
    const second = applyWechatModelChange({
      role: "exec",
      ref: { provider: "deepseek", model: "deepseek-reasoner" },
      env,
    })
    expect(second.ok).toBe(true)
    expect(readFileSync(configPath, "utf8")).toContain("exec: deepseek/deepseek-reasoner")
    expect(env["BUTLER_V5_MODEL_EXEC"]).toBe("deepseek-reasoner")
  })

  it("模型不在目录里时拒绝，且配置不变", () => {
    const { dir, configPath, env } = sandbox()
    cleanups.push(dir)
    const result = applyWechatModelChange({
      role: "plan",
      ref: { provider: "deepseek", model: "not-a-model" },
      env,
    })
    expect(result.ok).toBe(false)
    expect(result.reply).toContain("deepseek-chat")
    expect(readFileSync(configPath, "utf8")).toBe(CONFIG)
  })

  it("env 里固定了模型时明确拒绝，不静默失效", () => {
    const { dir, env } = sandbox()
    cleanups.push(dir)
    env["BUTLER_V5_MODEL_PLAN"] = "deepseek/deepseek-flash"
    const result = applyWechatModelChange({
      role: "plan",
      ref: { provider: "deepseek", model: "deepseek-chat" },
      env,
    })
    expect(result.ok).toBe(false)
    expect(result.reply).toContain("BUTLER_V5_MODEL_PLAN")
  })
})

describe("tryWechatConfigCommand", () => {
  it("owner 能看当前配置", async () => {
    const { dir, env } = sandbox()
    cleanups.push(dir)
    const result = await tryWechatConfigCommand({
      fromUserId: OWNER,
      content: "/config",
      env,
    })
    expect(result?.reply).toContain("管家层（plan）")
    expect(result?.reply).toContain("端口：3010")
  })

  it("非 owner 不响应配置命令", async () => {
    const { dir, env } = sandbox()
    cleanups.push(dir)
    const result = await tryWechatConfigCommand({
      fromUserId: "wxid-stranger",
      content: "/set model minimax/MiniMax-M4",
      env,
    })
    expect(result).toBeNull()
  })

  it("无法热生效的项提示去改文件", async () => {
    const { dir, env } = sandbox()
    cleanups.push(dir)
    const result = await tryWechatConfigCommand({
      fromUserId: OWNER,
      content: "/set server.port 3012",
      env,
    })
    expect(result?.reply).toContain("bin/butler restart")
  })

  it("普通消息不拦截", async () => {
    const { dir, env } = sandbox()
    cleanups.push(dir)
    expect(
      await tryWechatConfigCommand({ fromUserId: OWNER, content: "帮我看下日志", env }),
    ).toBeNull()
  })

  it("概览会带出端口、微信开关与邮箱状态", () => {
    const { dir, env } = sandbox()
    cleanups.push(dir)
    const overview = formatConfigOverview(env)
    expect(overview).toContain("微信：启用")
    expect(overview).toContain("邮箱：未配置（在终端运行 wfxm mail setup 配置）")
    expect(overview).toContain("管家层（plan）：deepseek/deepseek-flash")
    // 没写进 config 的角色显示生效值，并标注跟随谁，而不是「未配置」
    expect(overview).toContain("接入层（intake）：deepseek/deepseek-flash（沿用任务层）")
    expect(overview).toContain("图片理解（vision）：未配置")
  })

  it("邮箱已配置时概览只显示账号与 host，不显示授权码", () => {
    const { dir, configPath, env } = sandbox()
    cleanups.push(dir)
    writeFileSync(
      configPath,
      `${CONFIG}mail:
  host: imap.163.com
  port: 993
  user: me@163.com
`,
    )
    writeFileSync(join(dir, "credentials.yaml"), "mail:\n  password: auth-code-secret\n")
    const overview = formatConfigOverview(env)
    expect(overview).toContain("邮箱：已配置（me@163.com @ imap.163.com）")
    expect(overview).not.toContain("auth-code-secret")
  })

  it("微信里 /set mail 不接收授权码，引导去终端配置", async () => {
    const { dir, env } = sandbox()
    cleanups.push(dir)
    const result = await tryWechatConfigCommand({
      fromUserId: OWNER,
      content: "/set mail me@163.com auth-code",
      env,
    })
    expect(result?.reply).toContain("请不要在微信里发送")
    expect(result?.reply).toContain("wfxm mail setup")
  })
})
