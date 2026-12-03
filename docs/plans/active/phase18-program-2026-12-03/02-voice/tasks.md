# P18-2 语音能力：任务清单

状态：已完成  
日期：2026-12-03

## 任务

- [x] T1 `packages/ports/core/speech.ts`：`SpeechSynthesisPort`、`SpeechRecognitionPort` 与中性音频数据结构。
- [x] T2 `packages/adapters/media/minimax-speech.ts`：MiniMax TTS（`/v1/t2a_v2`）与 ASR（`/v1/speech_to_text`）适配器，复用 `postJsonWithRetry`。
- [x] T3 `apps/api/media/speech-tools.ts`：`speech_synthesize` / `speech_transcribe`，管家层与任务层双装配。
- [x] T4 生成音频写入 `outputs/audio` 并保存到统一产物库（`source: generated`），返回 workspace 路径与 artifactId。
- [x] T5 微信入站语音优先 MiniMax ASR，失败回落 DashScope 旧链路（`makeTranscribeVoiceWithFallback`）。
- [x] T6 env：`BUTLER_V5_SPEECH_ENABLED`、`MINIMAX_SPEECH_MODEL`、`MINIMAX_SPEECH_VOICE`、`MINIMAX_SPEECH_FORMAT`、`MINIMAX_SPEECH_SAMPLE_RATE`、`MINIMAX_SPEECH_BITRATE`、`MINIMAX_ASR_MODEL`、`BUTLER_V5_SPEECH_MAX_INPUT_BYTES`、`BUTLER_V5_SPEECH_OUTPUT_DIR`、`BUTLER_V5_SPEECH_ASR_PREFER`。
- [x] T7 单测：成功、429 重试、超时、非法 hex、ASR 4xx、格式/大小限制、回落链路。
- [x] T8 `pnpm typecheck`、`pnpm lint`、定向测试、`tests/architecture`、全量 `pnpm test`。

## 验证

- `pnpm vitest run packages/adapters/src/media/minimax-speech.test.ts packages/adapters/src/wechat/ilink-asr.test.ts apps/api/src/media/speech-tools.test.ts`
- `pnpm vitest run tests/architecture`
- `pnpm test`
