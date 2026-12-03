# Phase 14 — Agent 能力补齐与上下文/检索增强

> 状态：Done（2026-12-01；Q1–Q16 已在实现中取舍，落地结果见同目录 `tasks.md`）
> 日期：2026-12-01
> 定位：对照 opencode、pi、deepseek-harness、hermes-agent、prime-agent 的常见能力，结合 WFXM 现状，列出需要新增或完善的点。
> 前置：
> - [`../phase10-layered-architecture-anchoring-2026-12-01/spec.md`](../phase10-layered-architecture-anchoring-2026-12-01/spec.md)
> - [`../phase12-task-layer-design-2026-12-01/spec.md`](../phase12-task-layer-design-2026-12-01/spec.md)
> - [`../phase13-layered-requirements-design-2026-12-01/spec.md`](../phase13-layered-requirements-design-2026-12-01/spec.md)
> - [`../../../../DESIGN.md`](../../../../DESIGN.md)
>
> 本文只写需求与设计；实现另开 `tasks.md`，Owner 可先在 §9 补充取舍。

---

## 0. 一句话结论

WFXM 的底座不差，但要把「Agent 能力」补成体系，需要分两层看：

**必须具备的 7 项能力**（§5 详述）：

1. 系统提示词资产；
2. 内置 Skill 资产；
3. 内置工具 tools；
4. 上下文窗口管理/上下文工程；
5. Skill 框架；
6. Web 搜索；
7. 浏览器操作。

**优先落地的 3 个缺口**（§3 详述）：

1. **任务层上下文压缩**：目前只有管家和 legacy run engine 有预算/摘要，任务层没有；
2. **工具大输出 spill**：现在超过 32KB 直接截断，尾部信息丢失；
3. **会话历史检索**：消息在 Postgres，但没有跨会话搜索。

复用判断：**能直接复用的只有 TypeScript 且 MIT 的 pi-agent / opencode / deepseek-harness**；hermes-agent（Python）、prime-agent（Rust）只能移植设计。最值得适配的是 deepseek-harness 的 `system-prompt`、`skill`、`tool-web`、`compaction`、`browser-use` 包，以及 opencode 的 `SKILL.md` 解析。完整 LSP、tree-sitter 代码索引、SQLite FTS5 仍不建议现在做。

---

## 1. 背景与范围

### 1.1 对照来源

| 来源 | 语言/许可 | 值得借鉴的点 | 代码复用边界 |
| --- | --- | --- | --- |
| `vendor/pi-agent` | TS / MIT | agent loop、`prepareNextTurn` 压缩钩子、工具执行生命周期 | 已 vendored，可直接改 |
| opencode | TS / MIT | 系统提示词、`SKILL.md` 解析、工具 schema、LSP、PR review | 可适配；Effect/DI 需剥离 |
| deepseek-harness | TS / MIT | `system-prompt`、`skill` 框架、`tool-web`、`compaction`、`browser-use`、`session-reference` | 最值得适配；依赖 cordis/DI 需替换 |
| hermes-agent | Python / MIT | Memory Provider、skill 目录、browser 插件、spill | 只能移植设计 |
| prime-agent | Rust / MIT | prompt caching、cache warming、micro-compaction、注入预算 | 只能移植设计 |
| agent-rag | — | 会话/任务记忆 HTTP 化、外部持久化与召回 | 协同，不重复建设 |

### 1.2 本文范围

- 自然语言资产：系统提示词、内置 Skill 资产、工具 schema 描述；
- 内置工具集与 Skill 框架；
- 开发场景：LSP、代码分析、lint/typecheck、代码审查；
- 上下文窗口管理/上下文工程；
- Web 搜索与浏览器操作；
- RAG 与数据存储；
- token 节约与注入预算。

### 1.3 非目标

- 不把 WFXM 改造成 IDE；
- 不新增第二套 Run Engine / 记忆体系；
- 不与正在改造的 agent-rag 重复建设 Memory Provider；
- 不为了「框架完整」引入休眠能力。

---

## 2. 现状对照

