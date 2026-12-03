# Spec：图片理解 + 图片生成能力（管家层 / 任务层）

日期：2026-12-03  
状态：待确认  
范围：P0（理解 + 生成，两层装配）

## 1. 目标

给 Agent 增加两项媒体能力，并在两层装配：

- 管家层（butler）：微信对话里可直接理解用户发来的图片，或生成图片后回复用户。
- 任务层（pi task）：子任务/后台任务可读取工作区图片做理解，或生成图片落盘供后续步骤使用。

模型分工：

- 图片理解默认 `MiniMax-M3.1-Flash`（原生多模态，1M 上下文），可配置切到 DeepSeek 视觉模型。
- 图片生成走 MiniMax 图片模型：`image-01`（legacy 接口）或 `MiniMax-H3-Image`（H3 接口），由配置切换。
- DeepSeek 继续承担主力文本/代码推理，媒体能力按需调用，不改变现有 plan/exec/intake 路由。

## 2. 非目标

- 不做视频生成、语音 TTS/ASR 接入（MINIMAX 有，但本期不接）。
- 不做图片编辑的交互式 UI；`image_generate` 仅支持可选参考图。
- 不新增 MCP server / 能力中心 tool-pack；P0 用 env 开关，后续需要再挂到 capability pack。
- 不做按图片张数的费用记账；`llm-pricing.ts` 仅覆盖 token 计费，本期不扩展。
- 不允许工具直接访问公网图片 URL（避免 SSRF）；只接受附件 ID 或工作区路径。

## 3. 依赖方向与架构约束

- `packages/ports`：只放 interface + 内置类型，0 fetch / 0 adapters import。
- `packages/adapters`：唯一 HTTP 实现层，复用 `packages/adapters/src/llm/http-retry.ts` 的 `postJsonWithRetry`。
- `packages/runtime`：不 import adapters；不新增媒体实现。
- `apps/api`：组合根，读取 env、构造 adapters、把工具注入管家层与任务层；不直接写上游 HTTP。
- 遵守 `tests/architecture/apps-layer-boundaries.test.ts`。
- 若提交触发 AI Guard 受保护文件，commit message 末尾附 `[MANUAL-OVERRIDE]`。

## 4. 新增文件与改动

### 4.1 `packages/ports/src/core/media.ts`（新增）

```ts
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
```

要求：仅 TypeScript 内置类型；注释中文。

### 4.2 `packages/ports/src/index.ts`（修改）

追加 `export * from "./core/media.js"`。

### 4.3 `packages/adapters/src/media/minimax-media.ts`（新增）

导出：

```ts
export interface MediaAdapters {
  readonly vision?: ImageUnderstandingPort
  readonly image?: ImageGenerationPort
}

export interface MediaAdapterOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly maxRetries?: number
  readonly retryDelayMs?: number
}

export function createMediaAdapters(options?: MediaAdapterOptions): MediaAdapters
export function isMediaCapabilityEnabled(env?: NodeJS.ProcessEnv): boolean
```

配置解析（全部 env 驱动）：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` | 无 | 优先 CN key |
| `MINIMAX_BASE_URL` | CN key 时 `https://api.minimaxi.com`，否则 `https://api.minimax.io` | 去掉尾部 `/v1` 与 `/` |
| `MINIMAX_VISION_MODEL` | `MiniMax-M3.1-Flash` | 仅 MiniMax 理解 |
| `MINIMAX_IMAGE_MODEL` | `image-01` | 生成模型 |
| `MINIMAX_IMAGE_ENDPOINT` | `legacy` | `legacy` → `/v1/image_generation`；`h3` → `/v1/images/generations` |
| `BUTLER_V5_VISION_PROVIDER` | `minimax` | `minimax` / `deepseek` |
| `DEEPSEEK_VISION_MODEL` | `deepseek-flash` | DeepSeek 视觉模型 |
| `BUTLER_V5_IMAGE_MAX_INPUT_BYTES` | `10485760` | 单张输入上限，10 MiB |

