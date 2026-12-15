# Changelog

All notable changes to Butler v5 are documented here.

## [Unreleased]

### 新增

- 渠道层消息协议 v1（`@butler/ports/core/channel-message`）：入站固定 6+1 类（text / image / voice / file / video / command / event），出站固定 4 类（reply-text / reply-media / notice / noop），并给出渠道能力声明与协议不变量校验。任何渠道消息都必须映射到其中一个类别，链接/位置/贴纸按文本处理，不新增类别。
- 渠道层 CI 锚点：`pnpm test:channel-contract` 跑「协议边界 → iLink 入站归一化语料 → 出站请求体 golden → 轮询编排」四段契约测试，CI 在单测前先跑这一组。
- iLink 入站归一化 `normalizeIlinkInbound`：把 `item_list`/`room_id`/`msg_id` 翻成协议消息（含 scope、conversationId、媒体元数据、缺 id 时的确定性合成 id）。
- 部署故障注入 5 例（`scripts/deploy/scenario-faults.sh` / `pnpm test:deploy:faults`，已接入 CI deploy job）：校验和错误、显式端口被占用、配置有 ERROR、缺凭据、产物权限非 0600。每个用例都断言「显式拒绝 + 原因可读 + 不留半成品」——失败后不得残留 `current` / `versions` / `config.yaml`，不得留下 pid 文件或监听进程。
- 备份 → 破坏 → 恢复端到端（`scripts/deploy/scenario-backup-restore.sh` / `pnpm test:deploy:restore`，已接入 CI deploy job）：运行中备份、非空备份目标两种拒绝、manifest 走部署契约、删掉 PGlite 与附件后 restore 能完整恢复（重启后记忆仍在）、坏 manifest 不破坏现有数据、覆盖式恢复把旧数据改名保留为 `.pre-restore-*`。
- N-2 → N-1 → N 连续升级 + 升级中断回滚（`scripts/deploy/scenario-n2-upgrade.sh` / `pnpm test:deploy:n2`，已接入 CI deploy job）：历史版本由 git tag 现场构建；每一步断言 `/health` 版本、PGlite 数据与持久记忆、env 配置不被改写、`versions/` 裁剪到「当前 + 上一个」；中断场景用「能解压、执行即失败」的包触发安装器自身的 rollback —— `current` 指回 N-1、旧版本自动恢复运行、数据与记忆不受影响。

### 变更

- `butler start` 增加与 `restart` 一致的配置门禁：`config.yaml` 有 ERROR 时拒绝启动（非 0 退出、不产生 pid），不再带着坏配置拉起进程后被健康检查兜底；`--daemon` 在 fork 前拒绝，避免孤儿进程。
- CI deploy job 加固：升级链只认发布 tag（`vX.Y.Z*`），避免将来的 nightly/sbom 标签混入；失败时把各冒烟日志按相对路径收集到 `deploy-logs/` 并随 artifact 上传（此前指向的 `/tmp/wfxm-*.log`、`.release-assets/*.log` 实际不存在，上传永远为空）；超时 45 → 60 分钟以覆盖 3 次 tag 现场构建。日志收集与空闲端口选择统一走新增的 `scripts/deploy/smoke-common.sh`（由 install/upgrade/faults/restore/n2 五个脚本复用，未设置 `SMOKE_LOG_DIR` 时仍按原行为清理临时目录）。
- CI 与发布流水线补齐静态/依赖缺口：`scripts/deploy/contract.ts` 纳入类型检查与 lint（新增 `tsconfig.scripts.json` + `pnpm typecheck:scripts`，并把 `scripts/deploy` 加进 eslint 目标，一起接入 `verify:static`；顺带修掉 2 处 `exactOptionalPropertyTypes` 类型错误）；deploy job 缓存 pnpm store 并给 tag 构建加 `--prefer-offline`；冒烟脚本未显式指定 `SMOKE_*_PORT` 时动态挑空闲端口，主机没有 `fuser` 时退回 sleep 等待端口释放；`release.yml` 的 `post-publish` / `upgrade-rollback` 补上 `pnpm install`（冒烟要调用契约 CLI）并在失败时上传 `deploy-logs/`。

