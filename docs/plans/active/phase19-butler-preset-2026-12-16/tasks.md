# Phase 19 — 实施任务清单

> 状态：待开工（2026-12-16）
> 设计：[`spec.md`](./spec.md)
> 主线：双轨收敛到 `ButlerRuntime` 单骨架（spec §1.3 / §8-Q1 已决）
> 约定：按 P19-0 → A → B → C → D → E → F → G → H 推进；每批完成即勾选，跑 `pnpm format:check`、`pnpm lint`、`pnpm typecheck`、`pnpm typecheck:scripts`、`pnpm audit:tests:ci`、定向测试。

---

## P19-0 基线与前置决策

状态：Done（2026-12-16）

- [x] 0.1 固化输入语料：把现有 rule-router、微信命令、intake 的用例汇总成一份可复用的输入集
  - 覆盖：49 条（控制面 11、项目 4、任务 11、审批 4、记忆 4、能力 2、内容 7、异常 6）
  - 位置：`apps/api/src/butler/__fixtures__/butler-command-corpus.ts`（数据文件，无断言）
- [x] 0.2 双轨可执行基线：同一份语料分别喂给 `ButlerRuntime`（fake model）与 legacy（`tryWechatInboundCommand` / `runButlerLoop`），锚定回复非空与路由分类
  - traces 不作为基线断言（属于实现细节，且日志格式会随 P19-C 调整）
  - 位置：`apps/api/src/butler/corpus-baseline.test.ts`（89 个断言用例）
  - legacy 分层：command 20 / loop 18 可执行；intake 4（入口层，`runButlerLoop` 不可直接对比）、skip 7（写盘或 spawn 命令）显式标注原因，留给 P19-H 隔离环境跑
- [x] 0.3 基线指标快照：rule 20 / agent 29 / 未迁移 15 / legacy command 20 / loop 18 / intake 4 / skip 7
  - 指标锚定在测试里，P19-A 迁移后逐条改为 rule 并更新快照
- [x] 0.4 Owner 决策 Q2/Q3/Q4（spec §8）已定：
  - Q2 按副作用分级：默认 `open`；门禁类（`beforeTool` 对 write/external 与审批校验）默认 `closed`，可单独覆盖
  - Q3 记忆全面候选化：`记住：…` 写 candidate + 回执编号，`/确认记忆` 或 sweeper 提升
  - Q4 放开 `read_file` / `list_dir`，但先补敏感文件拒绝清单、单文件大小上限、输出字符预算

**结论**：butler 轨仍有 15 条依赖入口层（`/config`、`/日志`、`/复盘`、`/周报`、`/详情`、`/转用例`、`/确认记忆`、`/set`、`/诊断`、`/切换`、`切到`、`继续`、`记忆候选`、`/纠错`、`/dev`）。P19-A 的目标是把它们迁进命令注册表，指标 `unmigrated` 应降到 0；确实该留在入口层的要写明理由。

**验收**：语料可一键跑两轨并锚定指标；Q2/Q3/Q4 有书面结论。文案级 diff 与 legacy 写盘类命令的隔离环境验证顺延到 P19-H。

---

## P19-A 统一命令注册表

状态：Done（2026-12-16）

- [x] A1 新增 `packages/runtime/src/butler/command-registry.ts`
  - `CommandSpec<TCtx, TOutcome> { id, priority, match(ctx) }`；注册表按 priority 升序、同值按声明顺序取第一条命中
  - 构造期拒绝重复 id；`resolve` 返回 `{ id, outcome }`，便于后续 trace 与迁移指标
  - 测试：`command-registry.test.ts`（优先级优先于声明顺序、空命中、重复 id 拒绝）
- [x] A2 迁移 `rule-router` 的全部 19 条规则到注册表；`matchButlerRule` 保留为兼容包装（既有测试未改）
  - 优先级 10–190 与迁移前 if 顺序一一对应；`name` 字段保持不变（trace 不变）
  - 导出 `BUTLER_RULE_COMMANDS` 作为后续 `/help` 生成与迁移进度的单一来源
- [x] A3 迁移 `apps/api/src/wechat/inbound-commands.ts` 的 13 个 `try*Command` 到注册表
  - 新增 `apps/api/src/wechat/inbound-command-registry.ts`：`INBOUND_COMMANDS`（priority 10–130，与迁移前数组顺序一致）
  - runtime 增加 `AsyncCommandSpec` + `resolveAsyncCommand`；`inbound-commands.ts` 退化为薄入口，调用方签名不变
- [x] A4 迁移 `runtime-provider.ts` 的 `preTurn` 逻辑
  - 改为 4 阶段表：`capability-command → butler-rule → channel-command → wechat-shortcut`
  - 阶段结果三态：`handled`（直接出站）/ `stop`（交给 rule）/ `null`（继续）
  - `CHANNEL_MEMORY_COMMAND` 例外收敛为 `isChannelMemoryCommand()` 显式声明