| 能力 | WFXM 现状 | 缺口 | 优先级 |
| --- | --- | --- | --- |
| 系统提示词 | 管家 `DEFAULT_BUTLER_SYSTEM_PROMPT`、任务 `DEFAULT_PI_TASK_SYSTEM_PROMPT`，均在 TS 中硬编码 | 无统一注册/项目级覆盖 | P0（必备） |
| 内置 Skill 资产 | 无 Skill 目录、无示例资产 | 缺少可加载的流程资产 | P0（必备） |
| Skill 框架 | 无发现/加载/注入机制 | 无法按需加载 Skill | P0（必备） |
| 内置工具 tools | 任务层 7 个原生工具；无 web/browser 工具 | 工具面偏窄，schema 分散 | P0（必备） |
| 工具 schema 描述 | 原生工具描述写在 `pi-native-tools.ts`、`pi-task-runner.ts` | 描述分散，未与 schema 集中管理 | P1 |
| LSP/写后诊断 | 无 LSP；有 `repo-map.ts` 轻量符号地图 | 修改后无自动诊断回灌 | P1（用 verify 替代） |
| 代码审查 | 无 PR review prompt/流程 | 依赖模型自由发挥 | P2 |
| 上下文压缩 | 管家 `enforcePromptBudget` + 摘要；legacy `working-set` 压缩 | **任务层无压缩/无 token 预算** | P0 |
| 工具输出处理 | 32KB 硬截断；repo-map 2.5k 字符 | 无 spill，尾部丢失 | P0 |
| token 估算/钳制 | `maxTokens` 可配，`contextWindow` 硬编码 | 无估算、无动态钳制 | P1 |
| prompt caching | 无 `cache_control`、无 cache 指标 | 长 system/tool 前缀无法复用 | P1 |
| 会话历史检索 | 消息按会话读取 | 无跨会话搜索/FTS | P0 |
| 文档 RAG | 文档 ingest + hybrid 召回 + DashScope embedding | 已够用 | — |
| 记忆 | agent-rag HTTP + durable 降级、项目知识、候选治理 | 与 agent-rag 会话协同即可 | — |
| 代码语义索引 | repo-map（文件/符号，2.5k 字符） | 无 AST/tree-sitter/向量索引 | P2 |
| Web 搜索 | 无内置 | 缺 `web_search`/`web_fetch` 与 provider | P0（必备） |
| 浏览器操作 | 只有 Playwright E2E 配置，无 Agent 浏览器工具 | 缺受控浏览器会话与工具 | P0（必备） |

---

## 3. P0 需求与设计

### 3.1 P14-C1 任务层上下文压缩

**问题**：`pi-task-runner` 只靠工具调用次数和轮次超时兜底，长任务的消息与工具结果会一直膨胀，直到撞模型上下文上限或成本失控。

**设计**：

1. 使用 pi-agent 已有的 `prepareNextTurn` 钩子（`vendor/pi-agent/src/agent.ts`），在每轮结束后生成下一轮输入。
2. 保留策略：
   - 最近 `N` 条消息（默认 12，约 6 轮）；
   - 最近 `2` 条工具结果；
   - 其余旧消息折叠为确定性摘要（extractive），不调用 LLM；后续可接摘要模型。
3. 预算：新增 `BUTLER_V5_TASK_CONTEXT_MAX_CHARS`，默认 `48_000` 字符；超限先裁旧工具结果，再折叠旧消息。
4. 持久化：摘要写入 `PiTaskSessionSnapshot.summary`；原始转录 `messages` 不删除。
5. trace：`context:compacted`、`context:dropped:<n>`；失败只 warn，不失败任务。
6. 约束：toolCall/toolResult 必须成对保留，不能把一条工具结果和它的调用拆开。

**验收**：

- 30 轮以上任务触发压缩后仍能继续执行；
- 原始转录完整，快照可恢复；
- 压缩失败时任务继续，只记录 trace；
- 不改变现有 snapshot 版本语义。

### 3.2 P14-C2 工具大输出 spill

**问题**：`bash`/`grep` 等结果超过 32KB 直接截断，模型看不到尾部错误，排障信息丢失。

**设计**：

1. 触发：单次工具输出超过 `maxOutputBytes`（沿用 32KB）。
2. 落盘：写入 `<taskCwd>/.butler/spill/<toolCallId>.log`，文件权限 `0600`。
3. 返回模型：`前 N 行 + 后 N 行 + 文件路径 + 总字节数`，N 默认 40 行。
4. 读取：模型可用现有 `read` 工具按需读取；不新增工具。
5. 清理：任务关闭或超过 `BUTLER_V5_SPILL_RETENTION_HOURS`（默认 24h）删除；`.butler/` 加入扫描跳过目录。
6. 安全：路径必须 `resolveInsideWorkspace`；spill 内容不进入呈现层。