- 部署场景 CI 改为「契约锚点」：新增 `@butler/ports/core/deploy-contract`（`/health` 字段、`config.yaml` 必填段与明文密钥禁令、`credentials.yaml` 段白名单、安装产物 0600 权限、systemd 模板 `ExecStart` 形状、备份 manifest），安装/升级/回滚冒烟里的 `grep` 全部换成 `scripts/deploy/contract.ts` 判定；`pnpm test:deploy:contract` 校验契约自身与真实 `/health`、真实 systemd 模板。
- 升级场景不再依赖 GitHub Release：`scripts/deploy/build-tag-tarball.mjs` 用 git worktree 从历史 tag 现场构建 N-1 资产，tag 不存在时明确失败而不是静默跳过；CI deploy job 改为本地构建上一个 tag 后跑 N-1 → N → 回滚。
- 微信出站回复按协议下发：`BUTLER_V5_CHANNEL_OUTBOUND_MEDIA=1` 时回复里的 `[[media:path]]` 拆成「先文本、后附件」，附件走与 `send_wechat_file` 相同的底层发送实现；开关关闭时行为与之前完全一致（标签原样保留）。
- 附件发送失败不回滚消息游标（文本已送达），只有「仅附件」且全部失败时补一条「附件发送失败，请稍后重试。」；空回复不再发送空消息。

## [0.1.0-rc.29] — 2026-12-15

### 修复

- 微信 `/config` 显示生效值：没写进 `config.yaml` 的角色（如 `intake`）会回退到任务层，以前显示「未配置」容易误判成没生效；现在用运行时同一套解析显示实际模型，并标注「沿用任务层 / 默认跟随管家层」。

## [0.1.0-rc.28] — 2026-12-15

### 修复

- 微信 `/set model` 的回显：切换前值显示成 `deepseek/deepseek-flash`，不再把 `{provider,model}` 对象原样打印。
- 切模型只在必要时改写法：原来写成 `provider:` / `model:` 两个键的配置仍保持对象形态，只有简写形态才写 `provider/model`，避免同一文件里两种风格混用。

## [0.1.0-rc.27] — 2026-12-15

### 新增

- 微信内改配置（owner-only）：`/config` 查看当前各角色模型与端口；`/set model [plan|exec|vision|image] <provider>/<model>` 切模型，也支持口语「换模型 …」。
- 切模型**不用重启**：写 `config.yaml`（只改 `model.<角色>` 一行）→ 重投影进程 env → 配置版本 +1 → 下一轮重建装配；管家层当轮生效，任务层从下一个任务生效，正在跑的任务保持原模型。
- 校验沿用 CLI 的模型目录：不在已适配列表、provider 未知、`env` 里已用 `BUTLER_V5_MODEL_*` 固定模型时都拒绝并说明原因。

### 变更

- 配置层（加载/校验/投影/最小文本编辑/模型切换）从 `cli/src/config` 下沉到 `@butler/adapters/config`，CLI 与 API 进程共用同一套实现；`init` 模板与旧 env 迁移仍留在 CLI。

## [0.1.0-rc.26] — 2026-12-15

### 新增

- `wfxm config edit`：用 `$VISUAL` / `$EDITOR`（默认 `vi`）打开 `config.yaml`，保存后自动校验，校验通过再询问是否重启；`--yes` 直接重启、`--no-restart` 只校验。
- `wfxm config set <键> <值>`：改单个配置项（`server.host|port|wsPort|dataDir`、`wechat.enabled|dmPolicy`、`model.planVisionInput`），写入前先校验、写入后按需重启；`--dry-run` 只预览、`--no-restart` 只写入。只改目标行，注释与 `${VAR}` 引用保持不变。
- `wfxm restart` 增加配置前置校验：配置里有 ERROR 时拒绝重启并保留旧进程，不再「先停后启、起不来就下线」。

## [0.1.0-rc.25] — 2026-12-15

### 修复

- `rollback` 重启服务时同样剔除 `BUTLER_VERSION`：回滚后服务按被切回那版的构建号上报，不再显示回滚前的版本号（此前 `current` 已是旧版、`/health` 仍报新版）。
- 升级（`update --apply`）与回滚共用 `childEnvWithoutVersion`，两处都可能把 CLI 自身版本泄漏给子进程，现在统一处理。

## [0.1.0-rc.24] — 2026-12-15

### 修复

- `update --apply` 拉起安装器时剔除 `BUTLER_VERSION`：CLI 会把自己的版本写进 `process.env`，子进程继承后新版本服务仍报旧版本号（`current` 已是新版、`/health` 却显示上一版）。