- [x] A5 `/help` 文案由注册表生成（单一来源）
  - runtime：`CommandHelp` + `renderCommandHelp()`；`RULE_HELP` 以注册表 id 为 key，`BUTLER_HELP_TEXT` 由它渲染
  - 渠道：新增 `apps/api/src/wechat/command-help.ts`（`CHANNEL_HELP` + `composeButlerHelp()`），preTurn 增加 `help-command` 阶段合成最终文案
  - `advertised: false` 用于隐藏同义斜杠别名（`/project`、`/remember` 回退条目）
  - 行为变化：`/help` 现在会展示 `/status [任务ID]`（原静态文案缺失），channel 命令的用户可见文案不变
  - runtime 测试里两处 `/详情`、`/确认记忆` 断言移到 app 层（渠道命令不再由 runtime 拥有）
- [x] A6 测试：命令语料表驱动 + 注册表顺序校验
  - `command-registry.test.ts`（优先级 / 重复 id / rule 表顺序）
  - `inbound-command-registry.test.ts`（13 条优先级与迁移前一致）
  - 既有 812 个 wechat + butler 用例全部通过，legacy 入口改查表后输出一致

**验收**：语料内所有命令的路由与回复与基线一致；新增一条命令只改注册表一个文件；记忆命令仍绕过 rule。

---

## P19-B Prompt 组装器

状态：Done（2026-12-16）

- [x] B1 新增 `packages/runtime/src/butler/prompt-builder.ts`
  - S0 身份与边界、S1 运行时上下文、S2 能力目录、S3 记忆块、S4 会话摘要、S5 行为契约
  - 每节带预算；组装顺序 `S0 → S5 → S1 → S2 → S3 → S4`（稳定段在前）
  - 超限按节裁剪（S4 保留尾部），写 `prompt:truncate:<id>` trace
- [x] B2 `butler-runtime.ts` 改为调用 builder，删除内联拼接与 `shanghaiNowLine`；读侧下沉到 `retrieval.ts` 后文件行数 1912 → 1912（未增长），`pi-task-runner.ts` 1576 → 1534
- [x] B3 覆盖优先级：项目 `.butler/prompts/butler.md` → 注入 `systemPrompt` → 默认；覆盖只作用于 S0/S5，运行时事实仍由 builder 生成
- [x] B4 `prompt-builder.test.ts`：分节预算、超限降级、S0/S5 稳定前缀、override 生效范围、能力目录
- [x] B5 语料对比：语料全部为确定性 rule/tool 路径，改造后 `corpus-baseline.test.ts` 与 `shadow-diff.test.ts` 仍全绿；文案级差异见 `diff-report.md`

**验收**：输出与基线等价（确定性路径 20/20 非空、无回归）；单节超预算被裁剪而非整段丢弃；稳定前缀两次组装一致（测试锚定）。`cache:read` 命中需真实 provider，留给部署观测。

---

## P19-C RunGuard 与 Hook

状态：Done（2026-12-16）

- [x] C1 新增 `packages/runtime/src/butler/hooks.ts`
  - `ButlerHook`：beforeTurn/afterRoute/beforeModel/beforeTool/afterTool/afterTurn/onError
  - `failPolicy`：默认 `open`；`beforeTool` 且 `sideEffect` 为 write/external 默认 `closed`，可逐 hook 覆盖
  - 超时（默认 2s）+ 每次生效写 trace（`hook:<name>:error|timeout|closed`）
- [x] C2 新增 `packages/runtime/src/butler/run-guard.ts`：并发冲突三态文案、终态重放（messageId + TTL + 容量上限）
- [x] C3 `preTurn` 改为内置 `before-turn` hook（外部选项签名不变），在 `handle` 外层统一跑 `afterTurn` / `afterRoute`
- [x] C4 `apps/api/src/butler/butler-hooks.ts`：垃圾检测 → `beforeTurn` 短路；审批疲劳 → `beforeTool` 门禁（cooldown 睡眠 / checklist 拒绝并回灌清单）
- [x] C5 loop guards：同名同参第二次调用直接拒绝（`tool:<name>:duplicate`）、单工具调用上限、工具输出字符预算、单调用超时
- [x] C6 测试：`hooks.test.ts`、`run-guard.test.ts`、`butler-runtime-tools.test.ts`（并发冲突 / 重放 / hook veto / 重复工具）

**验收**：三种并发文案由 `activeRunConflictReply` 统一产出并在 butler 轨可复现；hook 抛错按策略继续或阻断且 trace 可见。

