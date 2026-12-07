import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AgentTool } from "@butler/pi-agent"
import type { VideoGenerationInput, VideoGenerationPort } from "@butler/ports/core/video.js"
import type { AttachmentService } from "../wechat/attachment-service.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import { createVideoTools, isVideoToolsEnabled } from "./video-tools.js"

const VIDEO_BYTES = new Uint8Array([0, 0, 0, 1, 2, 3])
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])

let tempRoot = ""

async function makeTemp(): Promise<string> {
  tempRoot = await mkdtemp(join(tmpdir(), "video-tools-"))
  return tempRoot
}

afterEach(async () => {
  if (tempRoot !== "") await rm(tempRoot, { recursive: true, force: true })
  tempRoot = ""
})

function makeVideo(
  input: {
    captured?: { submit?: VideoGenerationInput }
    failWait?: string
  } = {},
): VideoGenerationPort {
  return {
    model: "test-video",
    async submit(payload) {
      if (input.captured) input.captured.submit = payload
      if (input.failWait !== undefined) return { taskId: "task-1" }
      return { taskId: "task-1" }
    },
    async query() {
      return { status: "processing" }
    },
    async wait() {
      if (input.failWait !== undefined) throw new Error(input.failWait)
      return { fileId: "file-1", downloadUrl: "https://cdn.test/video.mp4" }
    },
    async download() {
      return { bytes: VIDEO_BYTES, mimeType: "video/mp4" }
    },
  }
}

function fakeAttachments(): AttachmentService {
  return {
    async read(attachmentId: string) {
      return {
        record: {
          id: attachmentId,
          subject: "owner",
          filename: "frame.png",
          mimeType: "image/png",
          byteSize: PNG_BYTES.byteLength,
          extractedText: "",
          storagePath: `${attachmentId}/frame.png`,
          provenance: { channel: "wechat" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        bytes: Buffer.from(PNG_BYTES),
      }
    },
  } as unknown as AttachmentService
}

function fakeArtifacts(): ArtifactService {
  return {
    async save(input: { readonly filename: string; readonly mimeType: string }) {
      return {
        ok: true,
        record: {
          id: "art-video-1",
          source: "generated",
          filename: input.filename,
          mimeType: input.mimeType,
          byteSize: VIDEO_BYTES.byteLength,
          sha256: "x",
          storagePath: `generated/art-video-1/${input.filename}`,
          subject: null,
          conversationId: null,
          runId: null,
          projectId: null,
          metadata: {},
          expiresAt: null,
          createdAt: new Date().toISOString(),
        },
      }
    },
  } as unknown as ArtifactService
}

function textOf(result: Awaited<ReturnType<AgentTool["execute"]>>): string {
  const first = result.content[0]
  return first !== undefined && first.type === "text" ? first.text : ""
}

function toolAt<T>(tools: readonly T[], index: number): T {
  const tool = tools[index]
  if (tool === undefined) throw new Error(`tool missing at index ${index}`)
  return tool
}

describe("isVideoToolsEnabled", () => {
  it("显式关闭时返回 false", () => {
    expect(isVideoToolsEnabled({ BUTLER_V5_VIDEO_ENABLED: "off" }, makeVideo())).toBe(false)
  })

  it("存在端口时默认开启", () => {
    expect(isVideoToolsEnabled({}, makeVideo())).toBe(true)
    expect(isVideoToolsEnabled({}, undefined)).toBe(false)
  })
})

describe("createVideoTools", () => {
  it("关闭开关时不返回工具", () => {
    const tools = createVideoTools({
      env: { BUTLER_V5_VIDEO_ENABLED: "0" },
      video: makeVideo(),
      attachmentService: null,
    })
    expect(tools.taskTools({ cwd: "/tmp/none", taskId: "t1" })).toEqual([])
  })

  it("提交首帧、落盘并保存产物", async () => {
    const cwd = await makeTemp()
    const captured: { submit?: VideoGenerationInput } = {}
    const tools = createVideoTools({
      env: { WECHAT_MEDIA_MAX_BYTES: "1" },
      video: makeVideo({ captured }),
      attachmentService: fakeAttachments(),
      artifactService: fakeArtifacts(),
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 0)
    const result = await tool.execute("call", {
      prompt: "镜头缓缓推进",
      firstFrameAttachmentId: "att-1",
      resolution: "768P",
    })

    const text = textOf(result)
    expect(text).toContain("outputs/videos/")
    expect(text).toContain("artifactId=art-video-1")
    expect(text).toContain("超过微信发送上限")
    expect(captured.submit?.prompt).toBe("镜头缓缓推进")
    expect(captured.submit?.resolution).toBe("768P")
    expect([...(captured.submit?.firstFrame?.bytes ?? [])]).toEqual([...PNG_BYTES])
    const relative = text.split("\n")[1]?.replace(/^- /, "").split("（")[0]
    const bytes = await readFile(join(cwd, relative ?? ""))
    expect([...bytes]).toEqual([...VIDEO_BYTES])
  })

  it("取消时返回取消错误", async () => {
    const cwd = await makeTemp()
    const tools = createVideoTools({
      env: {},
      video: makeVideo({ failWait: "视频生成已取消" }),
      attachmentService: null,
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 0)
    const result = await tool.execute("call", { prompt: "生成视频" })
    expect(textOf(result)).toContain("已取消")
  })
})
