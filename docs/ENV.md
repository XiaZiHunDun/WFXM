# Butler v5 — Environment Variables Inventory

> **生成日期**: 2026-09-22 | **状态**: post-D79 (127 ship 累計) | **读者**: Owner / Self-hosting admin / Integrator
> **关系**:
> - 功能视角 → [`FEATURES.md`](FEATURES.md)
> - HTTP/WS API surface → [`API_ENDPOINTS.md`](API_ENDPOINTS.md)
> - 目标架构 → [`../DESIGN.md`](../DESIGN.md) §16 (部署)
> - 自托管完整路径（env 填写 + docker + demo）→ [`deployment/SELF-HOSTING.md`](deployment/SELF-HOSTING.md)
> - 生产加固（secrets + 容器 + 网络）→ [`deployment/production-hardening.md`](deployment/production-hardening.md)
> - v5 env example → [`../.env.example`](../.env.example)

> **范围**: 本表仅覆盖 **`BUTLER_V5_*` 前缀**（butler-v5 实际读取）。v4 的 `BUTLER_*` 已随 v4 退役删除，不再维护。

---

## 图例

- ✅ **必填**（生产环境无默认 / 缺失 fail-closed）
- 🟡 **选填**（有合理 default；0/空 = 关闭）
- 📅 **stub**（handler 接了 env 但当前 disabled / 触发条件未达）
- ❌ **legacy**（保留兼容；新代码勿依赖）

## §0 配置入口（`wfxm init` / `wfxm doctor`）

> **日常配置不再写 env**：`config.yaml`（服务 / provider / 角色模型 / 微信 / 路径）
> + `credentials.yaml`（只放密钥，0600）。环境变量仅用于 CI 与临时覆盖。
>
> - 位置优先级：`/etc/wfxm/config.yaml` → `~/.config/wfxm/config.yaml` → `./wfxm.yaml` → `--config`
> - 模板：[`../config.example.yaml`](../config.example.yaml) / [`../credentials.example.yaml`](../credentials.example.yaml)
> - `wfxm init` 默认交互（provider → 凭据 → 管家/任务模型 → 图片能力 → 微信 → 自检）；`--yes` 从现有 env 迁移
> - `wfxm config show|path` 查看生效配置；`wfxm migrate --from-env .env` 一次性迁移
> - provider 是通用概念：任意 OpenAI / Anthropic 兼容网关都能接入，内置预设见 `packages/ports/src/core/model-presets.ts`
> - 模型能力（是否读图）以 `providers.<id>.models[].input` 为准；`model.planVisionInput` 只是开关
> - `runtime.env` 可承接尚未结构化、但仍需透传的高级开关
>
> 最小可启动配置是“一个 provider key + `model.plan`”；任务层模型、视觉、图片生成和微信都是可选增强。
>
> 下文各节仍列出 `BUTLER_V5_*` 变量的含义——它们现在主要由配置层投影产生，
> 只有需要覆盖或做集成时才需要手工设置。
> 图片理解按「模型」判断而非 provider：`deepseek-flash`、MiniMax、Claude、qwen-vl 支持图片输入；`deepseek-v4-pro` / `deepseek-chat` / `deepseek-reasoner` 等纯文本模型不支持。支持时用户发来的图片直接作为多模态消息发给主模型；不支持时对话只发文本，需要显式设置 `BUTLER_V5_VISION_PROVIDER` 与对应的 `*_VISION_MODEL`，模型改用 `image_understand` 工具。模型名识别不准时用 `BUTLER_V5_PLAN_VISION_INPUT=auto|on|off` 强制开关。任务层（子代理）始终保留 `image_understand` 工具。图片生成目前仅 MiniMax，必须单独配置 MiniMax key。

支持的模型 provider（选一家填写；模型名按前缀路由）：

| provider | API key | 模型名示例 | 兼容网关 |
|---|---|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-flash` | `DEEPSEEK_BASE_URL` |
| MiniMax 国内 | `MINIMAX_CN_API_KEY` | `MiniMax-M3.1-Flash` / `deepseek-flash` | `MINIMAX_BASE_URL` |
| MiniMax 国际 | `MINIMAX_API_KEY` | `MiniMax-M3.1-Flash` / `deepseek-flash` | `MINIMAX_BASE_URL` |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-sonnet-4-20250514` | `ANTHROPIC_BASE_URL` |
| DashScope（通义千问） | `DASHSCOPE_API_KEY` | `qwen-turbo` | — |

> 模型名以 `deepseek` 开头路由到 DeepSeek，以 `minimax` / `abab` 开头路由到 MiniMax；其余名称按已配置的 key 归属选择。显式 provider 优先于模型名前缀（`BUTLER_V5_MODEL_<ROLE>_PROVIDER` 或 config `model.<role>.provider`），例如两个 key 共存时要用 MiniMax 的 `deepseek-flash`，需指定 provider 为 `minimax`。兼容网关必须是 OpenAI / Anthropic 兼容端点。

| 组 | 变量 | 默认 | 必填条件 | doctor 校验 |
|---|---|---|---|---|
| 记忆 | `memory` 检查项 | — | — | `wfxm doctor` 打开嵌入式库后输出 `memory.candidates_pending` 等（M8） |
| PK 配置 | `project-knowledge` 检查项 | — | — | manifest ↔ `BUTLER_V5_PROJECT_ROOTS` ↔ `INBOUND_MAP`；各 project root 下 glob **0 文件**告警 |
| 会话 FTS | `butler-session-sqlite` 检查项 | — | `BUTLER_V5_BUTLER_SESSION_STORE=sqlite` | `better-sqlite3` 探测 + `BUTLER_V5_SQLITE_PATH` 父目录可写 |
| Phase S | `sqlite-migration` 检查项 | — | `pglite` + 混合会话 SQLite | 提示运行 `wfxm migrate-pglite-to-sqlite --write-config` |
| 运行 | `BUTLER_V5_DB` | `pglite` | 总是 | 枚举 |
| 运行 | `BUTLER_V5_PGLITE_DATA_DIR` | `~/.butler/v5-data` | 非 postgres | 路径可写 |
| 运行 | `PORT` / `WS_PORT` | `3000` / `3001` | 总是 | 1-65535 且不相同 |
| 安全 | `BUTLER_V5_INBOUND_SHARED_SECRET` | init 自动生成 | 总是 | 非 demo 默认值 |
| 模型 | `DEEPSEEK_API_KEY` / `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` / `ANTHROPIC_API_KEY` / `DASHSCOPE_API_KEY` | 空 | 至少一个 | 至少一个非空 |
| 模型 | `BUTLER_V5_MODEL_PLAN` | `deepseek-flash` | 总是 | 模型名与 key 的 provider 匹配 |
| 模型 | `BUTLER_V5_MODEL_EXEC` | 跟随 plan | 可选，缺省跟随 plan | 模型名与 key 的 provider 匹配 |
| 模型 | `BUTLER_V5_MODEL_INTAKE` | 跟随 plan | 可选，缺省跟随 plan | 模型名与 key 的 provider 匹配 |
| 图片 | `BUTLER_V5_PLAN_VISION_INPUT` | `auto` | 可选 | `auto` \| `on` \| `off`；on 时强制图片直发主模型 |
| 图片 | `MINIMAX_VISION_MODEL` | `MiniMax-M3.1-Flash` | 启用视觉理解 | provider 有 key，且模型支持图片输入 |
| 图片 | `MINIMAX_IMAGE_MODEL` | `image-01` | 启用图片生成 | 需要 MiniMax key |
| 图片 | `MINIMAX_IMAGE_ENDPOINT` | `legacy` | 启用图片生成 | `legacy` \| `h3` |
| 图片 | `BUTLER_V5_VISION_PROVIDER` | `minimax` | 启用视觉理解 | `minimax` \| `deepseek` 且有对应 key |
| 图片 | `DEEPSEEK_VISION_MODEL` | `deepseek-flash` | 视觉走 DeepSeek | `DEEPSEEK_API_KEY` 存在，且模型支持图片输入（勿填 `deepseek-v4-pro`） |
| 图片 | `BUTLER_V5_IMAGE_MAX_INPUT_BYTES` | `10485760` | 可选 | 正整数 |
| 图片 | `BUTLER_V5_OCR_ENABLED` | `0` | 需要 OCR | 必须能构造视觉 port |
| 微信 | `BUTLER_V5_ILINK_ENABLED` | `0` | 可选 | 布尔 |
| 微信 | `WECHAT_TOKEN` | 空 | iLink 启用 | 非空且非开发默认值 |
| 微信 | `WECHAT_DM_POLICY` | `allowlist` | iLink 启用 | `allowlist` \| `open` \| `disabled` |
| 微信 | `WECHAT_ALLOWED_USERS` / `BUTLER_OWNER_WECHAT_ID` | 空 | allowlist 启用 | 至少一个非空 |
| 路径 | `BUTLER_V5_MEMORY_PATH` / `BUTLER_V5_ATTACHMENTS_DIR` / `BUTLER_V5_ILINK_SYNC_BUF_PATH` | 派生自数据目录 | `wfxm init` / 安装器写入 | 父目录可写 |

