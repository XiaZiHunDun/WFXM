/**
 * 视频生成端口：异步提交、轮询、下载。
 *
 * 只承载中性数据结构（Uint8Array + mime），不感知 provider、不发起 HTTP；
 * 具体实现放在 `@butler/adapters`，由 apps 层组合根注入。
 */
import type { ImageBytes } from "./media.js"

export type VideoBytes = {
  readonly bytes: Uint8Array
  readonly mimeType: string
}

export interface VideoGenerationInput {
  readonly prompt: string
  readonly firstFrame?: ImageBytes
  readonly lastFrame?: ImageBytes
  readonly durationSeconds?: number
  readonly resolution?: string
}

export type VideoTaskStatus =
  | { readonly status: "processing" }
  | { readonly status: "success"; readonly fileId: string }
  | { readonly status: "failed"; readonly reason: string }

export interface VideoWaitInput {
  readonly taskId: string
  readonly timeoutMs?: number
  readonly pollIntervalMs?: number
  /** 任务取消时终止本地轮询。 */
  readonly signal?: AbortSignal
}

export interface VideoGenerationPort {
  readonly model: string
  submit(input: VideoGenerationInput): Promise<{ readonly taskId: string }>
  query(taskId: string): Promise<VideoTaskStatus>
  wait(input: VideoWaitInput): Promise<{ readonly fileId: string; readonly downloadUrl: string }>
  download(fileId: string): Promise<VideoBytes>
}