## [0.1.0-rc.23] — 2026-12-15

### 新增

- `wfxm update --apply`：一句话原地升级（下载安装器 → 停旧进程 → SHA256 校验 → 切 current → 拉起新版），支持 `--yes`、`--tag`、`--dir`；下载优先用 `curl`（走 `HTTP(S)_PROXY`），无 curl 时退回 fetch。
- `wfxm versions`：列出 `versions/` 下已安装版本，标记当前版本与回滚目标，支持 `--json`。
- `wfxm rollback`：默认切回上一版并重启，`--to <版本>` 指定目标、`--no-restart` 只切软链；目标不存在时明确提示可选版本。

### 修复

- `update --apply` 判断“是否已是最新”时以目标安装目录的 `current` 为准（被回滚过也能正确升级），而不是当前 CLI 自身版本。

## [0.1.0-rc.22] — 2026-12-15

### 新增

- `BUTLER_V5_TURN_TRACES=1`：把每轮 turn traces（`agent:iteration:N`、`tool:<name>:ok|error|budget`、`agent:final-iteration`、`agent:iteration-limit*`、`agent:delivery-failed`）写进进程日志，排查“轮次用满 / 工具反复调用”不用再靠猜。
- `wfxm model set --dry-run`：只预览（角色前后对比、是否新增 provider、是否缺 API key），不落盘也不重启。

### 文档

- README 运维小节补 trace 调试开关与常见 trace 含义；写明安装器只保留「当前 + 上一版」，回滚前需 `ls versions/` 确认目标仍在。

## [0.1.0-rc.21] — 2026-12-15

### 修复

- 聊天的工具循环缺少“最后一轮收口”：`conversation-loop`（任务执行）早就会在末轮提示模型「不要再调工具、直接给结论」，但管家层 `butler-runtime` 没有，导致多工具流程（出图、语音、连续诊断）把轮次用满后只回一句“步骤较多”。现在末轮注入同样的收口提示，并记 `agent:final-iteration` trace。

## [0.1.0-rc.20] — 2026-12-14

### 修复

- 出图成功却回复“这轮处理步骤较多”：工具的迭代上限只有 3 轮，图片这类「生成 → 发送 → 收尾」的流程常常用满 3 轮都轮不到最终文本。现在默认迭代上限提到 5 轮；并且迭代耗尽时若 `send_wechat_file` 已成功，收尾文案改为「已发送。」而不是误导读者的“步骤较多”。

## [0.1.0-rc.19] — 2026-12-14

### 新增

- `wfxm update`：对比本机版本与 GitHub 最新 Release，直接给出原地升级命令（`--json` 便于脚本化，`--repo` 可换仓库）。升级本身仍由 `install.sh` 完成，配置与数据保留。

### 变更

- `wfxm model set` 收紧同 provider 换模型：模型不在已适配目录时列出候选并拒绝写入，确认要用私有模型名需加 `--force`。
- `wfxm model set` 换服务商时支持 `--api-key`，或在交互终端里直接输入并写入 `credentials.yaml`；缺 key 时只写配置、不重启服务，避免把正在用的实例打成所有消息失败。

## [0.1.0-rc.18] — 2026-12-14

### 新增

- `wfxm model show`：列出 plan/exec/intake/vision/image 当前引用的 provider/model。
- `wfxm model list [provider]`：列出内置目录里该 provider 已适配的对话/图片模型。
- `wfxm model set <role> <provider>/<model>`：改 `config.yaml` 后自动重启并做健康检查（`--no-restart` 只写配置）。provider 未声明时会按预设自动补全，未知 provider 直接报错拒绝，模型不在目录只提示不阻断；`<provider>/<model>` 只按第一个斜杠切分，OpenRouter 这类带斜杠的模型名也能用。

## [0.1.0-rc.17] — 2026-12-14

### 修复

- 切到 Google Gemini / 智谱 GLM 时聊天必定 404：两个厂商的 OpenAI 兼容端点不在 `/v1` 下（Gemini 是 `/v1beta/openai`、智谱是 `/api/paas/v4`），此前硬拼 `/v1/chat/completions`。现在按 provider 声明自己的 chat 路径，其余 provider 与会话保持 `/v1/chat/completions`。
- 智谱 `cogview-3-flash` 图片生成同样改为 `/api/paas/v4/images/generations`；媒体端口（图片理解/生成）与聊天共用同一套路径规则。

