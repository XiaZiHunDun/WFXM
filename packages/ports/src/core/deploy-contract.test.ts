/**
 * 部署契约 CI 锚点 1/3：契约自身的行为边界。
 *
 * 这一组不碰文件系统与进程，只锁「什么样算合规」：/health 字段、config 密钥
 * 落点、credentials 段白名单、安装产物权限、service 模板占位符、备份 manifest。
 */
import { describe, expect, it } from "vitest"
import {
  INSTALL_ARTIFACT_MODES,
  verifyArtifactPermissions,
  verifyBackupManifest,
  verifyConfigObject,
  verifyConfigText,
  verifyCredentialsSections,
  verifyHealthPayload,
  verifyLivenessPayload,
  verifyServiceUnit,
} from "./deploy-contract.js"

const healthOk = {
  status: "ok",
  version: "0.1.0-rc.29",
  uptime_seconds: 12,
  timestamp: "2026-12-15T08:00:00.000Z",
  checks: { db: { status: "up", latency_ms: 3 } },
}

describe("部署契约：健康检查", () => {
  it("真实的 /health 形状没有违规，降级也在契约内", () => {
    expect(verifyHealthPayload(healthOk)).toEqual([])
    const degraded = {
      ...healthOk,
      status: "degraded",
      checks: { db: { status: "down", latency_ms: null } },
    }
    expect(verifyHealthPayload(degraded)).toEqual([])
  })

  it("缺字段、状态越界、db 检查缺失都会被指出来", () => {
    const result = verifyHealthPayload({
      status: "healthy",
      version: "",
      uptime_seconds: "12",
      timestamp: "x",
    })
    expect(result).toContain("health payload missing field: checks")
    expect(result).toContain("health status must be one of ok/degraded")
    expect(result).toContain("health version must not be blank")
    expect(result).toContain("health uptime_seconds must be a number")
    expect(result).toContain("health checks.db must be an object")
  })

  it("存活探针只要求 status=ok 与时间戳", () => {
    expect(verifyLivenessPayload({ status: "ok", timestamp: "2026-12-15T08:00:00.000Z" })).toEqual(
      [],
    )
    expect(verifyLivenessPayload({ status: "down" })).toContain("liveness status must be ok")
    expect(verifyLivenessPayload({ status: "ok" })).toContain(
      "liveness timestamp must not be blank",
    )
  })
})

describe("部署契约：配置文件", () => {
  it("明文密钥不许出现在 config.yaml，${VAR} 引用可以", () => {
    expect(verifyConfigText("providers:\n  deepseek:\n    apiKey: sk-live\n")).toContain(
      "config.yaml must not contain plaintext secret: apiKey",
    )
    expect(verifyConfigText("version: 1\nwechat:\n  token: ${WECHAT_TOKEN}\n")).toEqual([])
    expect(verifyConfigText("version: 1\nserver:\n  port: 3010\n")).toEqual([])
  })

  it("config.yaml 必须声明自己的版本，否则拒绝（迁移与拒绝旧格式的依据）", () => {
    expect(verifyConfigText("server:\n  port: 3010\n")).toContain(
      "config.yaml must declare version: 1",
    )
    expect(verifyConfigText("version: 2\nserver:\n  port: 3010\n")).toContain(
      "config.yaml must declare version: 1",
    )
  })

  it("resolved 配置必须带 version/server/model，且 model 简写要是 provider/model", () => {
    expect(
      verifyConfigObject(
        JSON.parse(
          JSON.stringify({
            version: 1,
            server: { port: 3010 },
            providers: { deepseek: {} },
            model: { plan: "deepseek/deepseek-v4-flash" },
          }),
        ),
        { requireProvider: "deepseek" },
      ),
    ).toEqual([])

    const result = verifyConfigObject({
      version: 2,
      server: { port: "3010" },
      model: { exec: "deepseek-v4-flash" },
    })
    expect(result).toContain("config.yaml version must be 1")
    expect(result).toContain("config.yaml server.port must be a number")
    expect(result).toContain("config.yaml model.exec shorthand must be provider/model")
  })

  it("要求的 provider 缺失时安装即失败（避免装上一个没有模型的实例）", () => {
    const result = verifyConfigObject(
      { version: 1, server: { port: 3010 }, model: {}, providers: {} },
      { requireProvider: "deepseek" },
    )
    expect(result).toContain("config.yaml providers must include: deepseek")
  })

  it("credentials.yaml 只允许放密钥段", () => {
    expect(verifyCredentialsSections(["providers", "wechat", "server"])).toEqual([])
    expect(verifyCredentialsSections(["providers", "model"])).toContain(
      "credentials.yaml must not carry runtime config: model",
    )
    expect(verifyCredentialsSections([])).toContain("credentials.yaml has no sections")
  })
})

describe("部署契约：安装产物与 service 模板", () => {
  it("config.yaml / credentials.yaml 必须存在且 0600", () => {
    const entries = INSTALL_ARTIFACT_MODES.map((spec) => ({
      name: spec.name,
      exists: true,
      mode: spec.requiredMode,
    }))
    expect(verifyArtifactPermissions(entries)).toEqual([])

    const result = verifyArtifactPermissions([
      { name: "config.yaml", exists: true, mode: "644" },
      { name: "credentials.yaml", exists: false },
    ])
    expect(result).toContain("config.yaml must be 600, got 644")
    expect(result).toContain("install layout missing credentials.yaml")
  })

  it("service 模板不能残留占位符，ExecStart 形状固定", () => {
    const unit = [
      "[Service]",
      "ExecStart=/opt/bin/butler start --env /opt/env --config /opt/config.yaml",
      "",
    ].join("\n")
    expect(verifyServiceUnit(unit, { binDir: "/opt/bin", envFile: "/opt/env" })).toEqual([])

    const broken = verifyServiceUnit(
      "[Service]\nExecStart=__BIN_DIR__/butler start --env __ENV_FILE__",
      { binDir: "/opt/bin", envFile: "/opt/env" },
    )
    expect(broken).toContain("service unit has unresolved placeholder: __BIN_DIR__")
    expect(broken).toContain("ExecStart must call /opt/bin/butler")
    expect(broken).toContain("ExecStart must pass --env with the env file path")
  })
})

describe("部署契约：备份 manifest", () => {
  it("format/kind/时间/版本齐全才算可恢复的备份", () => {
    expect(
      verifyBackupManifest({
        format: 1,
        kind: "pglite",
        createdAt: "2026-12-15T08:00:00.000Z",
        butlerVersion: "0.1.0-rc.29",
      }),
    ).toEqual([])

    const result = verifyBackupManifest({ format: 2, kind: "sqlite" })
    expect(result).toContain("backup manifest format must be 1")
    expect(result).toContain("backup manifest kind must be one of pglite/postgres")
    expect(result).toContain("backup manifest createdAt must not be blank")
    expect(result).toContain("backup manifest butlerVersion must not be blank")
  })
})
