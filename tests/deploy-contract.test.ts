/**
 * 部署契约 CI 锚点 2/3：契约 ↔ 仓库真实产物。
 *
 * 覆盖三类不依赖进程的真实文件：
 *  - systemd 模板替换后必须零违规（占位符漂移在这里暴露）；
 *  - 安装后生成的 config.yaml 原文不允许明文密钥，resolved JSON 结构必须完整；
 *  - credentials.yaml 只放密钥段，备份 manifest 必须可恢复。
 *
 * /health 的契约交叉校验放在 apps/api（那里能解析 hono 依赖）。
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  verifyBackupManifest,
  verifyConfigObject,
  verifyConfigText,
  verifyCredentialsSections,
  verifyServiceUnit,
} from "@butler/ports/core/deploy-contract.js"

const FIXTURES = join(process.cwd(), "tests/fixtures/deploy")

function readFixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8")
}

function topLevelKeys(text: string): readonly string[] {
  const keys: string[] = []
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*):/.exec(line)
    if (match?.[1]) keys.push(match[1])
  }
  return keys
}

describe("仓库里的 service 模板满足部署契约", () => {
  const replacements: Record<string, string> = {
    __APP_DIR__: "/opt/butler",
    __BIN_DIR__: "/home/test/.local/bin",
    __ENV_FILE__: "/home/test/.config/wfxm/env",
    __CONFIG_FILE__: "/opt/butler/config.yaml",
    __CONFIG_ARGS__: "--config /opt/butler/config.yaml",
    __PORT__: "3000",
    __WS_PORT__: "3001",
  }

  it("占位符全部替换后 ExecStart 指向安装后的 butler", () => {
    let unit = readFileSync(join(process.cwd(), "deploy/systemd/butler.service.in"), "utf8")
    for (const [token, value] of Object.entries(replacements)) {
      unit = unit.split(token).join(value)
    }
    expect(
      verifyServiceUnit(unit, {
        binDir: replacements["__BIN_DIR__"] ?? "",
        envFile: replacements["__ENV_FILE__"] ?? "",
      }),
    ).toEqual([])
  })
})

describe("安装后的配置产物满足部署契约", () => {
  it("config.yaml 原文没有明文密钥，resolved 结构完整", () => {
    expect(verifyConfigText(readFixture("config-ok.yaml"))).toEqual([])
    const resolved: unknown = JSON.parse(readFixture("config-resolved.json"))
    expect(verifyConfigObject(resolved, { requireProvider: "deepseek" })).toEqual([])
  })

  it("把密钥写进 config.yaml 会被拒绝（安装器不应生成这种文件）", () => {
    expect(verifyConfigText(readFixture("config-secret-leak.yaml"))).toContain(
      "config.yaml must not contain plaintext secret: apiKey",
    )
  })

  it("credentials.yaml 只允许密钥段，备份 manifest 必须可恢复", () => {
    const credentialsText = readFixture("credentials-ok.yaml")
    expect(verifyCredentialsSections(topLevelKeys(credentialsText))).toEqual([])
    const manifest: unknown = JSON.parse(readFixture("backup-manifest.json"))
    expect(verifyBackupManifest(manifest)).toEqual([])
  })
})