行为：

1. 图片理解（MiniMax）
   - `POST {base}/v1/chat/completions`
   - `Authorization: Bearer <key>`，`content-type: application/json`
   - body：`{ model, messages: [{ role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: "data:<mime>;base64,<b64>" } }] }], max_tokens: 1024 }`
   - 解析 `choices[0].message.content`：字符串直接返回；数组时拼接 `type === "text"` 的文本。
   - 无 key 时不构造该 port。
2. 图片理解（DeepSeek，可选）
   - 仅当 `BUTLER_V5_VISION_PROVIDER=deepseek` 或 MiniMax 无 key 而 DeepSeek 有 key 时启用。
   - 与 MiniMax 相同 OpenAI 兼容协议，`base` 取 `DEEPSEEK_BASE_URL` 或 `https://api.deepseek.com`，key 取 `DEEPSEEK_API_KEY`。
3. 图片生成（legacy，默认）
   - `POST {base}/v1/image_generation`
   - body：`{ model, prompt, response_format: "base64", n }`；有 `aspectRatio` 时带 `aspect_ratio`；否则有 `width/height` 时带 `width`、`height`。
   - `reference` 存在时带 `subject_reference: [{ type: "character", image_file: "data:<mime>;base64,<b64>" }]`。
   - 解析 `data.image_base64[]`；兼容单字符串。`base_resp.status_code !== 0` 抛 `Error(base_resp.status_msg)`。
4. 图片生成（H3）
   - `POST {base}/v1/images/generations`
   - body：`{ model, prompt, n, response_format: "b64_json" }`；有 `aspectRatio` 时带 `size: aspectRatio`（宽高比）；有 `width/height` 时带 `size: "<w>x<h>"`。
   - 解析 `data[].b64_json`；若只有 `data[].url`，用注入的 fetch 下载为 bytes。
   - `reference` 在 H3 下暂不支持，若传入直接返回错误（不做静默丢弃）。
5. 所有 HTTP 调用走 `postJsonWithRetry`，provider 名 `minimax-media`；默认超时 60s、重试 2 次。
6. base64 解码失败、响应缺少图片时抛出结构化 `Error`，由工具层转成 `[error] ...` 文本。

### 4.4 `packages/adapters/src/index.ts`（修改）

追加 `export * from "./media/minimax-media.js"`。

### 4.5 `apps/api/src/media/image-tools.ts`（新增）

导出：

```ts
export interface ImageToolsBundle {
  readonly butlerTools: (input: ButlerTurnInput) => readonly ButlerExtraTool[]
  readonly taskTools: (input: { readonly cwd: string; readonly taskId: string }) => readonly AgentTool[]
}

export interface ImageToolsOptions {
  readonly env: NodeJS.ProcessEnv
  readonly media: MediaAdapters
  readonly projects: Readonly<Record<string, string>>
  readonly attachmentService: AttachmentService | null
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

export function createImageTools(options: ImageToolsOptions): ImageToolsBundle
export function isImageToolsEnabled(env: NodeJS.ProcessEnv, media: MediaAdapters): boolean
```

开关：`BUTLER_V5_IMAGE_ENABLED` 取值 `0/false/off/no` 时关闭；未设置时「存在至少一个 media port」即开启。

工具语义（两层共用同一个执行函数）：

`image_understand`
- 参数：`attachmentId?: string`、`path?: string`、`question?: string`
- 必须且只能给 `attachmentId` / `path` 之一；同时给或都不给返回 `[error]`。
- `attachmentId`：`attachmentService.read(id)`；校验 `record.mimeType` 属于 `image/png|image/jpeg|image/webp`；大小 ≤ `BUTLER_V5_IMAGE_MAX_INPUT_BYTES`。
- `path`：相对 workspace root 解析；`resolve` 后必须仍在 root 内；扩展名限定 `.png/.jpg/.jpeg/.webp`；由 magic bytes 校正 mime。
- 无 vision port 返回 `[error] 图片理解未配置`。
- `question` 默认：“请详细描述这张图片的内容；如果有文字，请原样提取。”

