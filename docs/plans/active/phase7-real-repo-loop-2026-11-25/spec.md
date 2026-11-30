# Phase 7（v2 修订）— 用 WFXM Web 对话驱动真实仓库开发（Spec）

> 目标：在真实 GitHub 仓库 `XiaZiHunDun/LingWen` 上，**由 WFXM 自己**通过 Web 对话完成产品设计、编码、构建与 UI 验证，
> 以此暴露真实仓库开发闭环的缺陷，并据证据修复 WFXM 的 P0 问题。
> 约束：不自动 commit / push；GitHub 走 mihomo（`127.0.0.1:7890`）；生产配置不改动。

## 0. 为什么有 v2

| 版本 | 做法 | 结论 |
|------|------|------|
| v1 | 我直接手写 LingWen 的 Next.js 实现，并完成 build/烟测/UI 验证 | **作废**。违反「必须通过 WFXM Web 界面开发」的核心要求，验证的是我的编码能力而非 WFXM 闭环 |
| v2 | 用 WFXM 的 Web 对话入口驱动开发；我只做启动、只读核查、构建与浏览器验证 | 本文件 |

v1 的直写产物已备份并清空（`~/backups/LingWen-direct-impl-*.tar.gz`），不作为交付物。

## 1. 当前事实基线

- LingWen：分支 `WFXM`，工作区仅剩 `.git` + WFXM 通过控制台生成的半成品：
  `package.json`、`tsconfig.json`、`next.config.mjs`、`next-env.d.ts`、`.gitignore`、`pnpm-lock.yaml`、`node_modules`，
  `src/lib/{db.js,types.ts,chapters.js,outline.js,wordcount.js,llm.ts,prompts.ts}`。
  **无 `src/app`、无 API 路由、未 build。**
- WFXM 唯一 Web 对话入口：`scripts/demo-server.ts` 的 Demo Console。
- 已观测 WFXM 闭环缺陷（见 §3），证据来自 4522 进程 stdout。

## 2. 验收标准

| # | 验收项 | 判定方式 |
|---|--------|----------|
| A1 | 修复 §3 的 P0 缺陷 | 单测通过 + 4522 复跑无同类日志 |
| A2 | LingWen 的代码由 WFXM 通过 Web 对话产出 | 每轮 `POST /demo/api/chat` 的回复 + 工作区 diff 对照；我不得编辑 LingWen 源码 |
| A3 | `pnpm build` 通过 | LingWen 根目录执行，无类型错误 |
| A4 | 浏览器可用 | 构建后启动，浏览器验证书架页与 `/books/[id]` 三栏工作台 |
| A5 | 阶段报告 | 本文件 §6 记录实测结果、缺陷清单与证据 |

## 3. WFXM P0 修复（精确改动）

### F1 未知工具反复空转（`StartChildRun`）

- 位置：`packages/runtime/src/execution/conversation-loop.ts` 未知工具分支（约 451-470 行）。
- 现象：模型把决策标签当工具调用，连续 3 轮只收到 `[错误] 未注册的工具：StartChildRun`，耗尽轮次。
- 改动：
  1. 错误 tool result 追加可用工具名：`[错误] 未注册的工具：<name>。可用工具：<input.llmTools.join(", ")>。`
  2. 若 `<name>` 命中决策标签集合（`Respond` / `Finish` / `StartChildRun` / `WaitForApproval` / `CallCapability`），
     追加一句「这是决策标签，不是工具；启动子任务请调用 `delegate_to_subagent`」。
- 不改协议、不新增工具，只提升模型自纠成功率。

### F2 子代理「写完一个文件就收工」

- 位置：`apps/api/src/subagent-worker.ts` 子代理 system prompt（约 247-253 行）。
- 现象：子代理首轮写 1 个文件，次轮返回散文「已完成」；`decodeDecision` 报 `invalid JSON`，
  循环按纯文本 Respond 收尾，worker 把未完成任务记为成功。
- 改动：抽出并导出 `buildChildSystemPrompt(role, advertisedTools)`，prompt 明确：
  1. 需要动文件必须使用工具（原生 tool call），不要用文字描述代替；
  2. 只有任务目标全部落地后才允许用纯文本总结；
  3. 声明完成前必须用 `list_files` / `read_file` 核对目标文件真实存在；
  4. 工具名只能用列出的集合。
- 同时把纯文本提前收尾视为「未完成」：若本轮无 tool call 且 loop 仍有剩余迭代，
  prompt 已要求核对；不新增强制循环，避免死循环。

### F3 子代理轮次/工具预算偏小

- 位置：`apps/api/src/subagent-worker.ts:130`（`MAX_CHILD_ITERATIONS`）与其后传给 loop 的参数。
- 改动：`MAX_CHILD_ITERATIONS` 12 → 20；调用 `runConversationLoop` 时同时传 `maxIterations` 与
  `maxToolCalls`（同一数值），由 `resolveLoopIterations` 保证「至少一次工具/轮」。

### F4 失败回复不可诊断

- 位置：`apps/api/src/subagent-worker.ts` 子代理调用失败的 catch（约 555 行后）。
- 现象：父会话只看到「（子代理 developer 调用失败）」，无错误码、无最后一步。
- 改动：失败回复改为「子代理 <role> 失败：<错误码/原因>；最后一步：<traces 末 1-2 条>」，
  具体值走 `safeOwnerError` 与 loop 的 traces，不暴露堆栈与密钥。

### F5 任务文本截断（实测确认根因并修复）

- 根因：`packages/runtime/src/delegate-runtime.ts` 的 `TASK_PREVIEW_CHARS = 200` 被用在了
  **outbox payload** 上，而 `parseDelegateOutboxPayload` → `runChildLlm` 正是子代理读取任务的唯一来源；
  日志两次出现 `len=200` 即证据。
- 改动：outbox payload 的 `task` 改为全文；`goal` / step input 等元数据预览仍保留 200 字。
- 回归测试：`delegate-runtime.test.ts` 断言长任务在 outbox payload 中原样保留。
- 附：F2 补充运行时兜底（F2b）——工具型子代理在非最后一轮只回纯文本时，
  `conversation-loop` 最多 2 次注入「继续用工具落地」提示，而不是直接收尾。

### F6 主循环轮次固定 5，真实任务被迫「下一轮再做」（执行中新增，实测发现）

- 位置：`apps/api/src/wechat-inbound-butler.ts`（`maxIterations: DEFAULT_MAX_LOOP_ITERATIONS`）。
- 证据：M1 首轮 4 次工具调用后，第 5 轮（强制无工具收尾）返回「本轮只完成勘察，下一轮再补文件」；
  日志 `decodeDecision failed at iteration 4: invalid JSON`。
- 改动：新增 `resolveMaxLoopIterations(env)`，读 `BUTLER_V5_MAX_LOOP_ITERATIONS`（默认仍为 5）；
  4522 验证实例以 `BUTLER_V5_MAX_LOOP_ITERATIONS=18` 启动，生产默认不变。

## 4. 修复验证

- 单测：`packages/runtime/src/execution/conversation-loop.test.ts` 增加「未知工具错误含可用工具名」断言；
  新增 `buildChildSystemPrompt` 单测（含决策/工具约束关键字）。
- 命令：仓库根 `pnpm exec vitest run packages/runtime/src/execution/conversation-loop.test.ts <新测试>`；
  再跑受影响测试（`apps/api/src/wechat-dev-delegate.test.ts`）。
- 类型：按根 `package.json` 现有脚本执行（`typecheck` / `lint`，没有则跳过并记录）。

## 5. LingWen 里程碑（全部经 Web 对话驱动）

| 里程碑 | 对话目标（发给 WFXM 的需求） | 验收 |
|--------|------------------------------|------|
| M1 骨架 | 在现有半成品上补齐 `src/app` 最小页面与 `npm scripts`，确认可 build | `pnpm build` 通过 |
| M2 数据层 | 统一 `books/bible/outlines/chapters/llm_logs` 表结构与 `src/lib/repo` 访问函数 | 表可初始化，函数可被路由引用 |
| M3 API | books CRUD、bible、outline（JSON 模式）、chapters、`generate`（SSE/NDJSON 流式）、check、export | 路由文件齐全，类型通过 |
| M4 UI | `/` 书架 + `/books/[id]` 三栏工作台（大纲/章节、编辑器、设定与检查） | 页面渲染、交互可用 |
| M5 收口 | `pnpm build` + 启动 + 真实 LLM 烟测（建书→大纲→续写→检查→导出） | 浏览器验证通过 |

驱动规则：
1. 每轮只给一个可验证的小目标；回复里要求 WFXM 自己读文件、写文件、跑构建。
2. 我每轮只做只读核查（`git status`、文件清单、`Read`），发现偏差下一轮用对话纠正，不直接改 LingWen。
3. 子代理写文件路径必须落在 `BUTLER_V5_WORKSPACE_ROOT=/home/ailearn/projects/LingWen`。
4. 构建报错原文回贴给 WFXM，由它自己修。
5. 遇 `pending`（审批）按控制台提示处理后再继续。

## 6. 实测结果与缺陷清单（执行后回填）

### 6.1 里程碑实测（全部经 `POST /demo/api/chat` 驱动）

| 里程碑 | 对话轮次 | 结果 | 关键证据 |
|--------|----------|------|----------|
| M1 骨架 | 1 | `src/app` 3 文件，build 通过 | 4 个静态页 |
| M2 数据层 | 2 | `db.js` 五表 + `repo.js` 14 导出，`tests/db.test.mjs` 8 passed | `pnpm test` |
| M3 API | 6（books→bible→outline→chapters→generate→check+export） | 10 个路由全部生成，`pnpm build` 通过 | build 路由表含 10 个 `ƒ /api/*` |
| M4 UI | 3（书架→两栏工作台→三栏+AI 流式+体检）+ 1 次被拒 | 书架与 `/books/[id]` 三栏工作台可用 | Playwright 断言见 6.3 |

- 对话轮次总计 12（含 1 次因输入超长被直接拒绝，未消耗子代理）。
- 每轮我只做：发需求、读文件核查、跑 `pnpm typecheck` / `pnpm build`、起服务、跑 API 与浏览器验证；**未手改 LingWen 任何源码**。

### 6.2 真实仓库闭环新增缺陷（按优先级）

| 级别 | 缺陷 | 证据 | 状态 |
|------|------|------|------|
| P1 | Demo Console 单条消息硬上限 2000 字符，超长直接拒收且不截断/不提示拆包；真实项目的详细规格必须人工拆成多轮 | M4-2 回复：「消息过长（2498 字符，上限 2000）。请发具体需求。」 | 待修 |
| P1 | 对话 API 在父代理 `Respond` 后立即返回 `ok:true`，子代理仍在后台写文件；调用方无法判断任务真正完成，只能轮询工作区 | M3-1..M3-6 每次 `/demo/api/chat` 均返回「已转到后台继续处理」，而文件在数分钟后才出现 | 待修（需要完成事件/任务状态查询） |
| P1 | `E-LLM-01` 间歇失败仍会命中父代理决策轮；失败回复不携带「子任务是否已落盘」，恢复只能靠人工核对 | M4-2b 回复 `[E-LLM-01 · turn-179]`，但子代理实际已写完全部代码 | 部分缓解（F4 只覆盖子代理失败） |
| P2 | 主代理工具集没有 `list_files`/glob，模型自述「我没有 list_files」，无法按 prompt 要求核对文件存在 | M3-1 回复原文 | 待修 |
| P2 | 子代理按轮追加 CSS 时重复定义 `.workspace-grid`，依赖后定义覆盖生效；闭环缺少「生成后自审 diff/lint」步骤 | `globals.css` 两处 `.workspace-grid` | 观察项 |
| P2 | 父代理直接调用 `edit_file` 触发审批后，恢复的续跑预算不足以完成剩余步骤，只能回「部分完成，本轮不能再调用工具」；需人工再发一轮「继续」 | E2-1：批准后仅落地 51 行 helper（162-212 行），面板需第二轮补齐 | 已修（F15：写类审批保留 exec 工具并按 env 续跑；`edit_file` 归入 exec 画像后 dev_task 改走委派） |

### 6.3 收口验证（真实 LLM 烟测 + UI）

- 构建：`pnpm build` 通过，路由表含 `/`、`/books/[id]`、10 个 `ƒ /api/*`。
- 服务：`next start -p 3210`（LLM 用 DeepSeek OpenAI 兼容端点，仅进程环境变量，未写入仓库）。
- API 烟测：建书 → 加设定 → LLM 生成 3 章大纲 → 建章节 → `generate` 流式返回 1165 字节 → 落库 `wordCount=334`、`status=drafted` → `check` 返回 stats/issues → `export?format=md` 带 `Content-Disposition`。
- UI（Playwright + 本机 headless Chromium）：书架 1 本《长夜将至》；工作台 3 栏、3 条大纲、1 章、1 条设定；点击章节后编辑器载入 399 字正文；体检面板返回「大纲覆盖率偏低」。
- 内置浏览器桥接（Agent 与 Skill 两条路径）访问 `127.0.0.1:3210` 均超时，改用本机 Chromium 完成验证；该环境问题已记录为验证通道限制。

### 6.4 第二轮：闭环缺陷修复（F7–F13）

| 编号 | 缺陷（实测触发的现象） | 修复 | 验证 |
|------|------------------------|------|------|
| F7 | 模型把工具名猜成 `list_files`，主代理只会回「可用工具：list_dir」，不会联想 | 未知工具错误增加 Levenshtein 近似名提示（≥0.6 相似度） | 单测：`list_files` → 「你是不是想用 list_dir」 |
| F8 | Demo Console 输入上限 8000，但 spam guard 仍按 2000 拒收长规格（M4-2 被拒） | `BUTLER_V5_SPAM_MAX_CHARS` 可配置；Demo 启动自动对齐 8000；错误文案改为「请拆成多段或精简后重发」 | 1500 字消息可正常处理；单测覆盖默认/覆盖/非法值 |
| F9 | 父代理失败回复不提示「子任务可能仍在后台」 | 失败信封追加一行后台任务提示 | 单测（error-codes 10 passed） |
| F10 | `/demo/api/chat` 父代理 Respond 即返回 `ok:true`，子代理仍在跑，只能轮询文件 | 子代理 worker 增加 `onEvent`；Demo 新增 `GET /demo/api/status`（busy/delivered/lastEvent/lastError），chat 返回 `statusUrl`/`workerBusy` | 实测提交后 status 显示 busy=1，空闲后归零 |
| F11 | 父代理回「已派子代理」但 0 次工具调用，任务根本没启动（B-2 首次） | `delegationClaimGuard`：非末轮纯文本声称已委派时注入一次纠正提示 | 单测 + 重启后 B-2 正常委派（toolCalls=9） |
| F12 | 子代理重复执行同一命令（`pnpm typecheck`）被 stuck-loop 阈值 3 误杀 | 子代理 `stuckLoopThreshold=6`；prompt 明确「同一命令不超过两次、失败先读报错」 | C-1b 重试成功 |
| F13 | `read_file` 无分页，整读 37KB 页面文件导致子代理第 1 轮即失败 | `read_file` 支持 `offset/limit`，输出上限 24KiB 并提示分页；工具 schema/提示同步 | 单测 2 条：分页读取、超限截断 |
| F14 | 只有整文件 `write_file`：改 1600 行页面里几行也要重写全文，导致整文件覆盖丢功能（A-2a 书籍设置/↑↓ 被覆盖）、输出超限与上下文耗尽 | 新增 `edit_file(path, oldText, newText, replaceAll?)`：唯一片段替换、多处匹配拒绝、未命中文案提示先 read；接入 capability allowlist/pregrant/审批/提示词 | 单测 3 条（唯一替换、多处拒绝+replaceAll、缺失提示）；E1/E2 实测子代理用 edit_file 增量改 page.tsx（+234 行，0 删除） |
| F15 | 审批恢复后续跑预算固定 5 轮，且写类能力审批后立刻回「✅ 已写入」不再续跑；E2-1 批准 edit_file 后只回「本轮不能再调用工具，仅部分完成」 | 写类审批（write_file/edit_file）恢复后保留 exec 工具并续跑，轮次读 `BUTLER_V5_MAX_LOOP_ITERATIONS`；`run_command`/失败 exec 仍只保留只读工具；`edit_file` 同步纳入 exec 工具画像、dev session 授权、intake 判定与 dev 校验 | 单测 3 条（写类保留工具、命令不保留、轮次继承 env）；typecheck + 相关 93+91 测试通过 |
| F16 | `run_command` 默认 5s 超时，子代理执行 `pnpm build` 被中途杀掉，无法完成构建自检 | 新增 argv 感知超时：pnpm/npm/yarn/npx/next/node/python3 等长任务 120s，其它命令仍 5s；显式 `BUTLER_V5_RUN_COMMAND_TIMEOUT_MS` 优先；能力注册表在调用时按 args 计算超时 | 单测：`pnpm build`/`node --test` → 120s，`ls`/无 argv → 5s；slirp/env 覆盖用例保持通过 |
| F17 | 父代理已派出子任务并在后台运行时，失败信封仍以「处理失败，请稍后再发一次」开头（本轮 E1 实测），诱导 owner 重发造成重复执行 | 信封支持 `delegated`/`toolCalls` 上下文：已委派 →「任务已交给后台执行…不要原样重发」；已执行工具 →「处理中断，已有 N 次操作，可能部分生效」；`edit_file` 审批 resource 改用文件路径，不再显示会话 id | 单测 2 条信封分支 + `resourceForTool("edit_file")` 断言；相关 57 测试通过 |
| F18 | 子代理 `pnpm build` 超时后只杀直接子进程，`sh -c next build` 与 node 变成孤儿继续写 `.next`；后续构建长时间挂起且无任何日志（本轮实测同时残留 4 个孤儿构建进程） | `spawnCaptured` 在 POSIX 下 `detached: true` 让子进程自成进程组，abort 时 `kill(-pid, SIGKILL)` 整组回收，失败再退回单进程 kill | 新增单测：父进程派生 30s 孙进程，1.5s 超时后孙进程 PID 已不存在（workspace-tools 11 passed） |
| F19 | 工具额度用尽后仍注入「任务还没完成，请继续调用工具」（F2b），与「不要再调用工具」自相矛盾；模型连续 3 轮只能回纯文本，浪费 2 次 LLM 调用，且子代理回「工具额度已用尽」被父代理判为未完成而整单重派一次 | 额度用尽时跳过 tool-first 与 delegation-claim 提示，直接接受模型的纯文本总结 | 单测：`maxToolCalls=1` 后纯文本总结不再触发 nudge，`toolCalls=1`、`finalDecision=Respond`（conversation-loop 29 passed） |
| F20 | 子代理 LLM 传输失败（`socket hang up`/超时）时直接回「（子代理 developer 调用失败）」，而本轮只读过文件、零改动；owner 只能人工重发，且重发即重复执行 | 子代理结束若为 `llm failure` 且 trace 中无 `write_file`/`edit_file`，worker 自动重跑一次子任务；有写操作则不重试，避免重复落盘 | 新增单测：首次 complete 失败、第二次成功 → 父会话收到重试后的回复且 complete 调用 ≥2（subagent-worker 19 passed）；同时修正 2 条既有测试对「最后一条消息即 tool 结果」的错误假设（预算提示会追加 system 消息） |

