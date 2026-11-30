# Phase 7（v2）— WFXM Web 对话驱动真实仓库开发（Tasks）

> 对应 [spec.md](spec.md)。不自动 commit / push。
> 原则：LingWen 代码一律由 WFXM 经 Web 对话产出；本执行方只做启动、只读核查、构建与浏览器验证。

## T1 WFXM P0 修复
- [x] F1 `conversation-loop.ts`：未知工具错误附带可用工具名；决策标签被当工具时给出正确指引
- [x] F2 `subagent-worker.ts`：抽出 `buildChildSystemPrompt`，明确「用工具落地 / 完成前核对 / 才允许纯文本收尾」
- [x] F3 `subagent-worker.ts`：`MAX_CHILD_ITERATIONS` 12→20；`maxIterations` 与 `maxToolCalls` 一致传入
- [x] F4 `subagent-worker.ts`：失败回复带错误码 + 最后 trace，不再只回「调用失败」
- [x] F5 outbox payload 的 task 改为全文（根因：`TASK_PREVIEW_CHARS=200`），新增回归测试
- [x] F6 `wechat-inbound-butler.ts`：新增 `BUTLER_V5_MAX_LOOP_ITERATIONS` 覆盖（默认仍 5）
- [x] F2b `conversation-loop.ts`：`toolFirst` 模式下纯文本提前收尾最多 2 次提示继续，新增单测

## T2 修复验证
- [x] `conversation-loop.test.ts` 增加未知工具提示断言
- [x] 新增 `buildChildSystemPrompt` 单测
- [x] 跑 `pnpm exec vitest run`（上述 + `wechat-dev-delegate.test.ts`）→ 30 passed
- [x] 跑根脚本 `typecheck` / `lint`（typecheck 通过）

## T3 重启 Web 入口
- [x] `BUTLER_V5_DEMO_REAL_LM=1`…（实际：`BUTLER_V5_DEMO_REAL_LLM=1` + 4522 + workspace + 18 轮）
- [x] 验证 `POST /demo/api/chat` 可用；子代理首轮只读不收工的问题经 F2/F2b 复现并修复

## T4 LingWen M1 骨架
- [x] 对话要求 WFXM 补齐 `src/app` 最小页面与 scripts（子代理写 3 个文件）
- [x] 只读核查工作区；`pnpm build` 通过（4 个静态页）

## T5 LingWen M2 数据层
- [x] 对话统一表结构：`src/lib/db.js` 五表 + WAL + 外键，导出 initDb/getDb/closeDb
- [x] `tests/db.test.mjs` 重写：8 tests passed；`pnpm test` + `typecheck` 通过
- [x] 新增 `src/lib/repo.js`：14 个导出（books/bible/outlines/chapters/llm_logs 访问）

## T6 LingWen M3 API
- [x] books / bible / outline / chapters / generate(流式) / check / export 路由
- [x] 核查路由文件与类型（10 个路由，`pnpm build` 通过；next.config 由 WFXM 自行补 serverExternalPackages 与 extensionAlias）

## T7 LingWen M4 UI
- [x] `/` 书架页（列表/新建/删除/进入工作台）
- [x] `/books/[id]` 三栏工作台（大纲+章节 / 编辑器+AI 流式续写 / 设定集+体检+导出）
- [x] 备注：M4-2 需求 2498 字符被 Demo Console 2000 上限拒绝，拆成 M4-2a/2b 两轮完成

## T8 收口
- [x] `pnpm build` 通过（含 `/books/[id]` 与 10 个 API 路由）
- [x] 启动 `next start -p 3210` 并用 Playwright 验证书架 + 工作台（3 栏、正文载入、体检）
- [x] 真实 LLM 烟测：建书→设定→大纲→建章→流式生成→落库→检查→导出
- [x] 回填 spec §6（轮数、失败、根因、缺陷分级、证据）
- [x] 未执行 commit/push（等待 owner 指令）

## T9 第二轮闭环缺陷修复（F7–F13）
- [x] F7 未知工具近似名提示（list_files → list_dir）
- [x] F8 spam 长度上限可配置并与 Demo 8000 对齐
- [x] F9 失败信封提示后台子任务
- [x] F10 子代理 worker `onEvent` + `GET /demo/api/status`
- [x] F11 `delegationClaimGuard`：声称已派但未调用工具时纠正一次
- [x] F12 子代理 stuck-loop 阈值 6 + prompt 约束重复命令
- [x] F13 `read_file` 支持 offset/limit，24KiB 截断提示
- [x] 新增/更新单测 5 个文件 62 passed；typecheck 通过；4522 重启验证

## T10 LingWen 产品完善（第二轮对话）
- [x] A：书籍设置、章节删除/排序、大纲编辑、按大纲建章、全局统计
- [x] B：按大纲续写、AI 检查、可中止生成、生成/检查互斥
- [x] C：自动保存、Cmd/Ctrl+S、beforeunload、书架统计条
- [x] D：作品内流式 AI 助手
- [x] 回归修复：补回被覆盖的设置面板与章节 ↑↓
- [x] build + Playwright + 真实 LLM 复测；未 commit/push

## T11 第三轮：版本历史 + edit_file（F14）
- [x] F14 `edit_file`：workspace-tools 唯一片段替换 + 单测 3 条；接入 ALLOWED_CAPABILITIES / 子代理默认能力 / pregrant / alwaysConfirm / 提示词 / 审批文案
- [x] 受影响单测更新（tools 14 descriptors、delegate-capabilities、policy-gate、workspace-tools）→ 93 passed；typecheck 通过
- [x] 重启 4522（新工具生效）
- [x] E1 后端：`chapter_revisions` 表 + repo 五个函数 + 3 路由 + 三处自动快照；API 烟测通过（manual/pre-restore/restore/404）
- [x] E2 UI：「历史版本」按钮 + 面板 + 只读预览 + 二次确认恢复；Playwright 实测 4 条版本、恢复生效、旧功能按钮仍在
- [x] 记录遗留：审批恢复后续跑预算不足（P2），需再发一轮继续；未 commit/push

## T12 审批恢复续跑预算（F15）
- [x] `approval-resume.ts`：写类审批（write_file/edit_file）恢复后保留 exec 工具续跑；仅 `run_command` 成功走快速 ack
- [x] 续跑轮次从 `BUTLER_V5_MAX_LOOP_ITERATIONS` 读取（默认仍 5），不再硬编码
- [x] 系统提示区分「写类续跑」与「命令后只读」两种模式
- [x] `edit_file` 纳入 `EXEC_TOOL_NAMES` / dev session 授权 / intake 判定 / dev 质量校验 / 意图正则
- [x] 单测 3 条 + intake 断言；相关测试 93 + 91 passed，typecheck 通过
- [x] 提交 F14 与版本历史（LingWen `0d287e13`）；F15 待提交

## T13 run_command 超时（F16）
- [x] `workspace-tools.ts` 新增 argv 感知默认超时（长任务 120s / 普通 5s）+ 显式 env 覆盖优先
- [x] `tool-boundary.ts` 的 `toolTimeoutMs` 接收 args；`capability-boundary` 在调用时按 args 计算超时
- [x] 单测：pnpm build/node --test → 120s；ls/无 argv → 5s；slirp/env 覆盖保持通过
- [x] typecheck 通过；相关 77 测试通过

