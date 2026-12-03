import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AgentTool } from "@butler/pi-agent"
import type { SpeechAdapters } from "@butler/adapters"
import type { AudioBytes } from "@butler/ports/core/speech.js"
import type { ButlerTurnInput } from "@butler/runtime/butler/butler-runtime.js"
import type { AttachmentService } from "../wechat/attachment-service.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import { createSpeechTools, isSpeechToolsEnabled } from "./speech-tools.js"

const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3])

let tempRoot = ""

async function makeTemp(): Promise<string> {
  tempRoot = await mkdtemp(join(tmpdir(), "speech-tools-"))
  return tempRoot
}

afterEach(async () => {
  if (tempRoot !== "") await rm(tempRoot, { recursive: true, force: true })
  tempRoot = ""
})

function makeSpeech(captured: { synth?: unknown; transcribe?: unknown }): SpeechAdapters {
  return {
    synthesis: {
      model: "test-tts",
      async synthesize(input) {
        captured.synth = input
        return { model: "test-tts", audio: { bytes: MP3_BYTES, mimeType: "audio/mpeg" } }
      },
    },
    recognition: {
      model: "test-asr",
      async transcribe(input) {
        captured.transcribe = input
        return { text: "识别结果", model: "test-asr" }
      },
    },
  }
}

function fakeAttachments(audio: AudioBytes): AttachmentService {
  return {
    async read(attachmentId: string) {
      return {
        record: {
          id: attachmentId,
          subject: "owner",
          filename: "voice.mp3",
          mimeType: audio.mimeType,
          byteSize: audio.bytes.byteLength,
          extractedText: "",
          storagePath: `${attachmentId}/voice.mp3`,
          provenance: { channel: "wechat" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        bytes: Buffer.from(audio.bytes),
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
          id: "art-1",
          source: "generated",
          filename: input.filename,
          mimeType: input.mimeType,
          byteSize: MP3_BYTES.byteLength,
          sha256: "x",
          storagePath: `generated/art-1/${input.filename}`,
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

describe("isSpeechToolsEnabled", () => {
  it("显式关闭时返回 false", () => {
    expect(isSpeechToolsEnabled({ BUTLER_V5_SPEECH_ENABLED: "off" }, makeSpeech({}))).toBe(false)
  })

  it("存在端口时默认开启", () => {
    expect(isSpeechToolsEnabled({}, makeSpeech({}))).toBe(true)
    expect(isSpeechToolsEnabled({}, {})).toBe(false)
  })
})

describe("createSpeechTools", () => {
  it("关闭开关时两层都不返回工具", () => {
    const cwd = "/tmp/none"
    const tools = createSpeechTools({
      env: { BUTLER_V5_SPEECH_ENABLED: "0" },
      speech: makeSpeech({}),
      projects: { p: cwd },
      attachmentService: null,
    })
    expect(tools.butlerTools({ projectId: "p" } as ButlerTurnInput)).toEqual([])
    expect(tools.taskTools({ cwd, taskId: "t1" })).toEqual([])
  })

  it("合成音频写入工作区并保存产物", async () => {
    const cwd = await makeTemp()
    const captured: { synth?: unknown } = {}
    const tools = createSpeechTools({
      env: {},
      speech: makeSpeech(captured),
      projects: { p: cwd },
      attachmentService: null,
      artifactService: fakeArtifacts(),
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 0)
    const result = await tool.execute("call", { text: "你好", voice: "male-qn-qingse" })

    const text = textOf(result)
    expect(text).toContain("outputs/audio/")
    expect(text).toContain("artifactId=art-1")
    const input = captured.synth as { text: string; voice?: string }
    expect(input.text).toBe("你好")
    expect(input.voice).toBe("male-qn-qingse")
    const relative = text.split("\n")[1]?.replace(/^- /, "").split("（")[0]
    const bytes = await readFile(join(cwd, relative ?? ""))
    expect([...bytes]).toEqual([...MP3_BYTES])
  })

  it("按附件 ID 转写音频", async () => {
    const cwd = await makeTemp()
    const captured: { transcribe?: unknown } = {}
    const tools = createSpeechTools({
      env: {},
      speech: makeSpeech(captured),
      projects: { p: cwd },
      attachmentService: fakeAttachments({ bytes: MP3_BYTES, mimeType: "audio/mpeg" }),
    })
    const tool = toolAt(tools.butlerTools({ projectId: "p" } as ButlerTurnInput), 1)
    const result = await tool.execute({ attachmentId: "att-1", language: "zh" })

    expect(result).toBe("识别结果")
    const input = captured.transcribe as { audio: AudioBytes; language?: string }
    expect(input.audio.mimeType).toBe("audio/mpeg")
    expect(input.language).toBe("zh")
  })

  it("拒绝非音频附件", async () => {
    const cwd = await makeTemp()
    const tools = createSpeechTools({
      env: {},
      speech: makeSpeech({}),
      projects: { p: cwd },
      attachmentService: fakeAttachments({ bytes: MP3_BYTES, mimeType: "text/plain" }),
    })
    const tool = toolAt(tools.taskTools({ cwd, taskId: "t1" }), 1)
    const result = await tool.execute("call", { attachmentId: "att-1" })
    expect(textOf(result)).toContain("不支持的音频类型")
  })
})