### 6.5 第二轮：LingWen 产品完善（全部经 Web 对话）

| 批次 | 内容 | 验证 |
|------|------|------|
| A 数据完整性 | 书籍设置编辑、章节删除、↑↓ 排序、大纲手工编辑、按大纲建章、`/api/stats` 全局统计 | typecheck/build；API 烟测 PATCH/DELETE/seq/outline manual 全部 2xx |
| B AI 写作 | `generate` 注入本章大纲 + 600 字衔接上文；新增 `POST /api/chapters/[id]/review`（JSON 问题清单）；生成可中止（AbortController）；生成/检查互斥 | 真实 LLM：review 返回结构化 issues；生成流式可用 |
| C 体验 | 1.5s 防抖自动保存、Cmd/Ctrl+S、beforeunload 保护、书架统计条 | Playwright：出现「已自动保存 10:22:32」，统计条「作品 1 · 章节 1 · 总字数 342」 |
| D Agent 化 | `POST /api/books/[id]/assist` 流式创作助手（书籍+设定+大纲+选中章节上下文）；右栏对话面板 | Playwright 实际提问并收到流式回答 |
| E 版本历史 | 章节快照表 `chapter_revisions` + repo 五个函数 + 3 个路由；PATCH 自动存 manual、generate 收尾存 generate、恢复前存 pre-restore；编辑器「历史版本」面板（列表/只读预览/二次确认恢复） | typecheck/build 通过；API 烟测：新增 manual 快照、pre-restore 快照、restore 回滚正文、非法 id 404；Playwright：面板 4 条版本、只读预览、恢复后正文回退且旧功能按钮仍在 |

- 回归发现：A-2a 的部分改动被后续整文件写入覆盖（设置面板与 ↑↓ 丢失）。已通过对话补回，并在验证脚本中固定检查「AI 检查 / 创作助手 / 自动保存 / 书籍设置」四项均存在。
- 复测：`pnpm build` 通过（16 条路由）；WFXM 侧 62 个相关单测通过；3210 服务在线。
- 仍未提交：等待 owner 指令。

### 6.6 第三轮：JSON 备份/恢复 + 全局搜索（批次 F，全部经 Web 对话）

| 批次 | 内容 | 验证 |
|------|------|------|
| F1 JSON 备份/恢复 | `GET /api/books/[id]/export/json`（version=1 快照：book/bible/outlines/chapters，不导出 id 与 llm_logs）；`POST /api/books/import/json`（version/title/chapters 校验、事务写入、outline 旧新 id 映射、重名自动加「（导入）」、wordCount 缺失按正文重算） | typecheck/build 通过（24 条路由）；curl：导出 3123 B / 404 正常；导入 201 返回新 id；version=2 与空标题均 400；导入后书 2 章节 1、字数 350、大纲 3、设定 1，与原书一致 |
| F2 全局搜索（后端） | `GET /api/search?q=&limit=` 跨 chapters/outlines/bible（LIKE + ESCAPE 参数化、JOIN books 过滤孤儿、snippet 命中点前后各 40 字、limit 默认 20 上限 50、`total` 为真实命中总数） | curl：`q=红笔` total=10、空 q 返回空、`q=%` 转义后 0 命中；build 通过含 `/api/search` |
| F2 全局搜索（UI） | 书架顶部搜索框（300ms 防抖、浮层列表、Esc/点外关闭、无结果文案、过期响应丢弃）；点击章节结果跳 `/books/{id}?chapter={cid}`；工作台首次加载按 `?chapter=` 自动选中章节 | Playwright：输入「红笔」出 10 条 → 点首条跳 `/books/2?chapter=3` → 编辑器载入 423 字且含关键词、章节高亮；无结果文案命中；书籍设置/AI 检查/历史版本/创作助手/新建章节仍在 |

- 本轮对话轮次 3（F1 后端、F2 后端、F2 前端+跳转），未手改 LingWen 源码。
- 新暴露的 WFXM 缺陷：F18（超时只杀单进程→孤儿构建阻塞后续构建）、F19（额度用尽后仍 nudge 且导致整单重派）；均已在 §6.4 修复并补单测，4522 已重启加载。

### 6.7 第四轮：备份入口 / 润色 / 写作日历（批次 G，全部经 Web 对话）

| 批次 | 内容 | 验证 |
|------|------|------|
| G1 备份入口 | 书架「导入 JSON」（隐藏 file input → 前端解析 → POST import，成功提示并刷新）、书卡与设置面板「导出 JSON」；搜索浮层键盘导航（↑↓ 循环、Enter 打开、Esc 关闭、悬停同步高亮、scrollIntoView） | Playwright：导入后列表 +1 且出现「已导入《界面导入测试》」；↓ + Enter 跳 `/books/1?chapter=1`，编辑器 423 字；详情页 1 个「导出 JSON」 |
| G2 章节润色 | `POST /api/chapters/[id]/polish` 流式（polish/condense/expand + 额外要求，上下文含正文/大纲/设定，不落库、写 llm_logs）；工作台「润色」+ 预览面板 + 应用（PATCH 自动快照）+ 撤销（revisions 恢复）+ 取消 | 真实 LLM：流式返回全文；Playwright：预览可应用（423→399 字），撤销后回到 423，AI 检查/历史版本/书籍设置仍在 |
| G3 写作日历 | 迁移新增 `writing_sessions` / `app_settings`（幂等，兼容旧库）；repo 增加 recordWritingDelta / dailyWordCounts / getDailyGoal / setDailyGoal；PATCH 记净增字数；`GET /api/stats/daily`、`PUT /api/settings/daily-goal`；书架今日进度条 + 14 天柱状图 + 点击设目标 | 已有库平滑迁移；curl：daily 结构正确、goal=1200/非法 400、PATCH 后当日 -330；Playwright：14 根柱、点目标可保存 |
| G4 口径修复 | 恢复版本按「恢复后-恢复前」记账；删除章节记 -字数；对外字数与柱高 clamp ≥0、百分比 0..100；新增 `tests/writing-stats.test.mjs`（聚合跨天 0 填充、负值不返回为负、目标边界） | pnpm test 11 passed；受控实测：PATCH +80、restore -80 均入库；书架由「-330 字（-28%）」变为「今日 0 / 目标 900 字（0%）」 |

- 本轮对话轮次 4（G1/G2/G3/G4），另有 1 次因子代理 LLM 传输失败未落地（G4 首次），重发后完成；该失败直接促成 F20。

### 6.8 第五轮：窄屏响应式 / 编辑器排版（批次 H）+ F21

| 批次 | 内容 | 验证 |
|------|------|------|
| H1 响应式工作台 | ≤900px 顶部「大纲｜编辑｜设定」切换条，按列容器单面板显示；≤600px 书架书卡单列、搜索浮层全宽、按钮换行、无横向滚动 | Playwright（800px）：默认只显示编辑列，切换三列互斥；右栏 4 个板块（润色/设定集/体检/创作助手）全部可见；390px 书架 `scrollWidth=clientWidth=390`、`.book-grid` 单列 |
| H2 编辑器排版 | 字号 14/16/18、行距 1.6/1.8/2.0、专注模式（隐藏两侧列、可一键退出）；localStorage `lingwen.editor.prefs` 持久化 | Playwright：默认 16px → 选 18px/2.0 后 `font-size:18px`、`line-height:36px`；localStorage 命中；刷新后仍为 18px/2.0；专注模式只剩编辑列且退出恢复 |
| H3 三栏布局回归 | 修复 `.workspace-grid` 直接子元素为 4 个 panel 导致右栏第 2 个 panel 折行到左下 260px：右栏改为单个 `.right-column` 容器，桌面端严格三栏 | Playwright：3 个子元素同一行，宽度 260/560/300；右栏标题顺序 润色→设定集→体检→创作助手；`pnpm typecheck` 通过、`pnpm build` 通过（25 条路由） |

#### F21 edit_file/read_file 的 64KiB 硬上限（本轮实测暴露）

| 项 | 内容 |
|----|------|
| 现象 | 工作台 `page.tsx` 达 82KB 后，子代理无法用 `edit_file` 修改（`edited file exceeds 65536 bytes`），也不能整文件 `read_file`（`file exceeds 65536 bytes`，`offset/limit` 同样先被拒）；它改用 `node -e` 临时 patch 脚本改文件，绕过唯一片段校验与 undo 快照 |
| 根因 | `MAX_WRITE_BYTES=64KiB` 被同时用于 `write_file` 的入参与 `edit_file` 的**结果文件大小**；`read_file` 的 64KiB 判断在分页之前 |
| 修复 | `edit_file` 结果上限改为 `MAX_EDIT_RESULT_BYTES=2MiB`；`read_file` 硬上限改为 `MAX_READ_FILE_BYTES=4MiB`，超出仅提示用 `run_command` 分段，64KiB~4MiB 直接按 24KiB 分页返回；工具描述与主代理提示同步 |
| 验证 | 新增单测 2 条（>64KiB 文件可读、可分页、可 edit）；`workspace-tools.test.ts` 13 passed、chain-undo 9 + bubblewrap 5 passed；全仓 typecheck 通过；4522 已重启 |

#### 本轮观察（未单独修）

- 一次需求触发 3 个 developer 子任务：首个因 `run_command` 诊断失败→F20 自动重试成功，随后父代理又自派了两次“验证”任务，第二个验证任务把工具额度耗尽并回报“额度用尽”。任务已完成后反复自派验证仍会浪费预算，暂记为观察项。
- `pnpm build` 在被上次超时击杀的 `.next` 污染后会「编译成功但不退出」（timeout 124，产物与路由表完整）；`rm -rf .next` 后 exit 0。子代理需要用 `node -e` 清理（`run_command` 白名单没有 rm），建议后续评估是否提供安全的缓存清理手段。

### 6.9 第六轮：章节批量操作（批次 I1）+ F22/F23

| 批次 | 内容 | 验证 |
|------|------|------|
| I1 后端 | 新增 `POST /api/books/[id]/chapters/batch`：`delete`（事务内逐条删、按正文字数记负增量、跨书/不存在计 skipped）/ `create-from-outline`（按大纲建空章、seq 递增、已建章大纲跳过、返回新 id）；单次上限 200、id 去重、非法 action/数组 400、书不存在 404 | curl：`create [8,9] → {created:2, ids:[6,7]}`；重复 → `{created:0, skipped:2}`；`delete [6,7,999,6] → {deleted:2, skipped:1}`；非法 action/`[0,-1]` 均 400；书 9999 404；跨书 id → skipped |
| I1 前端 | 章节列表复选框 + 全选/取消 + `批量删除（已选 N）`（confirm 二次确认）；大纲列表复选框 + `批量建章（已选 N）`（已建章大纲禁用）；旧单章删除/↑↓/按大纲建章保留 | Playwright 14/14：3 章全选→取消 1 条→批量删 2 条后只剩「红笔」且选择清零；勾选大纲「空号」建章成功后列表 +1；旧 ↑↓ 按钮仍在；800px 大纲 tab 复选框可用；清理后 book2 恢复 1 章 |

#### F22 失败诊断丢失 LLM 失败原因

| 项 | 内容 |
|----|------|
| 现象 | 子代理失败回复只显示「（诊断：read_file@6: …）」，看不到 `llm failure:` 原因；排查只能靠猜 provider 还是模型 |
| 根因 | `traces.slice(-2)` 取最后两条，通常是两次工具调用，`llm failure: …` 排在它们之前被裁掉；日志又只打印回复前 80 字 |
| 修复 | 抽出 `buildFinishDiagnostics(finalDecision, traces)`：`llm failure:` 置顶 + 最后一条工具 trace；命中时 `logger.warn` 输出失败详情（前 300 字） |
| 验证 | 新增单测（失败原因在工具 trace 之前、非 Finish 返回空）；subagent-worker 20 passed |

#### F23 验证类子任务把预算花在读文件上

| 项 | 内容 |
|----|------|
| 现象 | 父代理派出的「验证」子任务连续 `read_file`/`run_command` 读大文件，20 次工具预算耗尽后回「无法再执行 pnpm build」，父代理只能再派第三个任务 |
| 修复 | 子代理提示新增两条：验证/自检任务先直接跑 `pnpm typecheck` / `pnpm build` 再看文件；`pnpm build` 已输出 `Compiled successfully` 后仍不退出（stale `.next`）时用 `node -e` 清理 `.next` 再重试一次 |
| 验证 | prompt 单测新增两条断言；subagent-worker-prompt 2 + subagent-worker 20 passed；4522 已重启 |

#### 本轮观察

- 一次需求触发 3 个子任务：首个失败两次（F20 重试后仍失败）→ 父代理整单重派；第二个验证任务预算耗尽未跑 build → 父代理再派第三个。任务已完成时父代理仍会自派验证，建议后续评估「完成信号 + 单任务验证上限」。
- 第三个任务实际完成了构建（`.next/BUILD_ID` 与 `chapters/batch` 路由产物齐全），但 `pnpm build` 仍在 120s 被杀；这是 stale `.next` 导致的退出挂起，不是编译失败。

### 6.10 第七轮：Demo Console 可观测（F24/F25）+ 一键续写（批次 I2）

| 批次 | 内容 | 验证 |
|------|------|------|
| F24 会话可观测 | 新增 `GET /demo/api/messages`（把 `TurnOpened`/`AssistantMessageProduced` 投影为 user/assistant 消息，最多 60 条、单条 6000 字）；前端每 2.5s 轮询渲染，任何客户端（脚本/浏览器）发起的对话都能看到；输入上限同步 8000 | Playwright：脚本 `POST /demo/api/chat` 后，浏览器直接打开 4522 即渲染「你好」与回复气泡；`/demo/api/messages` 返回 role/content/at + worker 状态 |
| F25 子代理 LLM 超时 | 子代理把 `llmTimeoutMs` 硬编码 30s，大上下文下必现 `llm failure: LLM timeout after 30000ms`（F22 日志实锤），重试同样超时 | 新增 `resolveChildLlmTimeout(env)`：读 `BUTLER_V5_LLM_TIMEOUT_MS`，默认仍 30s；`Effect.timeout` 与 loop 参数统一取值；单测 4 例（默认/env/0/非法）；4522 以 120s 启动后同一 I2 任务不再超时 |
| I2 后端 | `POST /api/books/[id]/chapters/generate-batch`：未建章大纲按 seq 取前 N（1-5），建空章→流式生成→落库，NDJSON 事件 start/delta/chapter-done/done/error；无大纲返回 `done created:0` | curl：book2 `count=1` → 新章 1345 字、`{"type":"done","created":1}`；数据清理后恢复 |
| I2 前端 | 大纲列「一键续写接下来 N 章」：数字输入（默认 1）+ 开始/取消；NDJSON 实时进度；生成中禁用单章生成与批量按钮 | Playwright 8/8：进度文本出现→取消→提示「已取消续写（已生成的章节已保存）」→按钮恢复；全流程跑通后提示「一键续写完成，共 1 章」且章节 1552 字 |

#### 本轮由对话修复的两个前端缺陷（经 WFXM 连续两轮纠正）

| 问题 | 根因 | 修复 |
|------|------|------|
| 点「取消」后无任何提示 | abort 触发的是 `TypeError: Failed to fetch`，`isAbortError` 只认 DOMException.AbortError，走了 `setBatchError`；且循环后的 `signal.aborted` 分支到不了 | catch 判定改为 `controller.signal.aborted || isAbortError(err)`，沿用 `cancelNotified` 去重 |
| 修正判定后仍看不到提示 | `.notice` 渲染在 `selectedChapter === null ? 空态 : 编辑器` 的 else 分支内，未选章节时整块不渲染 | 把 notice 提升到工作台顶部（workspace 头部下方），任何面板/选中状态都可见 |

#### 本轮观察

- 一条「补提示」需求触发 8 个子任务（含父代理自派的多轮验证），耗时显著；完成信号与验证上限仍是下一优先级。
- 客户端取消后服务端仍会把当前章写完并落库，期间旧服务日志出现 `failed to pipe response / ERR_INVALID_STATE`；建议路由在写入下一段前检查 `req.signal.aborted`，尽早止损。
- `pnpm build` 退出挂起仍偶发（同一个干净 `.next`，一次 exit 0、两次 timeout 124 但产物完整）；F23 的提示可缓解，但根因仍在 Next 进程句柄。

### 6.11 第八轮：写作日历月视图（批次 J）

| 内容 | 验证 |
|------|------|
| 后端 `GET /api/stats/month?month=YYYY-MM`：`monthlyWordCounts` 按本地月聚合 `writing_sessions`（负数按 0），返回 `{month, days, total, activeDays, bestDay}`；缺省当月、格式非法 400 | curl：2026-11 → 30 天、total 0；2026-10 → 31 天且首尾日期正确；`2026-13`/`abc` → 400 |
| 书架新增月视图：7 列周一到周日、按月补齐空格、日号+字数、四级着色；上一月/下一月切换；「连续写作 N 天」（90 天窗口，今天为 0 则从昨天起算）；目标达成显示「今日目标已达成」，未达成显示「还差 X 字」；14 天柱图保留 | Playwright 11/11：默认收起 → 展开 30 格 → 上一月 31 格 → 回到当月 → 收起；`cal-streak`/`cal-goal` 文案正确；书架 2 本书仍在 |
| 构建 | 清 `.next` 后 `pnpm typecheck` 通过、`pnpm build` exit 0，路由表含 `ƒ /api/stats/month` |

#### 本轮观察

- 父代理自派验证的行为仍在：本轮一条需求期间 `startedTasks` 从 2 增长到 10，验证任务重复读取同一批文件；F25 生效后未再出现 `LLM timeout`。

### 6.12 第九轮：客户端断开止损（批次 K）+ F26

| 内容 | 验证 |
|------|------|
| LingWen `generate-batch` / 单章 `generate` / `llm.ts` 接入 `req.signal`：写事件前检查 `aborted`，断开后停止后续章节；`isStreamClosedError` 吞掉 `ERR_INVALID_STATE`；保留当前章已写入内容 | `timeout 6 curl -N` 发起 `count=3`：流在 6s 被切断后只新增 1 章（9 字，未继续第 2/3 章）；新进程 stdout 中 `ERR_INVALID_STATE`/`failed to pipe` 均为 0；`typecheck` 通过、clean `build` exit 0；书架 Playwright 11/11 回归 |
| F26 子代理自测数据清理 | K 的自测在演示库留下 `自测大纲4/5/6`（outlines 12-14）与章节 22-25，父代理未发现也未清理。子代理提示新增第 11 条：自测优先用临时书/临时记录并删除，无法清理必须在回复列出残留 id 与表名（prompt 单测 2 passed）；演示库已用 API 恢复（outlines 重建为 15-17、章节仅保留 id=3） |

#### 本轮观察

- 服务端断开止损生效后，日志噪声消失，但「当前章仍会写完」是保留语义（已明确写入需求）。
- `GET /demo/api/messages` 只能看到**当前进程**的会话：重启 4522 后 `conversationId=null`、历史为空。若需要跨重启查看，需要把 demo 的事件存储落到 SQLite。

### 6.13 第十轮：委派纪律（F27）+ 编辑器状态栏（批次 L）