## [0.1.0-rc.16] — 2026-12-14

### 修复

- 选 `MiniMax-H3-Image` 出图失败（提示“图像模型不受支持”）：此前只有设置 `MINIMAX_IMAGE_ENDPOINT=h3` 才走 H3 接口，现在按所选模型名自动选择——H3 模型走 `/v1/images/generations`，`image-01` / `image-01-live` 走 legacy `/v1/image_generation`，env 显式指定仍优先。
- 图片 MIME 改为按文件头嗅探：MiniMax H3 与 legacy 实际返回 JPEG，之前硬标 `image/png`，下游按错误类型发送/落盘。

## [0.1.0-rc.15] — 2026-12-14

### 修复

- 扫码登录不再追问主人微信 ID：iLink 扫码结果本来就带主人 id，向导与 `setup` 直接用它写入 `wechat.ownerId` 并回显，只有扫码没返回时才兜底问一次。
- 修复 `setup` 扫码成功后用户手填的主人 ID 被扫码结果（空值）覆盖的问题。

## [0.1.0-rc.14] — 2026-12-14

### 修复

- 微信配置不再问两次：向导第 1 步选「扫码登录」立刻出二维码并完成登录，安装器不再在向导之后调用 `setup` 第二次询问。
- 向导选项文案改为「选完立刻出二维码」；扫码失败时自动改为暂不启用微信，并提示稍后运行 `butler setup`。

### 模型适配

- MiniMax（国内 / 国际）补齐官方多模态模型：`MiniMax-M4`、`MiniMax-M4-Highspeed`、`MiniMax-Internal-Model`、`MiniMax-M3.1-Flash`、`MiniMax-M3`，连同 `MiniMax-Text-01` 均可作为图片理解模型选择。
- MiniMax 图片生成模型补齐为 `image-01`、`image-01-live`、`MiniMax-H3-Image`，向导与配置模板均可直接选择。

### 引导

- 主人微信 ID 说明改为「allowlist 必填：不填则所有私聊消息都会被拒绝」，可以直接回车跳过，稍后在 `config.yaml` 的 `wechat.ownerId` 补上；扫码返回主人 ID 时会自动回填。

## [0.1.0-rc.13] — 2026-12-14

### 修复

- 修复安装器在配置向导之后调用 `setup --env` 报 `unknown option '--env'`：微信扫码步骤现在能正常进入。
- 扫码登录后补问主人微信 ID：此前扫码成功但 allowlist 缺少 owner，doctor 仍判 FAIL。

### 安装与引导

- 引导顺序改为「微信 → 管家层 → 任务层 → 图片理解 → 图片生成」，微信放在第一步，模型允许跳过稍后编辑 `config.yaml`。
- 每个角色（管家 / 任务 / 视觉 / 图片生成）都可独立选择服务商与模型，凭据按 provider 自动合并去重。
- 选定服务商后先列出内置目录里已适配的模型，并标注是否支持图片；可输序号，也可直接写模型名，自定义名称会提示「不在已适配列表」。
- 图片生成按所选服务商列出对应模型（如 MiniMax `image-01`、OpenAI `gpt-image-1`），不再默认写死 `gpt-image-1`。
- 跳过模型配置时安装器不启动服务，并提示后续编辑 `config.yaml`。

## [0.1.0-rc.12] — 2026-12-14

### 配置体系

- 配置入口改为 `config.yaml` + `credentials.yaml`：分层加载 `/etc/wfxm` → `~/.config/wfxm` → `./wfxm.yaml` → `--config`，凭据文件强制 0600，env 只作为 CI 与临时覆盖。
- 新增 `wfxm config show|path`、`wfxm migrate --from-env`；存量 env 可一次性迁移，未迁移的部署仍按旧 env 运行。
- 安装器改为生成并使用 `config.yaml`，systemd 单元同时挂主配置与覆盖 env。

### 模型适配

- provider 改为配置化：内置 DeepSeek、MiniMax（国内/国际）、Anthropic、OpenAI、DashScope、Moonshot、智谱、Gemini、xAI、Groq、OpenRouter、硅基流动、Ollama 预设，也可接入任意 OpenAI / Anthropic 兼容网关。
- 角色模型由模型名猜测改为显式 `{ provider, model }`；视觉能力以 `models[].input` 声明为准，不再靠名称子串判断。
- 图片生成支持通用 `/v1/images/generations`，保留 MiniMax legacy/H3 通道。