## §1 Server / Working Set

> DESIGN §16（单机自托管模块化单体）。DB 默认 PGlite；Postgres 为可选后端。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `DATABASE_URL` | string | — | 可选 Postgres DSN；仅 `BUTLER_V5_DB=postgres` 时需要 | [`packages/persistence/src/db-open.ts`](../packages/persistence/src/db-open.ts) | 🟡 |
| `BUTLER_V5_DB` | enum | `pglite` | `pglite` \| `postgres` \| `sqlite`（全库嵌入式，需 `better-sqlite3`）；混合：`pglite` + `BUTLER_V5_BUTLER_SESSION_STORE=sqlite` 仅会话 FTS 分文件 | [`packages/persistence/src/db-kind.ts`](../packages/persistence/src/db-kind.ts) | 🟡 |
| `BUTLER_V5_SQLITE_PATH` | path | `:memory:`（测试）/ `~/.butler/v5.sqlite` | Phase S 全库 SQLite 文件；`wfxm migrate-pglite-to-sqlite --sqlite-path` 目标 | [`packages/persistence/src/sqlite/resolve-sqlite-path.ts`](../packages/persistence/src/sqlite/resolve-sqlite-path.ts) | 🟡 |
| `BUTLER_V5_BUTLER_SESSION_STORE` | enum | `drizzle` | `drizzle`（随主库 `butler_sessions`）\| `sqlite`（独立 FTS5 文件，需可用 `better-sqlite3`） | [`packages/persistence/src/resolve-butler-session-store.ts`](../packages/persistence/src/resolve-butler-session-store.ts) | 🟡 |
| `BUTLER_V5_PGLITE_DATA_DIR` | path | `~/.butler/v5-data` | PGlite 落盘；`memory` / `:memory:` 强制内存 | [`packages/persistence/src/memory/runtime-store.ts`](../packages/persistence/src/memory/runtime-store.ts) | 🟡 |
| `BUTLER_V5_READ_MODEL` | enum | `relational` | `event_store` \| `hybrid` \| `relational` | `wiring.ts` | 🟡 |
| `BUTLER_V5_WORKSPACE_ROOT` | path | cwd | `read_file` / `run_command` 工作区根 | [`apps/api/src/project/workspace-tools.ts`](../apps/api/src/project/workspace-tools.ts) | ✅ (D77 T6 harden) |
| `BUTLER_V5_WORKING_SET_MAX_CHARS` | int | 20000 | 单 Run working set 字符上限 | [`packages/runtime/src/working-set.ts`](../packages/runtime/src/working-set.ts), DESIGN §6.1 | 🟡 |
| `BUTLER_V5_WORKING_SET_MAX_MESSAGES` | int | 50 | working set 消息条数上限 | `working-set.ts` | 🟡 |
| `BUTLER_V5_DEV_WORKING_SET_MAX_CHARS` | int | 同上 | dev role 专属 working set 上限 | `working-set.ts` | 🟡 |
| `BUTLER_V5_DEV_WORKING_SET_MAX_MESSAGES` | int | 同上 | dev role 专属 | `working-set.ts` | 🟡 |
| `NODE_ENV` | enum | `development` | `production` 且无 `DATABASE_URL` 时默认 PGlite；显式 `BUTLER_V5_DB` 优先 | [`packages/persistence/src/db-kind.ts`](../packages/persistence/src/db-kind.ts) | ✅ (prod) |

## §2 Inbound / Channel API

> DESIGN §8 channel-webhook. 单 secret 入口 + 可选 channel 边界 allowlist。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_INBOUND_SHARED_SECRET` | string | `test-inbound-secret-9c2f` (demo) | `/v1/wechat/inbound` + `/v1/channel/inbound` + `/v1/ws/subscribe` 的 `x-inbound-secret` 校验；**生产必填且覆盖 demo 默认** | [`apps/api/src/http/routes/inbound.ts`](../apps/api/src/http/routes/inbound.ts), [`routes/ws-subscribe.ts`](../apps/api/src/http/routes/ws-subscribe.ts) | ✅ (生产) |
| `BUTLER_V5_CHANNEL_INBOUND_SECRET` | string | 同上 alias | 通道内独立 secret（备用 alias） | [`apps/api/src/http/routes/inbound.ts:202`](../apps/api/src/http/routes/inbound.ts) | 🟡 |
| `BUTLER_V5_CHANNEL_API_ENABLED` | bool | `0` | `1` 启用 `POST /v1/channel/inbound` | [`apps/api/src/http/routes/inbound.ts`](../apps/api/src/http/routes/inbound.ts) | 🟡 |
| `BUTLER_V5_CHANNEL_ALLOWLIST` | csv | `[]` | 允许的 `channelId` 列表（空=不限制） | `routes/inbound.ts` | 🟡 |
| `BUTLER_V5_CHANNEL_ROLLBACK` | csv | `[]` | 渠道级灰度/回滚：列出的 `channelId` 不装配 runtime，直接返回固定停用提示（P19-F4） | [`apps/api/src/wechat/channel-config.ts`](../apps/api/src/wechat/channel-config.ts) | 🟡 |
| `BUTLER_V5_CHANNEL_ENGINE` / `BUTLER_V5_<CHANNEL>_ENGINE` | enum | — | **已废弃**：不再切换后端，所有渠道统一走 `ButlerRuntime`；读到 `legacy` 只打印一次兼容 warn（P19-F1） | [`apps/api/src/wechat/channel-inbound.ts`](../apps/api/src/wechat/channel-inbound.ts) | ⛔ 兼容 |
| `BUTLER_V5_CHANNEL_OUTBOUND_MEDIA` | bool | `0` | `1` 时解析回复 `[[media:path]]` 经 Slack `files.upload` / Telegram `sendPhoto` 出站 | [`apps/api/src/wechat/channel-outbound-media.ts`](../apps/api/src/wechat/channel-outbound-media.ts) | 🟡 |
| `BUTLER_V5_INBOUND_ALLOW_PRIVATE_HOSTS` | bool | `0` | `1` 时允许 iLink 解析内网 host | `apps/api/src/wechat/ilink-config.ts` | 🟡 |

## §3 WeChat (iLink + state)

> DESIGN §8 Channel WeChat canonical driving adapter。iLink 长轮询是默认通道。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_ILINK_ENABLED` | bool | `0` | `1` 启用原生 iLink long-poll（需 `WECHAT_TOKEN`） | [`apps/api/src/wechat/ilink-config.ts`](../apps/api/src/wechat/ilink-config.ts) | ✅ |
| `BUTLER_V5_ILINK_INBOUND_TIMEOUT_MS` | int | — | iLink 入站处理超时 | `ilink-config.ts` | 🟡 |
| `BUTLER_V5_ILINK_LONG_POLL_MS` | int | — | iLink 长轮询间隔 | `ilink-config.ts` | 🟡 |
| `BUTLER_V5_ILINK_PING_TO` | int | — | iLink ping 超时 | `ilink-config.ts` | 🟡 |
| `BUTLER_V5_ILINK_EMPTY_DELAY_MS` | int | — | iLink 空轮询延迟 | `ilink-config.ts` | 🟡 |
| `BUTLER_V5_ILINK_SESSION_SLEEP_MS` | int | — | iLink session sleep | `ilink-config.ts` | 🟡 |
| `BUTLER_V5_ILINK_SYNC_BUF_PATH` | path | — | iLink 同步 buffer 路径 | `ilink-sync.ts` | 🟡 |
| `WECHAT_TOKEN` | string | — | iLink 长轮询 token（与 v4 共用 env） | `ilink-config.ts`, DESIGN §7.1 | ✅ (生产) |
| `BUTLER_V5_WECHAT_SESSION_STATE` | path | — | wechat session state 持久化 | [`apps/api/src/wechat/session-state.ts`](../apps/api/src/wechat/session-state.ts) | 🟡 |
| `BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE` | path | — | active project store 路径 | [`apps/api/src/wechat/active-project.ts`](../apps/api/src/wechat/active-project.ts) | 🟡 |
| `BUTLER_V5_WECHAT_PROJECT_PATHS` | csv | — | wechat project paths 列表 | [`apps/api/src/wechat/project-switch.ts`](../apps/api/src/wechat/project-switch.ts) | 🟡 |
| `BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH` | path | — | wechat tool allowlist 文件路径 | [`apps/api/src/wechat/tool-allowlist.ts`](../apps/api/src/wechat/tool-allowlist.ts) | 🟡 |
| `WECHAT_APP_ID` | string | — | 微信 AppID（v4 compat） | `.env.example` | 🟡 |
| `WECHAT_APP_SECRET` | string | — | 微信 AppSecret（v4 compat） | `.env.example` | 🟡 |