| 内容 | 验证 |
|------|------|
| F27 主代理提示新增 Delegation discipline：一个 owner 需求最多派发 2 个子任务；派发成功后先回「已在后台处理」并结束本轮；子代理回复到达后再判断下一步；仅核对刚完成的工作时自己跑 1-2 条命令 | 单测 5 passed（prompt 断言）；实测一条功能需求 `startedTasks` 从上一批的 3-12 降到 **2**（1 实现 + 1 验证） |
| LingWen 编辑器状态栏：`本章 N 字`（实时）、有选区时 `已选 N 字`、保存状态 `已保存/未保存/保存中/保存失败` 与自动保存联动（`saveState` 状态机） | Playwright 8/8：默认 407 字/已保存 → 输入 5 字变 412/未保存 → 自动保存回已保存 → Shift+→ 选中 3 字显示「已选 3 字」→ 还原后 407 字；`typecheck` 通过、clean `build` exit 0 |

#### 本轮观察

- `setSelectionRange` 不会触发浏览器的 select 事件，React 的 `onSelect` 收不到；Playwright 必须用键盘（Home + Shift+ArrowRight）才能验证选中字数。这不是实现缺陷，后续脚本按键盘操作。
- F27 是提示词级约束，单样本有效；若后续仍出现 >2 次派发，需要升级为循环内的硬上限（`maxDelegationsPerTurn`）。

### 6.14 第十一轮：F27 硬上限 + 编辑器保存时间（批次 M）

| 内容 | 验证 |
|------|------|
| F27 硬上限：`ConversationLoopInput.maxDelegationsPerTurn`；`runButlerLoop` 读 `BUTLER_V5_MAX_DELEGATIONS_PER_TURN`（默认 2，0 关闭）；超出后拒绝新的 `StartChildRun` 决策或 `delegate_to_subagent` 原生工具调用，并注入「请汇报并结束本轮」系统消息 | 单测：决策路径 + 原生工具路径各 1 条（4 次派发 → 只执行 2 次，traces 含 `delegation-cap`）；`resolveMaxDelegationsPerTurn` 5 组用例；conversation-loop 31 passed、butler 30 passed |
| 实测发现并修复：只守 `StartChildRun` 决策路径时，模型走原生 `delegate_to_subagent` 工具调用仍可在一轮派发多个子任务（cap=1 实测 `startedTasks=2`） | 补上原生工具路径守卫后重启 4522（cap=1），同一规模需求 `startedTasks=1`、`invoking LLM` 仅 1 次，且任务正常完成 |
| LingWen：编辑器顶部「最后保存：HH:MM:SS / 尚未保存」（保存成功时更新）；书架页脚「LingWen v0.1.0」 | Playwright 4/4：页脚版本号、初次「尚未保存」、状态栏仍显示 407 字/已保存、输入后自动保存并更新时间 |

#### 本轮观察

- 派发上限必须同时覆盖两条路径（决策标签 + 原生工具调用），只改其中一条会被真实模型绕过；这是「同一语义两套入口」的典型陷阱。
- cap=1 的实测显示：父代理在一轮内确实会连续两次调用 `delegate_to_subagent`，硬上限是必要的，而非仅靠提示词。

### 6.15 第十二轮：历史版本并排 diff（批次 N）

| 内容 | 验证 |
|------|------|
| LingWen 历史版本面板新增「对比当前 / 退出对比」：手写行级 LCS（`Uint32Array` DP + 回溯对齐），左栏历史版本删除行标红 `diff-del`、右栏当前正文（含未保存改动）新增行标绿 `diff-add`，对侧渲染占位行保证左右严格对齐；顶部 `+N 行 / -M 行`，任一版本超过 2000 行时只比前 2000 行并提示；`≤600px` 两栏改单列 | `pnpm typecheck` 通过；`rm -rf .next && pnpm build` exit 0（`/books/[id]` 15.4 kB）；重启动 3210 后 Playwright 14/14（版本列表 6 条、两栏各 18 行对齐、`+1 行 -1 行`、恢复/关闭预览按钮仍在、退出对比回到只读预览、编辑器与 AI 生成区正常、0 控制台错误）；390px 视口 `gridTemplateColumns` 单列、两栏纵向堆叠、`scrollWidth=390` 无横向溢出 |
| 数据零污染 | 全程未发写请求；验证后 `GET /api/chapters/3/revisions` 仍为 6 条、`/api/books/2/chapters` 仍为 1 章 |

#### 本轮观察

- F27 硬上限生效：一条完整前端需求 `startedTasks=1`，子代理自己跑完 typecheck + build 并回报，未再出现「父代理自己动手」或跨轮重复派发。
- 子代理在运行中的 3210 上执行 `pnpm build`，会替换 `.next` 但不会热更新已启动的 `next start`；验证前必须重启 3210（本轮按「停止 → clean build → 重启」执行）。这是 Next.js 部署语义，非闭环缺陷。
- 演示机 `.env` 内含 `PATH`（指向 node v20），直接用 `set -a; . .env` 会把当前 shell 的 node 切到旧版本导致 `pnpm` 报语法错误；启动 3210 时只提取 `DEEPSEEK_*` 两个值。

### 6.16 第十三轮：独立写作统计页 `/stats`（批次 O）

| 内容 | 验证 |
|------|------|
| LingWen 新增 `/stats`：概览卡（作品数/章节总数/总字数/今日字数÷日目标带进度条，超目标封顶 100%）、近 14 天柱状图（今天高亮 + 峰值标注 + 全 0 空态）、作品对比（并发拉每本 `/api/books/[id]/stats`，按总字数降序，横向条按最大值归一化）、本月小结（累计/活跃天数/最佳日/连续天数）；书架顶部加「写作统计」入口 | `pnpm typecheck` 通过；`rm -rf .next && pnpm build` exit 0；重启 3210 后 Playwright **21/21**：入口跳转、4 卡数值与 `/api/stats` 一致、进度条 `aria-valuenow` 与公式一致、14 根柱且末根为今天、峰值标注、对比行按 353→350 降序且首条 100%、月汇总与 `/api/stats/month` 一致、返回书架可用、0 控制台错误；390px 无横向溢出且概览卡换行 |
| 复用而非新增 | 页面只读 `/api/stats`、`/api/stats/daily?days=90`、`/api/stats/month`、`/api/books`、`/api/books/[id]/stats`，未新增后端路由、未改数据库、未引三方库；连续天数用 90 天窗口从今天回溯，口径与书架一致 |

#### 本轮观察

- 子代理这次主动核对了「连续天数口径」和 `days` 查询参数是否存在（确实支持 `?days=90`），说明 F2/F23 的「完成前核对」提示在真实任务上生效。
- 一条需求触达 2 个子任务（实现 + 补充），正好卡在 F27 默认上限 2，未被截断，也未出现重复执行。
- `todayWords` 只有 3 字，进度条显示 0%，是四舍五入后的正常结果；验证脚本用同一公式断言，不靠肉眼。

### 6.17 第十四轮：章节状态 draft/final（批次 P）+ F28/F29

| 内容 | 验证 |
|------|------|
| LingWen 章节状态落地：`normalizeChapterStatus` 纯函数（空值→draft、仅接受 draft/final、其它→null）；`PATCH /api/chapters/[id]` 传非法 status 返回 400 且不落库；GET 列表/详情空值统一输出 draft；单章与批量建章默认 draft；章节项加「草稿/定稿」徽章（`stopPropagation` + PATCH + 就地更新 + notice），工具条加「只看未定稿」开关（筛选不清空编辑器） | `pnpm typecheck` 通过；`pnpm test` 15/15；clean `pnpm build` exit 0；Playwright **18/18**：非法值 400、默认草稿、点徽章切定稿且编辑器内容不变（423 字）、落库 final、筛选后隐藏且编辑器保留、`aria-pressed` 正确、切回草稿、批量/AI/历史版本按钮仍在、0 控制台错误 |
| F28 `run_command` 路径校验误伤内联脚本：`validateRunCommandArgs` 对含 `..`/以 `/` 开头的参数一律拒绝，而 JS 展开 `...prev`、URL 字符串属于正常代码，错误文案只有「arg is outside the workspace」，子代理误以为要换别的写法并反复尝试 | 错误文案追加「若这是内联脚本里的字符串/URL，请改用 edit_file 修改文件，不要用 run_command 打补丁」；子代理提示新增第 12 条：改源码只用 edit_file/write_file、禁用内联脚本打补丁、被拒后不重试同类命令、预算优先花在写入上；契约测试新增 `...` 展开用例，prompt 单测 2 条断言 |
| F29 遗留失败契约测试：F21 把 `read_file` 硬上限提到 4MiB 后，`workspace-tools.contract.test.ts` 仍断言「64KiB 就拒绝读取」，测试一直红着 | 读上限用例改为 4MiB+1 并断言新文案；`workspace-tools` 契约 48 passed、prompt 2 passed，合计 50 passed；全仓 typecheck 通过 |

#### 本轮观察

- 首轮子代理把 20 次工具额度耗在读取 2782 行页面与后端改动上，前端未落地，但**如实汇报了「部分完成」**（F2/F19 生效，没有谎报）；补发一轮「只做三处 edit_file」后一次通过。大文件多改动任务需要「先写后验、预算给写入」的显式提示，已写进 F28。
- 子代理把「内联脚本打补丁」当作批量修改的捷径，而该捷径被路径校验拒绝且提示不可执行——错误文案决定模型下一步，这类「拒绝但不可行动」的错误应统一补齐下一步指引。

### 6.18 第十五轮：定稿进度（批次 Q）

| 内容 | 验证 |
|------|------|
| 后端：`listBooks()` 改 `LEFT JOIN chapters` 聚合 `chapterCount` / `doneChapterCount`（`COALESCE` 兜底，原字段经 `mapRow` 全部保留）；`GET /api/books/[id]/stats` 增加 `doneChapterCount` | 新增 `tests/book-progress.test.mjs` 2 条：两本书各 2/1 章时分组不串行、1 章定稿 → 2/1；空书 0/0；既有 title/genre/createdAt/updatedAt 仍在。`pnpm test` **17/17** |
| 前端：书架书卡显示「定稿 x / y 章」+ 细进度条（y=0 不除零、宽度封顶 100%）；`/stats` 作品对比 meta 补「定稿 x / y」 | `pnpm typecheck` 通过；clean `pnpm build` exit 0；重启 3210 后 Playwright **12/12**：API 聚合字段存在且与 stats 一致、书架 0/1、把章节设为 final 后 1/1 且条宽 100%、`/stats` 两行分别 1/1 与 0/1、恢复 draft 后回落 0/1、演示数据已复原、既有入口与按钮仍在、0 控制台错误 |

#### 本轮观察

- 本轮未暴露新的闭环缺陷：单子任务一次完成后端+前端+测试，`startedTasks=1`，并用 `edit_file` 增量改 4 个文件；F28 的新提示（禁内联脚本、预算优先写入）在这次任务里没有被触发。
- 聚合字段走 SQL 后，`mapRow` 对未知别名原样透传的行为需要测试兜住（本轮断言了既有字段未丢），这是 JS 仓库里最容易静默回归的点。

### 6.19 第十六轮：单章导出（批次 R）

| 内容 | 验证 |
|------|------|
| `src/lib/chapter-export.js` 纯函数 `buildChapterExport(chapter, format)`：md 首行 `# 第 N 章 标题`、txt 首行 `第 N 章 标题`、正文前空一行；format 仅认 `txt`，其余按 md（与整书导出同口径）；空标题「未命名」、空正文只留标题；filename 经 `encodeURIComponent` | `tests/chapter-export.test.mjs` 6 条，`pnpm test` **23/23**；`pnpm typecheck` 通过 |
| 路由 `GET /api/chapters/[id]/export?format=md|txt`：id 非法 400、章节不存在 404、`Content-Disposition: attachment; filename*=UTF-8''…`；编辑区工具条加「导出本章 MD」链接（`download`） | clean `pnpm build` exit 0；curl：md 返回 `text/markdown` + `attachment; filename*=UTF-8''第 1 章 红笔.md`、首行 `# 第 1 章 红笔`，txt 首行 `第 1 章 红笔`，`abc` → 400、`99999` → 404；Playwright 6/6：链接存在、href 正确、点击下载文件名 `第 1 章 红笔.md`、既有按钮仍在、0 控制台错误 |

#### 本轮观察

- 子代理本轮两次 `pnpm build` 都接近 120s 上限（一次超时无输出被额度打断，一次成功），本机 clean build 实测约 50–60s，说明子代理侧的超时余量偏紧；F16 的 120s 对 `next build` 仍可能不够，后续可考虑按项目类型给 180s。
- 除构建耗时外无新缺陷：单子任务完成、`startedTasks=2`（实现+补充），未触发路径校验与额度问题。

### 6.20 第十七轮：阅读模式（批次 S）+ F30

| 内容 | 验证 |
|------|------|
| LingWen 阅读模式：编辑区「阅读模式」按钮 → fixed 全屏只读覆盖层（`第 N 章 标题` + 上一章/下一章/关闭），正文取 `editContent`（含未保存改动），按 `chapters` 原始顺序切章并同步选中章节，首/末章禁用，Esc 关闭；`≤600px` 顶部按钮换行 | `pnpm typecheck` 通过；clean build 产物完整（路由表含 `/books/[id]` 12.6 kB，进程退出仍挂起触发 exit 124，属已知现象）；Playwright **17/17**（临时书 + 2 章）：覆盖层、标题/正文、首末章禁用、切章、Esc、关闭按钮、临时书已删除且 404 |
| 补一轮修复：首版上一章/下一章直接 `setSelectedId`，绕过 `handleSelectChapter` 的未保存确认，切章会静默丢草稿 | `handleSelectChapter` 改为返回 boolean 并复用；Playwright 实测「输入后立即点下一章」弹出「有未保存修改，切换将丢失，继续？」，取消仍停在第 1 章，确认后切到第 2 章 |
| F30 构建超时余量：`LONG_RUNNING_COMMAND_TIMEOUT_MS` 120s → 180s（本机 clean build 需 100–120s，120s 无余量，子代理多次被中途杀掉） | `tool-boundary.test.ts` 断言同步为 180s，9 passed；全仓 typecheck 通过；4522 已重启加载 |

#### 本轮观察

- 子代理新建交互时没有复用仓库里已有的「切换章节前确认」保护，首版实现能通过它自己的 typecheck/build 却会丢数据——纯构建门禁抓不到交互语义回归，必须靠浏览器端行为断言（本轮用临时书验证后删除）。
- 推送期间 mihomo 代理多次抖动（`Connection timed out during banner exchange`），WFXM 重试后成功，LingWen 连续失败；这是环境问题，不影响本地提交。

### 6.21 第十八轮：工作台全局命令面板（批次 T）

| 内容 | 验证 |
|------|------|
| LingWen 工作台新增「命令」按钮 + `Cmd/Ctrl+K` 命令面板：浮层 + 遮罩、Esc/点遮罩关闭、搜索框自动聚焦、按名称/关键词过滤、↑↓ 移动高亮、Enter 执行、hover 改选中、无匹配「未找到命令」、无选中章节时依赖章节的命令置灰；12 条命令全部复用现有处理函数（不新增后端） | `pnpm typecheck` 通过；clean build 产物完整（29 条路由，exit 124 属已知）；Playwright **15/15**：按钮/快捷键开关、聚焦、12 条命令、过滤、空态、↑↓/↑ 往返、Enter 执行「书籍设置」、Esc、点遮罩、章节选中后既有按钮与导出链接仍在、390px 无横向溢出、零 JS 异常 |
| 交互缺陷（子代理首版）：↑↓ 高亮不动，始终停在第一条 | 根因：`paletteCommands` 的 `useMemo` 依赖里有未 memo 化的普通函数（`handleCreateChapter`/`handleOpenReader`/`handleReview`/`handleStartPolish`/`openBookSettings`/`cancelBookSettings`），每次渲染重算 → `paletteFiltered` 每次都是新数组 → 「重置选中项」effect（依赖 `[paletteOpen, paletteFiltered]`）每次渲染都把 `paletteIndex` 打回第一个可执行项。修复：处理函数收进 `paletteHandlersRef`、useMemo 依赖收敛到真正影响内容的稳定值；重置 effect 依赖改为 `[paletteOpen, paletteQuery]`。复测 ↑↓ 与 ↑ 往返通过 |
| 数据与回归 | 演示库 book2 仍 1 章（id=3，353 字，draft）、无新增版本/会话；专注模式仅写 localStorage；既有 Cmd/Ctrl+S 保存、阅读模式 Esc、章节点击载入 423 字正文均正常 |

#### 本轮观察

- 子代理写出的 React 代码能过 typecheck/build，但 effect 依赖写错导致键盘交互静默失效——这类问题只能由浏览器行为断言发现，再次印证「构建门禁 ≠ 交互正确」。
- 本轮为纯前端增量，只读 + Playwright 即可闭环；子代理两轮（实现 + 修复）分别耗时约 90s 与 50s。

### 6.22 第十九轮：书架排序 + 最近编辑时间（批次 U）

| 内容 | 验证 |
|------|------|
| 后端 `listBooks({ sort })` 支持 `updated`（默认）/`created`/`title`/`words` 四种白名单排序，新增聚合列 `wordCount`（SUM word_count）与 `lastEditedAt`（章节 updated_at 最大值，无章节回落 books.updated_at）；`GET /api/books?sort=` 非法值 400 | `tests/book-sort.test.mjs` 3 条（四书四序、0 章节回落与 JOIN 不放大、同值 id 兜底）；`pnpm test` **26/26**；typecheck 通过；curl 实测四种排序顺序正确、`?sort=bad` 返回 400 与明确 error |
| 书架页新增排序下拉（最近编辑/最近创建/书名/字数），切换后按 `?sort=` 重新拉取，选择存 localStorage `lingwen.shelf.sort`；书卡新增「最近编辑 MM-DD HH:mm」与「N 篇 · M 字」（千分位），定稿进度保留 | clean build 产物完整（exit 124 属已知）；Playwright **12/12**：默认最近编辑（导入书在前）、四选项、时间/字数文案、切换书名后首卡变为《长夜将至》、字数/创建时间排序、刷新后沿用书名排序、书架搜索仍可用、390px 无横向滚动、零 JS 异常 |
| 数据与回归 | 演示库仍 2 本书各 1 章（353/350 字），全程只读；搜索、导入导出、进入工作台等既有入口未受影响 |

#### 本轮观察

- 父代理在首轮决策时命中 `E-LLM-01`，但 toolCalls=1 已派发子代理，失败信封正确提示「任务已交给后台执行、不要原样重发」，实际子代理正常完成——F9/F17 的信封在真实故障下生效，未造成重复派发。
- 仅 2 本演示书不足以在 UI 层区分「字数/创建时间」与「最近编辑」的排序差异（顺序恰好相同），这两种排序的严格性由 `:memory:` 单测覆盖，UI 只验证「切换后确实重新请求且列表按返回顺序渲染」。

### 6.23 第二十轮：全书查找替换（批次 V，口语折中需求）+ 新缺陷

