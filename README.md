> 当前状态：Butler v5 是唯一活动产品主线（ADR-0001）。
> **新会话 / 交接**：先读 [`docs/HANDOFF.md`](docs/HANDOFF.md)。

[![CI](https://github.com/XiaZiHunDun/WFXM/actions/workflows/ci.yml/badge.svg)](https://github.com/XiaZiHunDun/WFXM/actions/workflows/ci.yml)

# Butler v5 · 可扩展个人 AI 管家

> **English**: A self-hosted, single-owner personal AI butler with WeChat, CLI/API, tool execution, delegation, durable events, and governed extension points.

**Butler v5** 是单 Owner、单信任域、本机自托管的个人 AI 管家。当前主入口是微信，CLI/API/WebSocket 提供运维、集成和异步结果通道。认知环、权限与数据均由本项目掌控，不依赖 Hermes `AIAgent` 或浏览器端 Agent Runtime。

[![Node.js 22](https://img.shields.io/badge/node-22-blue)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

---

## 是什么

Butler v5 当前提供：

- 微信 iLink 原生文本、图片、文件和语音入站，文本/图片/文件出站；
- 稳定 conversation stream、多轮上下文与摘要压缩；
- AgentKernel 驱动的 LLM + 结构化工具循环；
- 工作区文件读取、具名命令执行和文件回传；
- 子代理委派、Outbox 与 WebSocket 异步推送；
- PGlite 默认持久化（零外部依赖），PostgreSQL 可选；
- 多 Provider LLM 与失败降级。

目标设计见 [Butler v5 DESIGN](DESIGN.md)；生产调用链、已实现能力和已知缺口见 [v5 production architecture](docs/architecture/v5-production-architecture-2026-08.md)。

---

## 核心能力

| 能力           | 生产实现                                                                       |
| -------------- | ------------------------------------------------------------------------------ |
| **微信**       | `apps/api/ilink-poller` + `packages/adapters/wechat`                           |
| **Agent Loop** | `apps/api/wechat-inbound-butler` + `packages/runtime/AgentKernel`              |
| **工具**       | 历史、时间、摘要、文件读取、受限命令、微信文件发送、委派                       |
| **委派**       | transactional outbox + subagent worker + WS push                               |
| **记忆**       | conversation event history + LLM/extractive compaction                         |
| **数据**       | PGlite（默认）/ PostgreSQL（可选）Event Store / Outbox / Snapshot / Projection |
| **扩展边界**   | Channel、MCP、浏览器、调度均按 Policy/ScopedGrant/Sandbox 条件准入             |

---

## 不是什么

Butler 不做多租户 SaaS、公开插件 Marketplace、Kubernetes 默认部署、无限制 shell、宿主机全桌面控制或浏览器端第二套 Loop。

但 MCP、隔离浏览器、本地控制面、多 Channel、定时自治和可观测不再整类否决；它们按“默认关闭、具名范围、短期 ScopedGrant、风险动作即时审批、沙箱与审计”条件准入。唯一边界入口见 [v5 product boundaries](docs/plans/decisions/v5-product-boundaries-2026-08.md)。

---

## 架构一览

```
Owner ──→ 微信 iLink / CLI / HTTP / WebSocket
                         │
                         ▼
                  apps/api delivery shell
                         │
                         ▼
                runtime AgentKernel / EventBridge
                   │                    │
                   ▼                    ▼
             LLM/WeChat adapters      persistence
                                           │
                                           ▼
                          PGlite（默认）/ PostgreSQL（可选）
```

目标架构：[Butler v5 DESIGN](DESIGN.md) · 当前实现：[v5 production architecture](docs/architecture/v5-production-architecture-2026-08.md) · 历史迁移：[ADR-0001](docs/adr/2026-08-08-v4-to-v5-supersession.md)

---

## 快速开始

已有 Node.js 22.x 时，无需克隆仓库或安装 pnpm：

```bash
# 一行安装到 ~/butler-lab（下载、校验、清理旧进程、选择空闲端口）
VERSION=v0.1.0-rc.4
BASE="https://github.com/XiaZiHunDun/WFXM/releases/download/$VERSION"
curl -fsSL "$BASE/install.sh" | bash -s -- --dir "$HOME/butler-lab"

# 安装后自动进入配置向导：微信（可直接扫码）→ 管家/任务模型（可跳过）→ 图片理解 → 图片生成
~/butler-lab/bin/butler status    # 进程 + /health
```

升级只需重新执行同一条安装命令；配置与数据原地保留，失败时回滚到上一版本。

> 也可以用 `npm install -g ./wfxm-<version>.tgz` 后直接运行 `butler setup`。`wfxm.tgz` 是稳定版别名；预发布版本只提供 `wfxm-<version>.tgz`。

### 从源码开发

#### 1. 安装

```bash
git clone https://github.com/XiaZiHunDun/WFXM.git
cd WFXM
pnpm install
```

#### 2. 配置

配置以 YAML 为主（不再是 `.env`）：

```bash
# 交互向导：微信（扫码或 token）→ 管家/任务模型 → 图片理解 → 图片生成 → 自检
node cli/dist/index.js init

# 或从示例复制后手工编辑
mkdir -p ~/.config/wfxm
cp config.example.yaml ~/.config/wfxm/config.yaml
cp credentials.example.yaml ~/.config/wfxm/credentials.yaml
chmod 600 ~/.config/wfxm/credentials.yaml
```

- `~/.config/wfxm/config.yaml`：服务、provider、角色模型、微信、路径
- `~/.config/wfxm/credentials.yaml`：只放密钥（权限 0600）
- 当前目录的 `wfxm.yaml` 优先级更高，便于单仓库覆盖
- 环境变量只用于 CI / 临时覆盖（`WFXM_*` 或旧的 `BUTLER_V5_*`）

示例：[config.example.yaml](config.example.yaml) / [credentials.example.yaml](credentials.example.yaml)

从旧 `.env` 升级：`node cli/dist/index.js migrate --from-env .env`

#### 3. 运行

```bash
# 开发运行（读取 ./wfxm.yaml 或 ~/.config/wfxm/config.yaml）
pnpm start

# 生产构建运行
pnpm build && pnpm start:dist

# 环境自检 / 备份 / 恢复
node cli/dist/index.js doctor
node cli/dist/index.js backup --output ./backups/manual

# 微信 QR 登录
node cli/dist/index.js setup

# 查看 / 切换角色模型（切换后自动重启）
node cli/dist/index.js model show
node cli/dist/index.js model list minimax     # 该 provider 已适配的模型
node cli/dist/index.js model set plan minimax/MiniMax-M4
node cli/dist/index.js model set plan minimax/MiniMax-M4 --api-key <key>   # 换服务商时顺手写 key
node cli/dist/index.js model set plan deepseek/private-preview --force     # 私有模型名

# 检查是否有新版本（升级仍走 install.sh 原地升级）
node cli/dist/index.js update
```

RC1 仅支持 Linux x86_64 + Node.js 22.x 的源码部署与 GitHub Release 部署；systemd 配置见 [部署方式选择](docs/deployment/DEPLOYMENT.md#支持矩阵与-rc1-验收边界)。Docker 与其他平台暂不支持，历史文件仅供自行参考。

#### 4. 验证

```bash
pnpm verify:static       # 版本、格式、lint、typecheck、测试预算
pnpm verify:unit         # 全量测试
pnpm verify:integration  # integration + acceptance + demo E2E
pnpm verify:package      # 打包、安装、启动、资产校验
pnpm verify:release      # 以上四层串联
```

---

## 当前操作面

- `GET /health`：readiness（包含数据库检查，返回版本与运行时长）；
- `GET /health/live`：liveness（不检查依赖）；
- `POST /v1/wechat/inbound`：微信/测试入站；
- `POST /v1/ws/subscribe` + WebSocket：异步子代理结果；
- `butler start`：启动 API、WS、worker 与可选 iLink poller；
- `butler wechat-login`：iLink QR 登录并写入本地 env。

---

## 运维

安装目录里的启动器是 `bin/butler`；源码开发时用 `node cli/dist/index.js`，两者参数一致。

### 升级与更新

```bash
# 1) 先看有没有新版本（只查不装）
bin/butler update
bin/butler update --json        # 脚本化输出

# 2) 一句话原地升级：下载安装器 → 停旧进程 → 校验 SHA256 → 切换 current → 拉起新版本
bin/butler update --apply
bin/butler update --apply --yes                    # 不询问确认（CI / 脚本）
bin/butler update --apply --tag v0.1.0-rc.23       # 指定目标版本（可升可降）

# 3) 升级后确认
bin/butler status
bin/butler doctor
```

需要手工控制时仍可直接跑安装器（`update` 也会打印这条命令）：

```bash
curl -fsSL https://github.com/XiaZiHunDun/WFXM/releases/download/<TAG>/install.sh \
  | bash -s -- --dir "$HOME/wfxm"
```

- `config.yaml`、`credentials.yaml`（0600）与 `data/`（PGlite、memory、attachments、iLink 同步状态）全部保留，升级不需要重新扫码或重填密钥；
- 端口沿用 `env` 里的 `PORT` / `WS_PORT`，只有要改才传 `--port` / `--ws-port`；
- 新版本装在 `versions/<version>/`，安装器只保留「当前 + 上一版」，更早的会自动清理（日志会打印“清理旧版本 N 个”）。回滚前先 `ls versions/` 确认目标还在；被清掉的版本需要 `bash install.sh --version <tag> --dir <安装目录>` 重新装一次。

### 回滚

```bash
bin/butler versions                       # 列出已安装版本（* 当前，- 回滚目标）
bin/butler rollback                       # 切回上一版并重启（配置与数据保留）
bin/butler rollback --to 0.1.0-rc.22      # 指定版本
bin/butler rollback --no-restart          # 只切软链，下次启动生效
```

手工等价操作（`rollback` 做的就是这两步）：`ln -sfn versions/<版本> current` 后 `bin/butler restart`。

### 修改配置

```bash
bin/butler config path                       # config.yaml / credentials.yaml 在哪
bin/butler config show                       # 生效配置（apiKey / token 打码）
bin/butler config edit                       # 用 $EDITOR 打开，保存后校验，再问是否重启
bin/butler config edit --yes                 # 校验通过直接重启，不再询问
bin/butler config edit --no-restart          # 只校验，不重启

bin/butler config set server.port 3011       # 改单键：写入 → 重启 → 健康检查
bin/butler config set wechat.enabled off
bin/butler config set model.planVisionInput auto
bin/butler config set server.port 3011 --dry-run      # 只预览，不落盘不重启
bin/butler config set server.port 3011 --no-restart   # 只写入，下次启动生效
```

- `config set` 只改目标那一行，注释、顺序和 `${VAR}` 引用都原样保留；可改的键是 `server.host`、`server.port`、`server.wsPort`、`server.dataDir`、`wechat.enabled`、`wechat.dmPolicy`、`model.planVisionInput`；
- 改模型用 `bin/butler model set`，密钥写 `credentials.yaml`（`config set` 遇到这些键会直接给出对应命令）；
- 落盘前先校验：端口越界、`port` 与 `wsPort` 相同这类错误会**拒绝写入**并说明原因；
- 重启按新端口做健康检查，失败会打印日志路径；
- `bin/butler restart` 自带前置校验：配置里有 ERROR 时**拒绝重启且不动旧进程**，不会把线上服务换成一启动就崩的配置。

### 在微信里改模型

日常切模型不用开终端，直接对微信说：

```
/config                                  当前各角色模型、端口、微信开关
/set model minimax/MiniMax-M4            切管家层模型（默认 plan）
/set model exec minimax/MiniMax-M4       切任务层模型
换模型 deepseek/deepseek-flash            口语写法，等价于切管家层
```

- 只有 owner（`BUTLER_OWNER_WECHAT_ID`）能用，其他人发这些命令不会有反应；
- 写入 `config.yaml`（只改 `model.<角色>` 一行，注释与 `${VAR}` 保留），**下一轮消息立即生效，不用重启**；
- 管家层当轮就换模型，任务层从下一个新任务开始用新模型，正在跑的任务保持原模型跑完；
- 模型名不在该服务商已适配目录里会拒绝并列出候选；`env` 里用 `BUTLER_V5_MODEL_*` 固定了模型时也会明确拒绝，不会静默不生效；
- 端口、微信开关这类改完必须重启的项不在微信里改（重启会断线），提示去改 `config.yaml` 后 `bin/butler restart`。

### 切换角色模型

角色：`plan`（管家层）、`exec`（任务层）、`intake`、`vision`（图片理解）、`image`（图片生成）。

```bash
bin/butler model show                                          # 当前各角色引用了哪个 provider/model
bin/butler model list minimax                                  # 该 provider 已适配的模型（标注是否支持图片）
bin/butler model set plan deepseek/deepseek-chat               # 同服务商换模型
bin/butler model set plan minimax/MiniMax-M4 --api-key <key>   # 换服务商，顺带写入 credentials.yaml
bin/butler model set plan deepseek/private-preview --force     # 私有模型名（不在目录里也能写）
bin/butler model set exec deepseek/deepseek-chat --no-restart  # 只写配置，下次启动生效
```

- 模型不在该 provider 的已适配目录时会**拒绝写入并列出候选**，确认要用私有名再加 `--force`；
- provider 未在 `providers` 下声明时，内置 provider 按预设自动补 `api` / `baseUrl` / `models`；未知 provider 直接报错；
- 目标 provider 没有 API key 时只写配置、**不重启**（避免把正在跑的实例打成所有消息失败），补好 key 后执行 `bin/butler restart`；
- 默认写完即重启并做健康检查，失败会打印日志路径；`--no-restart` 可推迟到下次启动。
- `--dry-run` 只预览（角色前后对比、是否新增 provider、是否缺 key），不落盘也不重启。

### 调试

```bash
# 排查“轮次用满 / 工具反复调用”：把每轮 traces 打进进程日志
BUTLER_V5_TURN_TRACES=1 bin/butler restart --config "$HOME/wfxm/config.yaml"
grep "traces=" "$HOME/wfxm/data/butler.log" | tail -5
```

常见 trace：`agent:iteration:N`（第几轮）、`tool:<名字>:ok|error`、`tool:<名字>:budget`（工具预算用尽）、
`agent:final-iteration`（最后一轮已提示模型收口）、`agent:iteration-limit`（轮次耗尽且没产出文本）、
`agent:iteration-limit-delivered`（轮次耗尽但媒体已发出）、`agent:delivery-failed`（媒体外发失败）。

---

## 仓库结构

```

├── apps/api/              HTTP、WS、iLink poller、Loop、工具与 worker
├── cli/                   start、wechat-login
├── packages/runtime/      AgentKernel、EventBridge、Decision、Delegate
├── packages/adapters/     LLM、WeChat 与外部协议
├── packages/persistence/  Event Store、Outbox、Snapshot、Projection
├── packages/domain/       纯类型与策略（按生产需求接入）
├── packages/ports/        Port 接口定义
├── vendor/pi-agent/       vendored agent core
├── tests/                 架构、契约、验收、E2E 与评估测试
└── scripts/               分层测试、L4 冒烟、cutover 与 systemd
docs/                      架构、决策、运维与路线图
projects/                  试点项目工作区
```

---

## 文档导航

| 读者                   | 从这里开始                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **新用户 / 运维**      | [v5 handoff](docs/architecture/v5-r10-handoff.md)                                                                    |
| **开发者**             | [AGENTS.md](AGENTS.md) → [目标架构](DESIGN.md) → [当前实现](docs/architecture/v5-production-architecture-2026-08.md) |
| **提需求 / 边界**      | [v5 product boundaries](docs/plans/decisions/v5-product-boundaries-2026-08.md)                                       |
| **后续路线**           | [post-boundary roadmap](docs/plans/active/v5-post-boundary-roadmap-2026-08.md)                                       |
| **文档体系**           | [DOCUMENTATION.md](docs/DOCUMENTATION.md)                                                                            |
| **自托管**             | [docs/deployment/SELF-HOSTING.md](docs/deployment/SELF-HOSTING.md)                                                   |
| **本地 zero-LLM 试玩** | `pnpm demo`                                                                                                          |
| **浏览器 demo 控制台** | `pnpm demo:web` → [docs/deployment/DEMO.md](docs/deployment/DEMO.md)                                                 |

---

## 参与开发

- 改 `butler-v5` 前请读 [AGENTS.md](AGENTS.md) 与 v5 本地规则
- 贡献约定：[CONTRIBUTING.md](CONTRIBUTING.md)
- 治理：[CHANGELOG.md](CHANGELOG.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) · [SECURITY.md](SECURITY.md)
- Cursor 规则：`.cursor/rules/`

---

## License

MIT — 见 [LICENSE](LICENSE)。
