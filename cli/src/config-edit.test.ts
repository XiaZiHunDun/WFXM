import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  blockingIssues,
  formatConfigIssue,
  parseConfigAssignment,
  resolveEditor,
  setConfigValue,
  writeConfigText,
} from "./config-edit.js"

const SAMPLE = `# 管家配置：注释要保住
version: 1
server:
  host: 127.0.0.1
  port: 3010
  wsPort: 3011
model:
  plan: deepseek/deepseek-flash
  planVisionInput: auto
providers:
  deepseek:
    api: openai
    apiKey: \${DEEPSEEK_API_KEY}
wechat:
  enabled: true
`

function assignment(key: string, raw: string) {
  const parsed = parseConfigAssignment(key, raw)
  if (!parsed.ok) throw new Error(parsed.reason)
  return parsed.assignment
}

describe("parseConfigAssignment", () => {
  it("端口必须是 1-65535 的整数", () => {
    expect(parseConfigAssignment("server.port", "3011").ok).toBe(true)
    expect(parseConfigAssignment("server.port", "0").ok).toBe(false)
    expect(parseConfigAssignment("server.port", "70000").ok).toBe(false)
    expect(parseConfigAssignment("server.port", "3011.5").ok).toBe(false)
    expect(parseConfigAssignment("server.port", "abc").ok).toBe(false)
  })

  it("布尔键接受常见写法", () => {
    expect(assignment("wechat.enabled", "off")).toEqual({ key: "wechat.enabled", value: false })
    expect(assignment("wechat.enabled", "YES")).toEqual({ key: "wechat.enabled", value: true })
    expect(parseConfigAssignment("wechat.enabled", "maybe").ok).toBe(false)
  })

  it("枚举键只接受白名单取值", () => {
    expect(assignment("wechat.dmPolicy", "open").value).toBe("open")
    expect(parseConfigAssignment("wechat.dmPolicy", "everyone").ok).toBe(false)
    expect(assignment("model.planVisionInput", "on").value).toBe("on")
    expect(parseConfigAssignment("model.planVisionInput", "always").ok).toBe(false)
  })

  it("字符串键不接受空值", () => {
    expect(parseConfigAssignment("server.host", "  ").ok).toBe(false)
    expect(assignment("server.host", "0.0.0.0").value).toBe("0.0.0.0")
  })

  it("不在白名单的键给出替代命令", () => {
    const parsed = parseConfigAssignment("model.exec", "minimax/MiniMax-M4")
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.reason).toContain("bin/butler model set")
    expect(parsed.reason).toContain("credentials.yaml")
    expect(parsed.reason).toContain("config edit")
  })
})

describe("setConfigValue", () => {
  it("只改目标键，注释与未改动内容原样保留", () => {
    const result = setConfigValue(SAMPLE, assignment("server.port", "3011"))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.before).toBe("3010")
    expect(result.after).toBe("3011")
    expect(result.text).toContain("# 管家配置：注释要保住")
    expect(result.text).toContain("apiKey: ${DEEPSEEK_API_KEY}")
    expect(result.text).toContain("port: 3011")
  })

  it("缺失的键按路径补上，之前显示未设置", () => {
    const result = setConfigValue("version: 1\n", assignment("wechat.enabled", "false"), {})
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.before).toBe("(未设置)")
    expect(result.text).toContain("wechat:")
    expect(result.text).toContain("enabled: false")
  })

  it("改端口撞上 wsPort 时报冲突且不写入", () => {
    const result = setConfigValue(SAMPLE, assignment("server.port", "3011"))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const blocking = blockingIssues(result.issues)
    expect(blocking.length).toBeGreaterThan(0)
    expect(blocking[0]?.message).toContain("不能相同")
  })

  it("现有配置解析失败时拒绝改动", () => {
    const result = setConfigValue("server: [unclosed\n", assignment("server.port", "3020"))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain("解析失败")
  })
})

describe("blockingIssues / formatConfigIssue", () => {
  it("只把 error 当作阻断项", () => {
    const issues = [
      { level: "error", path: "server.port", message: "端口必须是 1-65535 的整数" },
      { level: "warning", path: "model.exec", message: "provider 未声明" },
    ] as const
    expect(blockingIssues(issues).length).toBe(1)
    expect(formatConfigIssue(issues[0])).toBe("ERROR server.port: 端口必须是 1-65535 的整数")
    expect(formatConfigIssue(issues[1])).toBe("WARN  model.exec: provider 未声明")
  })
})

describe("resolveEditor", () => {
  it("优先 VISUAL，其次 EDITOR，默认 vi", () => {
    expect(resolveEditor({})).toBe("vi")
    expect(resolveEditor({ EDITOR: "nano" })).toBe("nano")
    expect(resolveEditor({ EDITOR: "nano", VISUAL: "code -w" })).toBe("code -w")
  })
})

describe("writeConfigText", () => {
  it("写入后权限为 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "wfxm-config-"))
    try {
      const path = join(dir, "nested", "config.yaml")
      writeConfigText(path, "version: 1\n")
      expect(readFileSync(path, "utf8")).toBe("version: 1\n")
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
