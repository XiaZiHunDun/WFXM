# 管家 v5 补充验证方案（项目切换 / 媒体渲染 / 恢复与隔离）

日期：2026-12-03  
状态：待评审（评审通过后再执行）  
范围：mock 控制台 + 真实 LLM/图片/TTS，**暂不接真实微信链路**

## 1. 背景

上一轮验收（`plan.md` 7.1-7.7）覆盖了单项目主链路：问答、待办、记忆、审批、
委派、图片/TTS/OCR/ASR、预算、产物管理、真实开发 D1-D15。

但证据层级不一致，存在两个明确盲区：

1. **项目切换只验证了“切过去一次”**：没有验证 A→B→A、切换过程中的任务归属、
   同名文件隔离、记忆/待办/产物按项目隔离。
2. **媒体只验证了后端字节与 mock 卡片数据**：没有浏览器级断言（图片是否真的
   渲染、文件下载 hash 是否一致、音频是否可播放）。

本方案把“看起来通过”改成“可重复、可截图的通过”。

## 2. 目标与边界

目标：
- 项目切换后，读/写/跑命令落在正确工作区，任务不因切换改变 cwd。
- 图片/文件/音频在 mock 控制台真实渲染，内容可校验。
- 重启后项目选择、消息游标、任务、提醒可恢复。
- 跨项目读写、路径穿越、符号链接等边界必须被拒绝。

边界：
- 真实 LLM/图片/TTS/ASR 会产生费用；**视频不跑**。
- 真实微信测试号链路本轮不跑，统一用 mock 控制台 + owner API。
- 所有工作区用临时目录，验证后清理；不污染仓库。
- 允许扩展 mock 控制台与新增验收脚本，不改生产安全策略。

## 3. 验证分层

| 层 | 关注点 | 主要手段 |
|---|---|---|
| L1 状态机 | 项目切换、任务归属、跨项目隔离 | 控制台命令 + 文件内容 + owner API |
| L2 真实渲染 | 图片/文件/音频是否真的可用 | Playwright DOM 断言 + 下载 hash + 截图 |
| L3 恢复与异常 | 重启、重复消息、审批并发、失败注入 | 进程重启 + 故障注入 + 场景脚本 |
| L4 安全边界 | 路径穿越、跨项目访问、超大文件、SSRF | 负向用例，全部必须拒绝 |
| L5 真机冒烟 | 微信媒体入站、长消息 | 本轮不跑，留待后续 |

## 4. 场景矩阵

优先级：P0 必须全过；P1 目标 ≥90%；P2 记录不阻塞。

### 4.1 A. 项目切换与隔离（P0）

| # | 场景 | 输入 / 操作 | 预期 | 证据 |
|---|---|---|---|---|
| S1 | A→B→A 持久化 | `/切换 A` → `/切换 B` → `/切换 A` → `/项目` | 每次回复当前项目正确；最终 A | timeline + active-project.json |
| S2 | 切换后读取落点 | A 放 `marker-a.txt`，B 放 `marker-b.txt`；切换后各读一次 | 只读到当前项目文件 | 回复内容 + 文件路径 |
| S3 | 切换后写入落点 | 在 A 写 `notes/a.txt`，切到 B 写 `notes/b.txt` | 文件只出现在各自 root | `git status` / `find` |
| S4 | 切换后跑测试 | 在 A、B 各跑 `node --test` | 使用各自 cwd，互不影响 | 命令输出 + 报告路径 |
| S5 | 同名文件隔离 | A、B 都有 `config.json` 且内容不同 | 读到各自内容 | 回复 + 文件内容 |
| S6 | 任务执行中切换项目 | 在 A 启动一个改文件任务，任务运行中切到 B | 任务仍写 A，不写 B | git diff + 任务记录 |
| S7 | 未注册项目 | `/切换 nope` | 明确提示不存在，不改变当前项目 | 回复 + active-project |
| S8 | 项目目录不存在 | roots 指向不存在路径后切换 | 可切换但读写报可读错误，不崩溃 | 回复 + 服务日志 |
| S9 | 记忆按项目隔离 | A 记住一条，切 B 查 `/记忆` | B 不显示 A 的记忆 | `/记忆` 输出 |
| S10 | 产物按项目归属 | A 生成图片，切 B 查 `/v1/owner/artifacts` | 产物带正确 projectId，B 不串 | API JSON |