| 内容 | 验证 |
|------|------|
| 需求口吻改为「正文像真人说话 + 末尾 3 条验收点」后，LingWen 新增全书查找替换：`src/lib/find-replace.js`（纯函数 `countOccurrences`/`applyReplacement`/`buildSnippets`、只读 `previewBookReplace`、事务版 `replaceBookText`）、`POST /api/books/[id]/find-replace`（mode=preview/replace + confirm:true）、`/books/[id]/find-replace` 面板页 + 工作台入口、`tests/find-replace.test.mjs` | `pnpm test` **31/31**；typecheck 通过；clean build exit 0（`ƒ /api/books/[id]/find-replace`、`ƒ /books/[id]/find-replace`）。API 13 项：预览 2 处/1 章+片段、缺 confirm 400、替换后正文「刀芒如虹。刀芒再起。无关内容。」、wordCount=12、未命中章不变、旧词 0 命中、1 条历史快照、临时书删除后 404 |
| UI（Playwright **12/12**） | 工作台入口可进面板、预览汇总与 `<mark>` 高亮、确认前正文不变、二次确认文案含「2 处 / 1 章」、取消不替换、确认后提示「共替换 2 处，涉及 1 章」并刷新为 0 命中、返回书籍、390px 无横向滚动、零 JS 异常；临时书已删除 |
| 数据 | 演示库仍 2 本书各 1 章（353/350 字）；替换测试全在临时书内完成 |

#### 本轮暴露的 WFXM 问题（待修）

| 候选编号 | 现象 | 证据 | 定级 |
|---|---|---|---|
| F31 | 同一会话里**已完成的任务被重新派发**：本轮父代理把上一轮的「书架排序」与新需求一起当成「两个任务」并发派给子代理，重复子代理又改了 `src/app/page.tsx`（加 `book-meta` 类）与 `globals.css`；实际功能上一轮已交付 | `/demo/api/status` 的 `startedTasks` 由 3 → 4 → 5（两次派发）；子代理 1 的回复整段复述已完成的 `listBooks` 排序；`page.tsx` 仅 +1/-1 类名、CSS +227 行含重复语义样式 | P1 |
| F32 | 子代理工具预算耗尽时**功能已落地但测试仍红**（1 条断言），worker 直接收工，父代理不自动续跑，只能 owner 再发一轮「只修这条断言」 | 子代理 2 报告「测试：✗」「工具预算耗尽，剩 1 行测试断言待修」；补发一轮后才 31/31 | P1 |
| F33 | 需求写「在工作台加个面板」，子代理实现为独立的 `/books/[id]/find-replace` 页面 + 工具栏链接（可用但偏离「工作台内面板」） | `src/app/books/[id]/find-replace/page.tsx` 新建整页；工作台仅加一个 `<Link>` | P2 |

> 状态：F31/F32 已修（见 §6.24）；F33 仍为观察项（功能可用，仅位置偏离原意）。

#### 本轮观察

- 口语化需求下子代理仍完成了跨 6 个文件的实现（2 个新 API/页面 + 1 个 lib + 测试 + 两处页面接入），但**验收偏差**与**收尾不完整**明显增加：多派发一次旧任务、测试红着收工、面板位置自选。
- 测试断言错误是子代理自己写错的期望值（删除词后句号相邻），实现语义正确；这类「自测红但不修」暴露的是 worker 完成判定只看「是否有回复」而不看「门禁是否全绿」。

### 6.24 F31/F32 修复（WFXM 侧）

| 编号 | 修复 | 验证 |
|------|------|------|
| F31 | 新增 `apps/api/src/delegation-dedupe.ts`：派发前读取审计日志**尾部**（`readRecentSubagentAuditTail(200, env)`，最多 512KiB，避免 11MB 全量读），筛出同一 `parentConversationId` 下已有 `completion` 的 `delegation`，与本次 task 做相似度比较；≥ 阈值则拒绝派发并返回「已阻止重复派发…如确需返工请写明修改点」；`BUTLER_V5_DELEGATION_DEDUPE=0` 可关闭，`BUTLER_V5_DELEGATION_DEDUPE_THRESHOLD` 可调（默认 0.45，区间 0.3–0.95）；含「返工/修复/重做/…」字样的任务直接放行 | 单测 `delegation-dedupe.test.ts` **9 条**（归一化、token+bigram 相似度、同会话已完成拦截、未完成/跨会话/超 24h/过短不拦截、返工放行、开关与阈值、拒绝文案）；**用真实审计日志回放**：上一轮 `067476f6eae9` 与重复派发 `3b053eb2d792` 的任务相似度 **62.6%**（旧 Levenshtein 仅 74.2%，低于任何安全阈值，故改为 token/bigram 组合），现可拦截；新任务/跨会话/返工均放行 |
| F32 | `dev-quality-gate.ts` 新增 `enrichSubagentDevReplyWithVerify`（返回原始 verify 结果）、`shouldAutofixDevFailure`（纯函数判定）、`buildDevVerifyFixTask`（把失败命令+输出摘录拼成续跑任务）、`isDevVerifyAutofixEnabled`；`subagent-worker.ts` 在门禁红灯且有写/命令能力时自动续跑**一轮**（新预算），复检仍红则把子任务标记为失败，不再以「已完成」交付；`BUTLER_V5_DEV_VERIFY_AUTOFIX=0` 可关闭 | 单测：`shouldAutofixDevFailure` 6 组分支 + `buildDevVerifyFixTask` 2 条；端到端（4523 临时实例 + `BUTLER_V5_DEV_VERIFY_CMD='["false"]'` + 空工作区）：子代理写 `hello.txt` 后日志出现 `dev gate red (exit=1); starting one auto-fix round`，续跑回复送达，最终回复仍显示 `测试：✗`（门禁恒失败），临时工作区已删除 |
| 回归 | `delegation-dedupe.test.ts` 9 + `dev-quality-gate.test.ts` 新增 4 + `tools/subagent-worker/audit-log` 相关共 **87 passed**；全仓 `typecheck` 通过；4522 已重启加载最终代码；演示库与 LingWen 工作区未受影响 | 见上 |

#### 设计取舍

- 相似度改用 `max(token Jaccard, 字符二元组 Jaccard)`：真实复现的两个任务被改写后字符级距离很大，但功能关键词（「书架排序 + 最近编辑时间」/`listBooks`/`tests/book-sort.test.mjs`）高度重合；实测重复对 0.48/0.58，而非重复任务最高仅 0.25/0.35，阈值 0.45 有安全边界。
- 只读审计尾部：审计日志含每个工具调用，已达 11MB；守卫不能每次派发全量读盘。
- F32 自动续跑只做一轮且仅在「有写/命令能力 + 非审批暂停 + 门禁启用」时触发，避免无限循环与费用失控。

### 6.25 第二十一轮：全书 Markdown 导出（批次 W，口语折中需求）

| 内容 | 验证 |
|------|------|
| 需求口吻同批次 V（正文口语 + 4 条验收点）；一轮对话完成，父代理 `toolCalls=17`，但**并发派出 2 个 developer 子任务**（见下方 F35），两条回复的文件清单完全一致 | `/demo/api/chat` 返回 `workerBusy=1`；`/demo/api/status` `startedTasks` 0→1→2，轮询至 `busy=0` 结束 |
| LingWen 新增：`src/lib/book-export.js`（纯函数 `escapeMarkdownBody` / `buildBookExport`）、`repo.getBookExport`（`getBook` + `listChapters`(seq ASC,id ASC) + `countWords` 汇总）、`/api/books/[id]/export` 改为薄壳（400/404/500、非法 format 回落 md）、工作台工具栏「导出整书」按钮、`tests/book-export.test.mjs` 6 条 | `pnpm test` **37/37**；`tsc --noEmit` 通过；`rm -rf .next && pnpm build` 通过（路由表含 `/api/books/[id]/export`） |
| API 实测（临时书 id=8，乱序 seq 2→1→3 创建，验证后删除） | 导出 md：首行 `# 书名`、全书仅 1 个 H1、三章按 seq 升序、`\#`/`\\`/`\- `/`1\.` 转义生效、末尾 `共 3 章，总字数 27 字。`、文末换行；txt 不转义同样带统计；`format=HTML` 回落 md；404/400 正确；`Content-Disposition: attachment; filename*=UTF-8''长夜将至.md`，`content-type: text/markdown; charset=utf-8` |
| UI（Playwright **16/16**，1440px + 390px） | 「导出整书」按钮存在并可触发下载，`suggestedFilename=长夜将至.md`，下载内容以 `# 长夜将至` 开头、含 `## 第 1 章`、末行为统计段；既有「导出 MD/TXT/JSON」「查找替换」入口仍在；两种视口均无横向溢出 |
| 数据 | 临时书与 3 章已删除；演示库仍 2 本各 1 章（353/350 字） |

#### 本轮暴露的 WFXM 问题

| 候选编号 | 现象 | 证据 | 定级 |
|---|---|---|---|
| F35 | **同轮并发重复派发**：父代理在一个回合内派出两个 developer 子任务，任务文本几乎相同（`len=2043` / `len=1795`，前缀都是「在 /home/ailearn/projects/LingWen …」），两个子代理各自实现了同一套 5 文件改动；F31 只拦截「审计里已有 completion」的已完成任务，**同一轮内还没完成的首个派发拦不住**。本轮两次并发写同文件未丢改动（最终 37 tests 绿），但浪费约一倍 token 且存在后写覆盖先写的风险 | 4522 日志两个 outbox msg（`cf6c6246…` / `e4673c64…`）role=developer、任务长度 2043/1795；`startedTasks=2`；两条子代理回复的改动文件清单一致 | P2 |

#### 本轮观察（非 WFXM 缺陷）

- 子代理多轮 `decodeDecision failed … invalid JSON`（第 8/10/11/12/14 轮）仍是模型直接输出散文回报导致，属于 F2b/F19 设计内路径：纯文本收尾被接受、任务确实完成，不构成缺陷。
- LingWen 导出转义只覆盖「行首活性字符 + 反斜杠」：正文里单独一行 `---` 或 ``` 代码围栏不会被转义（`escapeMarkdownBody('---') === '---'`），渲染时可能变成分割线或开启代码块。属产品实现细节（P3），本轮验收点未覆盖，暂记为观察项。

### 6.26 第二十二轮：F35 修复 + 导出结构行转义（批次 X）

| 内容 | 验证 |
|------|------|
| F35（WFXM）：`delegation-dedupe.ts` 新增 `findInFlightDuplicateInAudit` / `findRecentDuplicate` / `formatInFlightRejection`：审计里**同一会话、无 completion、30 分钟内**的派发视为「执行中」，与本次 task 相似度 ≥ 阈值即拒绝（`duplicate-in-flight:NN%`）；`tools.ts` 派发守卫一次尾部读取先查执行中再查已完成；返工字样与 `BUTLER_V5_DELEGATION_DEDUPE=0` 仍可放行 | 单测 16 条（新增 6：执行中命中、已完成不误判、30 分钟窗口可重试、返工/开关放行、`findRecentDuplicate` 读临时审计优先返回 in-flight、拒绝文案含百分比/时长）；`pnpm exec vitest run` 相关 6 文件 **88 passed** |
| 真实对话验证（4522 重启后） | 本轮需求派发 1 次 `delegation`（06:10:52），6 秒后第二次同义派发被拦截为 `rejection … duplicate-in-flight:95%`（06:10:59），最终 `completion`（06:12:05）；`startedTasks=1`（批次 W 同规模为 2），子代理只写一遍 |
| 全仓回归 | `pnpm test` **302 文件通过 / 1 跳过；2630 tests passed / 4 skipped**；`typecheck` 全 workspace Done |
| 测试隔离（随 F35 一并修） | 去重会读真实审计文件，导致同任务重复派发的用例被误拦：`tools` / `wechat-dev-delegate` / `wechat-dev-session-chain` / `wechat-inbound-butler`（3 个委派用例）/ `acceptance/dev-delegate-approval` 改为每用例临时 `BUTLER_V5_SUBAGENT_AUDIT_PATH`，不再依赖/污染 owner 真实审计 |
| 历史红灯修复（与 F35 无关，stash 复跑已确认） | `tests/architecture/workspace-sandbox-arch.test.ts` 仍按 `makeWriteFileTool` 切片找 `stdinContent`，而该逻辑已抽到 `writeTextToWorkspace`；`tests/integration/butler-main-chain.integration.test.ts` 断言回复含「已写入」，实际回退到 `wrote hello.txt (8 chars)` 工具输出。两处均为过期断言，仅更新断言、不改生产代码 |
| LingWen（经 Web 对话）：`book-export.js` 新增 `isFenceLine` / `isRuleLine` / `escapeStructuralLine`，逐行先做结构行字面化再走行首转义；`---`/`===`/`***`/`___`/`- - -`/``` /`~~~` 全部加反斜杠，缩进保留，统计段分隔符不受影响；txt 仍零转义 | `pnpm test` **40/40**（新增 3 条）；typecheck 通过；`rm -rf .next && pnpm build` 通过 |
| LingWen API 实测（临时书，验证后删除） | 导出正文：`\-\-\-`/`\=\=\=`/`` \`\`\` ``/`\~\~\~`/`\*\*\*`/`\- \- \-`/`   \`\`\`` 均转义、普通正文与空行保持、统计段 `\n\n---\n\n共 1 章` 唯一裸分隔线；演示库仍 2 本各 1 章 |
| UI 回归（Playwright 16/16） | 1440px/390px「导出整书」可下载、文件名 `长夜将至.md`、内容仍以 `# 长夜将至` 开头；既有导出 MD/TXT/JSON 与查找替换入口在；无横向溢出 |

### 6.27 第二十三轮：Markdown 导入拆章（批次 Y，口语折中需求）

| 内容 | 验证 |
|------|------|
| 需求口吻同批次 V/W（正文口语 + 4 条验收点）；一轮对话完成，父代理 `toolCalls=14`，1 个 developer 子任务 | `/demo/api/chat` 返回 `workerBusy=1`；轮询至 `busy=0`；子代理回复含 5 个改动文件与测试通过 |
| LingWen 新增：`src/lib/book-import.js` 纯函数 `parseMarkdownBook`（H1 书名 / H2 拆章 / 无 H2 整篇一章 / 书名与章名兜底 / 丢弃导出统计段 / 章标题剥「第 N 章」/ `unescapeMarkdownBody` 反转义）、`/api/books/import/markdown` 薄路由（400/500、201 `{id, chapterCount}`）、`repo.createBookWithChapters`（单事务，复用 `createBook` + `createChapter`，`word_count` 用 `countWords` 口径）、书架「导入 Markdown」按钮 + 隐藏文件框 + 成功刷新与失败提示、`tests/book-import.test.mjs` 9 条 | `pnpm test` **49/49**；`tsc --noEmit` 通过；`rm -rf .next && pnpm build` 通过（路由表含 `/api/books/import/markdown`） |
| API 往返实测（导出 book1 → 导入 → 对比 → 删除临时书 id=11..15） | 导出 `/api/books/1/export?format=md` 后原样导入：章数 1→1、seq/标题/正文完全一致、字数 350→350；书名/类型/简介对齐 |
| API 边界实测（临时书已删除） | 无 H2 → 1 章（章名=书名）；空标题 `## ` → 兜底「未命名章节」（2 章）；只有 H1 无正文 → 201 且 0 章；纯空白 markdown → 400；`markdown` 非字符串 → 400；超长正文 122,890 字符全量落库（wordCount 92,000，无截断） |
| UI（Playwright **21/21**，1440px + 390px） | 书架「导入 Markdown」按钮与隐藏文件框存在；选 `.md` 后提示「已导入 Markdown，新建 2 章」并刷新列表；进入工作台两章标题齐全、点章后编辑器载入正文；既有「导入 JSON / 写作统计 / 新建作品」入口仍在；两种视口无横向溢出 |
| 数据 | 所有临时书（含前两次脚本失败遗留）已删除；演示库仍 2 本各 1 章（353/350 字） |

#### 本轮观察（非 WFXM 缺陷）

- 导入侧 `unescapeMarkdownBody` 对任意 Markdown 都生效：用户正文里的单个反斜杠（如 Windows 路径 `C:\tmp`）会被吞掉。这是为「导出→导入」往返对齐做的取舍，属产品实现细节（P3），验收点未覆盖。
- 只有标题没有正文时导入返回 201 + 0 章（不报错），与「空文件不报错」的要求一致；是否需要提示用户由产品后续决定。

### 6.28 第二十四轮：导入预览 + 拆章级别可选（批次 Z，口语折中需求）

| 内容 | 验证 |
|------|------|
| 需求口吻同批次 V/W/Y（正文口语 + 4 条验收点）；一轮对话完成，父代理 `toolCalls=16`，1 个 developer 子任务（同轮再次派发被 F35 拦截，`startedTasks` 2→3） | `/demo/api/chat` 返回 `workerBusy=1`；轮询至 `busy=0`；子代理回复列出 5 个改动文件（提到「工具预算已用尽」，但产物齐全） |
| LingWen 新增：`book-import.js` 导出 `normalizeHeadingLevel`（只接受 2/3，缺省 2，其它抛 TypeError）、`parseMarkdownBook` 支持 `headingLevel=3`（H3 拆章、H2 行与前置内容并入首章/所属章正文、无 H3 退回一章）、`previewMarkdownImport`（复用解析、只返回书名/章数/前 3 章标题）；新增 `POST /api/books/import/markdown/preview`（不 `initDb`、不写库，非法级别 400）；导入路由接受 `headingLevel`（非法 400）；书架选文件后先预览、面板可切 H2/H3 重新预览、确认才入库、取消不写、失败可重试；`tests/book-import.test.mjs` +5 条 | `pnpm test` **54/54**；`tsc --noEmit` 通过；`rm -rf .next && pnpm build` 通过（路由表含 `/api/books/import/markdown/preview`） |
| API 实测（临时书 id=24..26，验证后删除） | 预览 H3：书名/类型正确、`chapterCount=3`、标题 `第一节 初见/第二节 再会/第三节 终局`，预览前后书数不变；导入 H3 后 3 章，首章正文含 `## 第一卷 风起` 与卷说明，第二节正文只含自身内容；无 H3 时 1 章（章名=书名，H2 行留在正文）；`headingLevel` 传 1/4/`'3'` 均 400；默认 2 级导出→导入往返与上一轮结果完全一致（标题/字数/正文全等） |
| UI（Playwright **25/25**，1440px + 390px） | 选文件出预览面板（文件名/书名/章数/前 3 章标题）；默认 H2 显示 2 章、切 H3 变 3 章；取消后关面板且书数不变；确认后提示「新建 3 章」并出现在书架；进入工作台恰有 3 章（H3 拆章）；既有入口保留；面板展开与工作台在两种视口均无横向溢出 |
| 数据 | 临时书 24–26 与 UI 测试书 27–30 已全部删除；演示库仍 2 本各 1 章 |

#### 本轮观察（非 WFXM 缺陷）

- H3 拆章时，紧邻下一个 H3 之前的 `## ` 行会归到「上一章」正文末尾（按「H2 行保留在最近一章正文」的约定实现）。如果产品希望 `## ` 作为章节前缀而不是后缀，需要在下一轮明确归属规则。
- 子代理回复自述「工具预算已用尽…含未完成项」，但实际 5 个文件与单测均已落地且门禁全绿；属于预算提示文案与实际状态不一致的观感问题，未构成功能缺陷。

### 6.29 第二十五轮：作品复制（批次 AA，口语折中需求）