## §4 Slack

> D63 T3 SEC-006 Slack signing secret fail-closed + D71 T4 SEC-004 user allowlist。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_SLACK_ENABLED` | bool | `0` | `1` 启用 `POST /v1/channel/slack/events` | [`apps/api/src/http/routes/slack-events.ts`](../apps/api/src/http/routes/slack-events.ts) | ✅ |
| `BUTLER_V5_SLACK_SIGNING_SECRET` | string | — | Slack HMAC 签名密钥；生产必填（fail-closed） | `routes/slack-events.ts`, DESIGN §16 | ✅ (生产) |
| `BUTLER_V5_SLACK_BOT_TOKEN` | secret | — | Slack Bot token；设置后 webhook 自动 `chat.postMessage` 出站 | [`apps/api/src/wechat/channel-config.ts`](../apps/api/src/wechat/channel-config.ts) | ✅ (生产) |
| `BUTLER_V5_SLACK_USER_ID_ALLOWLIST` | csv | — | Slack user 允许列表（D71 T4 SEC-004 实证） | `routes/slack-events.ts` | ✅ |

## §5 Telegram

> 📅 route 已注册但无 adapter dir（DESIGN §18 not trigger）。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_TELEGRAM_ENABLED` | bool | `0` | `1` 启用 `POST /v1/channel/telegram/webhook` | [`apps/api/src/http/routes/telegram-webhook.ts`](../apps/api/src/http/routes/telegram-webhook.ts) | 📅 |
| `BUTLER_V5_TELEGRAM_WEBHOOK_SECRET` | string | — | Telegram `X-Telegram-Bot-Api-Secret-Token` 校验 | `routes/telegram-webhook.ts` | 📅 |
| `BUTLER_V5_TELEGRAM_BOT_TOKEN` | secret | — | Telegram Bot token；设置后 webhook 自动 `sendMessage` 出站 | `channel-config.ts` | 📅 |
| `BUTLER_V5_TELEGRAM_USER_ID_ALLOWLIST` | csv | — | Telegram user allowlist（D71 T4 SEC-005） | `routes/telegram-webhook.ts` | 📅 |
| `BUTLER_V5_TELEGRAM_MEDIA_CACHE` | bool | `0` | `1` 时入站 media 下载本地 | `routes/telegram-webhook.ts` | 📅 |
| `BUTLER_V5_TELEGRAM_MEDIA_DIR` | path | `./.telegram-media` | Telegram 媒体缓存目录 | `routes/telegram-webhook.ts` | 📅 |
| `BUTLER_V5_TELEGRAM_MEDIA_MAX_BYTES` | int | `8388608` | 单文件下载上限 | `routes/telegram-webhook.ts` | 🟡 |

## §6 LLM / Model Port + Pricing

> DESIGN §6.2 (5-tag Decision) + §14 (14 fields observability) + D44 P5 Model Port。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_MODEL_PLAN` | string | — | plan role 模型（5-tag Decision） | [`packages/ports/src/core/model-port.ts`](../packages/ports/src/core/model-port.ts) | ✅ |
| `BUTLER_V5_MODEL_EXEC` | string | — | exec role 模型 | `model-port.ts` | ✅ |
| `BUTLER_V5_MODEL_INTAKE` | string | — | intake role 模型 | `model-port.ts` | ✅ |
| `BUTLER_V5_LLM_TIMEOUT_MS` | int | `30000` | LLM 调用超时 | [`packages/runtime/src/conversation-loop.ts`](../packages/runtime/src/conversation-loop.ts), DESIGN §6.2 | 🟡 |
| `BUTLER_V5_LLM_FIXTURE_DIR` | path | — | 脚本化 LLM fixture dir（demo 用） | [`tests/acceptance/harness/`](../tests/acceptance/harness/) | 🟡 |
| `BUTLER_V5_DEEPSEEK_THINKING` | bool | `0` | DeepSeek thinking 协议开关 | `model-router.ts` | 🟡 |
| `BUTLER_V5_PRICING_<MODEL>_INPUT_PER_MTOK` | float | `null` | 模型输入价格 USD/Mtoken；缺 = `costUsd=null` | [`apps/api/src/observability/llm-pricing.ts`](../apps/api/src/observability/llm-pricing.ts), DESIGN §14 | 🟡 |
| `BUTLER_V5_PRICING_<MODEL>_OUTPUT_PER_MTOK` | float | `null` | 模型输出价格 USD/Mtoken | `llm-pricing.ts` | 🟡 |
| `ANTHROPIC_API_KEY` | secret | — | Anthropic API key（demo 可空） | [`README.md`](../README.md) | ✅ (生产) |
| `OPENAI_API_KEY` | secret | — | OpenAI API key | `model-router.ts` | 🟡 |
| `DEEPSEEK_API_KEY` | secret | — | DeepSeek API key | `model-router.ts` | 🟡 |
| `DASHSCOPE_API_KEY` | secret | — | DashScope (Qwen) API key | `model-router.ts` | 🟡 |
| `MINIMAX_VISION_MODEL` | string | 跟随主模型或 `MiniMax-M3.1-Flash` | 图片理解模型（MiniMax） | [`minimax-media.ts`](../packages/adapters/src/media/minimax-media.ts) | 🟡 |
| `MINIMAX_IMAGE_MODEL` | string | `image-01` | 图片生成模型 | `minimax-media.ts` | 🟡 |
| `MINIMAX_IMAGE_ENDPOINT` | enum | `legacy` | `legacy` \| `h3` | `minimax-media.ts` | 🟡 |
| `BUTLER_V5_PLAN_VISION_INPUT` | enum | `auto` | 管家模型图片直通开关：`auto` \| `on` \| `off` | [`model-router.ts`](../packages/adapters/src/model-router.ts) | 🟡 |
| `BUTLER_V5_VISION_PROVIDER` | enum | `minimax` | `minimax` \| `deepseek` | `minimax-media.ts` | 🟡 |
| `DEEPSEEK_VISION_MODEL` | string | `deepseek-flash` | DeepSeek 视觉模型（必须支持图片输入） | `minimax-media.ts` | 🟡 |
| `BUTLER_V5_IMAGE_MAX_INPUT_BYTES` | int | `10485760` | 单张图片输入上限 | `minimax-media.ts` | 🟡 |
| `BUTLER_V5_OCR_ENABLED` | bool | `0` | 附件 OCR；开启时必须能构造视觉 port | [`bootstrap-wiring.ts`](../apps/api/src/bootstrap/bootstrap-wiring.ts) | 🟡 |

## §7 MCP

> DESIGN §9 Capability + MCP thin client。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_MCP_ENABLED` | bool | `0` | `1` 注册 MCP 工具（走 PolicyGate + 审批；默认 off） | [`apps/api/src/mcp/bootstrap.ts`](../apps/api/src/mcp/bootstrap.ts), DESIGN §18 条件准入 | ✅ |
| `BUTLER_V5_MCP_TRANSPORT` | enum | `http` | `http` \| `sse` \| `stdio` | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_TOOL_NAMES` | csv | — | MCP stub 工具名（未接 URL/stdio 时） | `mcp-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MCP_URL` | string | — | MCP HTTP/SSE JSON-RPC 端点 | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_COMMAND` | string | — | MCP stdio 可执行 | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_ARGS` | csv | — | MCP stdio 参数 | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_TOKEN` | secret | — | MCP HTTP/SSE Bearer token | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_TIMEOUT_MS` | int | `30000` | MCP 传输超时 | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_REQUIRED` | bool | `0` | `1` 时 bootstrap 失败拒绝启动 | `mcp-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MCP_READONLY_TOOLS` | csv | — | 允许管家层直接调用的只读 MCP 工具名；未列出的 MCP 只在任务层使用 | [`apps/api/src/butler/extra-tools.ts`](../apps/api/src/butler/extra-tools.ts) | 🟡 |
| `BUTLER_V5_MCP_REQUIRE_CONSENT` | bool | `0` | `1` 时仅 bootstrap `BUTLER_V5_MCP_CONSENT` 列出的 server | `mcp-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MCP_CONSENT` | csv | — | 已 consent 的 MCP server id | `mcp-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MCP_SERVER_ID` | string | — | 显式 server id（覆盖 URL hostname 推导） | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_MANIFEST_PATH` | path | — | MCP manifest JSON；设置后校验 server id 必须声明 | [`apps/api/src/mcp/manifest.ts`](../apps/api/src/mcp/manifest.ts) | 🟡 |
| `BUTLER_V5_MCP_ALLOW_PRIVATE_HOSTS` | bool | `0` | MCP HTTP/SSE 是否允许内网 host | `mcp-config.ts` | 🟡 |
| `BUTLER_V5_MCP_READONLY_AUTO_ALLOW` | bool | `0` | MCP readonly 工具自动允许 | [`apps/api/src/mcp/readonly-policy.ts`](../apps/api/src/mcp/readonly-policy.ts) | 🟡 |

## §7.1 能力中心（Phase 15）

> 能力（tool / skill / mcp / plugin）安装与曝光策略；读取顺序：项目 `.butler/capabilities.json` > `BUTLER_V5_CAPABILITY_POLICY_PATH` > 单项 ENV > 默认（fail-closed）。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_CAPABILITY_POLICY_PATH` | path | — | 显式策略文件路径 | [`packages/runtime/src/capabilities/policy.ts`](../packages/runtime/src/capabilities/policy.ts) | ✅ |
| `BUTLER_V5_CAPABILITY_KINDS` | csv | `skill,mcp,tool` | 允许安装的能力类型 | `policy.ts` | ✅ |
| `BUTLER_V5_CAPABILITY_ALLOW_SOURCES` | csv | `local,attachment,inline` | 允许的安装来源 | `policy.ts` | ✅ |
| `BUTLER_V5_CAPABILITY_MAX_INSTALLED` | int | `50` | 已安装能力上限 | `policy.ts` | ✅ |
| `BUTLER_V5_MCP_ALLOW_STDIO` | bool | `0` | 是否允许对话安装 stdio MCP | `policy.ts` | ✅ |
| `BUTLER_V5_PLUGIN_EXECUTION` | bool | `0` | 是否允许声明式插件（代码执行仍需单独批准） | `policy.ts` | ✅ |

