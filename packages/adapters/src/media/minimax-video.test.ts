import { describe, expect, it, vi } from "vitest"
import { createVideoAdapters } from "./minimax-video.js"

const ENV = { MINIMAX_API_KEY: "test-key", MINIMAX_BASE_URL: "https://api.test" }
const VIDEO_BYTES = new Uint8Array([0, 0, 0, 1])

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

interface Harness {
  readonly fetchImpl: typeof fetch
  readonly urls: string[]
  readonly bodies: unknown[]
}

function harness(options: {
  readonly statuses: readonly unknown[]
  readonly downloadBytes?: Uint8Array
  readonly downloadMime?: string
}): Harness {
  const urls: string[] = []
  const bodies: unknown[] = []
  let queryIndex = 0
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    urls.push(url)
    if (url.endsWith("/v1/video_generation") && init?.method === "POST") {
      bodies.push(JSON.parse(String(init.body)))
      return jsonResponse({ task_id: "task-1", base_resp: { status_code: 0 } })
    }
    if (url.includes("/v1/query/video_generation")) {
      const status = options.statuses[Math.min(queryIndex, options.statuses.length - 1)]
      queryIndex += 1
      return jsonResponse(status)
    }
    if (url.includes("/v1/files/retrieve")) {
      return jsonResponse({ file: { download_url: "https://cdn.test/video.mp4" } })
    }
    if (url === "https://cdn.test/video.mp4") {
      return new Response(options.downloadBytes ?? VIDEO_BYTES, {
        status: 200,
        headers: { "content-type": options.downloadMime ?? "video/mp4" },
      })
    }
    return jsonResponse({}, 404)
  }) as unknown as typeof fetch
  return { fetchImpl, urls, bodies }
}

describe("createVideoAdapters", () => {
  it("无 key 时不构造端口", () => {
    expect(createVideoAdapters({ env: {} }).video).toBeUndefined()
  })

  it("提交任务并把首帧转成 data URL", async () => {
    const h = harness({ statuses: [{ status: "Success", file_id: "file-1" }] })
    const port = createVideoAdapters({ env: ENV, fetch: h.fetchImpl, maxRetries: 0 }).video
    expect(port?.model).toBe("MiniMax-Hailuo-2.3")

    const job = await port?.submit({
      prompt: "一只猫跑向镜头",
      firstFrame: { bytes: new Uint8Array([1, 2]), mimeType: "image/png" },
      durationSeconds: 6,
    })

    expect(job?.taskId).toBe("task-1")
    const body = h.bodies[0] as Record<string, unknown>
    expect(body["prompt"]).toBe("一只猫跑向镜头")
    expect(body["model"]).toBe("MiniMax-Hailuo-2.3")
    expect(body["first_frame_image"]).toBe("data:image/png;base64,AQI=")
    expect(h.urls[0]).toBe("https://api.test/v1/video_generation")
  })

  it("轮询直到成功并返回下载地址", async () => {
    const h = harness({
      statuses: [{ status: "Processing" }, { status: "Success", file_id: "file-1" }],
    })
    const port = createVideoAdapters({ env: ENV, fetch: h.fetchImpl, maxRetries: 0 }).video

    const done = await port?.wait({ taskId: "task-1", pollIntervalMs: 1, timeoutMs: 5_000 })

    expect(done).toEqual({ fileId: "file-1", downloadUrl: "https://cdn.test/video.mp4" })
    expect(h.urls.filter((url) => url.includes("/v1/query/video_generation"))).toHaveLength(2)
  })

  it("任务失败时抛出错误原因", async () => {
    const h = harness({ statuses: [{ status: "Fail", error_message: "内容不合规" }] })
    const port = createVideoAdapters({ env: ENV, fetch: h.fetchImpl, maxRetries: 0 }).video
    await expect(port?.wait({ taskId: "task-1", pollIntervalMs: 1 })).rejects.toThrow("内容不合规")
  })

  it("超过总超时后报错", async () => {
    const h = harness({ statuses: [{ status: "Processing" }] })
    const port = createVideoAdapters({ env: ENV, fetch: h.fetchImpl, maxRetries: 0 }).video
    await expect(
      port?.wait({ taskId: "task-1", pollIntervalMs: 50, timeoutMs: 1 }),
    ).rejects.toThrow("超时")
  })

  it("取消信号终止本地轮询", async () => {
    const h = harness({ statuses: [{ status: "Processing" }] })
    const port = createVideoAdapters({ env: ENV, fetch: h.fetchImpl, maxRetries: 0 }).video
    const controller = new AbortController()
    controller.abort()
    await expect(
      port?.wait({ taskId: "task-1", pollIntervalMs: 1, signal: controller.signal }),
    ).rejects.toThrow("已取消")
  })

  it("下载视频并返回 mime 与字节", async () => {
    const h = harness({
      statuses: [{ status: "Success", file_id: "file-1" }],
      downloadMime: "video/quicktime",
    })
    const port = createVideoAdapters({ env: ENV, fetch: h.fetchImpl, maxRetries: 0 }).video

    const video = await port?.download("file-1")

    expect(video?.mimeType).toBe("video/quicktime")
    expect([...(video?.bytes ?? [])]).toEqual([...VIDEO_BYTES])
  })

  it("下载超过大小上限时报错", async () => {
    const h = harness({ statuses: [{ status: "Success", file_id: "file-1" }] })
    const port = createVideoAdapters({
      env: { ...ENV, MINIMAX_VIDEO_MAX_BYTES: "2" },
      fetch: h.fetchImpl,
      maxRetries: 0,
    }).video
    await expect(port?.download("file-1")).rejects.toThrow("大小上限")
  })
})