**验收**：

- 超过阈值的输出生成文件，预览有界；
- `read` 能读到完整尾部；
- 任务关闭/过期后文件被清理；
- 不把绝对路径或 secret 写进用户可见文本。

### 3.3 P14-C3 会话历史搜索

**问题**：消息持久化在 Postgres/PGlite，但只能按会话顺序读取，无法回答「上次那个登录问题怎么修的」。

**设计**：

1. 存储：给 `messages` 增加 `tsvector` 生成列 + GIN 索引；摘要表同样处理。迁移必须幂等。
2. 查询：`session_search(query, { userId, projectId?, conversationId?, limit? })`。
3. 结果：返回 `conversationId/taskId/messageId/role/createdAt/snippet`，snippet 用 `ts_headline` 或截断 200 字符。
4. 注入：总 snippet 预算默认 1_500 字符，按相关度排序；只注入片段，不注入全文。
5. 权限：必须带 `userId`；项目维度可收窄；不能跨 owner 召回。
6. 降级：FTS 不可用时回退 `ILIKE` + limit；仍失败则跳过检索，不阻塞对话。
7. 工具化：管家与任务层都可调用 `session_search`，只读、无需审批。

**验收**：

- 跨会话命中并返回 snippet；
- 两个 owner 同 query 不串；
- 注入不超过预算；
- 检索失败不影响主回复。

---

## 4. P1 需求与设计

### 4.1 P14-A1 提示词与工具描述集中化

- 新增 `packages/runtime/src/prompts/`：
  - `butler.md`、`task.md`、`subagent.md`；
  - `tools/*.md`（read/write/edit/bash/grep/find/ls/delegate）。
- 加载器：默认读取内置文件；项目可用 `.butler/prompts/` 覆盖；缺失回退到当前 TS 常量。
- 工具描述与 schema 放在同一模块，避免描述和参数漂移。
- 本项只做提示词资产；Skill 运行时见 §5.5。

**验收**：现有提示内容可原样加载；覆盖文件生效；缺失/损坏回退默认值。

### 4.2 P14-A2 写后验证（替代 LSP）

- 任务层在 `write/edit` 批次结束后，按项目配置运行验证命令：
  - `.butler/verify.json` 或 `BUTLER_V5_TASK_VERIFY_COMMANDS`；
  - 默认示例：`pnpm typecheck`、改动文件 eslint、相关测试。
- 输出只回灌错误摘要（前 100 行），不把完整日志塞进上下文。
- 验证失败不自动回滚；由模型决定修复或报告 blocked。
- 不在每次编辑后立即跑，避免抖动；按轮次或批次触发。

**验收**：改文件后能收到结构化错误；失败不阻塞任务结束；命令可配置/关闭。

### 4.3 P14-A3 Prompt caching 与 token meter

- Anthropic 适配器支持 `cache_control`：system prompt + 稳定工具描述放前缀；工具顺序稳定。
- 统一 token 估算：优先用 provider usage；缺失时按 `chars/4` 估算。
- 动态钳制 `maxTokens = contextWindow - estimatedInput - reserve`；超限先压缩再请求。
- 记录 cache-hit/miss、估算偏差，供观测层使用。

**验收**：同一 system/tools 前缀第二次请求命中缓存；超长输入被压缩而不是直接报错；指标可查。

---

## 5. 七项必备能力与代码复用评估

必备清单（P14-A~E 已全部交付，2026-12-02 回填）：

- [x] 1. 系统提示词资产 → P14-C `packages/runtime/src/prompts/`
- [x] 2. 内置 Skill 资产 → P14-C 3 个内置 Skill
- [x] 3. 内置工具 tools → P14-C `session_search`、`skill`；沿用原生工具
- [x] 4. 上下文窗口管理/上下文工程 → P14-A 压缩 + P14-E token 钳制
- [x] 5. Skill 框架 → P14-C `packages/runtime/src/skills/`
- [x] 6. Web 搜索 → P14-D `web_search` / `web_fetch`
- [x] 7. 浏览器操作 → P14-D `@playwright/mcp` 适配器（默认关闭）

### 5.1 系统提示词资产

**目标**：提示词按 section 注册、可排序、可插值、支持项目级覆盖；稳定前缀供 prompt caching 复用。