## T14 失败信封误导与审批 resource（F17）
- [x] `formatFailureEnvelope` 增加 `delegated`/`toolCalls`：已委派不再提示重发，已执行工具提示部分生效
- [x] `withLlmFailureEnvelope` 检测 `delegate_to_subagent` / `StartChildRun` trace 并传入上下文
- [x] `resourceForTool` 支持 `edit_file`（审批问题显示文件路径，不再显示会话 id）
- [x] 单测 4 条（2 信封分支 + resource + 既有），57 测试通过；typecheck 通过；待提交

## T15 第三轮闭环缺陷（F18–F19）
- [x] F18 `spawnCaptured`：POSIX `detached: true` + abort 时 `kill(-pid)` 整组回收，杜绝 `pnpm build` 超时后的孤儿构建
- [x] F18 单测：派生 30s 孙进程 → 1.5s 超时 → 孙进程已退出（workspace-tools 11 passed）
- [x] F19 工具额度用尽后跳过 tool-first / delegation-claim 提示，避免自相矛盾与整单重派
- [x] F19 单测：`maxToolCalls=1` 后纯文本总结被接受（conversation-loop 29 passed）
- [x] 全仓 typecheck 通过；4522 已重启加载新代码

## T16 LingWen 批次 F（JSON 备份/恢复 + 全局搜索，经 Web 对话）
- [x] F1 后端：`GET /api/books/[id]/export/json` + `POST /api/books/import/json`（校验/事务/id 映射/重名后缀）
- [x] F1 验证：导出 3123 B、404/400 分支、导入 201 且章节/字数/大纲/设定数量一致
- [x] F2 后端：`GET /api/search`（三表 LIKE+ESCAPE、JOIN books、snippet、limit≤50、真实 total）
- [x] F2 UI：书架 300ms 防抖搜索浮层（Esc/点外关闭/无结果）+ 章节结果跳 `?chapter=` + 工作台自动选中
- [x] Playwright：10 条结果、跳转后正文 423 字、章节高亮、既有功能按钮仍在
- [x] typecheck/build 通过（24 条路由）；未提交（等待 owner 指令）

## T17 LingWen 批次 G（备份入口 / 润色 / 写作日历，经 Web 对话）
- [x] G1 书架「导入 JSON」+ 书卡/设置面板「导出 JSON」+ 搜索键盘导航（↑↓/Enter/Esc/悬停）
- [x] G1 验证：导入提示与列表刷新、键盘跳转 `?chapter=`、详情页导出链接
- [x] G2 `POST /api/chapters/[id]/polish` 流式 + 工作台预览/应用/撤销/取消
- [x] G2 验证：真实 LLM 流式、应用 423→399、撤销回 423、既有按钮仍在
- [x] G3 `writing_sessions` / `app_settings` 迁移 + repo 四函数 + PATCH 增量 + 两个 API + 书架今日进度与 14 天柱图
- [x] G3 验证：旧库平滑迁移、daily/goal API、UI 柱图与目标设置
- [x] G4 口径修复：restore 记账、删除记负、展示 clamp 0..100；新增 `tests/writing-stats.test.mjs`
- [x] G4 验证：pnpm test 11 passed、受控 PATCH/restore 差异入库、书架显示 0 而非 -28%
- [x] typecheck/build 通过；未提交（等待 owner 指令）

## T18 子代理 LLM 失败自动重试（F20）
- [x] `isRetryableLlmFailure`：`llm failure` 且无 `write_file`/`edit_file` trace 才允许重试
- [x] worker 在首次失败后自动重跑一次子任务，避免 owner 手动重发与重复执行
- [x] 单测：首次 complete 失败、第二次成功 → 重试后回复送达（subagent-worker 19 passed）
- [x] 修正 2 条既有测试「最后一条消息即 tool 结果」的假设（预算提示会追加 system 消息）
- [x] 全仓 typecheck 通过；4522 已重启加载；未提交（等待 owner 指令）

## T19 LingWen 批次 H（响应式 + 编辑器排版）+ F21
- [x] H1 工作台 ≤900px「大纲｜编辑｜设定」切换（按列容器显隐）；书架 ≤600px 单列/浮层全宽/无横向滚动
- [x] H2 编辑器排版：字号 14/16/18、行距 1.6/1.8/2.0、专注模式；localStorage `lingwen.editor.prefs` 持久化
- [x] H3 修复 4 个直接子 panel 导致右栏折行：右栏包 `.right-column`，桌面恢复 260/560/300 三栏
- [x] 验证：`pnpm typecheck` 通过；清 `.next` 后 `pnpm build` exit 0；Playwright 25/25（三种视口 + 排版持久化 + 专注模式）
- [x] F21 `edit_file` 结果上限 64KiB→2MiB、`read_file` 硬上限 64KiB→4MiB 且大文件可读可分页；描述与提示同步
- [x] F21 单测：workspace-tools 13 passed（新增 >64KiB 读取/编辑 2 条）；chain-undo 9 + bubblewrap 5 passed；typecheck 通过
- [x] 4522 已重启加载 F21；3210 已重启加载新构建；未提交（等待 owner 指令）

## T20 LingWen 批次 I1（章节批量操作）+ F22/F23
- [x] 后端 `POST /api/books/[id]/chapters/batch`：delete / create-from-outline、事务、负增量、skipped、上限 200、400/404
- [x] 前端：章节/大纲复选框、全选、批量删除（confirm）、批量建章（已建章禁用）；旧单章功能保留
- [x] 验证：curl 覆盖 created/skipped/400/404/跨书；Playwright 14/14；book2 数据已恢复
- [x] F22 `buildFinishDiagnostics`：llm failure 原因置顶并写日志；新增单测（worker 20 passed）
- [x] F23 子代理提示：验证任务先跑门禁、stale `.next` 清理提示；prompt 单测 2 条（共 22 passed）
- [x] 全仓 typecheck 通过；4522 已重启加载 F22/F23；未提交（等待 owner 指令）

## T21 Demo Console 可观测 + 一键续写（F24/F25 + 批次 I2）
- [x] F24 `GET /demo/api/messages`：TurnOpened/AssistantMessageProduced → user/assistant；前端 2.5s 轮询渲染；输入上限 8000
- [x] F24 验证：脚本发消息后浏览器打开 4522 可见对话（Playwright）
- [x] F25 `resolveChildLlmTimeout`：`BUTLER_V5_LLM_TIMEOUT_MS` 覆盖（默认仍 30s），统一 loop 与 Effect.timeout；单测 4 例
- [x] I2 后端 `generate-batch`（NDJSON，1-5 章，无大纲 done created:0）；curl 验证 1345 字落库
- [x] I2 前端「一键续写」+ 取消/进度/并发禁用；Playwright 8/8，全流程 1552 字并清理
- [x] 对话修复取消提示两处：`signal.aborted || isAbortError`；notice 移到工作台顶部
- [x] 文档回填 spec §6.10；typecheck 通过、build 产物完整；未提交（等待 owner 指令）

## T22 LingWen 写作日历月视图（批次 J）
- [x] 后端 `GET /api/stats/month`：月聚合、缺省当月、非法 400、total/activeDays/bestDay
- [x] 前端月视图：7 列网格、四级着色、上一月/下一月、连续写作天数、目标达成/还差文案、14 天柱图保留
- [x] 验证：curl 30/31 天与 400；Playwright 11/11；typecheck 通过、clean build exit 0
- [x] 文档回填 spec §6.11；未提交（等待 owner 指令）