---

## P19-D 工具面收敛与网关

状态：Done（2026-12-16）

- [x] D1 `tool-descriptor.ts`：`ButlerToolDescriptor`（sideEffect / layer / 预算 / 超时 / scopes / 摘要），24 条描述符
- [x] D2 `tool-gateway.ts`：拒绝清单 → 参数校验 → 单轮/单工具预算 → 超时 → 输出截断（头尾保留）
- [x] D3 `extraTools` 全量走网关（MCP、`send_wechat_file`、媒体、提醒、`skill`、`capability_manage`、`cache_clean`）
- [x] D4 只读工具迁入 `read-only-tools.ts`：`recall_history` / `recall_durable_memory` / `recall_document` / `recall_project_knowledge` / `get_current_time` / `summarize_today` / `read_file` / `list_dir`
  - 敏感清单（`.env*`、`*.pem`/`*.key`/`id_rsa*`、`.butler/credentials*` 等）、单文件 1MB 上限、输出预算
  - 工作区逃逸防护用 realpath，symlink 也拦
- [x] D5 写工具不入表：`write_file` / `edit_file` / `run_command` 在描述符与 `toolSpecs` 双重剔除
- [x] D6 测试：越权拒绝、单轮上限、超时、输出截断
- [x] D7 只读护栏测试：敏感文件、超大文件、点文件、绝对路径、symlink 逃逸

**验收**：工具面可枚举（一张描述符表）；不存在写工作区工具；未登记工具默认 `external` 且被门禁 hook fail-closed。

---

## P19-E 上下文与记忆单实现

状态：Done（2026-12-16）

- [x] E1 压缩逻辑抽到 `context-window.ts`（窗口折叠 + 滚动摘要 + 硬顶预算），`butler-runtime.ts` 只做调用；legacy `compactConversationHistoryWithLlm` 随 legacy 下线标记 deprecated
- [x] E2 降级顺序写死并注释：S3 记忆条数（recallLimit）→ S4 摘要截尾（maxSummaryChars）→ 折叠最旧轮次（maxPromptChars）→ 工具输出截断（gateway）
- [x] E3 记忆写入候选化：`记住：…` 调 `stageMemory` 写 candidate + 回执编号（去重命中返回相似记忆）；未注入时候选队列不可用提示；新增同会话投影节流 `summaryMinIntervalMs`（生产 10 分钟）
- [x] E4 recall 增加 `projectId` 口径并纳入缓存键；`session_search` 同口径
- [x] E5 测试：`context-window.test.ts`（折叠/截尾/硬顶）、`butler-runtime-tools.test.ts`（跨项目不串）

**验收**：长会话预算内保留最近上下文；记忆写入有节流与去重；压缩只剩一套实现。

---

## P19-F 入口收敛

状态：Done（2026-12-16）

- [x] F1 `channel-inbound.ts` 去掉 `engine` 分支，只走 `handleButlerInbound`；`legacy` 只打印一次兼容 warn
- [x] F2 `cli-run.ts` 改为 `butler.handle()` 薄包装（保留 `ButlerLoopResult` 返回形状），测试用 provider seam 注入
- [x] F3 `routes/inbound.ts` 响应形状未改（`shape: "legacy"` 契约保持）
- [x] F4 新增渠道级停用开关 `BUTLER_V5_CHANNEL_ROLLBACK`（固定停用文案，不装配 runtime），写入 `docs/ENV.md`；旧 `BUTLER_V5_*_ENGINE` 标注⛔兼容
- [x] F5 测试：wechat/slack/telegram 各只触发一次 `handle`；回滚开关生效

**验收**：所有用户输入只有一条执行路径；旧开关不再切换后端。

---

## P19-G P0 工具补齐

状态：Done（2026-12-16）

- [x] G1 `cancel_task`：端口新增 `cancel?`；running 走 `runner.pause({close:true})`（abort + 落 `closed`），非 running 直接置 `closed`，outcome `dropped`，不新增状态值
- [x] G2 `project_status`：项目、任务计数、待审批、最近失败（复用 `describeProjectStatus`）
- [x] G3 `task_log`：`lastReply` 尾部 N 行（上限 80）+ 失败原因，输出经网关预算
- [x] G4 描述符 + 契约测试（成功 / 无任务层 / 任务不存在 / 已结束），见 `butler-runtime-tools.test.ts`

**验收**：三工具在管家层可用；`cancel_task` 对 running 任务中止且记录保持 `closed`，不留 running 孤儿。

---

## P19-H 影子对比与 legacy 下线

状态：Done（2026-12-16，删除动作按“标记 deprecated + 待窗口”执行）

