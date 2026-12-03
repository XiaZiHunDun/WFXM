import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { tryWechatChangeCommand } from "./change-commands.js"

function write(root: string, name: string, content: string): void {
  writeFileSync(join(root, name), content)
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
}

describe("tryWechatChangeCommand", () => {
  let root = ""
  let env: NodeJS.ProcessEnv

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wx-change-"))
    git(root, "init", "-q")
    write(root, "app.txt", "one\n")
    git(root, "add", "-A")
    git(root, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "base")
    env = {
      BUTLER_V5_PROJECT_ROOTS: JSON.stringify({ wechat: root }),
      BUTLER_V5_WORKSPACE_ROOT: root,
    }
  })

  it("总结最近改动而不是引用别的任务", () => {
    write(root, "app.txt", "one\ntwo\n")
    const result = tryWechatChangeCommand({
      fromUserId: "u1",
      content: "刚才那个改动咋样了",
      env,
    })
    expect(result?.reply).toContain("当前未提交改动")
    expect(result?.reply).toContain("app.txt")
  })

  it("没有改动时直接说明", () => {
    const result = tryWechatChangeCommand({
      fromUserId: "u1",
      content: "刚才的改动咋样",
      env,
    })
    expect(result?.reply).toContain("没有未提交的改动")
  })

  it("撤回需要二次确认，且只恢复已跟踪文件", () => {
    write(root, "app.txt", "one\ntwo\n")
    write(root, "untracked.txt", "keep")
    const plan = tryWechatChangeCommand({
      fromUserId: "u1",
      content: "算了，撤回刚才的改动",
      env,
    })
    expect(plan?.reply).toContain("确认撤回")

    const done = tryWechatChangeCommand({
      fromUserId: "u1",
      content: "确认撤回",
      env,
    })
    expect(done?.reply).toContain("已撤回")
    expect(git(root, "status", "--porcelain")).toBe("?? untracked.txt")
  })
})
