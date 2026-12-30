# 实时对话模拟测试（live-dialog）操作手册

> 更新：2026-12-30
> 配套脚本：`scripts/acceptance/live-dialog/lab.mjs`、`scripts/acceptance/live-dialog/say.mjs`、`scripts/acceptance/live-dialog/memory-dialog.mjs`（记忆 v1 自动验收入口）、`scripts/acceptance/live-dialog/long-dialog.mjs`（百轮连续性/逻辑性自动验收入口）、`scripts/acceptance/live-dialog/dev-dialog.mjs`（开发任务连续性/审批拒绝自动验收入口）
> 相关：[`../TESTS.md`](../TESTS.md) §7.2 真人模拟套件（断言型）、[`release-smoke.md`](release-smoke.md)

## §1 定位

`live-dialog` 是**探索式**的真实对话测试：用真实模型、真实网关产物、iLink Mock 模拟主人多轮对话，驱动一个真实代码仓库（例如灵文项目）持续开发，并用同样方式复测刚发布的修复。

- `human-sim`（`scripts/acceptance/human-sim/`）：场景化、可断言、可评分、可回归，适合门禁外的固定用例与语料抽样。
- `live-dialog`：像主人一样下指令、看回复、追问、纠正、审批，适合发现「真实使用中的体验与语义问题」，并把问题沉淀成修复与复测清单。

### §1.1 公共 harness 与脚本分层（2026-12-30）

- **`harness.mjs`**：统一 CLI/config 解析（`resolveDialogOptions`、`overrideModelConfig`、`providerFailureConfig`）、SQLite 快照、HTTP、隔离 lab 启停/端口回收、对话驱动（`sayDialog`）、审批/终态识别、记忆状态轮询、回复校验与延迟统计。
- **场景脚本**：`memory-dialog.mjs`、`long-dialog.mjs`、`dev-dialog.mjs` 只保留各自场景、断言与参数；默认端口/输出目录/审批语义只维护一份。
- **`dev-support.mjs`**：开发连续性域模块（fixture git 仓库、审批驱动任务、文件白名单、`node --test` 断言），被 `dev-dialog` 和 `long-dialog --scenario mixed` 复用。
- **`lab.mjs` / `say.mjs`**：探索式手动验证入口；`say.mjs` 复用 harness 的审批/任务启动识别。
- **`harness.test.mjs`**：纯函数单测（参数解析、端口校验、模型覆盖、故障配置、审批识别、回复校验、延迟统计），随 `pnpm test` 执行，不需要真实模型或部署目录。

## §2 隔离环境四原则

1. **独立数据目录**：`lab.mjs --out .scratch/live-dialog`，PGlite、会话、记忆、outbox、日志全部落在该目录；每次启动会清空 `--out`。
2. **独立端口与用户**：默认网关 3360/3361、Mock 9960、用户 `owner-live-dialog`；不与生产 3010/3011 共用状态。绝不向真实 3010 发送入站消息。
3. **只复用部署产物**：`--deploy-dir <部署目录>` 读取 `current/index.js` 与 `config.yaml`/`credentials.yaml`（只引用路径，不复制、不打印密钥）；不要停止生产后台任务。
4. **项目用独立 worktree**：例如灵文放 `/tmp/lingwen-wfxm-lab`，不要直接写原仓库的受保护分支；`node_modules` 可符号链接原仓以避免重复安装。

启动（前台常驻，Ctrl+C/SIGTERM 同时回收网关与 mock）：

```bash
node scripts/acceptance/live-dialog/lab.mjs \
  --deploy-dir /home/ailearn/wfxm-zero-rc15 \
  --out .scratch/live-dialog \
  --project LingWen1,灵文1号=/tmp/lingwen-wfxm-lab:灵文:docs/STATUS.md
```

- `--project Id1,Id2=<项目根>[:<展示名>[:<知识文件相对路径>]]` 可重复；不传时只有 `wechat` 工作区项目。
- 启动就绪后写 `<out>/info.json`（api/mock/runDir/日志路径/项目映射），并打印 `HEALTH`。
- 就绪自查：`curl -s http://127.0.0.1:3360/health` 版本与部署目录 `current` 一致；`curl -s http://127.0.0.1:9960/admin/timeline` 初始为空；`ss -ltn` 确认 3360/3361/9960 未被占用。