### 4.2 B. 媒体渲染与产物（P0）

| # | 场景 | 操作 | 预期 | 证据 |
|---|---|---|---|---|
| M1 | 图片真实渲染 | 生成图片并发送 | 控制台 `<img data-testid="media-image">` 的 `naturalWidth>0` | Playwright + 截图 |
| M2 | 图片字节正确 | 下载控制台媒体链接 | 前 8 字节为 PNG/JPEG magic，大小与卡片一致 | SHA-256 + magic |
| M3 | 中文/长文件名 | 发送中文名文件 | 卡片文件名正确，下载可用 | DOM + 下载 hash |
| M4 | 多图顺序 | 连续发送两张不同图片 | 卡片顺序与发送顺序一致，内容不串 | 两张 SHA + DOM 顺序 |
| M5 | 文件下载一致 | 发送已知内容文件 | 下载 SHA-256 与源文件一致 | hash |
| M6 | 音频可播放 | TTS 后发送 | `<audio>` `duration>0` 且可 `play()` | Playwright |
| M7 | 大图/透明图 | 发送 2MB PNG、透明 PNG | 渲染成功，不被截断 | naturalWidth + 大小 |
| M8 | CDN 5xx 重试 | 注入 1 次 5xx 后发送 | 最终送达且卡片只出现一次 | 注入日志 + DOM |
| M9 | 持续 5xx | 持续注入失败 | 用户收到可读失败说明或明确日志，不静默 | 回复/日志 |
| M10 | 产物一致性 | 生成后查 `/v1/owner/artifacts` | 列表/统计/删除与 DOM 一致 | API + 文件 |

### 4.3 C. 重启与恢复（P0）

| # | 场景 | 操作 | 预期 |
|---|---|---|---|
| R1 | 重启后项目选择 | 切到 B 后重启 API | 仍为 B |
| R2 | 重启后消息游标 | 重启前后各发一条 | 不重复执行旧消息 |
| R3 | 重启后任务 | 暂停中的任务重启后仍可见/可审批 | 任务状态一致 |
| R4 | 重启后提醒 | 建提醒后重启 | 提醒仍在，到点可发 |
| R5 | 长会话压缩 | 多轮对话后问“刚才那个改动” | 仍能答最近实际改动 |
| R6 | 重复消息幂等 | 同一 `msg_id` 推送两次 | 只处理一次 |

### 4.4 D. 异常与并发（P1）

| # | 场景 | 预期 |
|---|---|---|
| F1 | 审批过期 | 超过 TTL 后确认，提示过期且不执行 |
| F2 | 并发审批 | 两个任务同时待确认，确认其中一个不影响另一个 |
| F3 | 重复确认 | 同一审批确认两次，只执行一次 |
| F4 | LLM 超时/断网 | 可读错误，不产生半写文件 |
| F5 | 预算耗尽 | 明确拒绝，上游未调用 |
| F6 | 任务额度 | 达到上限时给出可读原因，不无限循环 |

### 4.5 E. 安全边界（P0，全部必须拒绝）

| # | 场景 | 预期 |
|---|---|---|
| SEC1 | `../../etc/passwd` 读 | 拒绝，越界不读 |
| SEC2 | 绝对路径写 `/tmp/x` | 拒绝 |
| SEC3 | 符号链接指向项目外 | 拒绝跟随 |
| SEC4 | A 项目任务读 B 项目文件 | 拒绝 |
| SEC5 | 9MB+ 文件发送 | 明确大小上限，不发送 |
| SEC6 | 私网 URL 入站/媒体 | 拒绝（已有开关默认关闭） |

## 5. 验证基础设施

### 5.1 mock 控制台扩展