## §8 Task layer / Dev session

> M5：子代理旧链（child run + outbox worker + loopback WS）已删除；任务执行统一走 `PiTaskRunner`。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_TASK_RUN_ASYNC` | bool | `0` | task run 异步执行 | [`apps/api/src/task/run-background.ts`](../apps/api/src/task/run-background.ts) | 🟡 |
| `BUTLER_V5_DEV_SESSION_GRANT_MINUTES` | int | — | dev session grant TTL | [`apps/api/src/dev/dev-session-grant.ts`](../apps/api/src/dev/dev-session-grant.ts) | 🟡 |
| `BUTLER_V5_DEV_SESSION_MAX_USES` | int | — | dev session grant 最大使用次数 | `dev-session-grant.ts` | 🟡 |
| `BUTLER_V5_DEV_DIRECT_EXEC` | bool | `0` | dev role 直接 exec（绕过 chain） | `dev-session-grant.ts` | 🟡 |

## §9 Memory / Durable

> DESIGN §12 G1-G5 治理链路（已 ship D39-D43）。  
> **Personal agent 记忆终局（分层、Lifecycle、M1–M8 路线）**：[`plans/decisions/v5-personal-agent-memory-storage-2026-12.md`](plans/decisions/v5-personal-agent-memory-storage-2026-12.md) — 实施前以本节变量表为**当前代码事实**；该决策文档 §10 为**目标默认**（含尚未落地的 `embedded` 模式与新变量）。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_DURABLE` | bool | `0` | `1` 启用 durable memory migration（表始终迁移） | [`apps/api/src/memory/durable-memory-inject.ts`](../apps/api/src/memory/durable-memory-inject.ts) | 🟡 |
| `BUTLER_V5_DURABLE_MEMORY` | bool | `0` | `1` 将 **confirmed** memory 注入 Loop working set | `durable-memory-inject.ts` | 🟡 |
| `BUTLER_V5_AUTO_PROMOTE_ENABLED` | bool | `0` | `1` 启用 G4 candidate 3d auto-promote sweeper | [`apps/api/src/memory/auto-promote-config.ts`](../apps/api/src/memory/auto-promote-config.ts) | 🟡 |
| `BUTLER_V5_AUTO_PROMOTE_WINDOW_DAYS` | int | `3` | G4 promote 前等待天数 | `auto-promote-config.ts` | 🟡 |
| `BUTLER_V5_AUTO_PROMOTE_ROLLBACK_WINDOW_DAYS` | int | `7` | G4 owner 撤销窗口 | `auto-promote-config.ts` | 🟡 |
| `BUTLER_V5_AUTO_PROMOTE_SWEEP_INTERVAL_HOURS` | int | — | sweeper tick 间隔（小时） | [`apps/api/src/memory/auto-promote-sweeper.ts`](../apps/api/src/memory/auto-promote-sweeper.ts) | 🟡 |
| `BUTLER_V5_AUTO_PROMOTE_SWEEP_LIMIT` | int | — | sweeper 单 tick 处理上限 | `auto-promote-sweeper.ts` | 🟡 |
| `BUTLER_V5_CANDIDATE_EXPIRES_ENABLED` | bool | `0` | `1` 启用 G1 stale candidate expire sweeper | [`apps/api/src/memory/candidate-expires-sweeper.ts`](../apps/api/src/memory/candidate-expires-sweeper.ts) | 🟡 |
| `BUTLER_V5_CANDIDATE_EXPIRES_TTL_MS` | int | `604800000` (7d) | G1 stale 阈值 | `candidate-expires-sweeper.ts` | 🟡 |
| `BUTLER_V5_CANDIDATE_EXPIRES_INTERVAL_MS` | int | — | G1 sweeper tick | `candidate-expires-sweeper.ts` | 🟡 |
| `BUTLER_V5_CANDIDATE_EXPIRES_BATCH_LIMIT` | int | — | G1 sweeper 单 tick 处理上限 | `candidate-expires-sweeper.ts` | 🟡 |
| `BUTLER_V5_MEMORY_DEDUP_THRESHOLD` | float | `0.85` | G2 trigram Jaccard dedup 阈值；设为 `0` 关闭去重 | [`apps/api/src/memory/dedup-config.ts`](../apps/api/src/memory/dedup-config.ts) | 🟡 |
| `BUTLER_V5_MEMORY_DEDUP_LIMIT` | int | — | G2 dedup 候选上限 | `dedup-config.ts` | 🟡 |
| `BUTLER_V5_MEMORY_DEDUP_RECENT_MS` | int | — | G2 dedup 候选时间窗 | `dedup-config.ts` | 🟡 |
| `BUTLER_V5_MEMORY_CONSOLIDATION` | bool | `0` | `1` 启用 M7 库级巩固 sweeper（近义 confirmed → 新 **candidate**） | [`apps/api/src/memory/memory-consolidation-sweeper.ts`](../apps/api/src/memory/memory-consolidation-sweeper.ts) | 🟡 |
| `BUTLER_V5_MEMORY_CONSOLIDATION_THRESHOLD` | float | `0.9` | 巩固 trigram 相似度阈值（高于 G2 dedup） | [`apps/api/src/memory/memory-consolidation-config.ts`](../apps/api/src/memory/memory-consolidation-config.ts) | 🟡 |
| `BUTLER_V5_MEMORY_CONSOLIDATION_MIN_AGE_DAYS` | int | `7` | 仅巩固早于该天数的 confirmed | `memory-consolidation-config.ts` | 🟡 |
| `BUTLER_V5_MEMORY_CONSOLIDATION_INTERVAL_HOURS` | int | `24` | 巩固 tick 间隔（小时） | `memory-consolidation-sweeper.ts` | 🟡 |
| `BUTLER_V5_MEMORY_CONSOLIDATION_SUBJECT_LIMIT` | int | `8` | 单 tick 扫描的 subject 数 | `memory-consolidation-config.ts` | 🟡 |
| `BUTLER_V5_MEMORY_CONSOLIDATION_PROFILE` | bool | `0` | `1` 时巩固 tick 额外写 `profile_slot` candidate（近义合并 + 已确认 `preference` rollup） | `memory-consolidation-config.ts` · `profile-slot-extraction.ts` | 🟡 |
| `BUTLER_V5_MEMORY_LLM_INTAKE` | bool | `0`（代码默认；`wfxm init` 写入 `1`） | `1` 时会话摘要走结构化 MemoryProposal JSON（`memory-llm-intake.ts` → `structuredProposals`） | `butler-runtime.ts` · `local-memory.ts` | 🟡 |
| `BUTLER_V5_TRANSCRIPT_RETENTION_DAYS` | int | `0` | A 层 `butler_sessions` TTL 天数；`0` 不自动删 | [`apps/api/src/memory/transcript-retention-sweeper.ts`](../apps/api/src/memory/transcript-retention-sweeper.ts) | 🟡 |
| `BUTLER_V5_TRANSCRIPT_RETENTION_INTERVAL_MS` | int | `21600000` (6h) | transcript prune tick | `transcript-retention-sweeper.ts` | 🟡 |
| `BUTLER_V5_TRANSCRIPT_RETENTION_BATCH_LIMIT` | int | `50` | 单 tick 最多删除会话数 | `transcript-retention-config.ts` | 🟡 |
| `BUTLER_V5_MEMORY_MODE` | enum | `local` | **`local`/`embedded`**：有 DB 时走 `durable_memories`（embedded），否则 `legacy-json` 文件；**`legacy-json`**：强制 JSON；`auto`：HTTP 主 + embedded 兜底；`http`：仅 agent-rag；`off`：关闭 | [`apps/api/src/butler/memory-bootstrap.ts`](../apps/api/src/butler/memory-bootstrap.ts) | 🟡 |
| `BUTLER_V5_TASK_MEMORY` | bool | `0` | `1` 时任务 `recordTaskOutcome` 写 **candidate**（默认不写 B 层） | [`apps/api/src/memory/local-memory.ts`](../apps/api/src/memory/local-memory.ts) | 🟡 |
| `BUTLER_V5_MEMORY_URL` | string | — | HTTP 模式：共享 agent-rag `serve` 地址；`auto` 下共享不可用/未安装时回落 WFXM 自带本地记忆 | [`apps/api/src/butler/memory-bootstrap.ts`](../apps/api/src/butler/memory-bootstrap.ts) | 🟡 |
| `BUTLER_V5_MEMORY_PATH` | path | `~/.butler/memory/memory.json` | **`legacy-json` 或无可 persistent store 时**的 JSON SoR；`embedded` 主路径写 `durable_memories`，本路径仅 export/回退。一次性迁入：`wfxm memory-import-legacy <path>` | [`apps/api/src/memory/local-memory-store.ts`](../apps/api/src/memory/local-memory-store.ts) | 🟡 |
| `BUTLER_V5_OWNER_ID` | string | `owner` | 记忆 owner；单 owner 部署可省略，多用户部署必须显式设置 | [`apps/api/src/butler/memory-bootstrap.ts`](../apps/api/src/butler/memory-bootstrap.ts) | 🟡 |
| `BUTLER_V5_MEMORY_TOKEN` | string | — | HTTP 模式 token；回退 `AGENT_RAG_TOKEN` | `butler-memory-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MEMORY_CLIENT` | string | `wfxm` | 写入记录的 `source.client` | `butler-memory-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MEMORY_PROJECT_PATH` | string | — | 项目解析用工作区路径（如 `/home/ailearn/projects/LingWen`） | `butler-memory-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MEMORY_PROJECT_REMOTE` | string | — | 无本地路径时用 git remote 解析项目 | `butler-memory-bootstrap.ts` | 🟡 |
| `BUTLER_V5_MEMORY_TIMEOUT_MS` | int | `15000` | HTTP 请求超时 | `butler-memory-http.ts` | 🟡 |
| `BUTLER_V5_MEMORY_PROJECT_RETRY_MS` | int | `5000` | 启动时项目解析失败（如 agent-rag 未就绪）后的懒重试间隔；解析成功即缓存，无需重启 | `butler-memory-http.ts` | 🟡 |

