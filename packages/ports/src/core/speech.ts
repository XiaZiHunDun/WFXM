/**
 * 语音能力端口：语音合成（TTS）与语音识别（ASR）。
 *
 * 只承载中性数据结构（Uint8Array + mime），不感知 provider、不发起 HTTP；
 * 具体实现放在 `@butler/adapters`，由 apps 层组合根注入。
 */
export interface AudioBytes {
  readonly bytes: Uint8Array
  readonly mimeType: string
}

export type SpeechAudioFormat = "mp3" | "wav" | "flac"

export interface SpeechSynthesisInput {
  readonly text: string
  /** 音色 ID，缺省用适配器默认音色。 */
  readonly voice?: string
  readonly format?: SpeechAudioFormat
  readonly speed?: number
  readonly volume?: number
  readonly pitch?: number
  readonly emotion?: string
}

export interface SpeechSynthesisResult {
  readonly audio: AudioBytes
  readonly model: string
  readonly durationMs?: number
}

export interface SpeechSynthesisPort {
  readonly model: string
  synthesize(input: SpeechSynthesisInput): Promise<SpeechSynthesisResult>
}

export interface SpeechRecognitionInput {
  readonly audio: AudioBytes
  /** BCP-47 语言标签，如 zh、en；缺省为混合语言识别。 */
  readonly language?: string
}

export interface SpeechRecognitionResult {
  readonly text: string
  readonly model: string
  readonly durationSeconds?: number
}

export interface SpeechRecognitionPort {
  readonly model: string
  transcribe(input: SpeechRecognitionInput): Promise<SpeechRecognitionResult>
}