## §3 驱动对话与取证

```bash
# 普通短消息：回复后静默 2.5s 退出
node scripts/acceptance/live-dialog/say.mjs "切到灵文项目"

# 任务消息：自动确认审批并等到完成/失败通知，再静默 5s 退出
node scripts/acceptance/live-dialog/say.mjs "给灵文项目跑 pnpm test，不要改代码"

# 等特定文案（例如继续 closed 任务应被拒绝）
node scripts/acceptance/live-dialog/say.mjs "继续任务 task-xxx" --until "已结束|不能继续"

# 验证拒绝路径：审批请求自动回「拒绝」
node scripts/acceptance/live-dialog/say.mjs "在项目里创建一个临时文件" --approval reject

# 不发言：续接当前待审批/未完成任务，等待后续结果
node scripts/acceptance/live-dialog/say.mjs --timeout 300000

# 只看审批请求、不自动处理（人工用 --approval confirm/reject 或脚本推进）
node scripts/acceptance/live-dialog/say.mjs "运行需要审批的命令" --approval off
```

常用参数：`--info`（默认 `.scratch/live-dialog/info.json`）、`--timeout <ms>`、`--until <regex>`、`--approval confirm|reject|off`、`--settle <ms>`。

取证位置：

- `info.json` 中的 `gatewayLog`：每轮有 `[butler] ... traces=... tool:<name>:ok|error` 一行；任务层日志含 `[pi-task-runner] ...`。
- `info.json` 中的 `outboxPath`（`outbox.jsonl`）：按时间看实际发出的每条消息文本。
- Mock 时间线：`curl -s http://127.0.0.1:9960/admin/timeline`（含 role/to/text/id）。
- 网关状态接口：`GET /v1/owner/incidents`、`/v1/owner/traces`、`/health`。
- 人工触发审批预览/拒绝时，用 `--approval off` 或独立脚本推「确认」/「拒绝」，避免 `say.mjs` 默认自动确认掩盖文案问题。

### §3.1 记忆 v1 自动验收（2026-12-29）

`memory-dialog.mjs` 把记忆 v1 的核心/边界流程固化为可重复脚本（真实模型 + 隔离网关 + mock iLink + 生产 SQLite 在线快照）：

```bash
# Node 建议 22.23.2+；--deploy-dir 指向当前生产部署，config/credentials 默认取部署目录内文件
pnpm test:memory-dialog -- --deploy-dir /home/ailearn/wfxm-zero-rc15
# 保留隔离产物排查
node scripts/acceptance/live-dialog/memory-dialog.mjs --deploy-dir /home/ailearn/wfxm-zero-rc15 --keep
```

覆盖断言：

1. 记住 → 确认 → `/记忆` → 自然追问召回 → `/忘记` → 不再召回（状态落库校验；同时清除当前会话中含该记忆的整轮历史并清空滚动摘要，避免模型从会话上下文继续复述）。
2. 多项目隔离：WFXM / LingWen1 间候选列表、已确认列表、自然召回互不泄漏。
3. 停止并重启隔离网关后，确认/拒绝状态与项目隔离保持（同一 SQLite 快照，仅换隔离进程）。
4. 模型超时/故障降级：模糊「确认吧」「不用了，删掉吧。」返回可读失败/问题编号，候选保持 `candidate`，不误确认/误删。
5. LLM intake 无噪音：全程命令轮次不会被 session intake 写成候选，不产生命令回执/已确认事实复述/已 `/忘记` 事实复活候选；等待会话摘要实际投影完成后再校验，覆盖延迟生成的摘要候选。摘要提示词会注入同项目已有长期记忆（含状态/类型），要求不要同义改写重复 proposal。
6. 人类对话行为：自然偏好表达（无“记住”关键词）→ 模糊“确认吧”确认 → 自然纠错并取代旧偏好 → 静默召回新偏好 → 自然“不用了，删掉吧”丢弃候选 → 重复自然表达不新增候选 → 自然语言切换项目再切回。
7. 人类边界：普通聊天/“不用记”/临时验证码不写入候选；犹豫“先别确认”保持候选；自然拒绝未确认候选；自然询问已确认偏好可召回；自然请求忘记已确认偏好时给出明确 `/忘记 <短编号>` 指引（不会虚假声称已删除），显式 `/忘记` 后清理成功且不再召回。
8. 摘要后召回：等待会话摘要投影并完成 intake 噪音校验后，仍能从长期记忆召回已确认偏好。