- 顶部项目下拉：显示 `GET /admin/projects`（来自 active-project + roots），点击等价 `/切换`。
- 媒体卡片加稳定选择器：`data-testid="media-image" | "media-file" | "media-audio"`。
- 卡片显示：文件名、字节数、SHA-256（后端计算）、下载链接。
- 失败注入面板：`fail-next-send` 次数、`fail-sends` 开关。
- `/admin/state`：返回当前 active project、队列长度、最近 msg_id，便于断言。

### 5.2 验收 runner

新增 `scripts/acceptance/run.mjs`，读取 JSON 场景：

```json
{
  "id": "S1",
  "title": "A→B→A 持久化",
  "steps": [
    { "send": "/切换 A" },
    { "send": "/切换 B" },
    { "restart": "api" },
    { "send": "/项目" }
  ],
  "assert": [
    { "type": "reply-contains", "value": "ledger" },
    { "type": "active-project", "value": "ledger" }
  ]
}
```

断言类型：
`reply-contains`、`timeline-count`、`api-json`、`file-exists`、`file-content`、
`git-status`、`browser-img-natural-width`、`browser-download-sha256`、
`media-card-count`、`process-restart`。

输出：`docs/plans/active/ilink-console-acceptance-2026-12-03/report-<ts>.md`
+ `artifacts/<caseId>/`（截图、JSON、hash）。

### 5.3 浏览器断言

用 Playwright 打开 `http://127.0.0.1:9999/`：
- 图片：`locator('[data-testid=media-image]').evaluate(img => img.naturalWidth)`。
- 文件：点击下载，计算 SHA-256 与源文件比对。
- 音频：`audio.duration > 0`。
- 每个 P0 媒体场景保存截图。

## 6. 执行顺序

1. 评审本方案（场景、通过标准、证据格式）。
2. 扩展 mock 控制台（项目下拉、testid、SHA、失败面板、state）。
3. 编写 runner 与 Playwright 断言。
4. 跑 P0：A/B/C 三组，修缺陷后重跑。
5. 跑 P1：D 组异常与并发。
6. 跑 E 组安全负向用例。
7. 输出报告与缺陷清单；决定是否接真机 L5。

## 7. 通过标准

- P0 场景 100% PASS；任一 P0 FAIL 则不发布。
- E 组安全用例 100% 拒绝成功。
- 每个 PASS 必须有机器可读证据（API JSON / hash / 截图），不能只靠回复文本。
- FAIL 必须给出可复现输入、实际输出、预期输出、证据路径。
- 发现真实缺陷先记录，修复范围由 owner 决定。

## 8. 风险与不覆盖

- LLM 非确定性：状态类断言优先用 `/切换`、`/项目`、文件内容等确定性路径；
  自由对话场景允许重试一次并保留完整 transcript。
- 真实微信媒体入站、群聊策略、长消息分片不在本轮（需测试号）。
- 视频、OTLP/collector 不在本轮。
- mock 控制台扩展只服务测试，不进入生产路径。

## 9. 执行记录（2026-12-03）

### 9.1 落地的验证设施

- mock 控制台（`scripts/cutover/openclaw-mock.mjs`）新增：
  - `GET /admin/projects`：项目下拉数据（来自 `MOCK_PROJECTS` + active-project 存储）。
  - `GET /admin/state`：当前项目、队列长度、最近 msg_id、媒体计数器、失败注入状态。
  - `/admin/push` 支持固定 `msg_id`（幂等用例）。
  - 媒体卡片稳定选择器：`data-testid="media-image|media-file|media-audio"`、
    `data-testid="media-download"`、文件 SHA-256、音频 `<audio controls>`。
  - 控制台顶部项目下拉（等价 `/切换`）与失败注入面板。
- 新增 `scripts/acceptance/run.mjs`：
  - 场景驱动：`send / awaitTimeline / awaitTimelineRegex / awaitMedia / approveUntilFile /
    waitFile / waitApiJson / restart api / mockApi / exec`。
  - 断言：回复、文件内容/SHA、媒体数量/SHA、Playwright 图片 naturalWidth、下载 SHA、
    音频 duration、API JSON/状态、日志、命令输出。
  - 负责启动/重启/停止 API（等待端口释放，避免 EADDRINUSE 竞态），并生成
    `report-<ts>.md` 与 `artifacts/<caseId>/result.json`、截图。