### 安装与引导

- 全新安装在交互终端直接进入完整配置向导（服务商 → 凭据 → 管家/任务模型 → 图片 → 微信），不再先生成没有模型的占位 `config.yaml` 再要求手改。
- 向导选择「稍后扫码」时安装器接着进入微信扫码；选择已有 token 或暂不启用则跳过；完成后自动启动并检查 `/health`。
- 非交互安装（CI / 管道）保持 `init --yes` 行为不变。

### CI

- 新增 `deploy` 作业：打包 → 安装 + 配置模板 doctor → 下载上一 Release 做升级/回滚冒烟。

## [0.1.0-rc.11] — 2026-12-14

### 发布与部署保障

- 新增[稳定部署保障方案](docs/deployment/STABLE-DEPLOYMENT-ASSURANCE.md)：验证矩阵、L0–L4 保障分层、发布后 30 分钟检查与回滚步骤。
- CI 与 Release 增加网关冒烟回归：真实网关 + 离线 LLM fixture，覆盖 WS、微信命令、项目面、任务、记忆与文档 ingest；此前该脚本只能手动运行。
- 安装冒烟从「能启动」扩展为「能启动 + 配置正确 + 能收消息」：新增 `doctor --require-llm`、`/v1/wechat/inbound` 入站请求与重启后校验。
- 新增 N-1 → N 升级与回滚冒烟：安装上一版本写入 durable memory，升级后断言 env 与数据保留，再恢复备份回滚并启动；Release 发布后自动执行。

### 安装与配置

- env 模板微信段落区分必填与选填：必填 `BUTLER_V5_ILINK_ENABLED`、`WECHAT_TOKEN`，allowlist 策略下需 `BUTLER_OWNER_WECHAT_ID` 或 `WECHAT_ALLOWED_USERS`；其余标明选填与默认值。

## [0.1.0-rc.10] — 2026-12-11

### 修复

- 微信记忆确认支持自然语言「确认记忆」：此前只有 `/确认记忆` 会触发命令，直接回复「确认记忆」会被模型假装确认、实际仍是 candidate。现在两种写法都会真正提升为 confirmed，并提供短 id / 批量参数支持。
- 候选记忆与纠错候选的提示文案统一为「回复「/确认记忆」后生效」，避免引导到不存在的命令。

## [0.1.0-rc.9] — 2026-12-11

### 修复

- 图片直通能力按模型名判断而非 provider：`deepseek-flash` 支持图片输入，`deepseek-v4-pro` / `deepseek-chat` / `deepseek-reasoner` 不支持；新增 `BUTLER_V5_PLAN_VISION_INPUT=auto|on|off` 强制开关。
- 视觉工具不再把纯文本主模型当作视觉模型：`DEEPSEEK_VISION_MODEL` 留空时默认 `deepseek-flash`，避免 `deepseek-v4-pro` 被当作视觉模型调用。
- doctor 增加 `plan-vision` 状态，并校验视觉模型是否真的支持图片输入；主模型不支持视觉且未配置视觉 provider 时给出告警。

## [0.1.0-rc.8] — 2026-12-11

### 安装与配置

- env 模板重排为「运行 / 安全 / 模型 / 图片 / 路径 / 微信」：模型一节列出支持的 provider（DeepSeek、MiniMax 国内/国际、Anthropic、DashScope）、对应 key、模型名示例和兼容网关；图片一节只保留与所选 provider 一致的配置，不再留空值占位。
- `butler setup` 只配置微信（扫码 / 已有 token / 关闭）；模型和图片能力改为在 env 第 3、4 节手动填写。模型未填时向导保存微信配置并打印下一步，不再以自检失败收场。
- 扫码写入的微信凭据合并为一个中文分组块，去掉 `Native iLink credentials` 歧义标题；重写时清除旧的微信键和注释占位，避免重复键。
- 安装器在向导结束后重新校验模型配置；未配置时不再误报服务已启动。
- 图片理解默认复用主模型同家的视觉模型（主模型是 MiniMax / Claude 时无需再单独配置）；只有主模型通道不带视觉时才需显式指定 `BUTLER_V5_VISION_PROVIDER`。图片生成仍需单独配置 MiniMax key。
- README、DEPLOYMENT、ENV 补充 provider 支持范围与微信必填项表格。

