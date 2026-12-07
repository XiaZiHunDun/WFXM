import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AgentTool } from "@butler/pi-agent"
import type { MediaAdapters } from "@butler/adapters"
import type { ImageBytes } from "@butler/ports/core/media.js"
import type { ButlerTurnInput } from "@butler/runtime/butler/butler-runtime.js"
import type { AttachmentService } from "../wechat/attachment-service.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import { createImageTools, isImageToolsEnabled } from "./image-tools.js"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])

let tempRoot = ""

async function makeTemp(): Promise<string> {
  tempRoot = await mkdtemp(join(tmpdir(), "image-tools-"))
  return tempRoot
}

afterEach(async () => {
  if (tempRoot !== "") await rm(tempRoot, { recursive: true, force: true })
  tempRoot = ""
})

function makeMedia(captured: { understand?: unknown; generate?: unknown }): MediaAdapters {
  return {
    vision: {
      model: "test-vision",
      async understand(input) {
        captured.understand = input
        return { text: "看到一只猫", model: "test-vision" }
      },
    },
    image: {
      model: "test-image",
      async generate(input) {
        captured.generate = input
        return { model: "test-image", images: [{ bytes: PNG_BYTES, mimeType: "image/png" }] }
      },
    },
  }
}

function fakeAttachments(image: ImageBytes): AttachmentService {
  return {
    async read(attachmentId: string) {
      return {
        record: {
          id: attachmentId,
          subject: "owner",
          filename: "photo.png",
          mimeType: image.mimeType,
          byteSize: image.bytes.byteLength,
          extractedText: "",
          storagePath: `${attachmentId}/photo.png`,
          provenance: { channel: "wechat" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        bytes: Buffer.from(image.bytes),
      }
    },
  } as unknown as AttachmentService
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

describe("isImageToolsEnabled", () => {
  it("显式关闭时返回 false", () => {
    expect(isImageToolsEnabled({ BUTLER_V5_IMAGE_ENABLED: "0" }, makeMedia({}))).toBe(false)
  })

  it("存在端口时默认开启", () => {
    expect(isImageToolsEnabled({}, makeMedia({}))).toBe(true)
    expect(isImageToolsEnabled({}, {})).toBe(false)
  })
})

describe("createImageTools", () => {
  it("关闭开关时两层都不返回工具", () => {
    const cwd = "/tmp/none"
    const tools = createImageTools({
      env: { BUTLER_V5_IMAGE_ENABLED: "off" },
      media: makeMedia({}),
      projects: { p: cwd },
      attachmentService: null,
    })
    expect(tools.butlerTools({ projectId: "p" } as ButlerTurnInput)).toEqual([])
    expect(tools.taskTools({ cwd, taskId: "t1" })).toEqual([])
  })

  it("按工作区路径读取图片并用 magic bytes 校正 mime", async () => {
    const cwd = await makeTemp()
    await writeFile(join(cwd, "photo.jpg"), PNG_BYTES)
    const captured: { understand?: unknown } = {}
    const tools = createImageTools({
      env: {},
      media: makeMedia(captured),
      projects: { p: cwd },
      attachmentService: null,
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 0)
    const result = await tool.execute("call", { path: "photo.jpg" })

    expect(textOf(result)).toBe("看到一只猫")
    const input = captured.understand as { images: ImageBytes[] }
    expect(input.images[0]?.mimeType).toBe("image/png")
  })

  it("按附件 ID 读取图片", async () => {
    const cwd = await makeTemp()
    const captured: { understand?: unknown } = {}
    const tools = createImageTools({
      env: {},
      media: makeMedia(captured),
      projects: { p: cwd },
      attachmentService: fakeAttachments({ bytes: JPEG_BYTES, mimeType: "image/jpeg" }),
    })
    const tool = toolAt(tools.butlerTools({ projectId: "p" } as ButlerTurnInput), 0)
    const result = await tool.execute({ attachmentId: "att-1" })

    expect(result).toBe("看到一只猫")
    const input = captured.understand as { images: ImageBytes[] }
    expect(input.images[0]?.mimeType).toBe("image/jpeg")
  })

  it("超媒体预算时不发起图片生成请求", async () => {
    const cwd = await makeTemp()
    const captured: { generate?: unknown } = {}
    const tools = createImageTools({
      env: {},
      media: makeMedia(captured),
      projects: { p: cwd },
      attachmentService: null,
      budget: {
        check: () => ({ ok: false, reason: "超出单任务媒体预算" }),
        record: () => {
          throw new Error("should not record")
        },
        spent: () => 0,
      },
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 1)
    const result = await tool.execute("call", { prompt: "一只猫" })

    expect(textOf(result)).toContain("超出单任务媒体预算")
    expect(captured.generate).toBeUndefined()
  })

  it("拒绝非图片附件与超限图片", async () => {
    const cwd = await makeTemp()
    const tools = createImageTools({
      env: { BUTLER_V5_IMAGE_MAX_INPUT_BYTES: "2" },
      media: makeMedia({}),
      projects: { p: cwd },
      attachmentService: fakeAttachments({ bytes: JPEG_BYTES, mimeType: "image/jpeg" }),
    })
    const tool = toolAt(tools.butlerTools({ projectId: "p" } as ButlerTurnInput), 0)
    const result = await tool.execute({ attachmentId: "att-1" })
    expect(result.startsWith("[error]")).toBe(true)
  })

  it("来源必须二选一", async () => {
    const cwd = await makeTemp()
    await writeFile(join(cwd, "a.png"), PNG_BYTES)
    const tools = createImageTools({
      env: {},
      media: makeMedia({}),
      projects: { p: cwd },
      attachmentService: fakeAttachments({ bytes: JPEG_BYTES, mimeType: "image/jpeg" }),
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 0)

    expect(textOf(await tool.execute("c", {}))).toContain("[error]")
    expect(textOf(await tool.execute("c", { path: "a.png", attachmentId: "att-1" }))).toContain(
      "[error]",
    )
  })

  it("生成图片写入 outputs/images 并返回相对路径", async () => {
    const cwd = await makeTemp()
    const captured: { generate?: unknown } = {}
    const tools = createImageTools({
      env: {},
      media: makeMedia(captured),
      projects: { p: cwd },
      attachmentService: null,
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 1)
    const text = textOf(await tool.execute("call", { prompt: "一只猫", count: 1 }))

    expect(text).toContain("已生成 1 张图片")
    const relative = text.split("\n")[1]?.replace("- ", "") ?? ""
    expect(relative.startsWith("outputs/images/")).toBe(true)
    const saved = await readFile(join(cwd, relative))
    expect(new Uint8Array(saved)).toEqual(PNG_BYTES)
  })

  it("提供 artifacts 时额外登记 generated 记录并在输出里带 artifactId", async () => {
    const cwd = await makeTemp()
    const captured: { generate?: unknown } = {}
    const saved: unknown[] = []
    const artifactService = {
      async save(input: unknown) {
        saved.push(input)
        return { ok: true as const, record: { id: "art-1" } }
      },
    } as unknown as ArtifactService
    const tools = createImageTools({
      env: {},
      media: makeMedia(captured),
      projects: { p: cwd },
      attachmentService: null,
      artifactService,
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1", projectId: "p" }), 1)
    const text = textOf(await tool.execute("call", { prompt: "一只猫", count: 1 }))

    expect(text).toContain("已生成 1 张图片")
    expect(text).toContain("artifactId=art-1")
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      source: "generated",
      mimeType: "image/png",
      projectId: "p",
      metadata: { prompt: "一只猫" },
    })
  })

  it("拒绝越出工作区的输出目录", async () => {
    const cwd = await makeTemp()
    await mkdir(join(cwd, "sub"), { recursive: true })
    const tools = createImageTools({
      env: { BUTLER_V5_IMAGE_OUTPUT_DIR: "../escape" },
      media: makeMedia({}),
      projects: { p: cwd },
      attachmentService: null,
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 1)
    expect(textOf(await tool.execute("call", { prompt: "x" }))).toContain("[error]")
  })
})
