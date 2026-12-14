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
