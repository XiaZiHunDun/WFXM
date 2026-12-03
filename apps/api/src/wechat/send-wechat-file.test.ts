import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runTool } from "@butler/runtime/tool-runtime.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import { makeSendWechatFileTool } from "./send-wechat-file.js"

describe("makeSendWechatFileTool", () => {
  let root: string

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it("sends a jpeg inside the workspace via the injected uploader", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "photo.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    const sendWechatMedia = vi.fn(async () => ({
      ok: true as const,
      value: { clientId: "c1", kind: "image" as const },
    }))
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      sendWechatMedia,
    })
    const result = await runTool(tool, { path: "photo.jpg", caption: "看图" }, { timeoutMs: 1000 })
    expect(result.ok).toBe(true)
    if (result.ok) expect(String(result.output)).toContain("图片")
    expect(sendWechatMedia).toHaveBeenCalledTimes(1)
    const arg = sendWechatMedia.mock.calls[0]?.[0]
    expect(arg?.to).toBe("u-wx")
    expect(arg?.fileName).toBe("photo.jpg")
    expect(arg?.caption).toBe("看图")
  })

  it("rejects a path outside the workspace", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    const sendWechatMedia = vi.fn(async () => ({
      ok: true as const,
      value: { clientId: "c1", kind: "file" as const },
    }))
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      sendWechatMedia,
    })
    const result = await runTool(tool, { path: "/etc/passwd" }, { timeoutMs: 1000 })
    expect(result.ok).toBe(false)
    expect(sendWechatMedia).not.toHaveBeenCalled()
  })

  it("fails when there is no wechat recipient", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "a.txt"), "x")
    const tool = makeSendWechatFileTool({ workspaceRoot: root })
    const result = await runTool(tool, { path: "a.txt" }, { timeoutMs: 1000 })
    expect(result.ok).toBe(false)
  })

  it("sends a file by artifactId", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "gen.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const sendWechatMedia = vi.fn(async () => ({
      ok: true as const,
      value: { clientId: "c2", kind: "image" as const },
    }))
    const artifactService = {
      async resolvePath(artifactId: string) {
        return {
          record: { id: artifactId, filename: "gen.png" },
          absPath: join(root, "gen.png"),
        }
      },
    } as unknown as ArtifactService
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      sendWechatMedia,
      artifactService,
    })
    const result = await runTool(tool, { artifactId: "art-1" }, { timeoutMs: 1000 })
    expect(result.ok).toBe(true)
    if (result.ok) expect(String(result.output)).toContain("gen.png")
    expect(sendWechatMedia.mock.calls[0]?.[0]?.fileName).toBe("gen.png")
  })

  it("fails cleanly when the artifact is missing", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    const sendWechatMedia = vi.fn()
    const artifactService = {
      async resolvePath() {
        return null
      },
    } as unknown as ArtifactService
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      sendWechatMedia,
      artifactService,
    })
    const result = await runTool(tool, { artifactId: "missing" }, { timeoutMs: 1000 })
    expect(result.ok).toBe(false)
    expect(sendWechatMedia).not.toHaveBeenCalled()
  })

  it("失败后重试一次", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "a.txt"), "hello")
    let attempt = 0
    const sendWechatMedia = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return { ok: false as const, reason: "network down" }
      return { ok: true as const, value: { clientId: "c1", kind: "file" as const } }
    })
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      sendWechatMedia,
    })
    const result = await runTool(tool, { path: "a.txt" }, { timeoutMs: 2000 })
    expect(result.ok).toBe(true)
    expect(sendWechatMedia).toHaveBeenCalledTimes(2)
  })

  it("重试后仍失败时返回可读错误", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "a.txt"), "hello")
    const sendWechatMedia = vi.fn(async () => ({ ok: false as const, reason: "cdn 502" }))
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      sendWechatMedia,
    })
    const result = await runTool(tool, { path: "a.txt" }, { timeoutMs: 2000 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain("已重试 1 次")
    expect(result.reason).toContain("cdn 502")
    expect(sendWechatMedia).toHaveBeenCalledTimes(2)
  })

  it("超过微信上限时给出明确提示", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "big.bin"), Buffer.alloc(2048))
    const sendWechatMedia = vi.fn()
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      env: { WECHAT_MEDIA_MAX_BYTES: "1024" },
      sendWechatMedia,
    })
    const result = await runTool(tool, { path: "big.bin" }, { timeoutMs: 1000 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain("超过微信发送上限")
    expect(sendWechatMedia).not.toHaveBeenCalled()
  })

  it("开启确认开关时只认用户原始确认话术，不认模型 confirm 参数", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "a.txt"), "hello")
    const sendWechatMedia = vi.fn(async () => ({
      ok: true as const,
      value: { clientId: "c1", kind: "file" as const },
    }))
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      env: { BUTLER_V5_SEND_FILE_CONFIRM: "1" },
      userText: "把 a.txt 发我",
      sendWechatMedia,
    })
    const blocked = await runTool(tool, { path: "a.txt", confirm: true }, { timeoutMs: 1000 })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toContain("确认发送")
    expect(sendWechatMedia).not.toHaveBeenCalled()

    const confirmTool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      env: { BUTLER_V5_SEND_FILE_CONFIRM: "1" },
      userText: "确认发送",
      sendWechatMedia,
    })
    const sent = await runTool(confirmTool, { path: "a.txt" }, { timeoutMs: 1000 })
    expect(sent.ok).toBe(true)
    expect(sendWechatMedia).toHaveBeenCalledTimes(1)
  })

  it("审批恢复路径 ownerConfirmed 可跳过二次确认", async () => {
    root = mkdtempSync(join(tmpdir(), "wx-send-"))
    writeFileSync(join(root, "a.txt"), "hello")
    const sendWechatMedia = vi.fn(async () => ({
      ok: true as const,
      value: { clientId: "c1", kind: "file" as const },
    }))
    const tool = makeSendWechatFileTool({
      workspaceRoot: root,
      wechatUserId: "u-wx",
      env: { BUTLER_V5_SEND_FILE_CONFIRM: "1" },
      ownerConfirmed: true,
      sendWechatMedia,
    })
    const sent = await runTool(tool, { path: "a.txt" }, { timeoutMs: 1000 })
    expect(sent.ok).toBe(true)
    expect(sendWechatMedia).toHaveBeenCalledTimes(1)
  })
})