## T23 客户端断开止损（批次 K）+ F26
- [x] LingWen `generate-batch`/`generate`/`llm.ts`：req.signal 中止、写前守卫、`isStreamClosedError` 吞异常、保留当前章
- [x] 验证：`timeout 6 curl count=3` 只新增 1 章；stdout 0 次 ERR_INVALID_STATE；typecheck/build 通过；书架 11/11
- [x] F26 子代理提示「自测不污染仓库数据」+ prompt 单测；演示库残留（outlines 12-14、章节 22-25）已清理
- [x] 文档回填 spec §6.12；未提交（等待 owner 指令）

## T24 委派纪律（F27）+ 编辑器状态栏（批次 L）
- [x] F27 主代理提示：单需求最多 2 个子任务、派发后结束本轮、回复后再判断；prompt 单测 5 passed
- [x] 实测 `startedTasks` 2（此前同规模需求 3-12）
- [x] LingWen 编辑器状态栏：本章字数 / 选中字数 / 保存状态机（已保存/未保存/保存中/保存失败）
- [x] 验证：Playwright 8/8（输入→未保存→自动保存；键盘选中 3 字）；typecheck、clean build 通过
- [x] 文档回填 spec §6.13；未提交（等待 owner 指令）

## T25 F27 硬上限（含原生工具路径）+ 批次 M
- [x] `maxDelegationsPerTurn`：拒绝超出上限的 `StartChildRun` 决策与 `delegate_to_subagent` 原生调用，注入汇报提示
- [x] `resolveMaxDelegationsPerTurn`（env `BUTLER_V5_MAX_DELEGATIONS_PER_TURN`，默认 2，0 关闭）接入 `runButlerLoop`
- [x] 单测：决策路径/原生路径各 1 条 + resolver 5 组；conversation-loop 31、butler 30 passed
- [x] 实测：cap=1 时 `startedTasks` 从 2 降为 1；发现并修复「只守决策路径会被原生工具绕过」
- [x] LingWen：最后保存时间 + 书架版本号；Playwright 4/4；typecheck、clean build 通过
- [x] 文档回填 spec §6.14；未提交（等待 owner 指令）

## T26 LingWen 历史版本并排 diff（批次 N）
- [x] 前端手写行级 LCS diff：左=历史版本、右=当前正文（含未保存改动），删除行 `diff-del`、新增行 `diff-add`、对侧占位对齐
- [x] 顶部 `+N 行 / -M 行` 汇总；超过 2000 行截断提示；`≤600px` 单列
- [x] 「对比当前 / 退出对比」按钮，恢复与关闭预览保留，恢复后退出对比
- [x] 验证：typecheck 通过、clean build exit 0；Playwright 14/14；390px 单列且无横向溢出；数据零污染（6 版本、1 章节）
- [x] 文档回填 spec §6.15；未提交（等待 owner 指令）

## T27 LingWen 独立写作统计页 `/stats`（批次 O）
- [x] 概览卡 4 张（作品/章节/总字数/今日字数÷日目标 + 封顶进度条）
- [x] 近 14 天柱状图：今天高亮、峰值标注、全 0 空态、不除零
- [x] 作品对比：并发拉单书 stats，按总字数降序，横向条归一化
- [x] 本月小结：累计/活跃天数/最佳日/连续天数（90 天窗口回溯）
- [x] 书架「写作统计」入口 + 页面「返回书架」
- [x] 验证：typecheck 通过、clean build exit 0；Playwright 21/21；390px 无溢出；数据零写操作
- [x] 文档回填 spec §6.16；未提交（等待 owner 指令）

## T28 章节状态 draft/final（批次 P）+ F28/F29
- [x] `normalizeChapterStatus` 纯函数 + PATCH 非法 400 不落库 + GET 空值输出 draft + 新建默认 draft
- [x] UI：草稿/定稿徽章（stopPropagation、PATCH、就地更新、notice）+「只看未定稿」筛选（不清空编辑器）
- [x] `tests/chapter-status.test.mjs` 4 条；`pnpm test` 15/15；typecheck/build 通过
- [x] F28 `run_command` 拒绝文案补「改用 edit_file」指引 + 子代理提示第 12 条（禁内联脚本打补丁、被拒不重试）
- [x] F29 修复 F21 遗留的 `read_file` 64KiB 契约断言 → 4MiB；契约 48 + prompt 2 = 50 passed
- [x] Playwright 18/18（徽章切换、筛选、编辑器保留、既有按钮回归）；4522 与 3210 已重启加载
- [x] 文档回填 spec §6.17；未提交（等待 owner 指令）

## T29 定稿进度（批次 Q）
- [x] `listBooks()` LEFT JOIN 聚合 chapterCount / doneChapterCount，原字段保留
- [x] `GET /api/books/[id]/stats` 增加 doneChapterCount
- [x] 书架书卡「定稿 x / y 章」+ 进度条（不除零、封顶 100%）；`/stats` 对比行补定稿数
- [x] `tests/book-progress.test.mjs` 2 条；`pnpm test` 17/17；typecheck、clean build 通过
- [x] Playwright 12/12（0/1 → 1/1 → 恢复 0/1，演示数据复原）
- [x] 文档回填 spec §6.18；未提交（等待 owner 指令）

## T30 单章导出（批次 R）
- [x] `buildChapterExport`（md/txt 首行、空标题/空正文兜底、filename 编码）
- [x] `GET /api/chapters/[id]/export`：400/404、Content-Type、Content-Disposition
- [x] 编辑区「导出本章 MD」链接（download）
- [x] `tests/chapter-export.test.mjs` 6 条；`pnpm test` 23/23；typecheck、clean build 通过
- [x] curl 与 Playwright 6/6 验证；演示数据零写入
- [x] 文档回填 spec §6.19；未提交（等待 owner 指令）

## T31 阅读模式（批次 S）+ F30
- [x] 阅读模式：全屏只读覆盖层、上下章（原始顺序）、首末章禁用、Esc/关闭、≤600px 适配
- [x] 补一轮修复：切章复用 `handleSelectChapter` 的未保存确认，取消不切换
- [x] F30 `LONG_RUNNING_COMMAND_TIMEOUT_MS` 120s → 180s，同步 tool-boundary 断言（9 passed）
- [x] 验证：typecheck 通过、clean build 产物完整（exit 124 挂起属已知）；Playwright 17/17；临时书已删除
- [x] 文档回填 spec §6.20；WFXM 已推送，LingWen 因代理抖动待重试推送

## T32 工作台全局命令面板（批次 T）
- [x] 经 Web 对话新增「命令」按钮 + Cmd/Ctrl+K 面板：遮罩/Esc 关闭、搜索过滤、↑↓+Enter、hover 选中、空态、无章节置灰
- [x] 12 条命令复用既有处理函数（新建/保存/历史版本/检查/润色/导出本章/导出 JSON/阅读/专注/设置/统计/返回书架），未新增后端
- [x] 修复首版 ↑↓ 失效：命令 useMemo 依赖未 memo 化函数 → 每次渲染重置选中项；改用 handlersRef + 重置 effect 依赖 `[paletteOpen, paletteQuery]`
- [x] 验证：typecheck 通过、clean build 产物完整（exit 124 属已知）；Playwright 15/15；390px 无溢出；演示数据零写入
- [x] 文档回填 spec §6.21；未提交（等待 owner 指令）