**可复用来源**：

- deepseek-harness `packages/core/system-prompt/src/index.ts`：`PromptSection`/`PromptContext`、order 槽位、`interpolate`/`complete`，MIT + TypeScript。
- opencode `packages/core/src/session/system-prompt.ts`、`packages/core/src/plugin/system-prompt`：同样按 section 组织。
- pi-agent：没有提示词资产，只有 agent loop。

**判断**：**适配**。拷贝 deepseek 的 section/order 模型与接口形状，去掉 `cordis`/`schemastery`；提示词正文必须 WFXM 自写，不能直接复制别家产品提示。

**风险**：提示词与工具描述、Skill 目录耦合，需要版本号和变更测试。

### 5.2 内置 Skill 资产

**目标**：提供一组可直接加载的 WFXM 自有 Skill，例如代码审查、发布检查、故障诊断、数据查询。

**可复用来源**：

- opencode `.opencode/skills/*/SKILL.md`：目录型 `SKILL.md` + frontmatter 的现成样例，解析器在 `packages/core/src/config/plugin/skill-file.ts`。
- deepseek-harness `packages/skill/skill-filesystem`：支持 bundled/project/user 多根目录与 `SKILL.md`。
- hermes-agent `skills/`、`optional-skills/`；prime-agent `skills/`。

**判断**：**结构借鉴 + 少量直接拷贝**。目录格式、frontmatter 字段、`SKILL.md` 写法可以直接沿用；具体 Skill 内容应自写，避免把别家产品流程和话术带进来。若复制样例，保留 MIT 许可与 NOTICE。

**风险**：Skill 内容质量参差；需要启用白名单和版本管理。

### 5.3 内置工具 tools

**目标**：在现有 7 个原生工具之上，补 `skill`、`web_search`、`web_fetch`、`browser_*`、`session_search`，并保持统一的 schema/审批/输出限制。

**可复用来源**：

- WFXM 已有 `pi-native-tools.ts`（read/write/edit/bash/grep/find/ls），路径与沙箱约束完整。
- deepseek-harness `packages/fs/tool-fs`、`tool-str-replace-editor`、`tool-fs-search`、`packages/skill/tool-skill`、`packages/web/tool-web`、`packages/lsp/tool-lsp`：TypeScript + MIT，但基于 `dsh-tools`/`cordis`。
- opencode `packages/core/src/tool`：Effect/DI 风格，接口不一致。
- pi-agent：工具接口是 WFXM 现用的 `AgentTool`，可直接扩展。

**判断**：**自研为主 + 选择性适配**。工具执行实现继续用 WFXM 原生版本；可拷贝 deepseek 的 schema 约束、结果裁剪、错误格式化和 `tool-result-pruner` 思路，不直接拷实现。

**风险**：工具接口不兼容（`AgentTool` vs `defineTool`）；新增工具会扩大权限面，必须进审批/沙箱策略。

### 5.4 上下文窗口管理/上下文工程

**目标**：token 计量、阈值压缩、工具结果剪枝、大输出 spill、跨会话引用、稳定前缀。

**可复用来源**：

- deepseek-harness `packages/compaction/compaction-basic`：`thresholdRatio` 默认 0.8、`retainRatio` 默认 0.16、`headroomTokens` 默认 65536、压缩重试与 overflow 恢复，全部由 token-meter 驱动，MIT + TS。
- `packages/compaction/compaction-tool-result-pruner`：工具结果剪枝。
- `packages/context/session-reference`：跨会话快照引用。
- pi-agent `prepareNextTurn` 钩子已在 WFXM vendor 中，可直接接。
- prime-agent（Rust）的 cache warming / micro-compaction 可移植设计；hermes-agent（Python）的 compaction 可参考策略。

**判断**：**适配 + 重写核心**。deepseek 的策略参数和触发条件可直接采用；但它的 session/LLM 类型与 WFXM 不同，不能整包拷贝。核心逻辑约 200–300 行，适合在 `pi-task-runner` 内实现。

**风险**：摘要质量、toolCall/toolResult 配对、压缩成本；必须先保证原始转录不丢。

### 5.5 Skill 框架

**目标**：发现、解析 frontmatter、生成目录、模型/用户按需调用、项目/用户多根目录、启用白名单、显式重载。

**可复用来源**：