隔离与安全：脚本先用 SQLite 在线 backup 复制 `server.sqlitePath` 到 `--out`（默认 `.scratch/memory-dialog`），用独立 config 指向快照，端口默认 3360/3361/9960，绝不向生产 3010 发入站消息；成功后自动清理隔离目录（失败或 `--keep` 时保留）。降级场景会临时启动本地挂起 HTTP 服务并设置 `BUTLER_V5_LLM_TIMEOUT_MS=1500`，仅作用于隔离进程。

### 百轮连续性/逻辑性验收（long-dialog）

`long-dialog.mjs` 用生产 SQLite 快照在独立 lab 跑默认 100 轮真实模型对话，把“聊着聊着胡言乱语”变成可重复断言：

- **长期锚点**：前 4 轮确认 2 条 durable 记忆（讲方案偏好 + 长期验收口令），在第 11/20/32/55/66/78/91/95/100 轮追问，要求精确召回；
- **窗口内连续性**：午饭事实追问、三件物品指代修改、书房台灯颜色、可变发布会时间/暗号 A→B→C（覆盖摘要与窗口边界）；
- **重启续接**：第 49 轮后在隔离 lab 重启，第 51/52 轮验证 B 状态仍可召回，再继续跑到 100 轮；
- **防退化探针**：周期性 `PING-<stamp>-NN` 精确回复、简单算术题、从未提过的偏好问“不知道就直说”；每轮检查回复非空、中文正常、无内部 prompt/JSON 泄漏、无连续三次相同回复；
- **结构与噪音**：结束时断言会话原始 user 轮数 ≤ 12、summary 存在且 ≤ 2000 字、confirmed 锚点完整、候选记忆为 0、无网关错误；隔离端口默认 3370/3371/9970。

```bash
pnpm test:long-dialog -- --deploy-dir /home/ailearn/wfxm-zero-rc15
node scripts/acceptance/live-dialog/long-dialog.mjs --deploy-dir /home/ailearn/wfxm-zero-rc15 --keep
```

`long-dialog.mjs` 现在支持：

- `--scenario chat`：默认 100 轮纯对话连续性；
- `--scenario mixed`：100 轮中混入开发任务（第 60 轮 slugify 修复任务 + 第 90 轮写入审批拒绝任务），校验对话锚点、任务完成/审批拒绝、窗口/摘要/候选仍稳定；
- `--scenario dev`：转发到 `dev-dialog.mjs`；
- `--model-provider <id> --model-model <id>`：只覆盖隔离 config 的 `model.plan/exec`，用于 DeepSeek / MiniMax 跨模型对照，不改生产配置。

### 开发任务连续性验收（dev-dialog）

`dev-dialog.mjs` 在隔离 lab 的默认项目工作区内构造临时 git fixture 仓库（不碰生产仓库），默认跑 30 轮：

1. 建立开发偏好长期记忆锚点（改动前先读文件、最小修改、不改公开 API）；
2. 真实开发任务 1：修复 `src/text-utils.js` 的 `slugify`，任务层读 README/测试 → 审批确认写入 → 运行 `node --test`；断言只改 `src/text-utils.js`、测试真实通过、输出 `hello-world|a-b|already-slug`，且任务确实触发审批；
3. 追问改动文件/测试命令/约束；
4. 审批拒绝任务：要求写 `denied-test.txt`，自动拒绝写入审批；断言无文件落盘、追问时明确未创建；
5. 真实开发任务 2：新增 `src/counter.js` 的 `countWords` 与 `test/counter.test.js`，断言只新增两个文件、已有文件未改、`node --test` 全通过、函数输出 `0|2|3`；
6. 网关重启 + 恢复 fixture 工作区，验证重启后仍能召回 countWords 文件/作用、长期开发偏好和整轮开发改动总结；
7. 收尾断言会话 user 轮数 ≤12、摘要非空且 ≤2000 字、confirmed 锚点在库、candidate 噪音为 0、重启后工作区开发产物仍在。

