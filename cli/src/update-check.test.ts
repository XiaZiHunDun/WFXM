import { describe, expect, it } from "vitest"
import { compareVersions, guessInstallDir, pickLatestRelease } from "./update-check.js"

describe("pickLatestRelease", () => {
  it("跳过 draft，取第一条非草稿发布", () => {
    expect(
      pickLatestRelease([
        { tag_name: "v0.1.0-rc.19", draft: true, prerelease: true },
        { tag_name: "v0.1.0-rc.18", prerelease: true },
        { tag_name: "v0.1.0-rc.17" },
      ]),
    ).toEqual({ tag: "v0.1.0-rc.18", prerelease: true })
  })

  it("非数组或缺 tag 时返回 undefined", () => {
    expect(pickLatestRelease({ message: "Not Found" })).toBeUndefined()
    expect(pickLatestRelease([{ draft: false }])).toBeUndefined()
  })
})

describe("compareVersions", () => {
  it("比较预发布序号", () => {
    expect(compareVersions("v0.1.0-rc.18", "0.1.0-rc.17")).toBeGreaterThan(0)
    expect(compareVersions("0.1.0-rc.18", "v0.1.0-rc.18")).toBe(0)
    expect(compareVersions("0.1.0-rc.9", "0.1.0-rc.10")).toBeLessThan(0)
  })

  it("正式版高于同名预发布版", () => {
    expect(compareVersions("0.1.0", "0.1.0-rc.9")).toBeGreaterThan(0)
    expect(compareVersions("0.2.0", "0.1.9")).toBeGreaterThan(0)
  })
})

describe("guessInstallDir", () => {
  it("从 <dir>/current/index.js 推断安装根目录", () => {
    expect(guessInstallDir("/home/u/wfxm/current/index.js")).toBe("/home/u/wfxm")
  })

  it("不在安装布局里时返回 undefined", () => {
    expect(guessInstallDir("/home/u/projects/WFXM/cli/dist/index.js")).toBeUndefined()
    expect(guessInstallDir(undefined)).toBeUndefined()
  })
})