## T33 书架排序 + 最近编辑时间（批次 U）
- [x] `listBooks({ sort })`：updated/created/title/words 白名单 ORDER BY + wordCount/lastEditedAt 聚合（0 章节回落 books.updated_at）
- [x] `GET /api/books?sort=`：非法值 400，合法值透传；默认 updated
- [x] 书架排序下拉 + localStorage 记忆 + 书卡「最近编辑」与「N 篇 · M 字」；定稿进度保留
- [x] `tests/book-sort.test.mjs` 3 条；`pnpm test` 26/26；typecheck、clean build 通过
- [x] curl 四种排序 + 400 分支；Playwright 12/12（含刷新记忆、搜索回归、390px）；演示数据零写入
- [x] 文档回填 spec §6.22；未提交（等待 owner 指令）

## T34 全书查找替换（批次 V，口语折中需求）
- [x] `src/lib/find-replace.js`：纯函数命中统计/替换/片段 + 只读预览 + better-sqlite3 事务替换（先快照后更新，异常整体回滚）
- [x] `POST /api/books/[id]/find-replace`：preview/replace 两模式、confirm:true 强制二次确认、400/404
- [x] `/books/[id]/find-replace` 页面：预览清单+片段高亮、替换全部→确认→结果提示、替换后刷新预览；工作台工具栏入口
- [x] `tests/find-replace.test.mjs` 6 条；补一轮修正 1 条写错的期望值；`pnpm test` 31/31；typecheck、clean build exit 0
- [x] API 13 项 + Playwright 12/12；临时书创建/验证/删除，演示数据零改动
- [x] 文档回填 spec §6.23，并记录新缺陷候选 F31（重复派发已完成任务）/F32（预算耗尽、测试红着收工）/F33（面板位置偏离）
- [x] 未提交（等待 owner 指令）

## T35 F31 重复派发拦截 + F32 门禁红灯自动续跑
- [x] F31 `delegation-dedupe.ts`：审计尾部读取（512KiB/200 条）+ token/bigram 相似度（默认阈值 0.45）+ 同会话已完成才拦截 + 返工意图放行 + env 开关/阈值
- [x] F31 接入 `tools.ts` 派发前守卫：拒绝时写 `rejection` 审计并返回可执行指引
- [x] F31 真实审计回放：原任务 vs 重复派发相似度 62.6%，现可拦截；新任务/跨会话/返工放行；单测 9 条
- [x] F32 `dev-quality-gate`：`enrichSubagentDevReplyWithVerify` / `shouldAutofixDevFailure` / `buildDevVerifyFixTask` / env 开关；worker 门禁红时自动续跑一轮，仍红则标记失败
- [x] F32 端到端：4523 临时实例 + `DEV_VERIFY_CMD=["false"]` → 日志 `starting one auto-fix round`，最终回复 `测试：✗`，临时工作区已删
- [x] 回归：相关 87 tests passed；全仓 typecheck 通过；4522 已重启
- [x] 文档回填 spec §6.24；未提交（等待 owner 指令）

## T36 全书 Markdown 导出（批次 W，口语折中需求）
- [x] `src/lib/book-export.js`：`escapeMarkdownBody`（先转义反斜杠再按行处理行首 `#`/`>`/`|`/列表/有序列表）+ `buildBookExport`（md 书名 H1、每章 H2、转义正文、末尾统计；txt 不转义；非法 format 回落 md；文件名 encodeURIComponent）
- [x] `repo.getBookExport`：`getBook` + `listChapters`(seq ASC,id ASC) + `countWords` 汇总，查不到返回 undefined
- [x] `/api/books/[id]/export` 改薄壳：400/404/500 + `Content-Disposition filename*=UTF-8''<书名>.md|txt`
- [x] 工作台工具栏「导出整书」按钮（位于导出 JSON 之后、查找替换之前）
- [x] `tests/book-export.test.mjs` 6 条；`pnpm test` 37/37；typecheck、clean build 通过
- [x] API 实测：乱序 seq 2→1→3 排序正确、转义生效、统计段、txt、非法 format、404/400、响应头与文件名；临时书已删除
- [x] Playwright 16/16（1440px/390px 下载、既有入口保留、无横向溢出）
- [x] 文档回填 spec §6.25，记录新缺陷候选 F35（同轮并发重复派发，F31 只拦已完成）；未提交（等待 owner 指令）

