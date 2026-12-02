# Phase 14 — 实施任务清单

> 状态：Done（2026-12-01）
> 设计：[`spec.md`](./spec.md)
> 约定：按 P14-A → B → C → D → E 顺序推进；每批完成即勾选并跑 typecheck/lint/test。

---

## P14-A 任务层上下文压缩 + 工具输出 spill

状态：Done（2026-12-01）

### P14-A1 任务层上下文压缩

- [x] 新增 `packages/runtime/src/execution/task-context.ts`：
  - `compactTaskMessages(messages, { maxChars, keepRecentMessages })`；
  - 保留 system 前缀 + 最近消息；旧消息折叠为确定性摘要；
  - 保留 toolCall/toolResult 配对；原始转录不删除；
  - 返回 `{ messages, compacted, dropped, summaryChars }`。
- [x] `PiTaskRunnerOptions` 增加 `contextMaxChars?: number`；
- [x] `buildAgent` 接 `transformContext`，每次请求前按预算压缩；
- [x] `butler-assembly.ts` 读取 `BUTLER_V5_TASK_CONTEXT_MAX_CHARS`（默认 48_000，`<=0` 关闭）；
- [x] trace 记录 `context:compacted:<dropped>`，失败只 warn。

**验收**：30 轮消息在预算内不压缩；超预算后旧消息折叠、最近消息与工具配对保留；原始 `agent.state.messages` 不变。

### P14-A2 工具大输出 spill

- [x] `createPiNativeTools` 增加 `spillDir?`、`spillRetentionMs?`；
- [x] `bash` 输出超过 `maxOutputBytes` 时写入 `<cwd>/.butler/spill/<toolCallId>.log`，返回头尾预览 + 路径 + 总字节；
- [x] 保留流式截断兜底：spill 写失败时退回原文截断；
- [x] `.butler` 加入 `SKIP_DIRS`，避免 grep/find 扫到；
- [x] 每次 bash 前清理超过保留期的 spill 文件（默认 24h，`BUTLER_V5_SPILL_RETENTION_HOURS`）。

**验收**：超过阈值的输出生成文件且可被 `read` 回读；预览有界；文件按保留期清理；失败不影响命令结果返回。

### P14-A3 测试与文档

- [x] `task-context.test.ts`：不压缩 / 压缩 / 工具配对 / system 前缀；
- [x] `pi-native-tools.test.ts`：spill 落盘、预览、回读、清理；
- [x] `butler-assembly.test.ts`：预算与保留期解析、非法值回退；
- [x] `docs/ENV.md` 增加 `BUTLER_V5_TASK_CONTEXT_MAX_CHARS`、`BUTLER_V5_SPILL_RETENTION_HOURS`；
- [x] 跑 `pnpm typecheck`、改动文件 eslint、相关测试。

---

## P14-B 会话历史检索

状态：Done（2026-12-01）

- [x] 迁移 `0019_session_search.sql`：`butler_sessions` 增加 `search_vector` 生成列（messages + summary）+ GIN 索引，并补 `(user_id, updated_at)` 索引；
  - 检索目标改为 `butler_sessions`：只有它同时带 `user_id/project_id`，能满足 owner 隔离；`messages` 表经 `conversations` 拿不到 owner。
- [x] `ButlerSessionStore.search`：`userId` 必填，支持 `projectId/conversationId/limit`；Drizzle 与内存实现一致；
- [x] 新增 `session_search` 只读工具（管家层，不经过审批），snippet 总预算 1_500 字符；
- [x] FTS 不可用时回退 `ILIKE`；检索失败只降级提示，不阻塞回复；
- [x] 测试：跨会话命中、owner 隔离、项目收窄、limit、片段预算、FTS 降级。

说明：任务层暂不暴露 `session_search`——任务会话没有 owner 身份，无法满足“不跨 owner 召回”；等任务记录带上 `userId` 后再接。

## P14-C 提示词、Skill 与工具资产

状态：Done（2026-12-01）

- [x] `packages/runtime/src/prompts/index.ts`：butler/task/subagent 默认提示词 + `readPromptOverride` / `loadPrompt`；
- [x] `.butler/prompts/<name>.md` 项目级覆盖；缺失/为空/超 32KB 回退 TS 常量；
  - 任务层按任务 cwd 解析（子代理用 `subagent.md`）；管家按项目根解析；
