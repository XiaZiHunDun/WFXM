# P18-2 语音能力：TTS + ASR

状态：待开始  
依赖：MiniMax 语音 API 官方文档

## 0. 官方文档

- 同步语音合成 WebSocket：`https://platform.minimaxi.com/docs/guides/speech-t2a-websocket.md`
- 同步语音合成 HTTP：`https://platform.minimaxi.com/docs/api-reference/speech-t2a-http`
- 文档索引：`https://platform.minimaxi.com/docs/llms.txt`（用于查 ASR 页面）
- 模型：`speech-2.8-hd` / `speech-2.8-turbo` / `speech-2.6-hd` / `speech-2.6-turbo` / `speech-02-hd` / `speech-02-turbo`
- 默认音色示例：`male-qn-qingse`；音频默认 `mp3`、32kHz、128kbps、单声道。


## 1. 目标

给管家层与任务层增加语音合成与语音识别能力，复用统一产物库保存音频。

## 2. 范围

- `packages/ports`：`SpeechSynthesisPort`、`SpeechRecognitionPort`。
- `packages/adapters`：MiniMax TTS / ASR 实现，沿用 `postJsonWithRetry` 与错误结构。
- `apps/api`：`speech_synthesize`、`speech_transcribe` 工具，管家层/任务层按开关装配。
- 生成音频写入 `artifacts/generated`，返回 artifactId 与工作区路径。
- 微信入站语音优先走 ASR；失败回落到现有转写链路。
- env：provider、model、voice、格式、单次字节上限、开关。

## 3. 非目标

- 不做声音克隆与自定义音色训练。
- 不做实时流式语音对话。
- 不做音乐生成。

## 4. 验收

- mock fetch 单测覆盖成功、限流、超时、非法音频。
- 生成的音频可被 `send_wechat_file` 按 artifactId 发送。
- 语音转写失败不影响文本消息投递。

## 5. 风险

- MiniMax 语音接口协议未确认前不写实现；需要官方文档或可复现 curl。
- 音频体积大，需配额与 TTL 配合 P18-1/P18-4。