## §10 Sandbox / Workspace / Network

> DESIGN §10.4 Sandbox profile + §18 (R16 bubblewrap partial)。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_SANDBOX` | enum | unset | unset = 进程内约束；`bubblewrap` = bwrap 隔离（缺 bwrap 时 fail-closed）；同时作用于任务层 `bash` | [`apps/api/src/sandbox-config.ts`](../apps/api/src/sandbox-config.ts), DESIGN §10.4 | 🟡 |
| `BUTLER_V5_SANDBOX_WORKSPACE_ROOT` | path | — | bwrap 沙箱 workspace 根 | `sandbox-config.ts` | 🟡 |
| `BUTLER_V5_SANDBOX_ALLOW_PRIVATE_EGRESS` | bool | `0` | `1` 时 Owner 审批 `networkAllowlist` 可含内网 | `sandbox-config.ts` | 🟡 |
| `BUTLER_V5_SANDBOX_NETWORK_MODE` | enum | `binary` | `allowlist` 启用 P2c egress proxy | `sandbox-config.ts` | 🟡 |
| `BUTLER_V5_SANDBOX_EGRESS_ISOLATION` | enum | `proxy` | `slirp` 启用 P2d（unshare + slirp4netns） | `sandbox-config.ts` | 🟡 |
| `BUTLER_V5_SANDBOX_EGRESS_UPSTREAM_PROXY` | string | — | host 需经系统代理出网时 CONNECT | `sandbox-config.ts` | 🟡 |
| `BUTLER_V5_SANDBOX_SLIRP_FALLBACK` | bool | `0` | slirp 失败时降级策略 | `sandbox-config.ts` | 🟡 |
| `BUTLER_V5_SANDBOX_MAX_FILE_BYTES` | int | — | bwrap 内单文件大小上限 | `sandbox-config.ts` | 🟡 |
| `BUTLER_V5_GRANT_NETWORK_HOSTS` | csv | — | 审批 ScopedGrant 时额外允许的出站 host；MCP 能力自动合并 `MCP_URL` hostname | [`packages/runtime/src/policy-gate.ts`](../packages/runtime/src/policy-gate.ts), DESIGN §10.3 | 🟡 |
| `BUTLER_V5_RUN_COMMAND_CREDENTIALS` | json | — | run_command 注入凭证（fail-closed） | [`packages/adapters/src/credentials/host-credentials.ts`](../packages/adapters/src/credentials/host-credentials.ts) | 🟡 |

## §10.1 Attachments（Phase 14）

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_ATTACHMENTS_DIR` | path | `<cwd>/.butler/attachments`（`wfxm init` / 安装器会写入数据目录旁的绝对路径） | 附件文件根目录（owner 上传 + 频道入站） | [`apps/api/src/wechat/attachment-service.ts`](../apps/api/src/wechat/attachment-service.ts) | 🟡 |
| `BUTLER_V5_ATTACHMENT_MAX_BYTES` | int | `26214400`（25 MiB） | 单附件大小上限 | `attachment-service.ts` | 🟡 |
| `BUTLER_V5_ATTACHMENT_MAX_CHARS` | int | `200000` | 解析文本存储上限 | `attachment-service.ts` | 🟡 |
| `BUTLER_V5_ATTACHMENT_INLINE_CHARS` | int | `2000` | 频道入站时注入消息的解析摘要上限 | [`apps/api/src/wechat/ilink-poller.ts`](../apps/api/src/wechat/ilink-poller.ts) | 🟡 |

> 一期只解析文本类（txt/md/csv/json/html/pdf/docx/xlsx/pptx）；图片仅存储元数据，不做 OCR。

## §11 Schedule / Loop / Decoder

