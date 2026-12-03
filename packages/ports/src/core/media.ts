/**
 * 媒体能力端口：图片理解与图片生成。
 *
 * 只承载中性数据结构（Uint8Array + mime），不感知 provider、不发起 HTTP；
 * 具体实现放在 `@butler/adapters`，由 apps 层组合根注入。
 */
export interface ImageBytes {
  readonly bytes: Uint8Array
  readonly mimeType: string
}

export interface ImageUnderstandingPort {
  readonly model: string
  understand(input: {
    readonly prompt: string
    readonly images: readonly ImageBytes[]
  }): Promise<{ readonly text: string; readonly model: string }>
}

export interface ImageGenerationPort {
  readonly model: string
  generate(input: {
    readonly prompt: string
    readonly aspectRatio?: string
    readonly width?: number
    readonly height?: number
    readonly count?: number
    readonly reference?: ImageBytes
  }): Promise<{ readonly model: string; readonly images: readonly ImageBytes[] }>
}