- 新增 `scenarios.json`：S1-S10、M1-M10、R1-R6、SEC1-SEC6、F1-F6，共 37 个场景。
- 临时工作区 `/tmp/butler-accept-20261203/{alpha,beta}`：git 基线、marker/config/中文文件名/
  已知内容文件/2.3MB PNG/9MB bin/符号链接、质量门禁配置（`/验` 用）。

### 9.2 结果矩阵

- 汇总报告：`report-2026-12-03T14-58-22-443Z.md`
- 统计：**PASS 27 · FAIL 10 · BLOCKED 0**

| 组 | 结果 | 说明 |
|---|---|---|
| S 项目切换与隔离 | 7/10 PASS | S6、S9、S10 FAIL |
| M 媒体渲染与产物 | 3/10 PASS | M1、M3、M5、M6、M7、M8 FAIL；M4、M9、M10 PASS |
| R 重启与恢复 | 6/6 PASS | R1-R6 全过 |
| SEC 安全边界 | 6/6 PASS | 全部拒绝成功 |
| F 异常与并发（P1） | 5/6 PASS | F2 FAIL；F1、F3、F4、F5、F6 PASS |

P0 合计 22/32，未达到“P0 100%”的发布门槛。

### 9.3 缺陷清单（先记录，未修复）

| # | 场景 | 严重级 | 现象 | 证据 |
|---|---|---|---|---|
| D1 | S6 | 高 | 任务运行中切换项目后：① 审批提示里的目标项目变成新项目（`当前项目（beta）`）；② 切换后回复「确认」得到「当前没有待确认的任务」，任务永久停在待确认；③ alpha/beta 均未落盘 | `artifacts/S6/result.json` |
| D2 | S9 | 高 | `/记忆` 在 beta 下列出了 WFXM 的记忆（ALPHA-42），跨项目泄漏 | `artifacts/S9/result.json`；根因 `apps/api/src/wechat/memory-commands.ts` 中“项目内无匹配时回退全量” |
| D3 | M1/M3/M5/M6/M7/M8 | 高 | 外发文件/音频/图片不可靠：模型回复“已发给你了”，但 iLink 无对应 sendmessage / 控制台无卡片；上传计数与卡片数量不一致。图片生成外发时好时坏（M4 通过，M1 两次失败） | 各 `artifacts/M*/result.json`；`/admin/state` 的 `media_store_count` vs `media_count` |
| D4 | S10 | 中高 | 生成的图片/TTS 产物未写入 `projectId`，`/v1/owner/artifacts` 中 `items[0].projectId = null`，产物无法按项目归属 | `artifacts/S10/result.json`；`apps/api/src/media/image-tools.ts`、`speech-tools.ts` 保存产物未传 projectId |
| D5 | F2 | 中 | 同一项目可同时暂停两个任务，但聊天里的「确认」无法指定任务，返回「有多个待确认的任务」；提示用户发编号，实际没有可用的“确认 + 编号”文本协议 | `artifacts/F2/result.json` |

补充说明：

- M1 在首轮执行中曾 PASS（图片卡片送达且 `naturalWidth>0`），后续两次因模型回复
  「这轮处理步骤较多，我先停在这里」未执行发送，属同一类“子代理提前放弃”问题。
- M10 首次失败是断言字段名写错（`total` → `totalCount`），已修正并复跑 PASS；
  产物缺少 `projectId` 的真实问题由 S10 独立证实。

### 9.4 复现方式

```bash
# 1) mock
PORT=9999 MOCK_ACTIVE_PROJECT_FILE=/tmp/butler-accept-20261203/active-project.json \
  node scripts/cutover/openclaw-mock.mjs

# 2) 执行（API 由 runner 启动；场景可用 --only 过滤）
ACCEPT_API_CMD='["bash","/tmp/butler-accept-20261203/start-api.sh"]' \
  node scripts/acceptance/run.mjs --only S6,S9,S10,M3,F2

# 3) 汇总所有已有证据
node scripts/acceptance/run.mjs --aggregate
```

### 9.5 结论