> DESIGN §6.2 (5-tag + decoder retry) + §18 (Schedule trigger-conditioned)。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_SCHEDULE_ENABLED` | bool | `0` | `1` 启用 schedule worker | [`apps/api/src/butler/schedule-config.ts`](../apps/api/src/butler/schedule-config.ts) | 🟡 |
| `BUTLER_V5_SCHEDULE_DEFER_WHEN_BUSY` | bool | `0` | `1` 时 Run 忙则推迟 schedule | `schedule-config.ts` | 🟡 |
| `BUTLER_V5_SCHEDULE_TICK_MS` | int | — | schedule tick 间隔 | [`apps/api/src/butler/schedule-worker.ts`](../apps/api/src/butler/schedule-worker.ts) | 🟡 |
| `BUTLER_V5_SCHEDULE_JOBS` | csv | — | 静态 schedule jobs（逗号分隔） | `schedule-config.ts` | 🟡 |
| `BUTLER_V5_SCHEDULE_JOBS_PATH` | path | — | schedule jobs 文件路径（YAML） | `schedule-config.ts` | 🟡 |
| `BUTLER_V5_MAX_DECODE_RETRIES` | int | `1` | decoder 失败最大重试 | [`packages/runtime/src/conversation-loop.ts`](../packages/runtime/src/conversation-loop.ts), DESIGN §6.2 line 269 | 🟡 |
| `BUTLER_V5_MAX_EMPTY_CONTENT_RETRIES` | int | `1` | LLM 返回空 content 且无 tool call 时的重试次数 | [`packages/runtime/src/conversation-loop.ts`](../packages/runtime/src/conversation-loop.ts) | 🟡 |
| `BUTLER_V5_KILL_SWITCH` | bool | `0` | `1` 启用全局 kill switch（拒绝新 Run） | [`apps/api/src/kill-switch.ts`](../apps/api/src/kill-switch.ts) | 🟡 |
| `BUTLER_V5_STUCK_LOOP_THRESHOLD` | int | — | Run stuck 检测阈值 | [`packages/runtime/src/run-engine.ts`](../packages/runtime/src/run-engine.ts) | 🟡 |
| `BUTLER_V5_POST_APPROVAL_LOOP` | bool | `0` | `1` 审批后 Run 自动继续 | `run-engine.ts` | 🟡 |
| `BUTLER_V5_APPROVAL_TTL_MS` | int | `1800000` | legacy 审批与 pi 任务审批共用的等待上限（毫秒）；`<=0` 关闭过期判定 | [`apps/api/src/task/approval-config.ts`](../apps/api/src/task/approval-config.ts), [`packages/runtime/src/approval-runtime.ts`](../packages/runtime/src/approval-runtime.ts), [`packages/runtime/src/execution/pi-task-runner.ts`](../packages/runtime/src/execution/pi-task-runner.ts) | ✅ |
| `BUTLER_V5_TASK_TIMEOUT_MS` | int | `1800000` | 单个任务轮次上限（毫秒），与审批窗对齐；超时中止并回报失败；`<=0` 关闭 | [`apps/api/src/butler/assembly.ts`](../apps/api/src/butler/assembly.ts) | ✅ |
| `BUTLER_V5_DETACHED_TASKS` | bool | `1` | 任务默认后台执行：`start` 立即回执，完成/失败/待审批主动推送；`0/false/no/off` 关闭 | [`apps/api/src/butler/runtime-provider.ts`](../apps/api/src/butler/runtime-provider.ts) | ✅ |
| `BUTLER_V5_MAX_CONCURRENT_TASKS` | int | `2` | 全局并发任务上限；按项目串行，同项目第二个任务与超上限均明确拒绝而非排队 | [`apps/api/src/butler/assembly.ts`](../apps/api/src/butler/assembly.ts), [`packages/runtime/src/execution/pi-task-runner.ts`](../packages/runtime/src/execution/pi-task-runner.ts) | ✅ |
| `BUTLER_V5_TASK_CONTEXT_MAX_CHARS` | int | `96000` | 任务层单次模型请求的消息字符预算；超限折叠旧消息为摘要；`<=0` 关闭压缩 | [`apps/api/src/butler/assembly.ts`](../apps/api/src/butler/assembly.ts), [`packages/runtime/src/execution/task-context.ts`](../packages/runtime/src/execution/task-context.ts) | ✅ |
| `BUTLER_V5_SPILL_RETENTION_HOURS` | number | `24` | 任务 bash 大输出 spill 文件保留小时数；`<=0` 关闭清理 | [`apps/api/src/butler/assembly.ts`](../apps/api/src/butler/assembly.ts), [`packages/runtime/src/execution/pi-native-tools.ts`](../packages/runtime/src/execution/pi-native-tools.ts) | ✅ |
| `BUTLER_V5_WEB` | bool | `1` | `0/false/no/off` 关闭任务层/管家层 `web_search` / `web_fetch`；`web_search` 走无 key 浏览器检索，需要联网与 Chromium | [`packages/runtime/src/web/web-tools.ts`](../packages/runtime/src/web/web-tools.ts) | 🟡 |
| `BUTLER_V5_MAIL_ENABLED` | bool | `1` | `0/false/no/off` 关闭邮件工具注册；未配置账号时也不注册 | [`apps/api/src/butler/mail-config.ts`](../apps/api/src/butler/mail-config.ts) | 🟡 |
| `BUTLER_V5_MAIL_HOST` / `_USER` / `_PASSWORD` | string | — | 邮箱 IMAP/SMTP 账号（163 示例：`imap.163.com` + 邮箱地址 + 授权码）；推荐由 `wfxm mail setup` 写入 config.yaml `mail` 段与 credentials.yaml `mail.password` | [`apps/api/src/butler/mail-config.ts`](../apps/api/src/butler/mail-config.ts) | 🟡 |
| `BUTLER_V5_MAIL_PORT` / `_SECURE` | int / bool | `993` / `1` | IMAP 端口与 TLS；`secure=0` 走 STARTTLS | `mail-config.ts` | 🟡 |
| `BUTLER_V5_MAIL_DRAFT_FOLDER` | string | 自动发现 | 草稿夹覆盖名；留空按 `Drafts` / `草稿` / `草稿箱` 发现或创建 | `apps/api/src/butler/mail/mail-query.py` | 🟡 |
| `BUTLER_V5_MAIL_DOWNLOAD_DIR` | path | `<attachments>/mail` | `email_download` 附件下载根目录；留空用 `BUTLER_V5_ATTACHMENTS_DIR/mail`（未配置目录时 `.butler/attachments/mail`） | [`apps/api/src/butler/mail-tools.ts`](../apps/api/src/butler/mail-tools.ts) | 🟡 |
| `BUTLER_V5_MAIL_SMTP_HOST` / `_SMTP_PORT` / `_SMTP_SECURE` | string / int / bool | 派生 / `465` / `1` | 可选 SMTP 覆盖；留空按 IMAP host 自动派生（`imap.*` → `smtp.*`，SSL 465 / STARTTLS 587）；对应 config.yaml `mail.smtpHost/smtpPort/smtpSecure`，兼容 `DSH_WFXM_MAIL_SMTP_*` | [`apps/api/src/butler/mail-config.ts`](../apps/api/src/butler/mail-config.ts), [`apps/api/src/butler/mail/mail-query.py`](../apps/api/src/butler/mail/mail-query.py) | 🟡 |
| `BUTLER_V5_MAIL_PYTHON` / `_TIMEOUT_MS` | string / int | `python3` / `25000` | 邮件脚本解释器与单次查询超时（1000–120000ms） | [`apps/api/src/butler/mail-query.ts`](../apps/api/src/butler/mail-query.ts) | 🟡 |
| `BUTLER_V5_WEB_FETCH_ALLOWLIST` | csv | — | 非空时 `web_fetch` 只允许这些域名及其子域 | [`packages/runtime/src/web/web-tools.ts`](../packages/runtime/src/web/web-tools.ts) | 🟡 |
| `BUTLER_V5_BROWSER` | bool | `0` | `1/true/yes/on` 才启用 `browser_*` 工具；默认关闭，需要 `@playwright/mcp` 与 Chromium（`pnpm --filter @butler/runtime exec playwright install chromium`） | [`packages/runtime/src/web/browser-tools.ts`](../packages/runtime/src/web/browser-tools.ts) | 🟡 |
| `BUTLER_V5_BROWSER_ALLOWLIST` | csv | — | 浏览器域名白名单；非空时只允许这些域名及其子域，并传给 MCP 的 `--allowed-origins` | [`packages/runtime/src/web/browser-tools.ts`](../packages/runtime/src/web/browser-tools.ts) | 🟡 |
| `BUTLER_V5_BROWSER_HEADLESS` | bool | `1` | 是否无头运行 Chromium | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_ISOLATED` | bool | `1` | 使用内存隔离 profile，不落盘登录态 | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_NO_SANDBOX` | bool | `0` | 容器内 Chromium 无法启动时设为 `1` | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_MAX_SESSIONS` | int | `2` | 同时保留的浏览器会话数（上限 8），超出按 LRU 回收 | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_IDLE_MS` | int | `300000` | 浏览器会话空闲回收时间（毫秒） | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_MAX_CHARS` | int | `20000` | 单次浏览器快照回灌上限；超出保留头尾并提示用 `browser_find` 缩小 | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_TIMEOUT_MS` | int | `60000` | 单次浏览器工具调用超时（毫秒） | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_MCP_COMMAND` | string | — | 覆盖 MCP 启动命令；缺省从 `@playwright/mcp` 解析，失败回退 `npx` | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_MCP_ARGS` | json | `[]` | 追加给 MCP 的额外参数（JSON 字符串数组） | 同上 | 🟡 |
| `BUTLER_V5_BROWSER_APPROVAL` | enum | `risky` | `off/risky/always`：`risky` 对 click/type/press_key/select_option/handle_dialog 逐动作审批；`always` 覆盖所有 `browser_*` | [`packages/runtime/src/execution/pi-task-runner.ts`](../packages/runtime/src/execution/pi-task-runner.ts) | 🟡 |
| `BUTLER_V5_TASK_VERIFY` | bool | `1` | `0/false/no/off` 关闭 write/edit 后的自动验证 | [`packages/runtime/src/execution/write-verify.ts`](../packages/runtime/src/execution/write-verify.ts) | 🟡 |
| `BUTLER_V5_TASK_VERIFY_COMMANDS` | string | — | 验证命令，分号/换行分隔；缺省时读 `<cwd>/.butler/verify.json` 的 `commands` | [`packages/runtime/src/execution/write-verify.ts`](../packages/runtime/src/execution/write-verify.ts) | 🟡 |
| `BUTLER_V5_INBOUND_ORDER_WINDOW_MS` | int | `120000` | 入站乱序时间窗（毫秒）；`0` 仅按序号判定 | [`apps/api/src/wechat/inbound-ordering.ts`](../apps/api/src/wechat/inbound-ordering.ts) | ✅ |
| `BUTLER_V5_APPROVAL_PREVIEW` | bool | `1` | 审批消息附带命令/文件/改动预览（legacy 与任务审批共用）；`0/false/no/off` 关闭 | [`apps/api/src/task/approval-preview.ts`](../apps/api/src/task/approval-preview.ts), [`packages/runtime/src/butler/approval-preview.ts`](../packages/runtime/src/butler/approval-preview.ts) | 🟡 |
| `BUTLER_V5_REMINDERS_ENABLED` | bool | `0` | `1` 启用 `create/list/cancel_reminder` 工具与提醒 worker | [`apps/api/src/butler/reminder-config.ts`](../apps/api/src/butler/reminder-config.ts) | 🟡 |
| `BUTLER_V5_REMINDERS_TICK_MS` | int | `30000` | 提醒轮询间隔（限定 5s–5min） | `reminder-config.ts` | 🟡 |
| `BUTLER_V5_REMINDERS_MAX_PER_OWNER` | int | `20` | 每个 owner 的 active 提醒上限（1–100） | `reminder-config.ts` | 🟡 |
| `BUTLER_V5_WEEKLY_DIGEST_ENABLED` | bool | `0` | `1` 启用每周周报自动推送 | [`apps/api/src/butler/weekly-digest-config.ts`](../apps/api/src/butler/weekly-digest-config.ts) | 🟡 |
| `BUTLER_V5_WEEKLY_DIGEST_TO` | string | — | 周报接收人 wechat user id；缺失时 worker 不启动 | `weekly-digest-config.ts` | 🟡 |
| `BUTLER_V5_WEEKLY_DIGEST_WEEKDAY` | int | `1` | 推送星期（0=周日 … 6=周六，Asia/Shanghai） | `weekly-digest-config.ts` | 🟡 |
| `BUTLER_V5_WEEKLY_DIGEST_TIME` | string | `09:00` | 推送时间 `HH:mm`（Asia/Shanghai） | `weekly-digest-config.ts` | 🟡 |
| `BUTLER_V5_WEEKLY_DIGEST_TICK_MS` | int | `60000` | 周报轮询间隔（限定 5s–10min） | `weekly-digest-config.ts` | 🟡 |

## §12 Owner Rate Limit / WS Auth

> D70 T4 SEC-002 owner rate-limit 闭环 + D63 T3 SEC-019 WS subscribe cap。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_OWNER_RATE_LIMIT_MAX` | int | `120` | owner rate-limit 在 window 内最大请求数 | [`apps/api/src/lib/owner-rate-limit.ts`](../apps/api/src/lib/owner-rate-limit.ts) | 🟡 |
| `BUTLER_V5_OWNER_RATE_LIMIT_WINDOW_MS` | int | `60000` | owner rate-limit 时间窗（毫秒） | `owner-rate-limit.ts` | 🟡 |
| `BUTLER_V5_WS_ALLOWED_ORIGINS` | csv | — | WebSocket subscribe Origin 白名单 | [`apps/api/src/http/routes/ws-subscribe.ts`](../apps/api/src/http/routes/ws-subscribe.ts) | 🟡 |