- deepseek-harness `packages/skill/skill`（registry 类型与 invocation policy）、`packages/skill/skill-filesystem`（多根目录扫描、frontmatter、watch）、`packages/skill/tool-skill`（会话目录 + `skill` 工具）——目前最完整的 TS 实现。
- opencode `packages/core/src/config/plugin/skill-file.ts`、`skill-scan.ts`、`packages/core/src/session/skill.ts`——更轻，适合借鉴解析与注入。
- hermes-agent Python skills 框架、prime-agent Rust skills——只能移植设计。

**判断**：**适配 deepseek**。保留 frontmatter 语义、目录优先级、模型调用策略；把 `cordis` 服务、`schemastery` 配置、`chokidar` watch 替换成 WFXM 的 logger/config/fs。第一版可只做“启动扫描 + 手动重载”，不做文件监听。

**风险**：热加载与权限边界；Skill 不能绕过任务层审批。

### 5.6 Web 搜索

**目标**：`web_search` + `web_fetch`，provider 可替换，限制查询数/结果数/摘要长度/抓取大小，带外部内容信任提示与 SSRF 防护。

**可复用来源**：

- deepseek-harness `packages/web/tool-web`：schema、`searchMaxResults=10`、`searchSummaryMaxChars=800`、`fetchMaxOutputChars=200_000`、30s 超时、外部内容提示，MIT + TS，**高度可复用**。
- `packages/web/web-search-deepseek` 与 `web-fetch-http`：provider/policy 分层清晰。
- hermes-agent `plugins/web`（Python）可参考 provider 抽象；prime-agent `skills/websearch` 可参考流程。
- opencode 没有内置 web 搜索工具。

**判断**：**适配**。直接采用 `tool-web` 的 schema/限制/格式化；provider 换成 WFXM 可用的 DeepSeek/Tavily/Brave/Exa 之一，密钥走 ENV。无需自研搜索协议。

**风险**：API key 与成本、SSRF、网页内容 prompt injection、抓取超时；必须加域名/协议白名单和结果脱敏。

### 5.7 浏览器操作

**目标**：受控浏览器会话，支持打开页面、点击、输入、截图、提取文本；独立 profile、opt-in、可审计、不泄露登录态。

**可复用来源**：

- deepseek-harness `packages/experimental/browser-use-stagehand-native`、`browser-use-playwright-mcp`、`browser-use-runtime`：最接近 Agent 浏览器工具，TS + MIT。
- hermes-agent `plugins/browser/{browser_use,browserbase,firecrawl}`：Python provider 设计，可参考接口与安全策略。
- opencode `packages/plugin-browser`：是桌面浏览器代理/隧道，不是 headless 自动化，**不适合直接复用**。
- WFXM 已有 Playwright E2E 配置，可复用安装与运行环境。

**判断**：**适配/外接 MCP，不自研内核**。优先把 deepseek 的 stagehand/playwright MCP 方案接成 WFXM 的浏览器适配器；或直接接一个浏览器 MCP server。不要拷贝 opencode 桌面浏览器插件。

**风险**：依赖重（Playwright/Stagehand）、登录态与密钥、网络出口、沙箱冲突、页面不稳定；必须默认关闭、按任务 opt-in。

### 5.8 复用总表

| 能力 | 首选来源 | 复用等级 | 结论 |
| --- | --- | --- | --- |
| 系统提示词 | deepseek `system-prompt` | 适配 | 拷 section/order 模型，正文自写 |
| 内置 Skill 资产 | opencode `SKILL.md`、deepseek `skill-filesystem` | 结构借鉴 + 少量复制 | 格式直接沿用，内容自写 |
| 内置工具 tools | WFXM 原生 + deepseek schema | 自研为主 | 执行自研，schema/裁剪可拷 |
| 上下文工程 | deepseek `compaction` + pi-agent 钩子 | 适配 + 重写核心 | 策略照搬，类型重写 |
| Skill 框架 | deepseek `skill`/`skill-filesystem`/`tool-skill` | 适配 | 去掉 DI，保留 frontmatter/目录语义 |
| Web 搜索 | deepseek `tool-web` | 高度可复用 | schema/限制直接采用，provider 替换 |
| 浏览器操作 | deepseek `browser-use-*` / 浏览器 MCP | 适配/外接 | 不自研内核，默认关闭 |