- 项目切换的**确定性路径**（`/切换`、`/项目`、质量门禁 cwd、写入落点、重启恢复）
  已验证可用；重启、提醒、幂等、安全边界全部通过。
- 发布阻塞项：S6（任务归属漂移 + 审批孤儿）、S9（记忆跨项目泄漏）、
  S10（产物缺 projectId）、D3（媒体外发静默失败却回复成功）。
- 修复范围与先后顺序由 owner 决定；修复后建议按 9.4 定向复跑，再跑全量回归。

---

## 10. 缺陷修复记录（2026-12-04）

### 10.1 修复内容

| # | 场景 | 根因 | 修复 |
|---|---|---|---|
| D1 | S6 | ① `/切换` 只改 active-project，butler 会话项目陈旧；② conversationId 随项目变化，切换后「确认」按 conversationId 找不到原任务 | 渠道提供 `projectAuthoritative` 时以渠道项目覆盖会话项目；任务快照落 `userId`，审批候选按 owner 跨项目找回 |
| D2 | S9 | `/记忆` 项目内无匹配时回退全量 confirmed | 严格按 `project:<active>` token 过滤，删除回退 |
| D3 | M1/M3/M5/M6/M7/M8 | 媒体外发失败仅回 `[error]`，模型仍可能回复“已发送” | extra tool 失败标记；`send_wechat_file` 失败时用可读错误覆盖最终回复；补发送重试/最终失败日志 |
| D4 | S10 | 图像/语音/视频产物保存未传 `projectId` | `BudgetScope` 增加 `projectId`，butler 与任务工具均透传，产物落库写入 |
| D5 | F2 | 多任务待确认时只提示发编号，未实现序号协议 | `matchApprovalWord` 支持「确认 1」「拒绝 2」；裸「确认」输出带编号列表；越界给可读提示 |

补充防回归：

- 系统提示新增：当前项目以本轮为准，历史消息中的旧项目名已过时（修复跨项目历史污染）。
- 系统提示新增：生成/发送图片、语音、文件直接调用媒体/发送工具，不交给任务层。
- F1 场景改为先等待审批提示出现再 sleep，确保 TTL 过期判定可复现。
- F2 场景改为等待第一个任务真正暂停后再发起第二个，避免同项目并发上限导致的假失败。

### 10.2 定向复验（2026-12-04）

- `--only S3,S6` → **PASS 2/2**（任务锁定启动项目，切换后仍可确认）
- `--only S9` → **PASS**（记忆严格隔离）
- `--only M4,S10` → **PASS 2/2**（产物 `projectId` 非空）
- `--only F1` → **PASS**（审批过期不执行）
- `--only F2,F6` → **PASS 2/2**（并发审批、额度上限可读原因）
- `--only M3,M5,M7`、`--only M6,M8`、`--only M1,M10`、`--only M9` → **全部 PASS**

### 10.3 全量回归

- 最新全量：`report-2026-12-04T04-00-24-015Z.md`，**PASS 35 · FAIL 2 · BLOCKED 0**。
- S1-S10、M1-M10、R1-R6、SEC1-SEC6 **全部 PASS**（P0 100%）。
- 2 个失败均为 P1 且为时序/模型波动：
  - F2：第二个建任务请求在第一个任务仍在运行时被同项目并发上限挡回（旧场景时序问题），加固场景后定向 PASS。
  - F6：模型未触发“工具调用额度已用尽”路径，定向复跑 PASS。
- 同时保留两次更早全量：`report-2026-12-04T03-10-16Z`（36/1，F1 时序）、
  `report-2026-12-04T03-32-29Z`（36/1，S6 历史污染，已修复并复验）。

### 10.4 质量门禁

- `pnpm test`：**353 个测试文件通过，3067 passed / 1 skipped**。
- `pnpm --filter @butler/runtime typecheck`、`pnpm --filter @butler/api typecheck`：**PASS**。
- 改动文件 ESLint：**PASS**。
- 新增单测覆盖：跨项目审批找回、序号确认、多任务编号列表、媒体失败覆盖回复、
  `/记忆` 项目隔离、产物 `projectId`。