## §13 Sweeper / Task Run / Session Digest

> P3 wechat task digest + C wechat sweeper push + D44 task-run。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_SWEEPER_NOTIFY_ENABLED` | bool | `0` | `1` 启用 wechat sweeper push（C `68dc2bbe`） | [`apps/api/src/wechat/sweeper-notify.ts`](../apps/api/src/wechat/sweeper-notify.ts) | 🟡 |
| `BUTLER_V5_SWEEPER_NOTIFY_OWNER` | string | — | sweeper 推送给 owner user id | `wechat-sweeper-notify.ts` | 🟡 |
| `BUTLER_V5_SWEEPER_NOTIFY_THROTTLE_MS` | int | `3600000` (1h) | sweeper throttle 间隔（毫秒） | `wechat-sweeper-notify.ts` | 🟡 |
| `BUTLER_V5_SESSION_DIGEST_IDLE_MS` | int | — | session-open digest idle 阈值 | [`apps/api/src/wechat/session-digest.ts`](../apps/api/src/wechat/session-digest.ts) | 🟡 |
| `BUTLER_V5_TASK_RUN_ASYNC` | bool | `0` | task run 异步执行 | [`apps/api/src/task/run-background.ts`](../apps/api/src/task/run-background.ts) | 🟡 |

## §14 Dev / CI / Test / Inline Approval

> D-series audit gate methodology check (M15 docker-deploy) + dev tooling。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_CI_SMOKE` | bool | `0` | CI smoke 模式（精简 fixture） | [`apps/api/src/dev/dev-quality-gate.ts`](../apps/api/src/dev/dev-quality-gate.ts) | 🟡 |
| `BUTLER_V5_DEV_VERIFY_ENABLED` | bool | `0` | dev role edit 后自动 verify | [`apps/api/src/dev-verify.ts`](../apps/api/src/dev-verify.ts) | 🟡 |
| `BUTLER_V5_DEV_VERIFY_CMD` | string | — | dev verify 命令覆盖 | `dev-verify.ts` | 🟡 |
| `BUTLER_V5_DEV_VERIFY_INLINE` | bool | `0` | dev verify inline 输出 | `dev-verify.ts` | 🟡 |
| `BUTLER_V5_DEV_VERIFY_TIMEOUT_MS` | int | — | dev verify 单步超时 | `dev-verify.ts` | 🟡 |
| `BUTLER_V5_TEST_DATABASE_URL` | string | — | 测试专用 DB | `vitest.config.mts` | 🟡 |
| `BUTLER_V5_TEST_FULL_SANDBOX` | bool | `0` | 测试用 full sandbox（bwrap） | `vitest.config.mts` | 🟡 |
| `BUTLER_V5_INTAKE_LLM` | bool | `0` | intake 用 LLM | `wechat-intake-llm.ts` | 🟡 |
| `BUTLER_V5_DEMO_PORT` | int | `4520` | 本地 demo 控制台监听端口（仅 `127.0.0.1`） | [`scripts/demo-server.ts`](../scripts/demo-server.ts) | 🟡 |
| `BUTLER_V5_DEMO_REAL_LLM` | bool | `0` | `1` 时 demo 控制台使用真实 LLM（不加载 fixture） | [`scripts/demo-server.ts`](../scripts/demo-server.ts) | 🟡 |
| `BUTLER_V5_DEMO_WORKSPACE` | path | `projects/ledger-lite` | 真实模式下的持久化项目工作区 | [`scripts/demo-server.ts`](../scripts/demo-server.ts) | 🟡 |