- [x] Skill 框架 `packages/runtime/src/skills/`：
  - `.butler/skills/` > `~/.butler/skills/` > 内置资产，同名高优先级胜出；
  - 支持目录型 `<name>/SKILL.md` 与扁平 `<name>.md`；
  - `SKILL.md` frontmatter（name/description/when-to-use），非法文件跳过并 warn；
  - 启动扫描 + `reload()` 手动重载，不做文件监听；
- [x] `skill` 工具：目录（名称 + 描述）写进工具描述，按名称加载正文；支持 `reload: true`；
  - 任务层：`PiTaskRunnerOptions.skills` 注入，只读、不受能力白名单过滤；
  - 管家层：`createButlerExtraTools` 按项目根注入；
- [x] 内置 3 个 Skill：`code-review`、`release-check`、`incident-triage`；
- [x] 工具 schema 与描述同模块：`session_search` 在管家运行时内联，`skill` 在 skill-tool，原生工具保持 `pi-native-tools.ts`；
- [x] 测试：内置资产、目录/扁平解析、项目覆盖用户、非法 frontmatter、重载、提示词覆盖与回退。

## P14-D Web 搜索与浏览器

状态：Done（2026-12-01）

- [x] `web_search` + `web_fetch`（`packages/runtime/src/web/web-tools.ts`）：查询/结果/摘要/输出上限对齐 deepseek `tool-web`（10 条、800 字符摘要、200k 抓取）；
- [x] provider：Tavily（`BUTLER_V5_TAVILY_API_KEY`）；未配置时返回明确错误，不发起请求；
- [x] `web_fetch`：仅 http/https、拒绝用户名密码、拒绝回环/内网/链路本地/CGNAT、逐跳校验重定向、可选域名白名单（`BUTLER_V5_WEB_FETCH_ALLOWLIST`）；
- [x] 安全：外部内容统一“非可信”标注、复用 `redactSecretText`、30s 超时、错误降级为工具结果；
- [x] 浏览器适配器（`packages/runtime/src/web/browser-tools.ts`）：改用 `@playwright/mcp`（stdio JSON-RPC），a11y snapshot + ref，默认关闭，`BUTLER_V5_BROWSER=1` 才启用；
- [x] 会话按 `taskId` 跨轮复用，空闲/任务关闭回收；工具白名单排除 `evaluate`/上传下载/截图/网络等高风险能力；
- [x] `browser_navigate` 复用 `validateFetchUrl`（协议、私网、可选域名白名单），输出标注为非可信外部内容并限长；
- [x] 任务层按 cwd 追加 Web / 浏览器工具（`PiTaskRunnerOptions.extraTools`）；
- [x] 测试：ENV 解析、URL/私网校验、白名单、无密钥、provider 失败、HTML 转文本、浏览器开关、工具白名单、会话复用与回收。

## P14-E 写后验证与缓存

状态：Done（2026-12-01）

- [x] `write-verify.ts`：`write/edit` 批次（assistant 消息里最后一个工具调用）后按项目配置运行验证；
  - 命令来源：`<cwd>/.butler/verify.json` 的 `commands`，或 `BUTLER_V5_TASK_VERIFY_COMMANDS`（分号/换行分隔）；
  - `BUTLER_V5_TASK_VERIFY=off` 关闭；首个失败即停止，只回灌前 100 行 / 8k 字符摘要；
  - 成功不注入；失败把摘要追加到该工具结果，不把任务判失败；
- [x] Anthropic `cache_control`：system 提升为顶层字段并标缓存断点，最后一个工具标 `ephemeral`（稳定前缀）；
- [x] token 估算（chars/4）与 `maxTokens` 钳制：`min(请求值, contextWindow - 估算输入 - 1024)`，下限 512；
- [x] cache 指标：解析 `cache_read_input_tokens` / `cache_creation_input_tokens`，管家 trace 记 `cache:read:<n>` / `cache:write:<n>`；
- [x] 测试：验证命令 ENV/文件/开关、失败摘要与截断、缓存前缀、`max_tokens` 钳制、cache usage；超长输入压缩沿用 P14-A 的 `task-context` 测试。