### 多模态

- 微信入站图片在管家层直通：iLink poller 上报图片附件 id，API 读取后以 base64 多模态块随当前轮发给支持视觉的主模型（MiniMax / Claude 等），不再强制先走 `image_understand`。
- 纯文本主模型（如 DeepSeek）行为不变：对话只发文本，仍由 `image_understand` 工具兜底；任务层（子代理）始终保留该工具。
- 图片 base64 仅在当前模型调用内存在，写入会话前剥离，不落库、不进入历史摘要。

## [0.1.0-rc.7] — 2026-12-11

### 安装与运维

- 升级成功后只保留 `versions/` 下 current 指向的版本和最近安装的另一个版本，其余旧版本自动删除，安装目录不再随每次升级线性膨胀。
- `butler setup` 的 env 自动备份只保留最近 3 份（`env.bak-<时间戳>`），手工命名的备份不受影响。
- 启动 daemon 前检查 `butler.log`：超过 10MB 轮转为 `.1`，最多保留两份，避免长期运行写满磁盘。

### 修复

- `butler setup` 全部保持现状时，每次运行仍会在 `env` 末尾追加一个空行（`updateEnvContent` 保留了 split 产生的空尾巴）。现在统一裁剪尾部空行，重复运行配置字节不变。

## [0.1.0-rc.6] — 2026-12-11

### 修复

- 已绑定的微信再次扫码时，iLink 返回 `binded_redirect`（不会下发新 token）；旧实现把它当成等待状态，`butler setup` 会一直挂住。现在显式识别该状态，提示「已绑定，沿用现有 token」并继续，不再卡死或误报登录失败。
- 向导中该情形输出中性提示（`微信：该微信已绑定此机器人，无需重新扫码，沿用现有 token。`），并补了适配器与登录流程单测。

## [0.1.0-rc.5] — 2026-12-11

### 安装与配置

- `butler setup` / `butler wechat-login` 扫码时在终端用半块字符（`▀ ▄ █`）直接渲染二维码（白底黑块），SSH / MobaXterm 连服务器也能扫；同时把二维码渲染成 env 同目录的 `wechat-login-qr.png` 并打印路径。
- 扫码提示补充有效期说明：服务端二维码约 2 分钟过期，过期自动刷新（最多 3 次），每次刷新都会重新渲染终端二维码并覆盖 PNG。
- 扫码登录新增 `qrcode` 运行时依赖，随单文件 CLI 产物打包，安装端无需额外安装。

### 修复

- 重跑安装（升级）时 `env` 末尾会累积空行：`set_env_value` 写前裁剪尾部空行，重复升级不再改动配置内容。
- `butler setup` 第 3 步在切换管家模型后仍显示旧任务模型，容易误解「回车保留」的结果；现在提示「当前：旧值；回车将改为 新值」。
- 发布流程改为 `gh release upload --clobber` 幂等上传后，`release-eval-policy` 单测仍断言旧的 action 上传参数，导致发布门禁误报；已同步为校验幂等上传与资产齐全检查。

## [0.1.0-rc.4] — 2026-12-11

### 安装与配置

- 新增 `butler setup`：四组配置向导（微信扫码 / 已有 token、管家模型、任务层模型、图片能力），已有值回车保留；写入前备份 env 并原子替换，随后自动 `doctor`、重启服务并等待 `/health`。`init --interactive` 保持兼容。
- `install.sh` 改为单一安装根（默认 `~/butler-lab`）：`bin/`、`env`、`data/`、`versions/`、`current`、`downloads/` 全部派生自根目录。
- 安装与升级共用同一入口：自动停止同目录旧实例（优先停止 systemd 服务；校验 PID 身份后 SIGTERM，超时强制结束）；端口被占用时自动顺延并写回 env。
- 按版本安装并原子切换 `current`，安装失败回滚上一版本；检测到旧版 `~/.local/share/butler` 布局时原地迁移 `package/` 到 `versions/`，并保留原 env / bin / data 路径。
- 安装完成后：已配置且原服务在运行会自动恢复；未配置且处于终端时自动进入 `butler setup`，否则打印下一步命令。新增 `--no-setup` 跳过向导。