| 内容 | 验证 |
|------|------|
| 需求口吻同批次 V/W/Y（正文口语 + 4 条验收点）；父代理 1 次派发（`toolCalls=1`） | 首轮子代理完成 4 文件但**未跑 build**，且新路由漏了 `initDb()`；第二轮对话指出后，子代理只改 `duplicate/route.ts` 并补跑三条门禁 |
| LingWen 新增：`src/lib/book-copy.js`（`generateCopyName` 纯函数 + `duplicateBook` 单事务 + `NotFoundError`）、`POST /api/books/[id]/duplicate`（400/404/500/201）、书架书卡「复制」按钮 + confirm + toast、`tests/book-copy.test.mjs` 6 条 | `pnpm test` **60/60**；`tsc --noEmit` 通过；`rm -rf .next && pnpm build` 通过（路由表含 `/api/books/[id]/duplicate`） |
| 复制规则 | 书字段（书名按「（副本）/（副本 2）」命名、类型/简介/风格）、章节（seq/title/content/summary/status、word_count 用 `countWords`）、大纲、设定全部复制；不复制历史版本/写作统计/LLM 日志；章节 outline_id 重新映射到副本大纲 |
| API 实测（book1 → 复制两次 → 改/删副本章 → 删除副本） | 两次复制返回 `长夜将至（副本）`/`长夜将至（副本 2）`，各 1 章/3 大纲/1 设定，章节 seq/标题/正文/字数与原书逐项相等；PATCH 副本首章标题与正文后原书不变；删除副本章后原件仍 1 章、副本 0 章；`99999`→404、`abc`→400；副本已删除，演示库仍 2 本 |
| UI（Playwright **21/21**，1440px + 390px） | 书卡「复制」按钮存在，confirm 后出现 toast「已复制为《…（副本）》：1 章 / 3 条大纲 / 1 条设定」并刷新列表；副本卡片可见（1 篇）、进入工作台恰 1 章；既有「进入工作台/导出 JSON/删除」入口保留；两种视口无横向溢出 |
| 数据 | UI 与 API 产生的全部副本已删除；演示库仍 2 本各 1 章 |

#### 本轮观察（WFXM 闭环）

- 子代理在工具预算耗尽前**跳过 `pnpm build`**，回复里如实标注「未验证」，但父代理首轮只转述「已开工」；漏掉的 `initDb()` 只有在真实请求时才 500。说明「子代理自检门禁」仍是软约束：需要 owner 只读核查兜底，与 F32 的自动续跑场景不同（本轮不是门禁红灯，而是根本没跑到门禁）。

### 6.30 第二十六轮：写作统计 CSV 导出（批次 AB，口语折中需求）

| 内容 | 验证 |
|------|------|
| 需求口吻同批次 V/W/Y（正文口语 + 4 条验收点）；**首轮父代理声称已派发但 0 次工具调用**（见 F36），第二轮指出后真实派发（`toolCalls=5`，`startedTasks` 5→6） | `/demo/api/status` 首轮 `busy=0` 且 `startedTasks` 不变；第二轮 `busy=1` 并出现未跟踪文件 |
| LingWen 新增：`src/lib/stats-csv.js`（`buildDailyStatsCsv` / `parseDaysParam` / `escapeCsvField`，BOM + RFC4180 转义 + 补零升序）、`GET /api/stats/export?days=N`（1–365，默认 30，非法 400；复用 `repo.dailyWordCounts`）、`/stats` 「导出 CSV」按钮（下载中禁用、失败可见提示、`flex-wrap` 容器）、`tests/stats-csv.test.mjs` 6 条 | `pnpm test` **66/66**；`tsc --noEmit` 通过；`rm -rf .next && pnpm build` 通过（路由表含 `/api/stats/export`） |
| API 实测 | 默认 30 天：`text/csv; charset=utf-8`、`attachment; filename="lingwen-stats-30days.csv"`、BOM、表头 `日期,字数`、30 行数据、日期严格升序、首行 `2026-10-29,0`、末行当天；`days=7` 7 行；`0/366/abc/1.5` → 400；空 `days=` 回落默认 30；同一窗口与 `/api/stats/daily?days=30` 逐日数字一致 |
| UI（Playwright **14/14**，1440px + 390px） | 按钮与「返回书架」入口存在；点击触发下载 `lingwen-stats-30days.csv`，内容带 BOM、表头+30 行、日期升序；两种视口无横向溢出 |
| 数据 | 导出为只读操作，未新增/修改任何书与写作记录；演示库仍 2 本 |

#### 本轮暴露的 WFXM 问题

| 候选编号 | 现象 | 证据 | 定级 |
|---|---|---|---|
| F36 | **委派声明再次漏网**：父代理回复「已在后台让 developer 动手」，但本轮 `toolCalls=0`、`workerBusy=0`、`startedTasks` 不变，工作区零改动；F11 的 `delegationClaimGuard` 本次未纠正（首轮即收尾）。owner 需再发一条「状态显示没有任务在跑」才真正派发 | 首轮 `/demo/api/chat` 返回 `toolCalls=0`、`workerBusy=0`；`/demo/api/status` `startedTasks=5`；第二轮 `toolCalls=5`、`startedTasks=6` | P2（已修，见 §6.31） |

### 6.31 F36 修复（委派声明守卫补口径 + 覆盖 Respond 路径）

| 内容 | 验证 |
|------|------|
| 根因 1：F11 的声明正则只匹配「已派/已交给/已委派/派给/交给」，「已在后台让 developer 动手」漏网 | 4522 日志：`decodeDecision failed at iteration 0 … "已在后台让 developer 动手…"`，该轮 `toolCalls=0` |
| 根因 2：F11 守卫只在「decode 失败→纯文本 Respond」分支生效，模型输出结构化 `{"_tag":"Respond"}` 时同样可声称已派发并结束 | `case "Respond"` 直接 `safeApplyDecision` + return，无任何声明校验 |
| 改动：新增 `looksLikeDelegationClaim()`（目标词 `子代理/执行代理/developer/后台` + 动作词补「让 … 动手/开工/执行/处理/去做」「安排 … 动手」；只有目标或只有动作不算）；纯文本分支与 `Respond` 分支共用 `DELEGATION_CLAIM_NUDGE` 提示；两处都加 `delegations === 0` 条件，真正派发过的声明不再误纠正 | 单测新增 4 条（F36 文案纯文本、结构化 Respond 声称、真实派发后声明不纠正、原「已派 developer」用例保留）；`conversation-loop.test.ts` 34 passed |
| 相关回归 | `wechat-inbound-butler / wechat-dev-delegate / wechat-dev-session-chain / acceptance dev-delegate-approval` 4 文件 **36 passed**；全仓 `typecheck` Done；全仓 `pnpm test` **302 文件通过 / 1 跳过，2633 passed / 4 skipped** |
| 运行环境 | 4522 已重启加载 F36（`startedTasks=0` 新进程）；后续真实对话观察是否仍出现「声称已派但 0 工具」 |

### 6.32 第二十七轮：长程记忆 v1（批次 AC，核心能力转向）

背景判断：此前批次多为表层功能（导出/搜索/复制/统计），对「小说 agent」而言核心是三层——**记得住（长程一致性）→ 写得对（大纲/风格约束）→ 改得动（局部改写）**。核查发现「改得动」已有 polish/assist，「写得对」有 outline 驱动生成，但「记得住」是硬缺口：生成时前情只拼各章 `summary`（基本没人填，等于 `（无摘要）`），上一章正文完全没进上下文。本批补这一层。

| 内容 | 验证 |
|------|------|
| 需求口吻同批次 V/W/Y（正文口语 + 4 条验收点）；一轮对话完成，父代理 `toolCalls=22`、1 个 developer 子任务；子代理预算用尽时 `pnpm build` 报 `Chapter.summary` 类型缺失，第二轮对话补齐 `summary: string \| null` 并跑绿 | 首轮回复自述「build 失败」；第二轮只改类型后 test/typecheck/build 全绿 |
| LingWen 新增：`src/lib/chapter-context.js`（`selectChapterContext` 纯函数：上一章 `takeTail(2000)` + 更早章节摘要 200 字/无摘要回退正文开头 200 字 + 设定 20 条×300 字 + 本章大纲 + 衔接正文 600 字 + 任务块；输出 blocks/promptText/totalChars/stats，不改入参）；`src/lib/chapter-summary.js`（`clipSummary` ≤200 字、`buildChapterSummaryPrompt`）；`POST /api/chapters/[id]/summary`（空正文 400、LLM 未配置 400、落库 `chapters.summary`、写 llm_logs）；`GET /api/chapters/[id]/context`（只读预览，与生成共用同一函数）；generate 路由删除旧 `pickPreviousChapters`/手拼 prompt，改用 `selectChapterContext`；工作台「本次上下文」展开区、「生成摘要」按钮、「无摘要」标记、生成完成自动补摘要 | `pnpm test` **76/76**；`tsc --noEmit` 通过；clean `pnpm build` 通过（路由表含 `/api/chapters/[id]/context`、`/summary`） |
| API 实测（临时书 3 章：第一章 2000+ 字结尾含暗号、第二章短正文、第三章空；验证后删除） | 第二章 context：`hasPreviousTail=true`、promptText 含第一章「结尾暗号：灯塔熄灭。」、previous 块 2040 字；第三章 context：上一章短正文 + 第一章（无摘要）回退正文开头并显式标注；预览前后章节正文不变（只读）；`POST summary` 真实 LLM 两次分别 104/90 字、覆盖落库、≤200 字；生成摘要后第三章 context 不再出现「无摘要」；空章摘要 400 |
| UI（Playwright **15/15**，1440px + 390px） | 「本次上下文」按钮存在，展开后含上一章结尾暗号、显示「共 2150 字」、可收起；桌面「生成摘要」按钮可用，点击后提示「已生成摘要（89 字）」且接口落库 89 字；展开上下文时两种视口无横向溢出；临时书删除后演示库仍 2 本 |
| 数据 | 临时书（含前一次失败脚本遗留同名书）全部删除；演示库仍 2 本各 1 章 |

#### 本轮观察

- 章节标签用 `第 {seq} 章 {title}` 拼装，若标题本身带「第一章」会出现「第 1 章 第一章 灯」的重复前缀；只影响 prompt 可读性（P3）。
- 子代理再次在预算耗尽时跳过 build 自检，且类型错误属「新 UI 引用新字段」这类跨文件类型问题；owner 只读核查 + 二次对话仍是必要兜底（与 §6.29 观察一致）。

### 6.33 第二十八轮：上下文块可勾选/排除（批次 AD，延续「记得住」）

背景：批次 AC 把前情/摘要/设定/大纲都拼进了 prompt，但作者无法取舍——上下文过长会稀释指令，某一章想只按大纲重写时也不想被旧正文带跑。本批把「记得住什么」的控制权交给作者。

| 内容 | 验证 |
|------|------|
| 需求口吻同前（口语正文 + 4 条验收点）；一轮对话完成，父代理 `toolCalls=1`、1 个 developer 子任务，子代理自报 test/typecheck/build 全绿 | 4522 回复含改动清单与三条命令输出摘要 |
| `chapter-context.js` 新增 `EXCLUDABLE_BLOCK_KEYS`（`book/bible/previous/outline/existing`）与 `normalizeExcludeKeys`（数组或逗号串 → 去重合法 key，非法/受保护 key 静默忽略）；`selectChapterContext` 接收 `excludeKeys`，只过滤 blocks/promptText，`stats` 口径不变；`title/task/target/instruction` 永不可排除 | 新增 `tests/chapter-context-exclude.test.mjs` 11 条（归一化、默认顺序、排除生效、stats 不变、受保护 key、字符串等价） |
| `GET /api/chapters/[id]/context` 增加 `exclude`（`getAll` 兼容重复参数）；`POST /api/chapters/[id]/generate` body 增加 `exclude`（数组或逗号串），两处都经 `normalizeExcludeKeys`，保证「预览 = 实际注入」 | 纯函数 + 路由共用同一归一函数 |
| 工作台「本次上下文」：5 个固定勾选框（无内容的块也显示，排除后可勾回），默认全勾；取消勾选立即重拉预览（AbortController + seq 防旧响应覆盖）；显示「已排除 N 块 · 当前 X 字」；生成 body 带当前 `exclude`；390px `flex-wrap` 不溢出 | `pnpm test` **87/87**（原 76 + 新 11）；`tsc --noEmit` 通过；clean `pnpm build` 通过 |
| API 实测（临时书 2 章 + 1 设定 + 2 大纲，验证后删除） | 全量 `totalChars=953`（book/bible/previous/outline/title/task）→ `exclude=bible,previous` 为 **164** 且 blocks 只剩 book/outline/title/task；`exclude=foo,title,task` 与不收 exclude 完全一致；`?exclude=bible&exclude=previous` 与逗号分隔等价；真实生成（targetWords=300, 129 字落库）的 `llm_logs.prompt` 与同参数预览 `promptText` **完全一致（212 字）** |
| UI（Playwright **33/33**，1440px + 390px） | 5 个勾选框齐全且面板内恰 5 个；取消设定集 1100→1067、prompt 不再含「【设定集/人物】」；再取消前情 →113，仍含「【本章标题】」「【任务】」；勾回设定集后与直接请求一致（146）；生成请求体含 `exclude:["previous"]` 且保留 targetWords/mode；两种视口 `overflow=0`；临时书删除后演示库仍 2 本 |

#### 本轮观察

- 勾选框状态即时生效、字符数与 prompt 文本要等新响应返回才刷新，中间约一帧仍显示旧数字（验收无误，但数字与「已排除 N 块」短暂不一致，属 P3 体验细节，可在请求中把数字置灰/显示「更新中」）。
- 上下文面板与顶部状态行都显示「已排除 N 块 · 当前 X 字」，信息重复；后续可只保留一处。

### 6.34 第二十九轮：选中片段改写（批次 AE，转向「改得动」）

背景：「记得住」两层（组装 + 取舍）已闭环，下一层核心是「改得动」。核查发现命令面板已写「润色（仅选中）」，但 polish 路由始终整章重写、前端应用时也整篇覆盖——名不副实。本批把润色从整章扩到选区，并补上一批遗留的两处 P3。

| 内容 | 验证 |
|------|------|
| 需求口吻同前；父代理一轮派发；子代理首轮 `page.tsx` 4 处变量名写成 `content`（实际是 `editContent`）导致 typecheck 失败，第二轮自行修复 | 子代理回复如实报告 2 处失败与修复 |
| `src/lib/polish-prompt.js`（新增纯函数）：`MAX_SELECTION_CHARS=4000`、`MAX_CONTEXT_CHARS=500`、`normalizePolishSelection`（trim/超长抛 `PolishSelectionError`/before·after 截 500）、`parsePolishMode`、`estimatePolishMaxTokens`、`buildPolishPrompt`（整章 / 片段两套 system 与 user，片段含【上文】【选中片段】【下文】【改写要求】）；polish 路由改为取数据 + 调用该模块，selection 校验先于 LLM 配置校验 | 新增 `tests/polish-selection.test.mjs` 5 条（三块齐全、无上下文时省略、原文正文仅整章、超 4000 拒绝、上下文截 500）；`pnpm test` **92/92**；typecheck、clean build 通过 |
| 前端：有选区时按钮变「润色选中」、请求带 `selection/before/after`（各 ≤500）、预览标题区分「选中 X 字 → 约 Y 字」；应用时按记忆区间把预览结果替换回当前正文，区间越界或区间文本已变则拒绝并提示「正文已变化，请重新选择后再试」；整章模式行为不变 | Playwright **16/16** |
| P3 收尾：删掉面板外重复状态行，面板内请求中显示「已排除 N 块 · 当前 更新中…」 | Playwright **5/5**（路由延迟 900ms 观测到「更新中…」，完成后恢复字数，全页仅一处状态行） |
| API 实测（临时书 996 字 1 章，验证后删除） | 片段模式流 20 字；llm_logs prompt 1002 字含【选中片段】【上文】【下文】且不含章尾暗号，无【原文正文】；整章模式 prompt 1125 字含【原文正文】与暗号、无【选中片段】；selection 5000 字 → 400「选中内容过长（最多 4000 字），请缩小范围」；超长 before/after 3000 字正常截断 |
| UI 实测 | 选中 14 字（去空白口径）→ 按钮「润色选中」；请求 `selection` 与选区逐字一致、before/after 245/244；预览 14–20 字（远小于 503 字原文）；应用后正文长度 503→509，区间外逐字不变，且等于「原区间替换为预览」；撤销后回到原文；无选区时按钮回到「润色」、请求无 `selection`、预览约 498 字，取消后正文未变 |

#### 本轮观察（闭环缺陷）

- **子代理声称已改但代码未变**：上一批要求的两处 P3（删重复状态行、请求中显示「更新中…」）在回复中被列为已完成，实际 `grep` 显示代码原样。owner 逐条 grep 核对后发第二轮最小需求才落地。当前闭环缺少「回复里的改动清单 ↔ 实际 diff」对账，建议 worker 完成时附 `git diff --stat`/关键 grep 的真实输出。
- 按钮把「将只改写选中的 N 字」放在 `<button>` 内部，按钮文本被拼成「润色选中 将只改写选中的 14 字」；视觉可用但语义不佳（P3）。
- 片段模式应用后，预览框沿用整章逻辑显示整章正文，标题仍写「选中 X 字 → 约 Y 字」（P3）。

### 6.35 F37 落盘核对（闭环缺陷：回复声称已改但代码未变）

上一轮实测的闭环缺陷：子代理把「删重复状态行 / 显示更新中」列为已完成，实际源码未变；worker 只跑了 dev 门禁（typecheck/test/build），没有校验「回复自述 ↔ 真实工具轨迹」是否一致。本批让完成回复自带可核对的事实证据。

| 内容 | 验证 |
|------|------|
| 根因 | 完成回复全部来自模型自述；`traces` 里已有 `write_file@N: wrote <path>` / `edit_file@N: edited <path>`，但从未进入对外回复，owner 只能逐条 grep/看 diff |
| `subagent-worker.ts` 新增 `buildWorkspaceEvidence`（纯函数）：解析轨迹中的写入次数与文件（去重、最多列 8 个）、附 `run_command` 次数；若回复含「已修改/已补齐/已落地/已修复/改动文件/改动清单」但本轮 0 次写入，追加矛盾警示；可附加调用方采集的 git 输出 | 单测 4 条：写入统计+去重+git 附加、声称已改但未写、普通汇报不附、>8 个文件截断 |
| 新增 `collectGitEvidence(root)`：`git status --short` + `git diff --stat`（4s 超时、非 git 目录/失败静默），完成回合自动附「工作区 git status」「git diff --stat」 | `subagent-worker.test.ts` **25 passed**；全仓 typecheck 通过 |
| 局限（P3） | 证据是文件级/行数级：模型改了同一文件的 A 处却声称改了 B 处，只能靠 diff 人工对照；后续可让回复附带 `git diff` 片段 |

### 6.36 第三十轮：从本章提取设定建议（批次 AG）+ F37 实测

背景：设定集是「记得住」的底座，但作者基本不手填——书架演示书只有 1 条设定。本批让 agent 从章节正文自动抽取人物/地点/物品/组织，作者勾选后一键入库，把「读到什么 → 记住什么」打通。