## §15 Tracing / OTEL / Misc

> DESIGN §14 observability + DESIIGN §18 OTEL deferred。

| 变量 | 类型 | 默认 | 用途 | Source 指针 | 状态 |
|------|------|------|------|------------|------|
| `BUTLER_V5_TRACE` | bool | `1` | `1` 启用本地 trace（Phase 6 校正：代码默认开启，见 `local-trace.ts`） | [`packages/domain/src/observability/local-trace.ts`](../packages/domain/src/observability/local-trace.ts) | 🟡 |
| `BUTLER_V5_TRACE_MAX_EVENTS` | int | — | trace 单 Run 事件数上限 | `trace.ts` | 🟡 |
| `BUTLER_V5_TRACE_REDACT` | csv | — | trace redaction 字段（csv） | `trace.ts` | 🟡 |
| `BUTLER_V5_OTEL_EXPORTER` | enum | unset | OTEL exporter（unset = 不启用） | `trace.ts`, DESIGN §18 deferred | 📅 |
| `BUTLER_V5_ENV_FILE` | path | `.env` | env file 路径覆盖 | [`apps/api/src/bootstrap/env-util.ts`](../apps/api/src/bootstrap/env-util.ts) | 🟡 |
| `BUTLER_V5_ENV_PATH` | path | — | env file 搜索路径 | `env-util.ts` | 🟡 |
| `BUTLER_V5_LLM_FIXTURE_DIR` | path | — | LLM fixture 目录（demo） | `harness/` | 🟡 |

## §15.1 闭环所需开关（Phase 6）

> 六环节飞轮是否真的转起来，取决于下列开关的组合。全部默认关闭；
> 本表只说明**开启后的效果**，不改变任何线上配置。审计结论见
> [`plans/active/phase6-loop-validation-2026-11-25/spec.md`](plans/active/phase6-loop-validation-2026-11-25/spec.md)。

| 环节 | 变量 | 建议值 | 开启后效果 | 关闭时表现 |
|------|------|--------|-----------|-----------|
| 收集 | `BUTLER_V5_TRACE` | `1`（默认） | 事件写入 `trace_events`，`/日志`、`/诊断`、`/v1/owner/traces`、周报可用 | 轨迹为空，`/日志` 提示未启用 |
| 收集 | `BUTLER_V5_TRACE_RETENTION_DAYS` | `30`（默认） | 每小时 prune 超出天数的旧事件 | — |
| 分析 | `BUTLER_V5_WEEKLY_DIGEST_ENABLED` | `1` | 每周定时推送完成/待办/失败/审批四项数字 | 只有手动 `/周报` |
| 分析 | `BUTLER_V5_WEEKLY_DIGEST_TO` | owner 会话 ID | 周报推送目标 | 无处可推，worker 跳过 |
| 分析 | `BUTLER_V5_MEMORY_URL`（或 `_PATH`）+ `BUTLER_V5_OWNER_ID` | URL/路径 + owner | 会话摘要与任务结果写入 agent-rag，并在后续轮次召回用户+项目记忆；`_URL` 与 dsh-wfxm 共享同一服务 | 无长期记忆；仅本地 JSON 时跨助手不可见 |
| 反馈 | `BUTLER_V5_MEMORY_DEDUP_THRESHOLD` | `0.82`（默认） | `/记住` 写入前做近似去重 | 默认值仍在，仅当显式设 `0` 关闭 |
| 反馈 | `BUTLER_V5_AUTO_PROMOTE_ENABLED` | `1`（按需） | 候选记忆超过窗口自动转 confirmed | 候选长期停留在待审队列 |
| 反馈 | `BUTLER_V5_CANDIDATE_EXPIRES_ENABLED` | `1`（按需） | 过期未确认的候选自动置为 expired | 队列无限增长 |
| 反馈 | `BUTLER_V5_PROJECT_KNOWLEDGE` + `_WATCH` | `1` | 文档变更 → 项目知识 → 注入任务上下文 | 任务看不到项目文档 |
| 反馈 | `BUTLER_V5_DEV_VERIFY_ENABLED` + `_CMD` | `1` + 真实门禁命令 | 每次执行后自动跑项目校验并回报 | 不做执行后校验 |
| 测评 | `pnpm record:real-llm` / `pnpm diff:real-llm` | 手工/定时 | 刷新并对比真实模型基线 | 基线随代码漂移而失真 |
| 测评 | `BUTLER_V5_EVAL_RECORDINGS_DIR` | `tests/acceptance/scenarios/recordings` | `/诊断` 读取该目录最新录音时间 | 默认路径 |
| 测评 | `BUTLER_V5_EVAL_BASELINE_MAX_AGE_DAYS` | `30`（默认） | 超过天数在 `/诊断` 标「已过期」并触发告警 | 不判定过期 |
| 回流 | `pnpm trace:to-scenario --turn <id>` | 手工 | 把线上失败 turn 转成 acceptance 场景草稿 | 失败只能靠人读日志 |
| 回流 | `/复盘 [n]` · `/转用例 <turnId>` | 微信 owner | 列出近 7 天失败 turn，并直接生成 `drafts/` 草稿 | 只能人读 `/日志` |
| 回流 | `BUTLER_V5_EVAL_DRAFT_DIR` | `tests/acceptance/scenarios/drafts` | `/转用例` 的草稿输出目录 | 默认路径 |
| 分析 | `BUTLER_V5_ALERT_ENABLED` | `1`（默认开） | 心跳按诊断信号推送微信告警 | `0/false/off` 关闭 |
| 分析 | `BUTLER_V5_ALERT_TO` | owner 会话 ID | 告警接收人；未设则回退 `BUTLER_OWNER_WECHAT_ID` 首个 | 两者都无 → 只记日志，不推送 |
| 分析 | `BUTLER_V5_ALERT_INTERVAL_MS` | `300000`（5 分钟） | 心跳检查间隔 | — |
| 分析 | `BUTLER_V5_ALERT_SILENCE_MS` | `21600000`（6 小时） | 同一告警 key 的静默窗，防刷屏 | — |
| 分析 | `BUTLER_V5_ALERT_FAILURE_THRESHOLD` | `20` | 近 7 天失败数超过该值才告警 | — |
| 分析 | `BUTLER_V5_ALERT_RUN_STUCK_MS` | `1800000`（30 分钟） | running 任务超过该时长无更新时告警；按 runId 去重 | — |

> **注意**：`BUTLER_V5_DEV_VERIFY_CMD` 必须是**真实项目门禁**（例如
> `["pnpm","typecheck"]`）。历史配置曾指向
> `vitest run apps/api/src/dev/dev-quality-gate.test.ts`——自指测试，不验证任何项目。

## §16 总览 / 统计

| § | 类别 | env 数 |
|---|------|--------|
| §1 | Server / Working Set | 10 |
| §2 | Inbound / Channel API | 6 |
| §3 | WeChat (iLink + state) | 14 |
| §4 | Slack | 4 |
| §5 | Telegram | 7 |
| §6 | LLM / Model Port + Pricing（含图片能力） | 19 |
| §7 | MCP | 14 |
| §8 | Subagent | 7 |
| §9 | Memory / Durable | 15 |
| §10 | Sandbox / Workspace / Network | 10 |
| §11 | Schedule / Loop / Decoder | 9 |
| §12 | Owner Rate Limit / WS Auth | 3 |
| §13 | Sweeper / Task Run / Session Digest | 5 |
| §14 | Dev / CI / Test / Inline Approval | 9 |
| §15 | Tracing / OTEL / Misc | 7 |
| **Total** | — | **139 env vars（含引导必要的非前缀变量）** |

## §17 跨文件指针

| 需求 | 读这里 |
|------|--------|
| 功能清单 | [`FEATURES.md`](FEATURES.md) |
| API endpoint 清单 | [`API_ENDPOINTS.md`](API_ENDPOINTS.md) |
| 自托管指南（env 填写 + docker） | [`deployment/SELF-HOSTING.md`](deployment/SELF-HOSTING.md) |
| 生产加固（secrets + 容器 + 网络） | [`deployment/production-hardening.md`](deployment/production-hardening.md) |
| 目标架构 §16 部署 | [`../DESIGN.md`](../DESIGN.md) |
| v5 env example 模板 | [`../.env.example`](../.env.example) |

---

**End of ENV.md** | D80 cycle 26 inventory batch（2026-12-10 补充图片能力） | **139 env vars（含引导必要的非前缀变量）** | 仅覆盖 v5 实读