```bash
pnpm test:dev-dialog -- --deploy-dir /home/ailearn/wfxm-zero-rc15
pnpm test:dev-dialog -- --deploy-dir /home/ailearn/wfxm-zero-rc15 --model-provider minimax --model-model MiniMax-M3.1-Flash
pnpm test:dev-dialog -- --deploy-dir /home/ailearn/wfxm-zero-rc15 --model-provider minimax --model-model deepseek-flash --keep
```

配套断言模块：`scripts/acceptance/live-dialog/dev-support.mjs`（fixture 文件、hash 对比、审批驱动、slugify/countWords/denied 断言）。

## §4 模拟真人对话技巧

- **主人式指令**：一次一个目标，写清「做什么 + 约束 + 不要做什么」，例如“只读检查……不要修改任何文件”“不改代码但要跑测试”。任务层会把口述拆成任务目标。
- **用纠正代替改库**：发现 WFXM 沿用旧任务 id 或误判状态时，直接以主人身份说“task-xxx 是已取消的旧任务，不要再用它，请新建任务……”。
- **逼出证据**：要求 WFXM 复述实际命令与输出，再与 `gatewayLog`、`outbox.jsonl` 对照，检查空话、编造或状态误报。
- **独立验收**：任务完成后自己在 worktree 跑 `pnpm test` / `pnpm typecheck` / `pnpm build`、看 `git status --short`，不要只信完成通知。
- **最小触发条件**：复测体验修复时构造明确触发场景，例如让任务层“不要调用工具，只回复：我先查看仓库结构和相关文件。”验证中文计划句判定；让只读大范围扫描触发工具额度耗尽；显式要求“使用 write 文件写入工具（不要用 bash）”验证 edit/write 审批预览的行数。
- **保留失败证据**：记录现象、预期、任务 id / 消息 id、traces 关键行，再进入修复 PR。

## §5 开发型任务经验（灵文案例）

- **假完成与空心交付**（2026-12-25）：任务层可能在 **零 write/edit/bash、worktree 无 commit** 时仍推 `【任务完成】`（通知里「先查看仓库 / 已确认 HEAD」）。**不要信完成通知**；必须在 project worktree 自验 `git log -1`、`git status -sb`、`pnpm test`。对策：任务拆小、完成条件写死「commit+push+贴 `# pass`」、假完成点名重发；大包任务先发 **`切到 灵文1号`** 再带 `/tmp/lingwen-wfxm-lab` 路径。产品修复见 [`../FEEDBACK.md`](../FEEDBACK.md) §8.1（`task-delivery-gate` 空心交付门禁）。
- 流程：切项目 → 只读探测结构 → 拆小步任务开发（如重试、自动备份、页面）→ 每步独立测试与构建。
- 任务层工具预算有限（默认 24，环境常配 40）：大范围全仓扫描会耗尽额度，改成聚焦目录的小任务。
- 测试不要假设默认目录为空（如启动自动备份已生成文件），用运行前后集合比对。
- 任务产生的 `.next`、临时脚本、`/tmp` 日志、后台 `next start` 进程要主动清理；验收后确认 worktree 是否干净。
- 多文件任务（读大文件 + 改 repo/路由/页面/测试/文档）会多次触发上下文压缩；rc.40 起压缩摘要固定保留「任务目标」与全部用户补充要求，可查看 `task_sessions.snapshot` 的 `lastTrace` 中 `context:compacted:N` 确认是否压过。
- 任务快照的持久化读取：`/v1/owner/tasks` 看不到任务层会话，需在 lab 停止前把 `.scratch/live-dialog/session/pglite` 复制到临时目录，用 `@electric-sql/pglite` 查询 `task_sessions.snapshot`（含 `messages` / `lastTrace` / `changedFiles` / `tests` / `summary`）。
- 模型通道配额 429（如 MiniMax「Token Plan 用量上限」）时，隔离环境可临时复制配置切换到 `deepseek` provider 复测（仅临时隔离配置，不改生产 `config.yaml`，测完删除临时配置）。
- 结束测试后不要留下隔离网关的 mock/任务进程；生产网关保持运行。

## §6 修复 → 发版 → 部署 → 复测闭环