## T37 F35 执行中重复派发拦截 + LingWen 导出结构行转义（批次 X）
- [x] `delegation-dedupe.ts`：`findInFlightDuplicateInAudit`（同会话 + 无 completion + 30 分钟窗口）、`findRecentDuplicate`（单次尾部读取，in-flight 优先）、`formatInFlightRejection`（含相似度/派发时长/返工出口）
- [x] `tools.ts`：分发守卫改用 `findRecentDuplicate`，审计 reason 区分 `duplicate-in-flight` / `duplicate-of-completed`
- [x] 单测新增 6 条（执行中命中、已完成不误判、窗口过期可重试、返工与开关放行、临时审计文件优先 in-flight、文案）
- [x] 测试隔离：tools / wechat-dev-delegate / wechat-dev-session-chain / wechat-inbound-butler 3 用例 / acceptance dev-delegate-approval 使用临时 `BUTLER_V5_SUBAGENT_AUDIT_PATH`
- [x] 修复 2 处历史过期断言：sandbox-arch 改按 `writeTextToWorkspace` 切片；main-chain 回复断言改 `hello.txt`（stash 复跑确认与 F35 无关）
- [x] 全仓 `pnpm test` 302 文件通过 / 1 跳过，2630 passed / 4 skipped；typecheck 全 workspace Done
- [x] 4522 重启后真实对话：同义二次派发被 `duplicate-in-flight:95%` 拦截，`startedTasks=1`
- [x] LingWen（经对话）：`escapeStructuralLine` 覆盖 `---`/`===`/`***`/`___`/`- - -`/``` /`~~~`，缩进与统计段保持；新增 3 条单测 → `pnpm test` 40/40
- [x] LingWen 验证：typecheck、clean build 通过；curl 8 项转义断言；Playwright 16/16；临时书已删除
- [x] 文档回填 spec §6.26；未提交（等待 owner 指令）

## T38 Markdown 导入拆章（批次 Y，口语折中需求）
- [x] `src/lib/book-import.js`：`parseMarkdownBook`（首个 H1 作书名、H2 拆章、H3 及以下保留进正文、无 H2 整篇一章、书名/章名兜底、丢弃导出统计段、章标题剥「第 N 章」前缀）+ `unescapeMarkdownBody`
- [x] `repo.createBookWithChapters`：单事务建书 + 章节，seq 按顺序、word_count 走 `countWords`；`createChapter` 支持可选 `wordCount`
- [x] `/api/books/import/markdown` 薄路由：JSON 校验、空 markdown 400、解析/落库异常 400/500、成功 201 `{id, chapterCount}`
- [x] 书架「导入 Markdown」按钮 + 隐藏文件框 + 成功提示刷新列表 + 失败提示 + 导入中禁用
- [x] `tests/book-import.test.mjs` 9 条（多章、无 H2、空标题、无 H1、空文件、超长正文、反转义恒等、导出→导入往返、0 章往返）；`pnpm test` 49/49
- [x] 验证：typecheck、clean build 通过（新增路由）；curl 往返（book1 导出→导入章数/标题/正文/字数一致）与边界（无 H2/空标题/只有标题/空白/超长）全部符合预期
- [x] Playwright 21/21（1440px + 390px：入口、导入提示、列表刷新、工作台两章与正文载入、既有入口保留、无横向溢出）；临时数据已删除
- [x] 文档回填 spec §6.27；未提交（等待 owner 指令）

## T39 导入预览 + 拆章级别（批次 Z，口语折中需求）
- [x] `book-import.js`：`normalizeHeadingLevel`（仅 2/3，缺省 2）、`parseMarkdownBook` 支持 `headingLevel=3`（H3 拆章、H2 行/前置内容并入正文、无 H3 退回一章）、`previewMarkdownImport`（复用解析，返回书名/章数/前 3 章标题）
- [x] 新增 `POST /api/books/import/markdown/preview`：只解析不落库，非法 headingLevel 400；导入路由接受 headingLevel
- [x] 书架流程：选文件 → 预览面板（文件名/书名/章数/前 3 章标题）→ 切 H2/H3 重新预览 → 确认导入才落库；取消关闭且不写；失败可重新预览
- [x] 单测 +5 条（H3 拆章与前置归属、无 H3 退回、级别校验、默认 2 级等价与往返不变、preview 无副作用）；`pnpm test` 54/54
- [x] 验证：typecheck、clean build 通过；curl 覆盖预览不落库、H3 导入 3 章、无 H3 退回、非法级别 400、默认 2 级往返全等；临时书已删除
- [x] Playwright 25/25（1440px + 390px：预览/切级/取消/确认/工作台 3 章/无横向溢出）；临时数据已删除
- [x] 文档回填 spec §6.28；未提交（等待 owner 指令）

## T40 作品复制（批次 AA，口语折中需求）
- [x] `src/lib/book-copy.js`：`generateCopyName`（副本/副本 2…/空名兜底）、`duplicateBook` 单事务（书字段 + 章节 + 大纲 + 设定，不复制版本/统计/日志，outline_id 重映射）、`NotFoundError`
- [x] `POST /api/books/[id]/duplicate`：400/404/500/201；**首轮漏 `initDb()`，第二轮对话指出后修复**
- [x] 书架书卡「复制」按钮 + confirm + toast + 刷新列表
- [x] `tests/book-copy.test.mjs` 6 条；`pnpm test` 60/60
- [x] 验证：typecheck、clean build 通过；curl 覆盖两次复制命名、字段/章节/大纲/设定一致、改删副本章不影响原书、404/400；副本已删除
- [x] Playwright 21/21（1440px + 390px：复制按钮、toast、列表刷新、副本工作台 1 章、既有入口保留、无横向溢出）；副本已删除
- [x] 文档回填 spec §6.29，记录「子代理预算耗尽跳过 build」观察；未提交（等待 owner 指令）

## T41 写作统计 CSV 导出（批次 AB，口语折中需求）
- [x] `src/lib/stats-csv.js`：`buildDailyStatsCsv`（BOM、CRLF、补零、升序、RFC4180 转义）、`parseDaysParam`（1–365，空值默认 30）、`escapeCsvField`
- [x] `GET /api/stats/export?days=N`：复用 `repo.dailyWordCounts`、非法 400、`Content-Disposition: lingwen-stats-{days}days.csv`
- [x] `/stats` 页「导出 CSV」按钮：blob 下载、导出中禁用、失败可见提示、390px 不溢出
- [x] `tests/stats-csv.test.mjs` 6 条；`pnpm test` 66/66
- [x] 验证：typecheck、clean build 通过；curl 覆盖 30/7 天行数、BOM、升序、文件头、非法 days 400、与 `/api/stats/daily` 逐日一致
- [x] Playwright 14/14（1440px + 390px：按钮、下载文件名、BOM、30 行、升序、返回书架、无横向溢出）
- [x] 文档回填 spec §6.30，记录新缺陷候选 F36（父代理声称派发但 0 工具调用仍未纠正）；未提交（等待 owner 指令）

## T42 F36 委派声明守卫补口径（含 Respond 路径）
- [x] `looksLikeDelegationClaim()`：目标词（子代理/执行代理/developer/后台）+ 动作词（已派/已交给/已委派/派给/交给/让…动手·开工·执行·处理·去做/安排…动手）
- [x] 纯文本分支与结构化 `Respond` 分支共用守卫与提示文案，均要求 `delegations === 0`，真实派发后不再误纠正
- [x] 单测新增 4 条；`conversation-loop.test.ts` 34 passed
- [x] 相关回归 4 文件 36 passed；全仓 typecheck Done；全仓 `pnpm test` 302 文件通过 / 1 跳过，2633 passed / 4 skipped
- [x] 4522 已重启加载修复；文档回填 spec §6.31；未提交（等待 owner 指令）

## T43 长程记忆 v1（批次 AC，核心能力转向）
- [x] `src/lib/chapter-context.js`：`selectChapterContext` 纯函数（上一章结尾 2000 字 / 更早章节摘要 200 字、无摘要回退正文开头 / 设定 20×300 / 大纲 / 衔接 600 / 任务），输出 blocks、promptText、totalChars、stats
- [x] `src/lib/chapter-summary.js`：`clipSummary`（≤200 字）+ 摘要 prompt
- [x] `POST /api/chapters/[id]/summary`（空正文 400、LLM 未配置 400、落库并写 llm_logs）；`GET /api/chapters/[id]/context`（只读预览）
- [x] generate 路由改用 `selectChapterContext`，与预览共用逻辑
- [x] 工作台：本次上下文展开区、生成摘要按钮、无摘要标记、生成后自动补摘要；`Chapter` 类型补 `summary`
- [x] 单测 2 文件新增；`pnpm test` 76/76；typecheck、clean build 通过
- [x] API 实测：前情含上一章结尾暗号、无摘要回退、预览只读、摘要两次覆盖落库 ≤200 字、空章 400；临时书已删除
- [x] Playwright 15/15（1440px + 390px：上下文展开/字符数/结尾内容/收起、摘要按钮与落库、无横向溢出）
- [x] 文档回填 spec §6.32；未提交（等待 owner 指令）

## T44 上下文块可勾选/排除（批次 AD，延续「记得住」）
- [x] `chapter-context.js`：`EXCLUDABLE_BLOCK_KEYS` + `normalizeExcludeKeys`（数组/逗号串、去重、非法忽略）；`selectChapterContext` 支持 `excludeKeys`，只过滤 blocks/promptText，stats 不变，title/task 不可排除
- [x] `GET /api/chapters/[id]/context` 支持 `exclude`（含重复参数）；`POST /api/chapters/[id]/generate` body 支持 `exclude`（数组/逗号串），共用归一函数
- [x] 工作台：5 个固定勾选框、即时重预览（Abort + seq 防覆盖）、「已排除 N 块 · 当前 X 字」、生成带 exclude、390px 不溢出
- [x] 新增 `tests/chapter-context-exclude.test.mjs` 11 条；`pnpm test` 87/87；typecheck、clean build 通过
- [x] API 实测：953→164（bible+previous）、非法/受保护 key 无影响、重复参数等价、生成 prompt 与预览完全一致（212 字）；临时书已删除
- [x] Playwright 33/33（1440px + 390px：勾选/字数变化/标题任务保留/生成 body/无横向溢出）
- [x] 文档回填 spec §6.33；未提交（等待 owner 指令）

## T45 选中片段改写（批次 AE，转向「改得动」）+ 上下文面板 P3
- [x] `src/lib/polish-prompt.js`：`normalizePolishSelection`（trim / 超 4000 抛错 / before·after 截 500）、`buildPolishPrompt`（整章 / 片段两套 prompt）、`estimatePolishMaxTokens`
- [x] polish 路由接 `selection/before/after`，selection 校验先于 LLM 配置校验；llm_logs 记实际 prompt
- [x] 工作台：有选区按钮变「润色选中」、请求带选区上下文、预览标题区分、应用按区间回填并校验失效、整章模式不变
- [x] P3：删重复状态行；请求中显示「已排除 N 块 · 当前 更新中…」
- [x] 新增 `tests/polish-selection.test.mjs` 5 条；`pnpm test` 92/92；typecheck、clean build 通过
- [x] API 实测：片段 prompt 含三块且无整章正文、整章回归、5000 字 400、超长上下文截断；临时书已删除
- [x] Playwright 16/16（选区→预览→区间回填→撤销→全文回归）+ 5/5（更新中/单一状态行）
- [x] 文档回填 spec §6.34；未提交（等待 owner 指令）

## T46 F37 落盘核对（闭环缺陷：声称已改但代码未变）
- [x] `buildWorkspaceEvidence`：解析 `write_file@N: wrote <path>` / `edit_file@N: edited <path>`，统计次数、文件去重并限 8 个、附 run_command 次数
- [x] 回复含「已修改/已补齐/已落地/已修复/改动文件/改动清单」但 0 次写入 → 追加矛盾警示
- [x] `collectGitEvidence`：git status --short + diff --stat（4s 超时、失败静默），完成回复自动附加
- [x] 单测 4 条；`subagent-worker.test.ts` 25 passed；typecheck 通过；4522 重启加载
- [x] 文档回填 spec §6.35；未提交（等待 owner 指令）

## T47 从本章提取设定建议（批次 AG）+ F37 实测
- [x] `src/lib/bible-extract.js`：`buildBibleExtractPrompt` + `parseBibleCandidates`（容错解析、分类别名、长度截断、按标题去重、过滤已有）
- [x] `POST /api/chapters/[id]/extract-bible`：空正文 400 / 未配置 400 / 404 / 非 JSON 502，返回 candidates + skippedDuplicates，不落库
- [x] 工作台设定集面板：提取按钮、候选勾选（默认全选）、「加入设定集（N）」逐条入库、空态提示
- [x] 新增 11 条单测；`pnpm test` 103/103；typecheck、clean build 通过
- [x] API 实测：4–5 条候选（分类合法、长度受限、含正文实体、不含已有）、二提无重复、空正文 400、404/400；临时书已删除
- [x] Playwright 10/10（候选/全选/取消联动/只加勾选数/清空/二提无重复/390px 无溢出）
- [x] F37 实测：本轮完成回复自动带「落盘核对 + git status + diff --stat」
- [x] 文档回填 spec §6.36；未提交（等待 owner 指令）

## T48 设定集条目编辑（批次 AH）
- [x] `src/lib/bible.js`：`normalizeBiblePatch`（子集/trim/长度限制/未知 key 忽略）
- [x] `repo.js` 新增 `getBible/updateBible`；`PATCH /api/bible/[id]`（400/404/成功返回 item）
- [x] 设定集每条「编辑/保存/取消」就地编辑，保存刷新 + 「已保存」，空标题前端拦截
- [x] 新增 14 条单测；`pnpm test` 117/117；typecheck、clean build 通过
- [x] API 实测：部分更新、4 类 400、404、未知 key；临时书已删除
- [x] Playwright 9/9（编辑保存/刷新持久/取消不发请求/空标题拦截/390px）
- [x] 文档回填 spec §6.37；未提交（等待 owner 指令）

## T49 设定按本章相关性注入（批次 AI）
- [x] `chapter-context.js`：`rankBibleItems`（标题命中次数稳定排序）+ `buildRelevanceText` + `findOutlineForChapter` 统一查找（outlineId → seq 回落）
- [x] `stats` 新增 bibleTotal/bibleIncluded/bibleMentioned/bibleOmitted；exclude bible 时 included/mentioned 归 0
- [x] 工作台上下文面板「设定 x/y 条 · 其中 n 条与本章相关」，390px 可换行
- [x] 新增 5 条单测；`pnpm test` 122/122；typecheck、clean build 通过
- [x] API 实测：30 条中第 25 条命中前移、对照项替换生效、exclude/空库口径正确；临时书已删除
- [x] Playwright 5/5（面板统计与接口一致、预览含命中、1440/390 无溢出）
- [x] 文档回填 spec §6.38；未提交（等待 owner 指令）

## T50 设定改名同步替换全书（批次 AJ）
- [x] `src/lib/bible.js`：`replaceAllCount` + `collectRenameChanges`（字面量/非重叠/空旧名安全）
- [x] `PATCH /api/bible/[id]` 支持 `replaceInBook`：仅标题变化 + true 才替换章节正文/标题与大纲标题/摘要
- [x] 设定更新 + 替换 + 正文快照同事务；章节正文改动写 `chapter_revisions`（source=manual）并重算字数
- [x] 返回 `{ item, replaced: { chapters, outlines, occurrences } }`；非布尔 400、不存在 404、空标题 400
- [x] 前端勾选框（标题变化才出现、默认不勾）+ 「已保存，替换 N 处」；取消零请求
- [x] 新增 7 条单测；`pnpm test` 129/129；typecheck、clean build 通过
- [x] API 实测：命中计数 9、bible 其它条目/另一本书隔离、无 flag 零改动、404/400/400；临时书已删除
- [x] Playwright 14/14（勾选保存提示、取消不发请求、390 无溢出）
- [x] 文档回填 spec §6.39；未提交（等待 owner 指令）

## T51 设定覆盖体检（批次 AK）
- [x] 新增 `src/lib/bible-coverage.js`：`summarizeBibleCoverage` 复用 `countOccurrences`，统计正文/章节标题/大纲标题/摘要覆盖
- [x] `GET /api/books/[id]/check` 增加 `stats.bibleUsed/bibleUnused` 与 `bibleCoverage`（≤100 条），未使用时追加 warn
- [x] 体检面板「设定覆盖」统计 + 「未使用的设定」列表（≤10 条 + 还有 N 条）+ 全命中/空态文案
- [x] 新增 8 条单测；`pnpm test` 137/137；typecheck、clean build 通过
- [x] API 实测：2 使用/1 未使用、排序与计数正确；全使用 warn 消失；无设定/空书边界正常；404/400 正确；临时书已删
- [x] Playwright 14/14（1440 未使用→全使用切换、390 无溢出、原有功能保留）
- [x] 修正「共 N 条，其中 M 条」文案与未使用常量；删除临时自测脚本
- [x] 文档回填 spec §6.40；未提交（等待 owner 指令）

## T52 设定集搜索与分类筛选（批次 AL）
- [x] 新增 `src/lib/bible-filter.js` + `.d.ts`：`filterBibleItems`（三字段包含、大小写不敏感、分类全等、可叠加）与 `collectBibleCategories`
- [x] 新增 `tests/bible-filter.test.mjs` 12 条；`pnpm test` 149/149
- [x] 设定列表上方搜索框 + 分类下拉 + 「显示 x / y 条」+ 空态「没有匹配的设定」+「清空筛选」
- [x] 编辑中条目固定显示；删除/保存后计数实时更新；只影响展示不改数据
- [x] typecheck、clean build 通过；3210 已重启新构建
- [x] Playwright 15/15（标题/内容搜索、分类、叠加空态、清空、删除计数、编辑固定、390 无溢出）
- [x] 临时书已删除，book1/book2 未触碰；文档回填 spec §6.41；未提交（等待 owner 指令）

## T53 大纲保存保留 id（批次 AM）
- [x] `repo.js` `replaceOutlines` 按 id 增量更新（归属校验、跨书 id 按新增、status 缺省保留、未提交项删除、事务）
- [x] `outline/route.ts` 手工模式保留合法正整数 id；generate 分支不变
- [x] `page.tsx` 保存大纲 POST body 带 `id: row.id ?? null`
- [x] 新增 `tests/outline-replace.test.mjs` 6 条；`pnpm test` 155/155；typecheck、clean build 通过
- [x] API 实测：id 不变、章节 outlineId 不悬空、批量建章 skipped=1、跨书/不存在/非法 id 按新增、旧入参兼容、404/400
- [x] Playwright 11/11：编辑保存后 id/关联/「已建章」保持，二次保存稳定；390 未涉及
- [x] 删除遗留 `scripts/verify-outline-id.mjs`；临时书已删；文档回填 spec §6.42；未提交（等待 owner 指令）

## T54 大纲改名同步章节标题（批次 AN）
- [x] `replaceOutlines` 增加 `options.syncChapterTitles`：仅按 id 更新且标题变化时联动章节标题，`book_id + outline_id` 双条件，回写 `syncedChapters`
- [x] `outline/route.ts` 只认布尔 true，响应增加 `syncedChapters`；generate 分支不变
- [x] 编辑态勾选框「同时更新已建章节的标题」（默认不勾、草稿置灰、取消不请求）；提示区分同步数并刷新章节
- [x] 新增 `tests/outline-sync-chapters.test.mjs` 5 条；`pnpm test` 160/160；typecheck、clean build 通过
- [x] API 实测：同步 1 章、id/outlineId 不变；未改名/未关联/跨书章节不受影响；只改摘要、未勾选、字符串 true 均不同步；删除条目不参与；404/400
- [x] Playwright 15/15（取消无请求、默认不勾、提示与章节即时更新、不勾保持旧名、390 无溢出）
- [x] 临时书已删除；文档回填 spec §6.43；未提交（等待 owner 指令）

## T55 F39 改动后未复跑门禁（提示 + 运行期兜底）
- [x] `buildChildSystemPrompt` 新增 3 条：回读最终请求体、最后一次改动后必须重跑门禁、起服务先读 scripts 不猜端口且临时文件放 /tmp
- [x] 新增 `isGateCommand` / `buildPostChangeGateWarning`：按真实工具结果判断「最后一次写入后是否有成功门禁」，无则在回复末尾追加「门禁核对」
- [x] 新增/补充单测 9 条（prompt 4 + worker 5）；`pnpm test` 全仓 2641/2641、`pnpm typecheck` 通过
- [x] 顺带修 3 个真实日期漂移测试（weekly-digest / durable-memory-store / delegation-dedupe，只改测试锚点）
- [x] 4522 已重启；实测子代理额度耗尽未跑门禁时自动出现门禁核对且如实声明未完成
- [x] 文档回填 spec §6.44；未提交（等待 owner 指令）

## T56 设定集别名（批次 AO）
- [x] `db.js` bible 表新增 aliases 列 + PRAGMA 探测补列迁移（幂等、不丢数据）
- [x] 新增 `src/lib/bible-aliases.js`：parseAliases / normalizeAliases / withAliases / aliasesToColumn
- [x] `repo.js` addBible/updateBible 支持 aliases；`chapter-context.js` 相关性评分与设定块展示别名；`bible-coverage.js` 别名命中计入覆盖统计
- [x] POST/PATCH 接受数组或分隔串、非法 400；GET/POST/PATCH 响应统一 aliases: string[]
- [x] UI：新增/编辑表单别名输入、列表「（别名：…）」、搜索支持别名、搜索框文案补别名
- [x] 新增 `tests/bible-aliases.test.mjs` 15 条；`pnpm test` 175/175、typecheck、clean build 通过
- [x] API 实测：数组/分隔串/PATCH 只传 aliases/超长 400；上下文预览含别名；覆盖体检仅别名命中计使用；book1/book2 数据不变
- [x] Playwright 8/8：新增/编辑回填/保存/搜索新旧别名/390 无溢出；临时书已删除
- [x] 文档回填 spec §6.45；未提交（等待 owner 指令）

## T57 删除大纲条目解除章节关联（批次 AP）
- [x] `replaceOutlines`：同事务内 `doomed` 删除后 `UPDATE chapters SET outline_id = NULL WHERE book_id = ? AND outline_id IN (...)`，changes 回写 `options.detachedChapters`（事务返回 `{syncedChapters, detachedChapters}`）
- [x] `outline/route.ts`：手工与 LLM 生成两分支响应均带 `detachedChapters`，数值兜底 0
- [x] `page.tsx`：大纲行「删除」按钮（落库行 confirm、草稿行直接移除、seq 重排、编辑态退出）；保存提示拼接解除数并刷新章节；AI 生成后同步提示
- [x] 新增 `tests/outline-delete-detach.test.mjs` 3 条；`pnpm test` 178/178、typecheck 通过、clean build exit 0
- [x] curl 临时书（106/107）：删除 2 条 → detachedChapters=2、章节正文/标题保留且 outlineId=null；书 B 不受影响；临时书已删除
- [x] Playwright 8/8（1440 删除→保存提示/章节保留/刷新持久化；390 tab 复测、overflow=0）
- [x] 3210 已用新构建重启；文档回填 spec §6.46；未提交（等待 owner 指令）

## T58 全书查找替换扩展（批次 AQ）
- [x] `find-replace.js` 预览扩展章节标题/大纲 title+summary/设定 title+content+aliases，新增 grandTotal；旧字段语义不变
- [x] `replaceBookText` 同事务新增三类 UPDATE（book_id 条件、changes≠1 回滚），正文命中章节才写快照；别名替换去重并剔除与新标题相同项
- [x] message 兼容：无新区块命中时保持旧文案，否则追加四类统计
- [x] `find-replace/page.tsx` 摘要/三分区/确认文案/按钮按 grandTotal 展示
- [x] 新增 `tests/find-replace-scope.test.mjs` 6 条；`pnpm test` 184/184、typecheck 通过、clean build exit 0
- [x] curl 临时书 111：预览 8（2/1/2/3）、替换四类更新、revisions=1、复查归零；已删除
- [x] Playwright 9/9（摘要/分区/390 overflow=0/确认替换/旧词归零）；临时书 112/113 已删除
- [x] 3210 已用新构建重启；文档回填 spec §6.47；未提交（等待 owner 指令）

## T59 导出 Word（DOCX，批次 AR）
- [x] 新增 `src/lib/book-docx.js`：手写 stored ZIP（CRC32/local/central/EOCD）+ 最小 OOXML（书名/类型/简介/章节标题/按行正文/统计/A4 sectPr），XML 转义与控制字符剔除
- [x] `export/route.ts` 支持 `format=docx` 二进制响应；md/txt 与未知回落不变
- [x] 工作台新增「导出 Word」链接
- [x] 新增 `tests/book-docx.test.mjs` 5 条；`pnpm test` 189/189、typecheck 通过、clean build exit 0
- [x] 真实下载校验：2280 B、zipfile.testzip 通过、python-docx 打开 9 段与原文一致；临时书已删除
- [x] Playwright 7/7（1440/390 链接、接口 200/Content-Type/PK 头、overflow=0）
- [x] 3210 已用新构建重启；文档回填 spec §6.48；未提交（等待 owner 指令）

## T60 导出附录：大纲 + 设定集（批次 AS）
- [x] `getBookExport` 返回 outlines/bible，并同步 JSDoc @returns（owner 门禁发现 TS2339 后回对话修复）
- [x] `book-export.js`：`(input, format, options)` + `outlineEntryLines`/`bibleEntryLines` 共用口径；md/txt 附录在统计段之前，默认关闭
- [x] `book-docx.js`：`(input, options)` 追加加粗附录标题与条目段，默认输出不变
- [x] `export/route.ts` 解析 `include=outline,bible`
- [x] 工作台两个复选框 + 三个导出链接与「导出整书」拼参
- [x] 新增 `tests/book-export-appendix.test.mjs` 8 条；`pnpm test` 197/197、typecheck 通过、clean build exit 0
- [x] API 实测：默认 md 无附录；md/txt/docx 附录内容与统计末段正确，python-docx 读取一致；临时书已删除
- [x] Playwright 8/8（默认/勾选/取消/390）；3210 已重启
- [x] 文档回填 spec §6.49；未提交（等待 owner 指令）

## T61 设定改名同步设定集（批次 AT）
- [x] `collectRenameChanges` 增加 bible/selfId：标题/内容/别名逐条替换，别名去重并剔除等于最终标题项；self 条目标题不二次替换；occurrences 三部分合计
- [x] `bible/[id]/route.ts` 事务内更新 bible 行、changes≠1 回滚；replaced 增加 bible/bibleOccurrences/chapterIds；NO_REPLACEMENT 补齐
- [x] UI 勾选文案更新
- [x] 返工：改名后刷新章节与大纲；当前章在 chapterIds 时清自动保存 timer 并显式回写编辑器（防旧正文覆盖）
- [x] 新增 `tests/bible-rename-scope.test.mjs` 4 条；`pnpm test` 201/201、typecheck 通过、clean build exit 0
- [x] curl 临时书：replaced occurrences=10，两条设定/章节/大纲全量替换，跨书隔离；已删除
- [x] Playwright 9/9（编辑器回写、三处列表新名、提示、390）；3210 已重启
- [x] 文档回填 spec §6.50；未提交（等待 owner 指令）

## T62 导出 EPUB（批次 AU）
- [x] 抽出 `src/lib/zip-store.js`（crc32/buildStoredZip），book-docx 引用并删除重复实现，行为不变
- [x] 新增 `src/lib/book-epub.js`：mimetype 首条目、container/opf/nav/css/chapter-N/附录，复用 escapeXmlText 与附录条目函数
- [x] `export/route.ts` 新增 `format=epub`；工作台新增「导出 EPUB」
- [x] 新增 `tests/book-epub.test.mjs` 6 条；`pnpm test` 207/207、typecheck 通过、clean build exit 0
- [x] 真实 EPUB 校验：mimetype 首条目 stored/extra 空、OPF 3.0/urn:uuid/modified、manifest 6/spine 4、nav 与章节一致、转义正确；默认无附录；临时书已删
- [x] Playwright 8/8（链接/href/include/200/Content-Type/PK/390）；3210 已重启
- [x] 文档回填 spec §6.51；未提交（等待 owner 指令）

## T63 WFXM F40/F41（门禁补跑 + 前端检查清单）
- [x] F40 `shouldRunGateFollowup` + `buildGateFollowupTask`；worker 在 F32 之后补跑一次并重新 enrich，失败不判整单失败
- [x] F41a prompt 规则 16：JSDoc @returns 同步（防 TS2339）
- [x] F41b `isFrontendTask` + 规则 17 前端检查清单；`runChildLlm` 传入 task
- [x] 单测 5 条（目标文件 37 passed）；全仓 2646 passed / 5 skipped；typecheck 通过
- [x] 4522 已重启；文档回填 spec §6.52；未提交（等待 owner 指令）

## T64 卷/分册最小版（批次 AV）
- [x] `chapters.volume` 建表 + `ensureColumn` 老库迁移；repo create/update 支持 volume，list 自动带出
- [x] POST/PATCH 路由 `normalizeVolume`（trim、空串→null、未传不动）；JSON 快照导入导出与复制书保留卷
- [x] md/txt/docx/epub 四格式按卷变化插标题；md 有卷时章标题降 `###`；无卷输出逐字节不变
- [x] UI：「所属卷」输入框、切换同步、脏检查/自动保存/保存基线含 volume、列表 `.volume-heading` 分组、新建/按大纲建章继承卷
- [x] 新增 `tests/volume-export.test.mjs` 7 条 + `tests/volume-repo.test.mjs` 2 条；`pnpm test` 216/216、typecheck、clean build 全通过
- [x] API/导出 29/29（含 epub spine 顺序、JSON 导入、复制书）；Playwright 9/9（1440 卷标题与保存更新、新建继承、390 无溢出）；临时书已清理
- [x] 文档回填 spec §6.53；未提交（等待 owner 指令；AU 亦未提交）