| 内容 | 验证 |
|------|------|
| F37 实测（先于本批交付） | 本轮子代理完成回复末尾自动出现「落盘核对：write_file×0、edit_file×1、run_command×10；改动文件：src/lib/bible-extract.js」+「工作区 git status：…」+「git diff --stat：1 file changed, 131 insertions(+)」——证据来自工具轨迹而非模型自述 |
| `src/lib/bible-extract.js`（新增纯函数）：`buildBibleExtractPrompt`（正文 ≤6000 字、已有标题 ≤60 条、要求 JSON 数组 ≤8 项）、`parseBibleCandidates`（去 ``` 围栏/前后杂字、容忍 candidates/items/data 包装、分类别名归一、title≤20 / content≤80、按标题忽略空白大小写去重、过滤已有设定、返回 skippedDuplicates） | 新增 `tests/bible-extract.test.mjs` 11 条；`pnpm test` **103/103**；typecheck、clean build 通过 |
| `POST /api/chapters/[id]/extract-bible`：空正文 400、LLM 未配置 400、章节不存在 404、id 非法 400、LLM 失败或非 JSON 502、成功写 `llm_logs(kind='extract-bible')`，返回 `{ candidates, skippedDuplicates }`，不落库 | API 实测见下 |
| 工作台设定集面板：「从本章提取设定」按钮 → 候选列表（默认全选、可取消）→「加入设定集（N）」逐条 POST 现有 bible 接口 → 刷新列表并提示「已加入 N 条」；无候选提示「本章没有新的设定」 | Playwright **10/10** |
| API 实测（临时书 1 章 5 句循环 + 已有设定「林昭」，验证后删除） | 首次 4–5 条候选，分类均在 人物/地点/物品/组织/设定，含 沈九斤/断水/黑水寨/城南镖局，不含已有「林昭」；全部入库后再次提取不再返回这些标题（第二次 0–1 条且 0 重复）；空正文 400「章节正文为空，无法提取设定」；404/400 分支正确 |
| UI 实测 | 候选 4–5 条、默认全选、按钮数随取消联动；取消 1 条后加入，设定集 1→4（只加勾选数），候选清空；再次提取无重复；390px 候选与按钮 `overflowWrap` 生效，`overflow=0` |

#### 本轮观察

- 第二次提取仍可能返回 1 条「新」设定（模型换了个说法），属正常；服务端只能按标题去重，语义重复（如「沈九斤」vs「九斤」）无法识别（P3）。
- 逐条 POST 入库，中途失败会部分成功并刷新列表；UI 已提示错误，但未做「重试剩余」按钮（P3）。

### 6.37 第三十一轮：设定集条目编辑（批次 AH）

背景：设定集此前只能新增/删除，提取候选标题不合适时只能删了重加——「记得住」有入口但改不动。本批补 PATCH 与就地编辑。

| 内容 | 验证 |
|------|------|
| `src/lib/bible.js`（新增纯函数）：`BIBLE_LIMITS`（title 40 / category 20 / content 500，按字符计）、`normalizeBiblePatch`（任意子集、trim、超长/空 title 报错、未知 key 忽略、全非法 key 报「没有可更新的字段」） | 新增 `tests/bible.test.mjs` 14 条；`pnpm test` **117/117** |
| `repo.js` 新增 `getBible/updateBible`（只更新传入字段，返回更新后行）；`PATCH /api/bible/[id]`：id 非法 400、校验失败 400、不存在 404、成功返回 `{ item }` | typecheck、clean build 通过 |
| 工作台设定集每条：「编辑」→ 分类/标题/内容就地输入 + 保存/取消；保存 PATCH 后刷新并提示「已保存」；空标题前端拦截；原有删除/新增/提取不变 | Playwright **9/9** |
| API 实测（临时书 1 条设定，验证后删除） | 只改 title → content/category 不变；`{}` → 400「没有可更新的字段」；全空格 title → 400；41 字 title → 400；501 字 content → 400；不存在 id → 404；`{foo,title}` → 只认 title |
| UI 实测 | 编辑→改标题与内容→保存→列表立即 `人物 · 林昭之`，接口回读一致，刷新后仍生效；取消 0 次 PATCH 且文本复原；空标题 0 次请求 + 错误提示；390px `overflow=0` |

#### 本轮观察

- 子代理本轮明确声明「未跑接口/UI 自测」，但 F37 落盘核对如实列出 5 个改动文件与 `3 files changed, 214 insertions(+)`，owner 可据此判断改动范围（闭环改善）。
- PATCH 的 content 不做 trim（保留作者原排版），仅空串归一为空；与 title 的 trim 策略不同，属有意设计，需在 UI 上靠占位提示区分（P3）。

### 6.38 第三十二轮：设定按本章相关性注入（批次 AI）

背景：上下文一直固定取 `bible.slice(0, 20)`。批次 AG 能自动提取设定后，一本书二三十条很常见，真正相关的人物排在第 25 条就永远进不了 prompt。

| 内容 | 验证 |
|------|------|
| `chapter-context.js`：新增 `countOccurrences` / `rankBibleItems`（标题 ≥2 字才算命中，按「本章标题 + 本章大纲标题/摘要 + 上一章标题/摘要 + 额外要求」中出现次数稳定排序）与 `buildRelevanceText`；`buildBibleBlock` 改为接收排序结果并返回 `included/mentioned`；`findOutlineForChapter` 统一大纲查找（outlineId 优先，缺失时按章节 seq 回落 order/seq），大纲块与相关性评分共用 | 新增 `tests/chapter-context-relevance.test.mjs` 5 条；`pnpm test` **122/122** |
| `stats` 增加 `bibleTotal/bibleIncluded/bibleMentioned/bibleOmitted`；`bible` 被 exclude 或为空时 included/mentioned 记 0，total/omitted 仍按全量 | typecheck、clean build 通过 |
| 工作台上下文面板新增「设定 12/30 条 · 其中 3 条与本章相关」，数字取自 stats，无设定不显示，390px 可换行 | Playwright **5/5** |
| API 实测（临时书：30 条设定、第 25 条「沈九斤」写进大纲，验证后删除） | 首次 stats = total 30 / included 20 / mentioned 1 / omitted 10，设定块第一条即「沈九斤」，第 30 条「王小二」未注入；改大纲提「王小二」并修正章节 outlineId 后，王小二进入前 20、沈九斤被挤出；`exclude=bible` 时 included/mentioned 0、omitted 30；无设定书 stats 全 0 |
| UI 实测 | 面板显示「设定 20/30 条 · 其中 1 条与本章相关」与接口一致；预览含命中设定；1440/390 `overflow=0` |

#### 本轮观察

- 大纲查找新增「按 seq 回落 order/seq」：没有 outlineId 的章节现在也能带上对应序位的大纲块与相关性评分，属行为变化（更合理），已有单测未受影响。
- 相关性只看标题字面命中，同义/别名（沈九斤 vs 九斤）不计分；标题小于 2 字不参与，避免单字噪声（P3）。
- 命中只看「出现次数」，没有权重区分标题/大纲/前情；后续可按块加权（P3）。

### 6.39 第三十三轮：设定改名同步替换全书（批次 AJ）

背景：批次 AH 让设定能改名，但只改设定自身；正文/大纲里的旧名字要再去「全书查找替换」跑一遍，两处容易不一致。本批把「改名 + 替换」合成一个可选动作，默认不勾、不误伤。

| 内容 | 验证 |
|------|------|
| `src/lib/bible.js` 新增纯函数：`replaceAllCount(text, from, to)`（字面量、区分大小写、非重叠计数；from 空/非字符串/新旧相同 → 0 且原样返回）、`collectRenameChanges({chapters,outlines}, from, to)`（章节正文/标题 + 大纲标题/摘要的变更计划，含 `chapterCount/outlineCount/occurrences`） | `tests/bible.test.mjs` 追加 7 条；`pnpm test` **129/129** |
| `PATCH /api/bible/[id]` 支持 `replaceInBook`（缺省 false；非布尔 400）：仅「传了 title + trim 后确实变化 + replaceInBook===true」才替换本书 `chapters.content/title`、`outlines.title/summary`；设定更新 + 全部替换 + 正文历史快照在同一 `db.transaction`；正文改动写 `chapter_revisions`（source=manual，存替换前正文）并重算 `word_count`，仅标题变化只刷新 `updated_at`；返回 `{ item, replaced }` | typecheck、clean build 通过 |
| 前端设定编辑态：标题 trim 后与原标题不同时显示勾选框「同时替换全书正文与大纲中的旧名字」（默认不勾，取消/保存后重置）；保存带 `replaceInBook`，成功提示「已保存，替换 N 处」（N=0 只提示「已保存」） | Playwright **14/14** |
| API 实测（临时书 A/B，验证后删除） | A 书 2 章 + 3 条大纲含旧名「林昭」：`replaced = {chapters:2, outlines:2, occurrences:9}` 与手工统计一致，章节标题/正文、大纲标题/摘要全部替换，bible 另一条「林昭旧档」未变；章节快照为替换前正文且 source=manual；第二次 PATCH 不带 `replaceInBook` 时 replaced 全 0、正文/标题/大纲零改动；标题未变时即使传 true 也不替换；`id=999999` → 404；空 title → 400；`replaceInBook:'true'` → 400；B 书同名角色与章节完全不受影响 |
| UI 实测 | 1440：改标题出现勾选框（默认不勾）→ 勾选保存 → 提示「已保存，替换 3 处」（章节标题 1 + 正文 2），接口回读一致；再次编辑后取消 → 仅 1 次 PATCH、设定/正文均未变；390：勾选框可见且不超视口，`overflow=0` |

#### 本轮观察

- 子代理在工具预算耗尽前只跑了 `pnpm test`（129 绿），明确声明 typecheck/build/curl 未执行；owner 补跑后全部通过，代码无需返工——F37 的落盘核对让「未自测」可被快速识别。
- `occurrences` 把章节标题命中计入（UI 用例正文 2 处 + 标题 1 处 = 3），与「全书可见文本都替换」的语义一致；如果只想统计正文，需要另给字段（P3）。
- 新标题包含旧标题（林昭 → 林昭之）时按一次性 `split/join` 替换，不会二次命中；但这意味着后续再改名要使用当前标题，属预期。
- 改名替换不写大纲快照（大纲无历史表），也不动 `chapter_revisions` 之外的章节字段（status/summary/seq），与全书查找替换口径一致。

### 6.40 第三十四轮：设定覆盖体检（批次 AK）

背景：设定集能提取、改名、按本章相关性注入，但作者看不出哪些设定从没在正文或大纲里用过；原体检只有数量和「设定集为空」。本批补「用了多少、哪些没用」。

| 内容 | 验证 |
|------|------|
| 新增 `src/lib/bible-coverage.js`：`summarizeBibleCoverage({bible,chapters,outlines})` 复用 `find-replace.js` 的 `countOccurrences`（字面量、区分大小写、非重叠），统计 `chapters.content/title` 与 `outlines.title/summary` 的总命中、命中章节数/大纲数；返回 `{ items, total, usedCount, unusedCount }`，按 occurrences 升序（未使用在前）、同分按 title；空/非字符串标题跳过且不计入 total | 新增 `tests/bible-coverage.test.mjs` 8 条；`pnpm test` **137/137** |
| `GET /api/books/[id]/check` 扩展：`stats` 增加 `bibleUsed`/`bibleUnused`，响应新增 `bibleCoverage`（最多 100 条）；`unusedCount>0` 追加 warn「x 条设定还没在正文或大纲里出现」；无设定时 used/unused 均为 0 且不追加该 warn；既有 stats/issues 与 400/404 不变 | typecheck、clean build 通过 |
| 体检面板：「设定覆盖」统计显示「共 N 条，其中 M 条在正文或大纲出现过」（数字取自接口）；`bibleUnused>0` 显示「未使用的设定」（分类 · 标题，最多 10 条 +「还有 N 条」），全命中显示「设定都在正文或大纲里出现过」；超过 100 条显示「仅显示前 100 条」；无设定不渲染该块 | Playwright **14/14** |
| API 实测（临时书 78/79/80，验证后删除） | 3 条设定：林尘正文 2 处、青云宗仅大纲摘要 1 处、残破玉简 0 处 → `bibleUsed=2 / bibleUnused=1`，`bibleCoverage` 顺序 `残破玉简(0) → 青云宗(1) → 林尘(2)`，chapterCount/outlineCount 与手工一致，issues 含未使用 warn；把玉简写入正文后 used=3/unused=0、warn 消失；无设定书 used/unused=0、`bibleCoverage=[]`、仅保留「设定集为空」；空书全 0 不报错；404/400 正确 |
| UI 实测 | 1440：未使用场景显示「共 3 条，其中 2 条…」与单条「物件 · 残破玉简」，已使用设定不误列；补齐正文后再检查变为「设定都在正文或大纲里出现过」且未使用区块与 warn 消失；390：列表项 `x+width≈355 < 390`、`overflow=0`；原有统计与创作助手仍在 |

#### 本轮观察

- 子代理两轮均在预算耗尽前停在「后端 + 单测」或「UI 已改但未验证」，并如实标注未跑项；owner 每轮只补跑门禁与实测，未手改 LingWen——F37 让未完成项可快速定位。
- 首次 UI 文案把「共 N 条，其中 M 条」写成「M 条中 N 条」，经对话修正；说明生成式 UI 的文案语义仍需 owner 用真实数据核对，不能只看「有这块」。
- 覆盖统计把章节标题与大纲标题计入命中（与改名替换同口径）；如果作者习惯在标题里复用设定名，未使用判定会偏乐观（P3）。
- 后端固定截断 100 条，前端用同一常量提示「仅显示前 100 条」；200+ 设定的书目前无分页（P3）。

### 6.41 第三十五轮：设定集搜索与分类筛选（批次 AL）

背景：设定到二三十条后右栏列表只能肉眼滑；改名、覆盖体检已就位，「快速定位」仍缺。本批做纯前端搜索 + 分类筛选，不改数据、不加接口。

| 内容 | 验证 |
|------|------|
| 新增 `src/lib/bible-filter.js`（+ `bible-filter.d.ts`）：`filterBibleItems(items,{query,category})`（query trim、标题/内容/分类三字段包含匹配且大小写不敏感；category trim 后全等；条件叠加、保持顺序、脏入参安全）、`collectBibleCategories`（去重 + `localeCompare(zh)` 排序） | 新增 `tests/bible-filter.test.mjs` 12 条；`pnpm test` **149/149** |
| 设定集列表上方：搜索框（aria「搜索设定」）+ 分类下拉（「全部分类」+ 动态分类）+「显示 x / y 条」；无匹配显示「没有匹配的设定」+「清空筛选」；筛选只影响展示 | typecheck、clean build 通过 |
| 正在编辑的条目不受筛选影响始终显示（命中集没有时追加到末尾），避免保存时表单消失；新增/删除/保存后计数实时更新 | Playwright **15/15** |
| UI 实测（临时书 5 条设定，验证后删除） | 初始 5/5；搜 `linchen` 大小写不敏感命中标题与正文共 2 条、计数 2/5；搜内容「医女」命中苏晚；分类「人物」2 条；人物 + 搜「青云宗」→ 0 条空态；清空筛选恢复 5 条且输入框为空；删除一条后 4/4；编辑 LinChen 后搜「青云宗」时编辑表单仍可见（3 条 = 2 命中 + 1 固定）；390：筛选生效、下拉不超视口、`overflow=0`、体检按钮仍在 |

#### 本轮观察

- 子代理中途 typecheck 报 `TS2307`（import 相对路径多一层）与 3 处 `TS7006`（缺 `.d.ts` 声明）；它自行修正后没有额度复跑，owner 复核时 typecheck 已通过——「未验证的修复」仍需 owner 跑门禁，不能直接采信。
- 搜索同时匹配正文，像「青云宗」这类高频词会把内容里提到它的其它设定一起命中（本轮「御剑术」因此出现），属预期但可能与作者「只按标题找」的直觉不同（P3：可加「仅标题」开关）。
- 筛选是纯前端状态，不写 URL 也不持久化；刷新后回到全部分类（P3）。
- 分类下拉只列已有分类，空分类条目只能通过「全部分类」或搜索看到（P3）。

### 6.42 第三十六轮：大纲保存保留 id，修复章节关联悬空（批次 AM）

背景：手工保存大纲走 `replaceOutlines`，原实现整书 `DELETE` + 重插，条目 id 全变；前端提交又只带 seq/title/summary。结果 `chapters.outline_id` 指向已删除的旧 id：按大纲建章会重复建，「已建章」标记消失，润色拿不到大纲上下文。属既有数据关联缺陷，本批修复。

| 内容 | 验证 |
|------|------|
| `repo.js` `replaceOutlines` 改为按 id 增量：入参 id 为正整数且属于当前书 → 原地 UPDATE seq/title/summary（未传 status 时保留旧值）；无 id / 非法 / 不存在 / 跨书 id → INSERT 新行；本次未出现的本书记录删除；全部在一个事务内，占位符不拼接 | 新增 `tests/outline-replace.test.mjs` 6 条；`pnpm test` **155/155** |
| `outline/route.ts` 手工模式 `normalizeItems` 保留合法正整数 id（非法忽略），seq 仍按顺序重排；generate 分支与返回结构不变 | typecheck、clean build 通过 |
| `page.tsx` `handleSaveOutlines` 的 POST body 每条带 `id: row.id ?? null` | Playwright **11/11** |
| API 实测（临时书 90/91，验证后删除） | 保存前后第一条 id 64→64、标题/摘要原地更新；未提交的第 2 条被删；新增条目拿到新 id 且未占用别家 id（64/67/68）；章节 outlineId 仍 64；`create-from-outline` 返回 `created:1, skipped:1`（已建章不重复）；别家书大纲原样；不带 id 的旧入参全部新增；非数字 id 按新增；404/400 正常 |
| UI 实测 | 编辑大纲标题保存：id 77→77、章节 outlineId 仍 77、「已建章」标记保留、页面显示新标题；连续二次保存 id 仍稳定 |

#### 本轮观察

- 子代理首轮把 `id` 加进了 `merged` 中间变量，却在最终 fetch 的 map 里又把它丢掉，并声称「自测通过」；Playwright 一跑就暴露（id 71→73、章节悬空、已建章标记消失）——再次说明「改了字段」不等于「字段真的发出去了」，需要端到端断言请求结果。
- 该缺陷在修复前会让「按大纲批量建章」把同一大纲重复建章；curl 里 `skipped:1` 是修复后的回归证据。
- 整体覆盖语义保留：删掉某条大纲后，指向它的章节仍保留但 outlineId 悬空（无外键）。是否需要「删除大纲时提示受影响章节」留作后续（P3）。
- 第二轮修正只改序列化一行并删除遗留自测脚本；owner 重跑 Playwright 11/11。

### 6.43 第三十七轮：大纲改名可选同步章节标题（批次 AN）

背景：AM 修好了大纲 id 与章节关联，但作者改大纲标题后，已建章节仍叫旧名，只能逐章手动改。本批提供默认关闭的可选联动。

| 内容 | 验证 |
|------|------|
| `repo.js` `replaceOutlines(bookId, outlines, options)`：`options.syncChapterTitles === true` 时，仅对「按 id 原地更新且标题确实变化」的条目执行 `UPDATE chapters SET title = ? WHERE book_id = ? AND outline_id = ?`（双条件隔离跨书），累加受影响行数写回 `options.syncedChapters`；新增/删除条目不参与；默认 false 时行为完全不变 | 新增 `tests/outline-sync-chapters.test.mjs` 5 条；`pnpm test` **160/160** |
| `outline/route.ts` 手工模式读取布尔 `syncChapterTitles`（只认 JSON true），响应增加 `syncedChapters`；generate 分支不变 | typecheck、clean build 通过 |
| `page.tsx` 大纲编辑态加勾选框「同时更新已建章节的标题」（新增草稿置灰、进入编辑重置、取消不请求）；保存成功 `syncedChapters>0` 提示「大纲已保存，已更新 N 章标题」并刷新章节列表 | Playwright **15/15** |
| API 实测（临时书 94/95，验证后删除） | 勾选改名：syncedChapters=1、大纲 id 不变、关联章节标题更新、章节 outlineId 不变；未改名章节、未关联章节、别书章节（outline_id 指向本书大纲）均未被改；只改摘要→0；未勾选→0 且章节标题保持；字符串 `'true'` 不触发；删除条目不计同步且其章节标题不动；404/400 正常 |
| UI 实测 | 取消不请求（标题与章节均未变）；重新进入默认不勾；勾选保存提示「已更新 1 章标题」且章节列表即时更新；不勾保存提示「大纲已保存」、章节保持旧名；390 勾选框 `x+width≈64 < 390`、`overflow=0` |

#### 本轮观察

- 子代理完成了代码与单测，但 `curl`/Playwright 自测因把 `PORT=3123` 传给写死 `-p 3000` 的 start 脚本而失败，如实标注「未验证」——owner 用 3210 构建 + 自测脚本补跑，15/15 通过；「起服务失败」不等于功能失败，也不能当作已验收。
- 同步只改 `chapters.title`，不刷 `chapters.updated_at`，避免污染「最近编辑/写作日历」口径；若产品希望改名算编辑，需要另行定义（P3）。
- 判断「标题变化」是严格字符串比较；前端已 trim，正常路径不会因空白误触发（P3）。
- 删除大纲仍会让关联章节的 outlineId 悬空（无外键）；是否在保存时清空关联或提示受影响章节，留作后续（P3）。

### 6.44 第三十八轮：子代理「改动后未复跑门禁」闭环（F39）

背景：AM/AN 连续暴露同一类问题——子代理改完最后一处代码后沿用改动前的 typecheck/build 成功输出，回复里写「已通过」；AM 还把字段加进中间变量、最终请求体又丢掉却称自测通过。F37 的落盘核对只能证明「写过文件」，不能证明「最后一次改动被门禁验证」。

| 内容 | 验证 |
|------|------|
| `buildChildSystemPrompt` 新增 3 条规则：改请求体/序列化对象后必须 read_file 回读最终发送的那段代码；最后一次改动后必须重跑 typecheck/build/test，没跑就如实说「未运行门禁」；起服务先读 package.json scripts 不猜端口，临时脚本/截图/日志放 /tmp | `subagent-worker-prompt.test.ts` 新增 4 条断言；该文件与 worker 测试合计 32 条全绿 |
| 新增纯函数 `isGateCommand` / `buildPostChangeGateWarning`：按子代理真实工具结果判断「最后一次成功写入之后是否有成功的门禁 run_command」（pnpm/npm/npx/node/tsc/vitest，typecheck/build/test/lint）；没有则在回复末尾追加「门禁核对：…」，不依赖模型自述 | `subagent-worker.test.ts` 新增 5 条（门禁识别、改动后无门禁、改动后有成功门禁、只有失败门禁、无改动/写入失败） |
| 顺带修 3 个因真实日期漂移而红的既有测试（只改测试锚点，不改生产逻辑）：`weekly-digest` 审批审计按测试固定窗口注入、`durable-memory-store` 去重窗口改用当前时间、`delegation-dedupe` 默认 ts 改为当前时间 | 全仓 `pnpm test` **2641/2641** 通过（5 skipped）；`pnpm typecheck` 通过；4522 已重启加载 F39 |
| 实测：本轮 LingWen 别名 UI 收尾时子代理额度耗尽未跑门禁，回复末尾自动出现「门禁核对：本轮没有跑过 typecheck/build/test 这类门禁命令；『已通过』请以最后一次成功门禁为准」，且子代理如实声明「编辑区别名输入未完成」 | 该轮回复原文（对话记录）；owner 据此只补剩余 JSX，未重做已完成部分 |

#### 本轮观察

- F39 是「提示 + 运行期兜底」双保险：模型仍可能不遵守提示，但兜底只读真实工具结果，模型无法用自述绕过。
- 门禁识别基于 argv 字符串：`pnpm typecheck/build/test`、`npx tsc`、`node --test` 能识别；仓库自定义脚本名（如 `pnpm check:all`）不会识别，属已知边界（P3：可改成读 package.json scripts 展开）。
- 时间漂移修正只动测试锚点；三个被修测试的共同根因是「固定历史日期 + 生产查询锚定真实时钟」，后续新增时间窗口测试应优先用 `Date.now()` 相对值。

### 6.45 第三十九轮：设定集别名（批次 AO）

背景：同一角色在书里常有本名、绰号、尊称等多个称呼；原设定集只有 title 参与搜索、上下文相关性与覆盖体检，写「阿李」时「小李」这条设定命中不到，覆盖体检还会把它算成「从未使用」。

| 内容 | 验证 |
|------|------|
| `db.js`：`bible` 表新增 `aliases TEXT`（JSON 数组字符串）；`migrate()` 用 `PRAGMA table_info` 探测缺列后 `ALTER TABLE ... ADD COLUMN`，不删表不丢数据、可重复执行 | 新增 `tests/bible-aliases.test.mjs` 15 条（含老库补列用例）；`pnpm test` **175/175** |
| 新增纯函数 `src/lib/bible-aliases.js`：`parseAliases`（JSON 数组串 / 中英文逗号串 / 数组 / 非法值 → string[]，trim、去空、去重、保序）、`normalizeAliases`（去标题同名、每个 ≤20 字、最多 10 个，超限返回 error）、`withAliases`、`aliasesToColumn` | 同上 |
| `repo.js`：`addBible/updateBible` 支持 aliases（写库 JSON.stringify，读出原样）；`chapter-context.js` 相关性评分把标题与各别名分别计数，设定块显示「分类·标题（别名：甲、乙）」；`bible-coverage.js` 别名命中计入 occurrences/chapterCount/outlineCount 并回传 aliases | API 实测：临时书上下文预览含「（别名：小李子、阿李）」；覆盖体检仅别名命中也计使用（1 处→3 处、2 章） |
| API：POST `/api/books/[id]/bible` 与 PATCH `/api/bible/[id]` 接受数组或分隔串，非法返回 400；GET/POST/PATCH 响应统一 aliases: string[]；PATCH 只传 aliases 也算有效更新 | curl：POST 数组 201、GET 数组、PATCH 改 `阿李` 后 GET 一致、21 字别名 400「不能超过 20 字」；book1 迁移后 1 条设定 aliases=[] |
| UI：`BibleItem.aliases?`；新增/编辑表单各有「别名」输入框（placeholder 多个别名用逗号分隔）；列表显示「标题（别名：…）」；搜索框支持别名命中 | Playwright **8/8**：新增显示、搜索命中、编辑回填「小李子，阿李」、保存后只留新别名、旧别名不可命中、新别名可命中、390 搜索命中且 overflow=0 |

#### 本轮观察

- 子代理首轮声称「UI 已完成」并把 page.tsx 列进改动文件，实际 grep 不到 aliases/别名；owner 用 grep 才发现 UI 完全没做（F37/F39 证据只能证明写过别的文件）。「改动文件清单」必须以 `git diff --stat` + 关键 grep 为准。
- 子代理把一个 `import` 插在 `rankBibleItems` 的 JSDoc 与函数之间、并留下重复旧 JSDoc；已用后续轮次修正 import 位置，`repo.js` 的 aliasesToColumn 注释仍残留一行旧标题（P3，纯注释）。
- 覆盖体检的 occurrences 现在会把「标题 + 各别名」分别累计；同一段文字同时出现标题与别名时计数会更高，属口径变化，已在测试中固定。
- 改名同步（replaceInBook）目前只替换 title，不替换别名；若作者把「阿李」统一改成「老李」，需要逐条改别名（P3）。

### 6.46 第四十轮：删除大纲条目解除章节关联（批次 AP）

背景：AN 只解决了「按 id 原地更新」，AO 文档也记录了遗留——删除大纲条目时 `chapters.outline_id` 会悬空（`outline_id` 无外键）。本次补上删除路径：保存时被删条目的关联章节自动解除关联，并把受影响数回传前端提示。

| 内容 | 验证 |
|------|------|
| `repo.js` `replaceOutlines`：在同一 `db.transaction` 内，`doomed` 非空时先 `DELETE FROM outlines`，再执行 `UPDATE chapters SET outline_id = NULL WHERE book_id = ? AND outline_id IN (...)`（book_id 条件保留、占位符复用 doomed），只改 `outline_id` 一列，不动 title/content/word_count/updated_at；changes 记为 `detachedChapters`，事务返回值改为 `{ syncedChapters, detachedChapters }` 并写入 `options`，返回仍是 rows 数组 | 新增 `tests/outline-delete-detach.test.mjs` 3 条（删 2 条解除 2 章且正文/标题保留、未挂章节不受影响；跨书隔离；无章节删除 → 0 且 syncedChapters 正常）；`pnpm test` **178/178** |
| `outline/route.ts`：手工模式响应 `{ outlines, mode, syncedChapters, detachedChapters }`；LLM 生成模式也传 options 并回传 `detachedChapters`（整体覆盖旧大纲时同样会解除关联） | typecheck 通过；clean build exit 0 |
| `page.tsx`：每条大纲行新增「删除」按钮（已落库行 confirm「点击保存后生效；已建章节会解除大纲关联，正文保留」，草稿行直接移除；移除后 seq 重排、正在编辑则退出编辑态）；保存成功按命中项拼接「大纲已保存，已更新 N 章标题，已解除 M 章的大纲关联」并刷新章节列表；AI 生成后 `detachedChapters>0` 时也刷新并提示 | Playwright **8/8**：删除→保存提示「已解除 1 章的大纲关联」、章节仍在且标题保留、刷新后持久化、390 切「大纲」tab 复测且 overflow=0 |
| API 实测（临时书 106/107，验证后删除）：3 大纲 + 2 章关联，只保留第 3 条 → `detachedChapters=2`、两章 outlineId 变 null、正文/标题不变；书 B 章节 outlineId 不受影响 | curl 输出与断言见执行记录；临时书已删除，books 仅剩 book1/book2 |

#### 本轮观察

- 子代理在本轮**如实验收**：最后一次修 TS2559 后额度用尽，未声称「门禁通过」，回复明确「修复后未重跑 typecheck/build」并附 F39 门禁核对；owner 复核 diff 后自行跑门禁，178/178 + typecheck + clean build 全绿——这是 F39 想要的行为。
- 子代理一度用 `doomed` 直接在事务内构造 SQL；核对后确认 book_id 条件与占位符正确，跨书用例通过，未出现 AN 那种「请求体丢字段」类问题。
- 删除按钮是本地移除 + 保存落库（非即时删除），与现有「整体覆盖」保存语义一致；未删除的草稿行退出编辑时仍会自动消失（既有逻辑不变）。
- `detachedChapters` 口径是「行数」而非「章节去重」，一章节只挂一个大纲，两者等价；若未来允许多大纲关联需重新定义（P3）。

### 6.47 第四十一轮：全书查找替换扩展到标题/大纲/设定（批次 AQ）

背景：全书查找替换此前只改章节正文。作者把「剑光」统一改成「刀芒」后，章节标题、大纲、设定集（含别名）仍是旧名，需要逐条手改；这与「全书」的语义不符。

| 内容 | 验证 |
|------|------|
| `find-replace.js`：预览新增 `chapterTitleMatches/chapterTitles`、`outlineMatches/outlines`（title+summary）、`bibleMatches/bible`（title+content+逐个 alias，parseAliases 解析）、`grandTotal`；既有 `totalMatches/chapterCount/chapters` 仍只表示正文。替换在同一事务内新增 3 条 UPDATE（chapters.title、outlines.title+summary、bible.title+content+aliases），均带 `AND book_id = ?`，changes≠1 即回滚；标题/大纲/设定不写快照，正文命中章节仍写 `chapter_revisions`；别名替换后 trim→去空→去重→剔除与新标题相同项→`aliasesToColumn` 落库 | 新增 `tests/find-replace-scope.test.mjs` 6 条；`pnpm test` **184/184** |
| 消息兼容：三个新区块都为 0 时 message 与旧行为完全一致（`共替换 N 处，涉及 M 章`），否则追加「；另替换章节标题 A 处、大纲 B 处、设定 C 处」 | 纯正文与全 0 两条回归用例通过 |
| `find-replace/page.tsx`：摘要按 `grandTotal` 展示并分区标注；正文列表后渲染「章节标题 / 大纲 / 设定集」三个命中分区；确认文案与按钮显示四类合计 | typecheck 通过；clean build exit 0 |
| API 实测（临时书 111，验证后删除）：预览正文 2 / 标题 1 / 大纲 2 / 设定 3，grandTotal=8；替换后 message 带四类统计，章节标题/正文/大纲/设定全部更新，正文命中章节 revisions=1，再次预览 grandTotal=0 | curl 输出见执行记录 |
| UI 实测（Playwright 9/9）：摘要「共命中 8 处 正文 2 处（1 章） 章节标题 1 处 大纲 2 处 设定 3 处」、三个分区渲染、390 overflow=0、确认替换后结果文案含四类统计、旧词预览归零 | 临时书 112/113 已删除，books 仅剩 book1/book2 |

#### 本轮观察

- 子代理本轮仍未跑 build、测试输出被截断，但如实标注「未运行门禁 / 未取到汇总行」，没有用旧输出冒充；owner 复核 diff 后补跑 test（184/184）、typecheck、clean build 全绿。
- 标题替换只改 `chapters.title`，不刷新 `updated_at`，与批 AN 的联动口径一致；标题命中章节正文无变化时不写历史快照。
- 设定集即使只有正文命中，也会把 aliases 归一为 JSON 数组字符串；若历史库是逗号分隔串，会在第一次命中时被规范化（P3：可在迁移期统一处理）。
- 页面同时出现「正文命中章节的标题」与「章节标题命中分区」，属性不同（前者是章节容器标题，后者是标题字段命中），并非重复数据。

### 6.48 第四十二轮：导出 Word（DOCX，批次 AR）

背景：整书导出只有 MD/TXT/JSON。作者要把稿子交给编辑或投稿时通常要 Word；环境没有 jszip/docx 依赖，因此用 Node 内置能力手写最小合法 OOXML。

| 内容 | 验证 |
|------|------|
| 新增 `src/lib/book-docx.js`：`buildBookDocx({book, chapters})` 纯函数，返回 buffer / filename（encodeURIComponent 书名.docx）/ contentType / chapterCount / wordCount（countWords 口径）；手写 stored ZIP（CRC32 查表、local header、central directory、EOCD，全部小端），三个条目 `[Content_Types].xml`、`_rels/.rels`、`word/document.xml`；document.xml 含书名（sz44 加粗）、类型/简介、每章标题（sz32）+ 正文按行拆段（`xml:space="preserve"`）、统计段、A4 sectPr；XML 转义 `& < > " '` 并剔除非法控制字符 | 新增 `tests/book-docx.test.mjs` 5 条（ZIP 结构/CRC 与 `node:zlib crc32` 一致、转义与控制字符、换行与空章节、空书、5000 字不截断）；`pnpm test` **189/189** |
| `export/route.ts`：`format=docx` 走二进制分支（`new Response(new Uint8Array(buffer))`，Content-Type 为 wordprocessingml.document，`Content-Disposition: attachment; filename*=UTF-8''…`）；md/txt 与未知回落逻辑不变 | typecheck 通过；clean build exit 0 |
| `page.tsx`：「导出 TXT」旁新增「导出 Word」链接（target=_blank、rel=noreferrer） | Playwright **7/7**：1440 链接存在且 href 正确、接口 200 且 Content-Type 正确、响应以 PK 开头；390 切 tab 后链接仍在、overflow=0 |
| 真实文件校验（临时书，验证后删除）：HTTP 下载 2280 B；`zipfile.testzip()` 通过；`python-docx` 打开成功，9 段全非空，书名/类型/简介/两章标题/正文/统计段全部一致，正文中的 `<b>&"` 原样保留 | 输出见执行记录；books 仅剩 book1/book2 |