1. **修复 PR**：分支开发 + 单测 → `pnpm typecheck` / `pnpm verify:static` → 定向测试与全量 `pnpm test` → PR 等 CI 7/7 → `gh pr merge --squash --delete-branch` → 回 `main`。
2. **发版**：`chore/release-0.1.0-rc.XX` 分支 → `node scripts/version.mjs --set 0.1.0-rc.XX`（9 个 package.json）→ PR CI 7/7 → merge → `git tag v0.1.0-rc.XX && git push origin v0.1.0-rc.XX` → Release 工作流（validate / sbom / verify-and-package / release / post-publish / upgrade-rollback）全部 success。
3. **部署**：`gh release download` 下载 `wfxm-0.1.0-rc.XX.tgz`、`SHA256SUMS`、`release-manifest.json` → `sha256sum -c` → 解包 `package/` 到 `versions/0.1.0-rc.XX` → 停旧生产后台任务 → `ln -sfn versions/0.1.0-rc.XX current` → 以独立后台任务启动 `exec <deploy>/bin/butler start`（不要用 `start --daemon`，会被进程组回收）→ 轮询 `http://127.0.0.1:3010/health` 确认新版本；核对 `config.yaml`/`credentials.yaml`/`env` 哈希未变。
4. **隔离复测**：启动 lab 指向新 `current`，确认 3360 `/health` 版本号一致，按修复清单逐项复测正常路径与边界/拒绝路径；完成后停 lab、确认 3360/3361/9960 释放、删除临时文件、复查 3010 健康。

## §7 已知坑与判读

- 主人侧文本中的 `项目目录/xxx` 是绝对路径脱敏（`presentation.redactWorkspacePath` 等），不代表模型把占位符写进命令；用实际产物文件路径确认。
- 取消任务按 P21 G4 回到 `idle`（可 `/continue` 或 `/retry`）；只有**拒绝审批**的任务进入 `closed` 且不可继续。测「继续已关闭任务被拒」要先走审批→拒绝。
- 中文计划句、工具额度耗尽、任务超时：rc.37 起任务落 `failed` 且原因可读、不落 `E-INT-01` incident；更早版本可能显示“内部错误”。
- rc.37 起后台任务启动时主循环直接回执（“已把任务 X 交给任务层在后台执行……”）并结束本轮，不再轮询 `task_status`；完成通知是独立后续推送。
- 审批结算/任务完成通知带 `【任务完成】` / `【任务失败】` 前缀；审批预览 write/edit 带“约 N 行”。
- `lab.mjs` 启动即清空 `--out`；不要把 `--out` 指到生产数据目录。
- 端口冲突时 lab 启动失败并打印网关尾部日志；先检查 `ss -ltn`。
- 真实模型偶发只回计划句、误用旧任务或编造未执行内容；先查 traces / outbox / 任务日志再归因。
- **空心交付（假完成变体）**：短计划句会落 `failed`（D6）；**多行**回复含「已完成 / 已同步 / 测试通过」但 traces 无工具、快照无 `changedFiles` 时，rc 起应落 `【任务失败】`（空心交付门禁）。合并前在 lab 用「只说话不改库」prompt 回归。
- rc.40 前存在「上下文压缩摘要丢失原始用户目标」缺陷：压缩次数多/丢弃 >24 条后摘要只剩工具片段，模型会顺着 `git log` 把任务误认成旧功能并虚报完成（rc.39 隔离环境复现，PR #116 修复）。排查时可用 `compactTaskMessages(snapshot.messages, { maxChars: 96000 })` 复现摘要，确认 `[历史摘要]` 中有「任务目标」。
- rc.41 前 `DESTRUCTIVE_BASH` 的 `-delete\b` 会误匹配文件名（如 `tests/chapter-revision-delete.test.mjs`），导致只读 `sed -n`、`node --test` 也被要求审批（PR #118 已收窄为独立参数 `(?:^|\s)-delete(?:\s|$)`）。
- `/v1/wechat/inbound` 的 legacy 响应形状**不是**测试专用：它就是生产 iLink poller 消费的 reply 来源（`apps/api/src/http/routes/inbound.ts` 里 `shape: "legacy"`）。排查「单条消息内部文本粘连」（如表格行 `4 || tests/...`）时，优先检查 poller 上游的 HTTP reply 拼接（`apps/api/src/http/routes/butler.ts` 的 `parts.join(...)`），其次才是分段/发送层。PR #126 先修了 poller 分条、边界截断与 run-notify/reminder 的拼接，复测发现残余粘连正来自此处，PR #128（rc.45）修复。
- 审批预览/命令确认的「待执行」可能在一次任务里出现多次（零碎 edit / 单条命令）；`say.mjs` 默认 `--approval confirm` 会自动确认，观察审批文案时用 `--approval off` 或人工推进。
- 测试期间产生的 `/tmp` 文件与后台进程在收尾时统一清理；不要停止生产网关后台任务。