### 修复

- `doctor` 的 `llm` 检查只统计模型角色实际使用的 provider；仅用于图片能力的 MiniMax key 不再被误报为 LLM key，并在详情中单独标注。

## [0.1.0-rc.3] — 2026-12-10

### 安装与部署

- 默认微信入站项目 `projectId=wechat` 映射到工作区；未配置 `BUTLER_V5_PROJECT_ROOTS` 时，图片理解/生成、`send_wechat_file`、Skill 与能力管理工具不再静默缺席。
- `wfxm init` 与安装器写入 `BUTLER_V5_MEMORY_PATH`、`BUTLER_V5_ATTACHMENTS_DIR`、`BUTLER_V5_ILINK_SYNC_BUF_PATH` 的绝对路径，避免 attachments 随工作目录漂移、导致 doctor 与服务读写不同位置。
- `install.sh` 检测已安装 CLI 是否支持 `doctor --require-llm`；回滚到旧版本 tarball 时自动降级，避免安装门禁误报。
- 安装引导明确任务层模型（EXEC）可以单独配置；DeepSeek 用户可单独输入 MiniMax 图片生成 key，图片理解与生成分开说明。

### 验证

- 真实微信 bot B + 真实模型/图片 key，隔离执行 Release ×2、Source ×2 安装与部署后验证；管理 CLI 与交互式 init 通过。
- 真实 MiniMax `image-01` 生成图片，并按默认微信项目路径发送成功。

## [0.1.0-rc.2] — 2026-12-10

### 安装与部署

- `install.sh` 在安装末尾执行 `doctor --no-api --require-llm`；没有 LLM key 或模型角色时退出 1，并打印编辑 env、`init --interactive` 和重新自检的命令。
- 新增 `wfxm start --daemon`、`status`、`stop`、`restart`；PID 默认写在数据目录旁，日志默认同目录 `butler.log`，可用 `BUTLER_V5_PID_FILE` / `BUTLER_V5_LOG_FILE` 覆盖。
- systemd 保持可选：只负责开机自启和崩溃重启；未安装服务时用 CLI 管理。独立 systemd lab 已验证 `wfxm stop` 与 `systemctl start/stop`。
- 安装冒烟预置模型配置，避免安装门禁把“未配置”误判为安装失败。

### 验证

- Release、Source、从零 onboarding、systemd 四套隔离实例通过；真实微信 bot、扫码新 bot、iLink mock 均已收发验证。
- 真实 MiniMax `image-01` legacy 接口生成 1024x1024 JPEG 通过。
- `pnpm verify:release` 通过。

## [0.1.0-rc.1] — 2026-12-08（预发布，2026-12-10 发布）

首个统一版本号的 RC 预发布版。2026-12-10 已通过新发布流水线发布，`pnpm verify:release` 与发布后资产复验均通过；真实微信第二账号、72 小时 soak 等验收仍待完成。

### 安装与部署

- 统一根包及全部发布 workspace 为 `0.1.0-rc.1`，新增 `pnpm version:check` / `version:set`，发布前校验 tag 与包版本。
- 明确 Ubuntu/Linux x86_64、Node.js 22.x、systemd user、PGlite 为首要原生支持路径；RC1 发布验收仅覆盖源码与 GitHub Release tarball，Docker/GHCR/Compose/Postgres 多副本搁置。
- `install.sh` 支持本地 `--tarball`、`--bin-dir`、`--data-dir`、`--env-file`、`--service-name`、端口参数；tarball 安装免 pnpm/源码构建。
- 显式自定义 `--data-dir` 时，为未配置的 memory、attachments 和 iLink 游标补隔离路径，已有 env/外部注入值优先。
- `wechat-login --env`、`BUTLER_ENV_FILE`、`doctor`、backup/restore 和服务模板使用一致的配置解析规则；登录轮换 token 前备份 env。

### 微信与可靠性

- 扫码确认后自动保存 owner；新绑定且未显式配置 DM policy 时采用 allowlist，重新扫码保留已有 owner 和显式策略。
- 空白 allowlist、非法 DM policy 或已启用但配置无效时 fail closed，避免意外开放私聊或“假健康”。
- iLink 游标改为原子写入、0600 权限和损坏显式报错；批次处理完成后再推进游标，空轮询及时保存。
- PGlite backup/restore 纳入 iLink 游标；恢复保留旧数据目录并拒绝跨后端恢复。
- 启动时将崩溃遗留的 `running` 开发任务标记为中断，不自动重放模型或工具；保留 transcript 并提示检查工作区后显式继续。
- HTTP/WS 端口冲突输出明确的占用与端口覆盖提示，不再以未处理监听异常堆栈退出。