- [x] H1 双跑 harness：`apps/api/src/butler/shadow-diff.test.ts`（20 条 command 语料，butler vs legacy command）
- [x] H2 差异清单：[`diff-report.md`](./diff-report.md) 逐条归因；回归 0，Q3 记忆候选化为已决差异
- [x] H3 `inbound-butler.ts` / `inbound-llm.ts` 标记 `@deprecated` 并写明剩余引用
  - `channel-inbound.ts`、`cli-run.ts` 已无引用；`schedule-run.ts` 受 per-run allowlist（M2b）阻塞，`approval-resume.ts` 仅用 `stubReply`
  - M2b 已完成：per-run `allowedTools` + `schedule-run` 迁移后，两个文件已物理删除（`stubReply` 迁到 `wechat/stub-reply.ts`）
- [x] H4 全量门禁见文末记录
- [x] H5 回滚方式：本次为纯增量 + 改线，`git revert` 对应 commit 即可恢复旧入口；legacy 删除在 M2b 的单独 PR 中

**验收**：legacy 无生产入口引用（M2b 后文件已删除）；全量门禁全绿；收敛动作可独立回滚。

---

## M2b 收尾（2026-12-16）

- [x] `ButlerTurnInput.allowedTools`：工具清单过滤 + 越权调用直接拒绝（trace `tool:<name>:denied`）
- [x] `schedule-run.ts` 改走 `createButlerRuntimeProvider` → `butler.handle`，保留 RunTrigger 前置校验与 `isQuietScheduleReply`；`projectId="schedule"` 映射工作区
- [x] `stubReply` 迁到 `apps/api/src/wechat/stub-reply.ts`；`approval-resume.ts` 改导入
- [x] 删除 `inbound-butler.ts` / `inbound-llm.ts` 及其测试；`ButlerLoopResult` 类型迁到 `wechat/loop-result.ts`
- [x] 删除 `BUTLER_V5_LEGACY_INBOUND` 夹具路由、`routeWechatIntake`、`isWechatIntakeEnabled`、`shadow-diff.test.ts`
- [x] `tests/eval/harness.ts` 改由 ButlerRuntime + ButlerModelPort 桥接脚本 adapter；场景 22 改为「窗口压缩 + 摘要保留」断言
- [x] 两个 RunEngine 集成测试删除，新增 `tests/integration/butler-c-entry.integration.test.ts` 承接
- [x] acceptance 改跑 C 入口；19 个旧 A 管道 direct-exec/undo 场景显式退役（`retired` 字段注明覆盖迁移）
- [x] `presentation`：运行时收口改为渠道中立（`finalizeReplyForChannel`），Markdown 交 `present(profile)`，修复 demo profile 被提前剥离

**门禁（M2b）**：
- `pnpm format:check` / `lint` / `typecheck` / `typecheck:scripts`：通过
- `bash scripts/typecheck-gate.sh`：通过（`butler-runtime.ts` 1911 ≤ 1912）
- `pnpm audit:tests:ci`：53 / 预算 57（未超）
- `pnpm test`：3456 passed / 36 skipped
- `pnpm vitest run tests/integration`：2 passed
- `pnpm test:acceptance`：79 passed / 31 skipped
- `bash scripts/cutover/ci-smoke-regression.sh`：PASS


---

## 门禁记录（2026-12-16 收尾）

- `pnpm format:check`：通过
- `pnpm lint`：通过（0 warnings）
- `pnpm typecheck`：通过
- `pnpm typecheck:scripts`：通过
- `pnpm audit:tests:ci`：57 / 预算 57（未超）
- `pnpm test`：394 passed / 1 skipped（395 files）
- 行数：`butler-runtime.ts` 1912（未增长）、`pi-task-runner.ts` 1534（-42）
- 新增模块行数（均 <1200）：`prompt-builder` 195、`hooks` 303、`run-guard` 169、`tool-descriptor` 543、`tool-gateway` 202、`read-only-tools` 231、`context-window` 154、`retrieval` 318、`pi-snapshot` 63

## 门禁与约束（每批都适用）

- `packages/runtime/src/butler/butler-runtime.ts` 当前 1912 行、`packages/runtime/src/execution/pi-task-runner.ts` 当前 1534 行：**只能减不能增**。
- 新增文件每个 <1200 行；实现下沉到新模块，`butler-runtime.ts` 只做编排。
- 新增测试避免只断言内部实现；命令、工具、hook 优先用表驱动 + 外部契约断言。
- 涉及行为变化必须有语料对比结论，不能只靠单测通过。

## 完成定义

- 一个入站消息只有 `ButlerRuntime` 一条执行路径。
- 命令、工具、prompt、记忆、hook 各自只有一个事实源。
- legacy 代码删除且可回滚；`docs/ENV.md` 与 `docs/plans/README.md` 索引同步。