**结论**：真正能“直接拷贝”的只有 MIT + TypeScript 且接口简单的片段（`SKILL.md` 解析、`tool-web` 的 schema/格式化、compaction 策略参数）。带 DI、跨语言或产品耦合的部分都必须适配或重写。

---

## 6. P2 与暂缓

| 项 | 建议 | 触发条件 |
| --- | --- | --- |
| PR 审查流程 | markdown prompt + `gh pr diff`，按 What/Good/Bad/Ugly/Tests 输出 | 用户明确需要 review |
| tree-sitter/代码索引 | 在 repo-map 上扩展符号/引用，不急着向量化 | 跨仓库代码问答成为产品需求 |
| Memory Provider 插件 | 复用 agent-rag 会话成果，不在 WFXM 重做 | agent-rag 改造完成 |
| SQLite FTS5 | 不引入；用 Postgres FTS | 出现离线单机部署需求 |
| 桌面浏览器插件 | 不采用 opencode 的 desktop browser proxy | 需要桌面端联动时再评估 |

---

## 7. 非目标

- 不新增第二套执行引擎、记忆体系或审批状态机；
- 不做每任务 worktree、同项目并行；
- 不引入通用 Event Bus / 消息队列；
- 不为「能力对齐」创建空端口或休眠模块。

---

## 8. 实施批次建议

| 批次 | 内容 | 依赖 | 退出标准 |
| --- | --- | --- | --- |
| P14-A | C1 任务层压缩 + C2 spill | Phase 12 任务层 | 长任务可压缩；大输出可回读 |
| P14-B | C3 会话历史搜索 | Postgres/PGlite | 跨会话命中、用户隔离、预算生效 |
| P14-C | 5.1 提示词 + 5.2 内置 Skill 资产 + 5.5 Skill 框架 + 5.3 工具 schema 统一 | P14-A | 提示可覆盖；Skill 可发现/加载/调用 |
| P14-D | 5.6 Web 搜索 + 5.7 浏览器操作 | P14-C | `web_search`/`web_fetch` 可用；浏览器默认关闭、opt-in 可用 |
| P14-E | A2 写后验证 + A3 prompt caching/token meter | P14-A/B | 验证错误可回灌；缓存命中可观测 |

建议顺序：**A → B → C → D → E**；P2 按需插入。

---

## 9. 待 Owner 补充 / 开放问题（2026-12-02 回填结论）

- [x] Q1 任务层上下文预算默认值：字符数还是 token 数？是否按模型区分？
  → 字符数（`BUTLER_V5_TASK_CONTEXT_MAX_CHARS`，默认 48_000，`<=0` 关闭）；暂不按模型区分。
- [x] Q2 压缩摘要是否允许调用 LLM？还是先只做确定性摘要？
  → 确定性摘要，不调用 LLM；原始转录保留。
- [x] Q3 spill 保留时长与磁盘上限？是否需要按项目配额？
  → 默认 24h（`BUTLER_V5_SPILL_RETENTION_HOURS`）；无磁盘配额，按工作区 `.butler/spill/` 清理。
- [x] Q4 会话搜索范围：仅 owner 自己，还是允许项目内共享？是否需要按任务过滤？
  → 仅 owner 自己（`userId` 必填）；支持 `projectId/conversationId/limit`，不做项目内共享与任务过滤。
- [x] Q5 提示资产格式：markdown + 加载器，还是继续 TS 常量？项目覆盖目录用 `.butler/prompts/` 是否合适？
  → TS 常量兜底 + `.butler/prompts/<name>.md` 项目覆盖；超 32KB/空文件回退。
- [x] Q6 写后验证的命令来源：项目配置文件、ENV，还是沿用 `package.json` 脚本？
  → `.butler/verify.json` 的 `commands` 或 `BUTLER_V5_TASK_VERIFY_COMMANDS`；不自动沿用 `package.json`。
- [x] Q7 prompt caching 优先支持哪个 provider？Anthropic 之外是否要 OpenAI 兼容缓存？
  → 先只做 Anthropic `cache_control`；OpenAI 兼容缓存未实现。
- [x] Q8 PR 审查是否只支持 GitHub？是否需要 GitLab？
  → 本轮不做 PR 审查集成；维持通用工具能力，未接 GitHub/GitLab API。
- [x] Q9 代码索引的触发条件：repo-map 不够用的具体场景是什么？
  → 未立项；当前依赖 `grep/find/read` 与 repo-map，出现明确检索瓶颈再评估。