## T65 卷管理增强（批次 AW）
- [x] repo `renameVolume` / `setChaptersVolume`（事务、跨书跳过、空卷归一、刷新 updated_at）
- [x] batch 路由新增 `set-volume`（chapterIds 校验/上限、volume 仅 string/null）；新增 `PATCH /api/books/[id]/volumes`
- [x] UI：「批量设卷」按钮 + 卷标题「改名」按钮；命中当前章节时同步 editVolume/保存基线；`.volume-heading` 改为 flex
- [x] 新增 `tests/volume-manage.test.mjs` 2 条；typecheck、test 218/218、clean build 全通过
- [x] API 21/21、Playwright 12/12；临时书已清理，books 恢复 2 本；3210 已重启
- [x] 文档回填 spec §6.54；未提交（等待 owner 指令）

## T66 WFXM F45（子代理预算与工具名纠偏）
- [x] 拆分预算：迭代 20 轮 + 工具调用 40 次（新增 `MAX_CHILD_TOOL_CALLS`）
- [x] prompt 规则 4 与 tool-first 提示的 `list_files` 改为 `list_dir` / `read_file`
- [x] 更新 prompt 单测断言；受影响 3 个测试文件 71 passed；typecheck 通过
- [x] 4522 已重启；文档回填 spec §6.55；未提交（等待 owner 指令）

## T67 阶段收尾（2026-11-30）
- [x] 新增本目录 `README.md`：A1–A5 验收、M1–M5、45 项缺陷主题、清理记录、遗留移交
- [x] 删除死代码：`findRecentlyCompletedDuplicate`、`enrichSubagentDevReply`
- [x] 删除生成物 `tests/acceptance/scenarios/_analyze.md` 并写入 `.gitignore`
- [x] spec §6.56 + §7 收尾口径；PROGRESS / plans 索引 / HANDOFF 同步
- [x] 门禁：受影响 65 passed；typecheck exit 0；全量 2646 passed / 5 skipped
- [x] `spec.md` / `tasks.md` 冻结为历史记录；后续问题进入新阶段计划
