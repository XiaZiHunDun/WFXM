import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  buildInstallArgs,
  childEnvWithoutVersion,
  installerUrl,
  listInstalledVersions,
  normalizeVersionTag,
  planRollback,
  readCurrentVersion,
} from "./install-versions.js"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "wfxm-versions-"))
}

describe("normalizeVersionTag", () => {
  it("去掉 v 前缀与空白", () => {
    expect(normalizeVersionTag(" v0.1.0-rc.22 ")).toBe("0.1.0-rc.22")
    expect(normalizeVersionTag("0.1.0")).toBe("0.1.0")
  })
})

describe("readCurrentVersion", () => {
  it("解析相对软链并去掉 v 前缀", () => {
    const root = tempDir()
    try {
      mkdirSync(join(root, "versions", "0.1.0-rc.22"), { recursive: true })
      symlinkSync(join("versions", "0.1.0-rc.22"), join(root, "current"), "dir")
      expect(readCurrentVersion(join(root, "current"))).toBe("0.1.0-rc.22")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("软链缺失时返回 undefined", () => {
    expect(readCurrentVersion(join(tempDir(), "current"))).toBeUndefined()
  })
})

describe("listInstalledVersions", () => {
  it("只取目录并按版本升序", () => {
    const root = tempDir()
    try {
      for (const name of ["0.1.0-rc.13", "0.1.0-rc.22", "0.1.0-rc.9"]) {
        mkdirSync(join(root, name), { recursive: true })
      }
      expect(listInstalledVersions(root)).toEqual(["0.1.0-rc.9", "0.1.0-rc.13", "0.1.0-rc.22"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("目录不存在时返回空数组", () => {
    expect(listInstalledVersions(join(tempDir(), "missing"))).toEqual([])
  })
})

describe("planRollback", () => {
  it("默认选比当前小的最大版本", () => {
    expect(planRollback(["0.1.0-rc.21", "0.1.0-rc.22"], "0.1.0-rc.22")).toEqual({
      ok: true,
      target: "0.1.0-rc.21",
    })
  })

  it("没有更小版本时退回其余最新一个", () => {
    expect(planRollback(["0.1.0-rc.22", "0.1.0-rc.23"], "0.1.0-rc.22")).toEqual({
      ok: true,
      target: "0.1.0-rc.23",
    })
  })

  it("只有当前版本时明确报错并提示重装", () => {
    const plan = planRollback(["0.1.0-rc.22"], "0.1.0-rc.22")
    expect(plan.ok).toBe(false)
    expect(plan.reason).toContain("没有可回滚的版本")
    expect(plan.reason).toContain("0.1.0-rc.22")
  })

  it("--to 指定不存在的版本时列出可选值", () => {
    const plan = planRollback(["0.1.0-rc.21", "0.1.0-rc.22"], "0.1.0-rc.22", "0.1.0-rc.19")
    expect(plan.ok).toBe(false)
    expect(plan.reason).toContain("0.1.0-rc.19")
    expect(plan.reason).toContain("0.1.0-rc.21")
  })

  it("--to 指向当前版本时提示无需回滚", () => {
    expect(planRollback(["0.1.0-rc.22"], "0.1.0-rc.22", "v0.1.0-rc.22").ok).toBe(false)
  })

  it("--to 命中已安装版本时直接采用", () => {
    expect(planRollback(["0.1.0-rc.19", "0.1.0-rc.22"], "0.1.0-rc.22", "rc.19")).toEqual({
      ok: false,
      reason: "versions/ 里没有 rc.19；可选：0.1.0-rc.19, 0.1.0-rc.22",
    })
    expect(planRollback(["0.1.0-rc.19", "0.1.0-rc.22"], "0.1.0-rc.22", "0.1.0-rc.19")).toEqual({
      ok: true,
      target: "0.1.0-rc.19",
    })
  })

  it("versions 为空时给出路径提示", () => {
    const plan = planRollback([], undefined)
    expect(plan.ok).toBe(false)
    expect(plan.reason).toContain("versions/")
  })
})

describe("installer", () => {
  it("按 tag 拼下载地址", () => {
    expect(installerUrl("XiaZiHunDun/WFXM", "v0.1.0-rc.23")).toBe(
      "https://github.com/XiaZiHunDun/WFXM/releases/download/v0.1.0-rc.23/install.sh",
    )
  })

  it("子进程环境剔除 BUTLER_VERSION，避免升级/回滚后服务报错版本号", () => {
    const env = childEnvWithoutVersion({ BUTLER_VERSION: "0.1.0-rc.22", PORT: "3010" })
    expect(env["BUTLER_VERSION"]).toBeUndefined()
    expect(env["PORT"]).toBe("3010")
  })

  it("安装器参数走原地升级且不重复跑向导", () => {
    expect(buildInstallArgs("/home/u/wfxm")).toEqual(["--dir", "/home/u/wfxm", "--no-setup"])
  })
})