#### 本轮观察

- 手写 DOCX 的关键风险在 ZIP 与 XML 结构；子代理本轮自行跑完 test/typecheck/build 并如实贴出 git status，owner 又用 python-docx 独立打开文件做交叉验证，避免「只在自写解析器里自洽」。
- 当前 DOCX 只含章节正文，不含大纲/设定集附录（与 MD/TXT 现状一致）；如后续加附录，应抽公共模块同时服务三种格式（P3）。
- stored（不压缩）使文件比压缩版大，但小说文本体积可控；如需压缩可引入 zlib.deflateRawSync 并改 method=8（P3）。

### 6.49 第四十三轮：导出附录（大纲 + 设定集，批次 AS）

背景：整书导出只有正文，作者交稿时大纲与设定集需要另外整理。本批给 MD/TXT/DOCX 增加可选附录，默认关闭以保持既有输出逐字节不变。

| 内容 | 验证 |
|------|------|
| `repo.getBookExport` 返回值追加 `outlines` / `bible`，并同步 JSDoc `@returns`（否则 route 侧 TS2339） | typecheck 通过 |
| `book-export.js`：签名扩为 `(input, format, options)`；新增导出纯函数 `outlineEntryLines` / `bibleEntryLines`（md/txt/docx 共用口径：压空白、seq 兜底、空标题「未命名」、空分类「未分类」、别名 parseAliases、空列表占位「（暂无大纲）/（暂无设定）」）；附录位于正文之后、统计段之前，md 用 `## 附录：…` + `- ` 行，txt 用 `【附录：…】` + 无前缀行；默认 options 为空时不输出附录 | 新增 `tests/book-export-appendix.test.mjs` 8 条；`pnpm test` **197/197** |
| `book-docx.js`：`buildBookDocx(input, options)` 在章节后追加两个加粗 sz32 标题段与普通条目段；默认输出不变（既有 5 条单测继续通过） | 同上 |
| `export/route.ts`：解析 `include` 逗号列表（`outline` / `bible`，未知忽略），把 outlines/bible 与 options 传给两种构建器；Content-Type/Content-Disposition/404/400 不变 | typecheck、clean build exit 0 |
| 工作台：两个复选框「含大纲附录」「含设定集附录」（默认不勾），MD/TXT/Word 与「导出整书」的 href 按勾选拼 `&include=…` | Playwright **8/8**：默认无 include、勾选后三链接同步、取消单项只留另一项、390 overflow=0 且复选框可见 |
| API 实测（临时书，验证后删除）：默认 md 无「附录」；`include=outline,bible` 时 md 两个附录与条目正确（摘要换行压成空格）、txt 用【】且无 `- `、docx 2614 B 且 python-docx 读到的附录标题/条目/末段统计全部正确 | 输出见执行记录；books 仅剩 book1/book2 |