- [x] Q10 验收是否必须接真实 LLM？还是 fixture + 录制回放即可？
  → fixture + 录制回放为默认门禁；真实 LLM 显式开关，不作为 CI 必跑。
- [x] Q11 Skill 根目录与优先级：`.butler/skills/`、`~/.butler/skills/`、项目级覆盖怎么排？是否需要启用白名单？
  → `.butler/skills/` > `~/.butler/skills/` > 内置；无独立白名单，任务层只读注入。
- [x] Q12 Skill 调用策略：只允许模型按目录加载，还是也允许用户 `/skill` 显式触发？是否允许自动注入？
  → 模型通过 `skill` 工具按名称加载；无 `/skill` 命令，不自动注入正文。
- [x] Q13 Web 搜索 provider：DeepSeek/Tavily/Brave/Exa 选哪个？是否复用现有 DeepSeek 账号与额度？
  → Tavily（`BUTLER_V5_TAVILY_API_KEY`）；未配置时明确报错，不复用 DeepSeek 账号。
- [x] Q14 `web_fetch` 安全边界：域名白名单、协议限制、内网/回环地址拒绝、内容最大字节数怎么定？
  → 仅 http/https、拒绝凭据、拒绝回环/内网/链路本地/CGNAT、逐跳校验重定向、可选 `BUTLER_V5_WEB_FETCH_ALLOWLIST`、30s 超时。
- [x] Q15 浏览器方案：本地 Playwright、Stagehand、Browserbase，还是直接接浏览器 MCP？是否需要登录态与独立 profile？
  → 本地 `@playwright/mcp`（stdio JSON-RPC），默认关闭（`BUTLER_V5_BROWSER=1`）；按 `taskId` 复用会话，未做独立登录 profile。
- [x] Q16 内置工具范围：除 skill/web/browser/session_search 外，是否还要 LSP、todo、task 等工具？是否需要工具搜索/延迟加载？
  → 本轮只加 `skill`、`session_search`、`web_*`、`browser_*`；LSP/todo/task 工具与延迟加载未实现。

---

## 10. 验收总则

- 每项至少一条单元或集成测试；不依赖真实 LLM。
- 不改变管家只路由、任务层唯一执行的边界。
- 不删除原始转录；压缩只影响模型输入。
- 所有注入都有预算，失败可降级。
- `pnpm typecheck`、改动文件 eslint、`pnpm test` 全绿。

---

## 11. 参考

- 任务层：[`pi-task-runner.ts`](../../../../packages/runtime/src/execution/pi-task-runner.ts)
- 管家预算：[`butler-runtime.ts`](../../../../packages/runtime/src/butler/butler-runtime.ts)
- legacy 工作集：[`working-set.ts`](../../../../packages/runtime/src/working-set.ts)
- 仓库地图：[`repo-map.ts`](../../../../packages/runtime/src/execution/repo-map.ts)
- 记忆链：[`memory-runtime.ts`](../../../../apps/api/src/memory-runtime.ts)
- 文档召回：[`document-ingest.ts`](../../../../packages/domain/src/knowledge/document-ingest.ts)
- 嵌入适配器：[`dashscope.ts`](../../../../packages/adapters/src/embeddings/dashscope.ts)
- pi-agent 压缩钩子：[`agent.ts`](../../../../vendor/pi-agent/src/agent.ts)
- deepseek 系统提示词：`/home/ailearn/githubpro/deepseek-harness/packages/core/system-prompt/src/index.ts`
- deepseek Skill 框架：`/home/ailearn/githubpro/deepseek-harness/packages/skill/{skill,skill-filesystem,tool-skill}/src/index.ts`
- deepseek Web 工具：`/home/ailearn/githubpro/deepseek-harness/packages/web/tool-web/src`
- deepseek 压缩：`/home/ailearn/githubpro/deepseek-harness/packages/compaction/compaction-basic/src`
- deepseek 浏览器：`/home/ailearn/githubpro/deepseek-harness/packages/experimental/browser-use-stagehand-native/src`
- opencode Skill 解析：`/home/ailearn/githubpro/opencode/packages/core/src/config/plugin/skill-file.ts`
- opencode Skill 样例：`/home/ailearn/githubpro/opencode/.opencode/skills/*/SKILL.md`