`image_generate`
- 参数：`prompt: string`（必填）、`aspectRatio?: string`、`count?: number`（1-4，默认 1）、`referenceAttachmentId?: string`、`referencePath?: string`
- 参考图规则同 `image_understand` 的来源解析。
- 无 image port 返回 `[error] 图片生成未配置`。
- 生成结果写入 `<workspace>/outputs/images/`（可用 `BUTLER_V5_IMAGE_OUTPUT_DIR` 覆盖，必须仍位于 workspace 内）。
- 文件名：`<timestamp>-<uuid前8位>.<jpg|png|webp>`，mime 由 magic bytes 判断，默认 `image/png`。
- 返回文本：`已生成 N 张图片：\n- outputs/images/xxx.png`，路径为相对 workspace 的 POSIX 路径。
- 写入失败删除半成品并返回 `[error]`。

工具描述需写清“何时用”：理解用户发来的图片/截图/设计稿用 `image_understand`；需要产出图片、海报、示意图时用 `image_generate`。

### 4.6 `apps/api/src/butler/extra-tools.ts`（修改）

`createButlerExtraTools` 的入参新增：

```ts
readonly imageTools?: (input: ButlerTurnInput) => readonly ButlerExtraTool[]
```

在返回的 `tools` 末尾（`workspaceRoot` 分支内）追加 `...args.imageTools?.(input) ?? []`。保持现有 MCP / skill / send_wechat_file 行为不变。

### 4.7 `apps/api/src/butler/runtime-provider.ts`（修改）

1. 从 `@butler/adapters` 引入 `createMediaAdapters`，从 `../media/image-tools.js` 引入 `createImageTools`。
2. 在 `createButlerRuntimeProvider` 内构造一次：
   ```ts
   const media = createMediaAdapters({ env })
   const imageTools = createImageTools({
     env,
     media,
     projects,
     attachmentService: wiring.attachmentService,
   })
   ```
3. `createButlerExtraTools({ wiring, env, projects, imageTools: imageTools.butlerTools })`。
4. 把 `imageTools.taskTools` 通过 `createButlerAssembly` 的新增选项 `extraTaskTools` 传入（见 4.8）。
5. 未配置任何 key 时 `createImageTools` 仍可构造，但 `isImageToolsEnabled` 为 false，两个入口都返回空数组，行为与现状一致。

### 4.8 `apps/api/src/butler/assembly.ts`（修改）

`ButlerAssemblyOptions` 新增：

```ts
/** 按任务追加的媒体工具；与 web/browser 工具合并。 */
readonly extraTaskTools?: (input: { readonly cwd: string; readonly taskId: string }) => readonly AgentTool[]
```

`PiTaskRunner` 的 `extraTools` 改为：

```ts
extraTools: ({ cwd, taskId }) => [
  ...createWebTools({ env, ...(logger ? { logger } : {}) }),
  ...(browserTools?.toolsFor({ cwd, taskId }) ?? []),
  ...(options.extraTaskTools?.({ cwd, taskId }) ?? []),
],
```

需要新增 `import type { AgentTool } from "@butler/pi-agent"`。注入的自定义 runner 不受影响（调用方自管 extraTools）。

### 4.9 `apps/api/src/wechat/attachment-service.ts`（修改）

`formatAttachmentInline`：当 `extractedText` 为空且 `record.mimeType` 以 `image/` 开头时，返回：

```
[图片] <filename> attachmentId=<record.id>
```

其余情况保持现状（文本为空返回 `""`）。目的：让管家模型知道“本轮有图片”，并拿到可传给 `image_understand` 的 ID。

### 4.10 `apps/api/src/wechat/inbound-llm.ts`（修改）

`buildWechatInboundMessages` 的 `toolLines` 追加（仅当 `isImageToolsEnabled(env, createMediaAdapters({ env }))` 为 true）：