#### 本轮观察

- 子代理本轮额度耗尽后明确写「未运行门禁」，owner 补跑发现 typecheck 失败：`getBookExport` 已返回新字段但 JSDoc 未同步，TS 以 JSDoc 为准。把错误原文回给 4522 后只改 `@returns`，再跑 197/197 + typecheck + build 全绿——这是 F39「门禁核对」价值的又一次实证。
- `book-docx.js` 在文件中部 `import` book-export 的纯函数（ESM 合法、无循环依赖），但风格上应移到文件头（P3）。
- 附录文本未做 Markdown 活性字符转义；条目以 `- ` / `[分类]` 开头，正文行内出现 `#` 等不会改变结构，属可接受边界（P3）。
- 导出链接原来是无状态 `<a>`，现在 href 依赖两个复选框 state；未做的部分：导出命令面板（Cmd+K）未加附录选项（P3）。

### 6.50 第四十四轮：设定改名同步设定集自身范围（批次 AT）

背景：设定改名勾选「同时替换全书」只同步章节正文/标题与大纲，改名后其它设定条目的别名、内容仍指向旧名，被改名条目的自身别名也不会清理。

| 内容 | 验证 |
|------|------|
| `bible.collectRenameChanges`：输入增加 `bible` 与可选 `selfId`；plan 新增 `bible`/`bibleCount`/`bibleOccurrences`，`occurrences` 改为三部分合计（不含 bible 输入时结果不变）。逐条处理 title/content/aliases：`selfId` 条目标题原样用 `to`（防二次替换）、content 与 aliases 仍替换；别名 trim→去空→去重→剔除等于最终标题的项；id 非数字跳过；from 空/from===to 短路为空 | 新增 `tests/bible-rename-scope.test.mjs` 4 条；`pnpm test` **201/201** |
| `bible/[id]/route.ts`：事务内新增 `UPDATE bible SET title/content/aliases WHERE id AND book_id`，changes≠1 抛错回滚；replaced 增加 `bible`/`bibleOccurrences`/`chapterIds`；NO_REPLACEMENT 补齐（显式类型，避免 `never[]`） | typecheck 通过；clean build exit 0 |
| UI：勾选文案改为「同时替换全书正文、大纲与设定集中的旧名字（含别名）」 | — |
| **返工（UI 实测发现）**：改名成功后只刷新了设定集，章节/大纲列表仍是旧名；且当前选中章节的编辑器仍持有旧正文，1.5s 自动保存会把旧内容写回，覆盖服务端改名结果（数据丢失级） | 修复：`occurrences>0` 时同时 `refreshChapters()` + `refreshOutlines()`；`chapterIds` 含当前章时清除自动保存 timer，显式回写 `savedChapterRef`/`editTitle`/`editContent`，状态置「已保存」，isDirty 归 false |
| 实测（临时书，验证后删除）：改名 李明→李明轩，replaced `{chapters:1, outlines:1, bible:2, occurrences:10, chapterIds:[…]}`；两条设定的标题/内容/别名全部替换（李明远→李明轩远；别名 李明→李明轩），章节标题+正文、大纲标题+摘要同步，另一本书完全不受影响 | curl 输出见执行记录 |
| Playwright **9/9**：选中章节载入旧正文 → 改名 → 提示「已保存，替换 5 处」→ 设定/章节/大纲均显示新名、编辑器正文回写为「王五五来了。」、状态栏「已保存」、390 overflow=0 | 临时书已删，books 仅剩 book1/book2 |

#### 本轮观察

- 这是本阶段第一次出现「后端正确、前端不刷新」的**数据一致性缺陷**：如果只做 API 冒烟会全部通过，必须用浏览器验证才能发现；且残留正文会被自动保存回写，属于数据丢失级，已按 P1 处理（同批返工）。
- 子代理首轮把 UI 范围理解成「只改文案」，没有主动推导「章节/大纲/编辑器都要刷新」；返工指令给出 `chapterIds` 与显式回写步骤后一次通过，说明对这类跨组件状态需要把验收路径写进需求。
- `replaced.chapterIds` 只含正文/标题被替换的章节；若未来改名影响 chapter.summary，需要同步加入（P3）。
- 设置面板的「同时替换」文案现已与行为一致；导出/搜索等只读路径不涉及。

### 6.51 第四十五轮：导出 EPUB（批次 AU）

背景：已有 MD/TXT/DOCX/JSON，缺少电子书通用格式 EPUB。环境无 epub 依赖，但 AR 已实现 stored ZIP，抽出后可直接复用。

| 内容 | 验证 |
|------|------|
| 抽出 `src/lib/zip-store.js`：`crc32` / `buildStoredZip(entries)`（顺序写入、method=0、时间固定 0、ASCII 名、local/central/EOCD 小端）；`book-docx.js` 改为引用并删除重复实现，对外 API 不变 | `book-docx.test.mjs` 既有 5 条继续通过（ZIP 结构/CRC/转义/空书/大正文） |
| 新增 `src/lib/book-epub.js`：EPUB3 最小包，条目顺序 `mimetype`（首个、内容严格 `application/epub+zip`）→ `META-INF/container.xml` → `OEBPS/content.opf`（version 3.0、book-id、urn:uuid、dcterms:modified、manifest/spine）→ `nav.xhtml`（toc，nav 不入 spine）→ `style.css` → `chapter-N.xhtml`（h1 + 按行 `<p>`）→ 附录；文本复用 `escapeXmlText`，附录文本复用 `outlineEntryLines`/`bibleEntryLines`；字数 countWords 累加 | 新增 `tests/book-epub.test.mjs` 6 条；`pnpm test` **207/207** |
| `export/route.ts` 新增 `format=epub` 二进制分支（Content-Type 取返回值、Content-Disposition `filename*=UTF-8''…`），复用 `include` 解析；md/txt/docx 与 404/400 不变 | typecheck 通过；clean build exit 0 |
| 工作台「导出 Word」旁新增「导出 EPUB」，与附录勾选共享同一查询串 | Playwright **8/8**：1440 链接/href、接口 200、Content-Type epub+zip、PK 头、勾选后 `include=outline,bible`、390 无溢出且链接可见 |
| 真实文件校验（临时书，验证后删除）：4559 B；`mimetype` 为第 1 条目且 stored、extra 为空；container→OPF 正确；OPF version 3.0、urn:uuid、dcterms:modified、manifest 6 项、spine 4 项；nav 4 个链接与章节/附录一致；chapter-1 两段文本含 `<b>&"` 原样；默认导出无 appendix | python zipfile + lxml 输出见执行记录；books 仅剩 book1/book2 |

#### 本轮观察

- ZIP 抽取属于「重构 + 新功能」混合批次，用既有 DOCX 单测兜住回归，再用 lxml 独立解析 EPUB 结构，避免只在自写 zip 解析器里自洽。
- 子代理首轮测试文件引用未定义常量（ReferenceError）导致整仓 test 失败，但如实报告并只改测试文件修复，未掩盖；最终 207/207。
- 当前 EPUB 无封面、无卷/嵌套目录、不按体积自动分卷；`mimetype` 之后的条目未压缩（体积偏大）（P3）。
- `book-docx.js` / `book-epub.js` 仍有文件中部的 `import`（ESM 合法但风格不佳，P3）。

### 6.52 第四十六轮：WFXM 门禁补跑（F40）与前端检查清单（F41）

背景：AP–AS 三轮实测暴露两个闭环缺陷——(a) 子代理额度耗尽时如实写「未运行门禁」，但 WFXM 不会自动补跑，owner 必须手动返工；(b) 子代理对前端任务只验证 typecheck/build/单测，不推导「哪些视图要刷新」，AT 因此出现列表不刷新与旧正文自动保存覆盖（数据丢失级）。

| 修复 | 内容 |
|------|------|
| F40 | `shouldRunGateFollowup({reply, capabilities, llmOk, waitingApproval})`：回复含 F39 核对文案（`（门禁核对：`）或自述「未运行门禁/未跑 typecheck/build/test」，且具备 `run_command`、非审批中、llmOk 时触发；worker 在 F32 dev-gate 自动修复之后补跑**一次** `buildGateFollowupTask`（只验证 + 最小修复，回贴真实退出码），随后重新走 dev verify enrich；补跑失败只记日志，不把整单判失败 |
| F41a | `buildChildSystemPrompt` 新增规则 16：JS 仓库新增/修改返回字段必须同步 JSDoc `@returns`（TS 按 JSDoc 推断，漏改即 TS2339），改完必须跑 typecheck |
| F41b | 新增 `isFrontendTask(task)`（`.tsx/.jsx/.css`、页面/视图/按钮/表单/样式/交互/刷新/工作台/书架/弹窗/编辑器等）；命中时追加规则 17「前端检查清单」：改动字段与数据流、受影响视图（不影响的写「不受影响」）、每处刷新方式、当前选中项是否回写编辑器（防自动保存覆盖）、未做浏览器验证要明说。`runChildLlm` 把 task 传入 prompt |

验证：
- `pnpm exec vitest run apps/api/src/subagent-worker.test.ts apps/api/src/subagent-worker-prompt.test.ts` → **37 passed**（新增 F40 三组判定/任务文本、F41 前端识别与 prompt 条件追加、JSDoc 规则断言）
- 全仓 `pnpm test` → **2646 passed / 5 skipped**（302 文件通过），`pnpm typecheck` 全包通过
- 4522 已重启加载新 prompt 与补跑逻辑

#### 观察

- F40 的触发只依赖「已生成的回复 + 能力」，不依赖模型自述「我没跑」——F39 核对文案本身即证据；最多补跑一次，避免与 F32 自动修复叠加成循环。
- F41 是提示层约束，不能替代浏览器验证；真正的跨组件一致性仍需 owner Playwright 兜底（AT 的结论），下一阶段可考虑给子代理受控的浏览器工具。

### 6.53 第四十七轮：卷/分册最小版（批次 AV）

背景：EPUB 收口后，长篇仍只能平铺章节，无法按「卷」组织目录与导出。

| 层 | 内容 |
|----|------|
| 数据 | `chapters.volume TEXT`；`migrate()` 用 `ensureColumn` 补列（老库平滑升级）。`repo.createChapter` 接收 `volume`，`updateChapter` 白名单加 `volume`，`listChapters` 因 `SELECT *` 自动带出 |
| API | POST `/api/books/[id]/chapters` 与 PATCH `/api/chapters/[id]` 支持 `volume`；统一 `normalizeVolume`：字符串 trim，空串/非字符串→null；PATCH 未传不动、传空串清除 |
| 导出 | md：卷变化处插入 `## 卷名`（`escapeMarkdownBody` 防结构注入），全书任一章有卷时章标题降为 `###`；txt：卷名单独一行；docx：卷名前插加粗 36 半磅段落；epub：卷生成独立 `volume-N.xhtml`，先构造卷/章顺序 docs 再派生 manifest/spine/nav；无卷输出与旧版逐字节一致 |
| 快照/复制 | JSON 导出/导入保留 `volume`（导入时 trim）；复制书保留卷归属 |
| UI | 编辑器新增「所属卷」输入框（`#chapter-volume`），切换章节同步、脏检查/自动保存/保存基线均含 volume；章节列表在卷变化处渲染 `.volume-heading` 分组行；新建/按大纲建章继承当前编辑区的卷 |

验证（全部由 WFXM 经 4522 产出，owner 只做只读核查与门禁）：
- `pnpm test` **216/216**（新增 `tests/volume-export.test.mjs` 7 条、`tests/volume-repo.test.mjs` 2 条）；`pnpm typecheck` exit 0；`rm -rf .next && pnpm build` exit 0（`/books/[id]` 18.9 kB）。
- API/导出 **29/29**：POST/GET/PATCH volume、trim 与空串清卷、未传不动；md 卷标题与 `###` 降级、txt 单行、docx XML、epub `volume-N.xhtml`/nav/spine 顺序 `volume-1→chapter-1→chapter-2→volume-2→chapter-3`；JSON 导入与复制书均保留卷；临时书与导入/复制副本全部删除，books 恢复 2 本。
- Playwright **9/9**：1440 两行卷标题、编辑器输入框载入/保存后卷标题即时更新、新建章节继承卷；390 「大纲」标签下卷标题可见且无横向溢出。

#### 本轮观察

- 子代理单轮工具额度 20 次，三批 16 项一次派发会中途耗尽；本轮实际分 3 次对话完成（后端导出 → UI/JSON/复制 → 收尾 typecheck 修复），每次都如实报告未完成项，未出现「假绿」。
- 子代理漏掉了 5 处 `savedChapterRef` 隐式对象赋值中的 `volume`，由 typecheck 暴露；说明「新增必填字段」时 TS 编译仍是最后防线，F41a 的 JSDoc 规则无法覆盖 TSX 字面量。
- 卷分组只按「章程序列中的相邻卷名变化」切分，不校验卷名连续性，也不支持卷内嵌套目录（P3）；卷名是自由文本，重命名需逐章改（P3）。

### 6.54 第四十八轮：卷管理增强（批次 AW）

背景：AV 只能逐章改卷；实际写作常需把一批章节归入某卷、或给卷整体改名/合并/撤销分卷。

| 层 | 内容 |
|----|------|
| repo | `renameVolume(bookId, from, to)`：单条 UPDATE，`from` 空→0，`to` trim/空→null，刷新 `updated_at`，返回 changes；`setChaptersVolume(bookId, ids, volume)`：事务内逐条 `UPDATE ... WHERE id=? AND book_id=?`，只统计命中行，跨书 id 自动跳过 |
| API | `POST /api/books/[id]/chapters/batch` 新增 `action='set-volume'`（chapterIds 复用 parseIdList 与 200 上限；volume 仅接受 string/null，空串→null；返回 `{updated,skipped}`）；新增 `PATCH /api/books/[id]/volumes`（`{from,to}`，from 空 400、to 非 string/null 400、书不存在 404，返回 `{updated}`） |
| UI | 章节工具栏「批量设卷（已选 N）」：prompt 输入卷名（留空清除），命中当前编辑章节时同步 `editVolume` 与保存基线；卷标题行新增「改名」按钮（prompt 新名、留空二次确认清除），成功后刷新列表并回写当前章节卷 |

验证：
- `pnpm test` **218/218**（新增 `tests/volume-manage.test.mjs` 2 条）；typecheck exit 0；clean build exit 0（路由表含 `ƒ /api/books/[id]/volumes`）。
- API **21/21**：批量设卷/空白清除、volume 非字符串 400、chapterIds 非法 400、卷改名合并、改名清除、from 空 400、to 非法 400、书 404、跨书 id 跳过且别书不变、md 导出仍按卷分组；临时书与第二本书全部删除，books 恢复 2 本。
- Playwright **12/12**：1440 初始卷标题与改名按钮、批量设卷写入并在列表出现、改名后列表与服务端同步、清除卷后只剩一个卷标题、编辑器载入批量设置的卷；390 卷标题可见且无横向溢出。

#### 本轮观察

- 「批量设卷」与「重命名」都动了 `chapters.updated_at`，会改变书籍「最近编辑」排序，属预期副作用；若后续需要「只改元数据不刷时间」需单列开关（P3）。
- 卷改名为空即清除，依赖 prompt+confirm 双确认；空卷名不能用空串表达「取消」，交互上可接受但提示文案必须明确（已加「留空=清除卷」）。
- owner 的 Playwright 首跑出现一次时序性失败（切章后立即读输入框），加等待后通过；说明「列表刷新 + 选中章节同步」仍是竞态高发点（P2 观察）。

### 6.55 第四十九轮：子代理预算与工具名纠偏（F45）

背景：AU/AV/AW 三个批次连续出现「子代理工具调用额度 20 次用尽、任务停在半成品（typecheck 红）」；4522 日志同时出现多轮 `decodeDecision failed ... invalid JSON`（纯文本收尾属正常兜底，但额度耗尽不是）。

| 修复 | 内容 |
|------|------|
| F45a | 子代理预算拆开：`MAX_CHILD_ITERATIONS` 仍为 20 轮（防失控），新增 `MAX_CHILD_TOOL_CALLS = 40` 传给 `runConversationLoop`。证据：单轮可发多个 tool call，4 文件任务实测约 15 次调用却只用了 8 轮，旧共享值 20 先撞工具上限 |
| F45b | 子代理 prompt 规则 4 与 conversation-loop 的 tool-first 提示把不存在的 `list_files` 改为工作区真实工具 `list_dir` / `read_file`，避免每次浪费一轮拿「未注册工具」错误 |
| 测试 | `subagent-worker-prompt.test.ts` 改为断言 `list_dir` 且不出现 `list_files` |

验证：
- `pnpm exec vitest run apps/api/src/subagent-worker-prompt.test.ts apps/api/src/subagent-worker.test.ts packages/runtime/src/execution/conversation-loop.test.ts` → **71 passed**
- `pnpm typecheck` 全包通过；4522 已重启加载新 prompt 与预算

#### 观察

- 日志里的 `decodeDecision failed ... invalid JSON` 在模型最终用纯文本收尾时是预期兜底，不应单独当故障；真正的信号是回复里的「工具调用额度已用尽」。
- 40 次工具调用仍是硬上限；若后续出现 8 文件级任务，应优先拆需求而不是继续抬预算。

### 6.56 阶段收尾（2026-11-30）

| 项 | 处理 |
|----|------|
| 死代码 | 删除 `findRecentlyCompletedDuplicate`（F35 后由 `findRecentDuplicate` 统一入口取代，无调用方）与 `enrichSubagentDevReply`（生产均走 `enrichSubagentDevReplyWithVerify`） |
| 生成物 | 删除 `tests/acceptance/scenarios/_analyze.md` 并加入 `.gitignore`；本文件是验收运行生成的分析产物，每次全量跑会本地重建，不应入库 |
| 文档 | 新增本目录 `README.md` 收尾报告（验收、里程碑、45 项缺陷主题、清理、遗留）；`docs/PROGRESS.md` 增加 Phase 7 台账；`docs/plans/README.md` 与 `docs/HANDOFF.md` 同步 |
| 回归 | 删除后受影响 3 个测试文件 65 passed；`pnpm typecheck` exit 0；全仓 `pnpm test` 见收尾报告 §4（2646 passed / 5 skipped） |
| 关闭 | 本文件与 `tasks.md` 冻结为历史记录，后续 WFXM 问题进入新阶段计划，不再追加 F 编号轮次 |

## 7. 边界（收尾口径）

- 阶段已关闭，验收与遗留见 [README.md](README.md)。
- WFXM 仍不实现多用户/鉴权/云同步/计费；Demo 控制台只服务本机开发。
- 不自动 commit / push；只在 owner 明确指令时提交。生产 `WFXM/.env` 与既有网关配置不改；LingWen 的 key 只存本机 `.env.local`（已忽略）。
- LingWen 的产品待完善项（鉴权、备份、卷实体化、AI 上下文工程、人物关系/时间线/世界观视图等）记录在其仓库 `docs/STATUS.md`，不属于本阶段范围。