## §8 复测检查清单（可复制）

```text
版本一致性：3010 /health、current、隔离 3360 /health 三者一致
基础对话：切换项目、短消息回复
审批路径：正常审批确认 + 结算结果带【任务完成】；拒绝审批 → closed → continue_task 被拒
只读命令：node -e 含箭头函数、sed -n 读取 `*-delete*` 文件、node --test 等只读探测不误触发审批（rc.41+）
预览格式：write/edit 审批显示「约 N 行」
上下文压缩：长任务出现 context:compacted 后摘要仍含「任务目标」（rc.40+）
失败语义：中文计划句/额度耗尽 → 任务失败且原因可读（非“内部错误”）
后台任务：启动后只有回执，完成后独立通知，无过期“仍在执行中”回复
清理：worktree git status 干净、无残留进程/临时文件
收尾：停 lab、3360/3361/9960 释放、3010 健康、测试文件清理
```

## §9 经验来源

- 2026-12-30 开发任务连续性/跨模型对照验收（rc.64 运行 0.1.0-rc.64）：新增 `dev-dialog.mjs` 与 `long-dialog.mjs --scenario mixed`。DeepSeek 直连：dev-dialog 30 轮 / 11 项断言 PASS（avg 4321ms / p95 10116ms），mixed 100 轮 / 33 项断言 PASS（avg 2814ms / p95 9869ms）；`minimax/deepseek-flash` 路由：mixed 100 轮 PASS（avg 4207ms / p95 12139ms）；`minimax/MiniMax-M3.1-Flash`：dev-dialog 30 轮 / 11 项断言 PASS（avg 14540ms / p95 34899ms，3 个任务审批数 1/1/2）。验证发现 MiniMax 首轮会额外改写测试文件，任务提示明确“只修改 src/text-utils.js，不改测试/README”后通过；非中性的“我准备…”填充语会被 LLM intake 合理暂存为候选，测试语料已改为中性问句。MiniMax 配额探测：`minimax/deepseek-flash`、`MiniMax-M3.1-Flash`、`MiniMax-M4` 均 HTTP 200；`MiniMax-M4-Highspeed` 模型名 404/400 不可用。
- 2026-12-30 百轮长对话连续性验收（`long-dialog.mjs`，rc.64）：隔离 mock iLink + 生产 SQLite 快照跑完 100 轮 / 29 项断言，平均回复 2300ms、p95 3038ms；窗口保持 12 轮 / 24 条消息、摘要 2000 字、2 条 confirmed 锚点、候选 0。首轮发现 LLM intake 把助手回答风格误推断为用户“沟通风格”候选，收紧 intake prompt 禁止从助手格式/语气推断用户偏好后复测全 PASS。
- 2026-12-25 live-dialog 灵文卷实体线（lab `cac6aa75` → `0a22dbc7`）：记录假完成任务 id（`task-3c5c…`、`task-b6fee…`、`task-726c…`）与拆单/证据/独立验收打法；沉淀 [`../FEEDBACK.md`](../FEEDBACK.md) §8.1 与 runtime `task-delivery-gate`。
- 2026-12-21 与 WFXM 多轮真实对话开发灵文项目（worktree 提交 `1ed42df2` → `3e460537`），发现的问题经 PR #105、#107、#109 修复，并在 rc.35–rc.37 隔离环境复测。
- 2026-12-21 → 2026-12-22 继续真实对话开发灵文（worktree 提交 `be41a809` → `361f3fea`），发现并修复：大文件 read/edit 与审批预览（PR #114，rc.39）、上下文压缩丢目标（PR #116，rc.40）、文件名 `-delete` 审批误判（PR #118，rc.41）；各版本均在隔离环境复测，生产已部署 rc.41。灵文已完成功能提交 `14d6a7e7`（状态徽标）、`5442c2d9`（删除单条版本快照）、`361f3fea`（导出单条版本快照为 Markdown）。