### 模型与开发任务

- `doctor --check-model-api --no-api` 可发送一次最小真实模型请求；错误信息脱敏并区分认证、网络和模型错误。
- pi task layer 的 exec 模型按角色解析，DeepSeek-only 安装不再被强制要求 MiniMax 配置。
- MiniMax 显式区域 base URL 与 CN/国际 key 成对选择，避免占位国际 key 覆盖真实 CN 凭据；真实评测 harness 仅在无任何真实模型 key 时注入占位凭据。
- 增加确定性测试完整性守卫：忽略测试退出码、删除测试等明确篡改不可由普通审批放行；正常测试命令和源码修改不受影响。

### 已知限制与未完成验收

- 已完成普通微信消息的持久化回执与完成响应重放，同 ID 不同内容返回冲突；崩溃在途消息可在租约后重试，但不保证 exactly-once。崩溃遗留开发任务会标记为中断而非自动重放，也不支持自动续跑。
- Postgres 代码保留，但 RC1 未完成完整进程级生产恢复验收。
- 真实微信第二账号非 owner 真机测试、72 小时 soak、RC1 实物 Release 下载安装尚未完成。
- RC1 是首个公开预发布版本，无旧公开版本的升级/回滚演练；从 RC2 起验证跨版本升级与备份回滚。
- 安全/审批/防篡改/诚实停止和真实模型阈值以最终验收报告为准；未通过前不得标记稳定版 Go。

## [0.0.1] — 2026-07-31

### Architecture

- Initial FC/IS (Functional Core / Imperative Shell) architecture
- 6 domain modules: conversation, tools, memory, workflows, projects, permissions
- 11 Effect-TS Port Tags: LLMService, ToolExecutor, EventStoreService, LoopInterrupt, GuardService, WeChatGateway, MCPDiscovery, ProjectService, MemoryService, WorkflowService, Config
- 10 GUARD mechanisms: evidence gating, load-bearing protection, owner offline, human sig, multi-file chain, verification level, role separation, 3-layer self-heal, anti-pattern archive, chaos drill
- Event Sourcing + CQRS with DeltaChannel
- 7-level decision ladder for development
- Scope boundary 4-column table

### Packages

- `@butler/domain` — 6-domain ADT + pure functions
- `@butler/ports` — 11 Effect-TS Context Tags
- `@butler/application` — 4 use cases (runLoop, delegateTask, runWorkflow, dream)
- `@butler/infrastructure` — Layer implementations + adapters
- `@butler/config` — Single Schema configuration with @effect/schema
- `@butler/shared` — Cross-package utilities

### Testing

- 3062 tests across 293 files
- Domain pure function tests (zero mock)
- Application orchestration tests (Mock Layer injection)
- Infrastructure integration tests
- Guard tests (architecture constraint verification)
- Meta-audit tests (mock integrity + circular dependency detection)
- Contract tests (Port stability + ConfigSchema validation)

### Development Standards

- `.editorconfig` + `.prettierrc` + `.prettierignore`
- `.nvmrc` + `.node-version` (Node.js 20)
- Enhanced ESLint rules (no-throw-literal, consistent-type-imports, prefer-readonly)
- `.gitignore` includes `*.tsbuildinfo`, `.env.local`
- `hooks/` PreToolUse + PostToolUse (protected file checks, auto-test on edit)
- `scripts/run-test-layer.sh` — layered test runner
- `scripts/typecheck-gate.sh` — typecheck + file size + protected file check
- `.butler/` configuration (scope-boundaries, load-bearing-marks, anti-patterns)
- GitHub Actions CI (typecheck + test with PostgreSQL)

### Documentation

- `README.md` — project overview
- `DESIGN.md` — architecture design reference
- `AGENTS.md` — AI coding tool behavior contract
- `.cursorrules` — AI tool rules (BLOCK/MUST/SHOULD)
- `CONTRIBUTING.md` — contribution guide
- `.env.example` — environment variable template