```
- image_understand(attachmentId?|path?, question?): 理解附件或工作区图片，返回文字描述
- image_generate(prompt, aspectRatio?, count?, referenceAttachmentId?, referencePath?): 生成图片并写入工作区 outputs/images/
```

注意：这里只做提示词广告；真实工具由 4.6/4.8 注入。避免未配置 key 时广告不存在的工具。

## 5. 安全与限制

- 只读来源：附件 ID / 工作区相对路径；拒绝绝对路径、`..` 跳出、符号链接逃逸（`resolve` 后前缀校验）。
- MIME 白名单：`image/png`、`image/jpeg`、`image/webp`；大小上限默认 10 MiB。
- 生成输出目录必须位于 workspace 内；文件名由服务端生成，不使用模型提供的文件名。
- 错误信息不回显 API key；上游错误 body 截断到 200 字符（沿用 `postJsonWithRetry`）。
- 不在日志中打印 base64。

## 6. 测试

新增/修改：

1. `packages/adapters/src/media/minimax-media.test.ts`
   - 无 key → 两个 port 均 undefined。
   - MiniMax 理解：断言 URL、Bearer、`data:image/jpeg;base64,` 前缀、model。
   - DeepSeek 理解：`BUTLER_V5_VISION_PROVIDER=deepseek` 时走 `DEEPSEEK_BASE_URL`。
   - legacy 生成：断言 `/v1/image_generation`、`response_format: "base64"`、`aspect_ratio`、解析 `data.image_base64`。
   - H3 生成：断言 `/v1/images/generations`、`b64_json`。
   - `base_resp.status_code !== 0` → 抛错。
2. `apps/api/src/media/image-tools.test.ts`
   - 关闭开关 → 两层都返回空数组。
   - `path` 读取 PNG/JPEG/WebP，magic bytes 校正 mime。
   - `attachmentId` 读取附件；非图片 mime / 超限 → `[error]`。
   - 同时给两个来源 / 都不给 → `[error]`。
   - 生成写入临时 workspace 的 `outputs/images/`，返回相对路径；目录越界配置被拒绝。
3. `apps/api/src/wechat/attachment-service.test.ts`
   - 新增：图片记录且无 extractedText → `[图片] photo.jpg attachmentId=<id>`。
   - 原文本附件行为不变。

测试全部 mock fetch，不访问真实 MiniMax / DeepSeek。

## 7. 验证命令

```bash
pnpm typecheck
pnpm vitest run packages/adapters/src/media apps/api/src/media apps/api/src/wechat/attachment-service.test.ts
pnpm lint
pnpm vitest run tests/architecture
pnpm test
```

全绿后提交。提交信息示例：

```
feat(media): 接入 MiniMax 图片理解与生成能力 [MANUAL-OVERRIDE]
```

（仅当 AI Guard 要求时保留 `[MANUAL-OVERRIDE]`；未要求则去掉。）

## 8. 验收标准

- 未配置任何媒体 key：行为与现在完全一致，无新工具、无报错。
- 配置 MiniMax key：管家层收到“这张图是什么”能调用 `image_understand`；说“生成一张海报”能调用 `image_generate` 并在 `outputs/images/` 落盘，随后可用 `send_wechat_file` 发回。
- 任务层同一会话内可调用两个工具；生成的文件可被后续 `read_file` / `send_wechat_file` 使用。
- 微信入站图片消息在文本为空时仍能看到 `[图片] ... attachmentId=...` 元信息。
- `pnpm typecheck`、定向测试、`pnpm lint`、架构测试、全量测试通过。

## 9. 待确认事项

1. 图片理解默认 MiniMax、可切 DeepSeek（已按此设计）。
2. 生成模型默认 `image-01`，通过 `MINIMAX_IMAGE_ENDPOINT=h3` 切到 `MiniMax-H3-Image`（已按此设计）。
3. 是否同意 P0 不接入计费与能力中心 tool-pack（当前 spec 为非目标）。
