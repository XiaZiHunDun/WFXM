# Butler v5 部署方式选择

> 目标：用最少的部署方式把基础运行、升级和备份恢复做可靠。默认使用 PGlite，不要求 Docker 或 Postgres。

## 支持矩阵与 RC1 验收边界

`v0.1.0-rc.1` 只投入并验收两条部署路径：

1. **源码部署**：Linux x86_64、Node.js 22.x、pnpm 9.15、systemd user service、PGlite。
2. **GitHub Release 部署**：Linux x86_64、Node.js 22.x；使用 Release tarball，无需 pnpm 或克隆仓库，可选用同一 systemd 安装器。

当前已有的自动化证据不等于真实机器验收完成；安装、备份恢复、真实模型、微信和长稳结果以候选版本的验收记录为准。

| 范围 | RC1 承诺 |
|---|---|
| Linux x86_64 + Node.js 22.x + PGlite | 首次安装、启动、重启、崩溃恢复和备份恢复验收；RC1 无旧公开版本，升级回滚按首次发布例外记录，RC2 起实测 |
| 源码构建与 Release tarball | 干净环境可安装、可启动，版本与运行资源完整 |
| systemd user service | 可选的开机自启、崩溃重启和日志查看 |
| Docker / GHCR 镜像 | **搁置**：不再是 CI、发布资产或支持承诺；历史文件暂时保留，可自行使用 |
| macOS、Windows、Linux ARM、NAS/PaaS/Kubernetes | **不支持**；历史模板或社区配置不代表已验证 |
| Postgres、多副本 | 代码暂时保留，但不纳入部署支持和 RC1 完整恢复验收 |

RC1 是首个预发布版本，没有旧公开版本可保证升级；从 RC2 起必须验证上一 RC 的数据升级与回滚。只有一个真实微信测试账号时，第二账号非 owner 真机测试标记为未覆盖，合成身份与 mock 测试不能冒充真机结果。

## 决策表

| 你的情况 | 推荐方式 | 数据位置 | 升级方式 |
|---|---|---|---|
| 已有 Node.js 22.x，想不 clone 仓库试用或升级 | [GitHub Release + npm 包](#github-release--npm-包) | `~/.butler/v5-data` | 下载新版本 tarball（稳定版可用 `wfxm.tgz`）后重新 `npm install -g` |
| 一台 Linux 机器，希望开机自启 | [Linux 安装脚本](#linux-安装与-systemd) + systemd | `~/.butler/v5-data` | 重新运行安装脚本，先备份 |
| 想二次开发、改源码或调试 | [源码运行](#源码运行开发者) | `~/.butler/v5-data` | `git pull && pnpm install && pnpm build` |
| Docker、Postgres、其他平台 | 暂不支持 | — | 使用历史配置需自行验证，不视为 RC1 交付路径 |

**不建议**：把 Butler 直接暴露到公网。默认只绑定 `127.0.0.1`，远程访问请使用 SSH tunnel、WireGuard 或带鉴权的 Cloudflare Tunnel。

---

## GitHub Release + npm 包

要求 Node.js 22.x。版本统一从 [GitHub Releases](https://github.com/XiaZiHunDun/WFXM/releases) 发布，**不依赖 npm registry**。每个 Release 附带：

- `wfxm-<version>.tgz`：版本化 npm 安装包；
- `wfxm.tgz`：固定文件名，仅稳定版提供，便于脚本下载最新稳定版；
- `SHA256SUMS`：各 tarball 的校验值；
- `env.example`、`install.sh`（已绑定当前 Release tag）和 SBOM。仓库内模板仍是 `.env.example`；GitHub 会把点开头的资产改名为 `default.*`，因此发布资产使用 `env.example`。

包内提供 `wfxm` / `butler` 两个命令，已包含构建产物、SQL migrations 和 PGlite 运行资源，**不需要 pnpm、克隆仓库或单独安装数据库**。

### 一条命令安装（推荐）

```bash
VERSION=v0.1.0-rc.4
BASE="https://github.com/XiaZiHunDun/WFXM/releases/download/$VERSION"
curl -fsSL "$BASE/install.sh" | bash -s -- --dir "$HOME/butler-lab"
```

安装器会下载并校验 `SHA256SUMS`、按版本安装到 `<dir>/versions/<version>`、切换 `<dir>/current`、停止同一目录的旧实例、选择空闲端口，并生成 `<dir>/env`、`<dir>/data/` 与 `<dir>/bin/butler`。终端下会自动进入配置向导；非交互环境会打印下一步命令。

```text
~/butler-lab/
  bin/butler          启动器（start / stop / status / restart / setup）
  env                 配置（600；升级时保留）
  data/               PGlite、memory、attachments、PID 与日志
  versions/<version>  按版本安装
  current -> versions/<version>
  downloads/          离线安装包与 SHA256SUMS
```

也可以只手工安装 tarball（例如先 `npm install -g ./wfxm-<version>.tgz`），然后运行 `butler setup`。

### 配置向导

```bash
~/butler-lab/bin/butler setup
```

向导只配置微信；已有值会作为默认值，回车即保留：

1. **微信**：保持 / 扫码登录 / 填入已有 token（升级场景）/ 关闭。

模型、任务层模型和图片能力不在向导里，直接编辑 `env` 第 3、4 节（每项都有示例和必填说明）。模型还没填时，向导会保存微信配置并提示到 env 第 3 节补齐，不会把它误报成启动成功。

写入前会备份原 env（`env.bak-<timestamp>`）并原子替换；模型配置完成后自动执行 `doctor`，通过后重启服务并等待 `/health`。重复运行只需修改变化的项。

```bash
# 只写配置、不启动或重启服务
~/butler-lab/bin/butler setup --no-start

# 非交互环境直接编辑配置
${EDITOR:-vi} ~/butler-lab/env
```

> `wfxm.tgz` 是稳定版别名；预发布版本只提供 `wfxm-<version>.tgz`。

升级只需重新执行同一条安装命令：安装器会停止同一目录的旧实例、保留 env 与 data，安装失败时把 `current` 切回上一版本。

> 需要开机自启、崩溃重启时，使用下面的 Linux 安装脚本 + systemd，或用 npm 全局安装后自行配置服务。
>
> `backup` / `restore` 使用 Postgres 后端时，机器上仍需安装与服务器版本兼容的 `pg_dump` / `pg_restore`。
>
> `config/mcp-manifest.json`、`config/wechat-*.json`、`config/quality-gate.json` 和 `config/project-knowledge-sources.json` 是可选的本机项目配置，可能含个人路径，不随包发布；需要时复制仓库中对应的 `*.example.json` 并通过 env 指定路径。

---

## Linux 安装与 systemd

源码与 Release 是两条独立路径：

- **Release**：上面的 `curl ... install.sh`，无需 pnpm 或克隆仓库。
- **源码**：在仓库内执行 `bash scripts/install.sh --from-source --dir ~/butler-lab`；需要 Node.js 22.x、pnpm 9.15。

```bash
# 源码安装到 ~/butler-lab；终端下自动进入配置向导。
bash scripts/install.sh --from-source --dir "$HOME/butler-lab"

# 也可以稍后单独运行配置向导与自检。
~/butler-lab/bin/butler setup
~/butler-lab/bin/butler doctor --no-api --require-llm

# 源码安装为 systemd user service（Linux）并立即启动
bash scripts/install.sh --from-source --dir "$HOME/butler-lab" --service --start
```

### 最小配置与可选增强

- **必需**：一个模型 provider key + 管家模型（`env` 第 3 节）。
- **配置方式**：安装向导只处理微信（扫码或填入已有 token）；模型、任务层模型和图片能力直接编辑 `env`，第 3、4 节有逐项说明与示例。
- **可选增强**：微信、任务层模型、图片理解 / 生成。
- **其他**：数据库、路径、端口有默认值；端口被占用时安装器会自动顺延并写回 env；systemd、MCP、Langfuse 等均非必需。

模型支持范围（只需选一家填写；模型名按前缀路由，避免把模型名发给错误的 provider）：

| provider | API key | 模型名示例 | 兼容网关 |
|---|---|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-flash` | `DEEPSEEK_BASE_URL` |
| MiniMax 国内 | `MINIMAX_CN_API_KEY` | `MiniMax-M3.1-Flash` | `MINIMAX_BASE_URL` |
| MiniMax 国际 | `MINIMAX_API_KEY` | `MiniMax-M3.1-Flash` | `MINIMAX_BASE_URL` |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-sonnet-4-20250514` | `ANTHROPIC_BASE_URL` |
| DashScope（通义千问） | `DASHSCOPE_API_KEY` | `qwen-turbo` | — |

`BUTLER_V5_MODEL_PLAN` 填管家模型；`BUTLER_V5_MODEL_EXEC` / `BUTLER_V5_MODEL_INTAKE` 留空即跟随管家模型。兼容网关必须是 OpenAI / Anthropic 兼容端点，当前没有为任意 provider 做通用协议转换。

图片能力：理解默认复用主模型（主模型是 MiniMax 时无需另配视觉模型）；主模型是 DeepSeek / Anthropic 时对话通道只发文本，需显式设置 `BUTLER_V5_VISION_PROVIDER` 与对应 `*_VISION_MODEL`。图片生成目前只支持 MiniMax，必须单独配置 MiniMax key。

仅支持 Linux systemd user service；macOS/Windows 不提供自动服务安装。

### 手动管理（不依赖 systemd）

不安装服务时，用 CLI 直接管理后台进程：

```bash
~/butler-lab/bin/butler start --daemon   # 后台启动，写 PID 和日志
~/butler-lab/bin/butler status           # 进程 + /health
~/butler-lab/bin/butler stop             # SIGTERM，等待退出
~/butler-lab/bin/butler restart          # stop + 后台启动
```

PID 文件默认在 PGlite 数据目录旁（`dirname(BUTLER_V5_PGLITE_DATA_DIR)/butler.pid`），可用 `BUTLER_V5_PID_FILE` 覆盖；日志默认同目录 `butler.log`，可用 `BUTLER_V5_LOG_FILE` 覆盖。systemd 只是可选的 supervisor，负责开机自启和崩溃重启；安装为服务后优先使用 `systemctl --user stop/start/status`，`butler stop` 也能停止当前进程。

从 GitHub Release 安装固定版本（自动下载并校验 `SHA256SUMS`）：

```bash
bash scripts/install.sh --version v0.1.0-rc.4 --dir "$HOME/butler-lab"
```

本地 tarball 与隔离验收示例（`SHA256SUMS` 需与 tarball 同目录，或用 `--sha256` 指定）：

```bash
VERSION=v0.1.0-rc.4
BASE="https://github.com/XiaZiHunDun/WFXM/releases/download/$VERSION"
ASSET="wfxm-${VERSION#v}.tgz"
curl -fLO "$BASE/$ASSET"
curl -fLO "$BASE/SHA256SUMS"

bash scripts/install.sh \
  --tarball "./$ASSET" \
  --dir /tmp/butler-rc4 \
  --service-name butler-rc4-test \
  --port 31080 --ws-port 31081 --no-setup
```

隔离验收时 `--dir` 已经派生 bin/env/data，无需再逐个指定；只有需要把文件放到不同位置时才使用 `--bin-dir` / `--env-file` / `--data-dir`。

无论是否显式传入 `--data-dir`，安装器都会为尚未配置的 `BUTLER_V5_MEMORY_PATH`、`BUTLER_V5_ATTACHMENTS_DIR` 和 `BUTLER_V5_ILINK_SYNC_BUF_PATH` 写入数据目录旁的绝对路径；已有 env 值和外部注入值不会被覆盖。这样服务（以安装目录为工作目录）与 `doctor`（在调用者目录执行）会读写同一位置。

安装脚本会：

1. 下载 Release 或读取本地 tarball，先校验 `SHA256SUMS`；源码安装执行 `pnpm install --frozen-lockfile` 和 `pnpm build`；
2. 停止同一安装目录的旧实例（校验 PID 身份，先 SIGTERM 后强制结束），并在检测到 systemd 服务时先停止服务；
3. 按版本安装到 `<dir>/versions/<version>`，原子切换 `<dir>/current`；安装失败时回滚到上一版本；
4. 端口沿用 env；被其他进程占用时自动选择空闲端口并写回 env；
5. 生成 `<dir>/bin/butler` 启动器，在配置不存在时创建权限为 `600` 的 env 文件；
6. 校验安装后 `--version` 与请求的 tag 一致；已配置时自动重启服务，未配置时进入 `butler setup`（可用 `--no-setup` 跳过）。

> 旧版布局（`~/.local/share/butler` + `~/.local/bin` + `~/.config/butler-v5/env`）仍可原地升级：不传 `--dir` 时安装器会自动识别并保留原路径，把旧 `package/` 迁移到 `versions/` 后再安装新版本。
>
> Linux 开机后保持用户服务运行：`loginctl enable-linger "$USER"`。
> 服务日志：`journalctl --user -u butler -f`。

---

## 微信接入与 owner 绑定

微信有两种配置方式，二选一：

- **扫码（推荐）**：运行 `butler setup`（安装时也会自动进入）或 `butler wechat-login`，按终端提示扫码。
- **手动填写（升级 / 迁移）**：在 `env` 第 6 节填写下列键，必填项已标注。最少需要：
  `BUTLER_V5_ILINK_ENABLED=1`、`WECHAT_TOKEN`，以及 `WECHAT_DM_POLICY=allowlist` 时的 `BUTLER_OWNER_WECHAT_ID`。

| 变量 | 必填 | 说明 |
|---|---|---|
| `BUTLER_V5_ILINK_ENABLED` | 是 | 固定 `1` 才启用微信 |
| `WECHAT_TOKEN` | 是 | 旧部署的 bot token，可从旧 env 复制 |
| `BUTLER_OWNER_WECHAT_ID` | allowlist 时必填 | 主人微信 ID；owner 审批与告警也用它 |
| `WECHAT_DM_POLICY` | 否 | `allowlist`（默认）/ `open`（仅隔离测试）/ `disabled` |
| `WECHAT_ALLOWED_USERS` | 否 | 追加其他授权用户（逗号分隔） |
| `WECHAT_ACCOUNT_ID` | 否 | 扫码自动写入；手填可留空 |
| `WECHAT_BASE_URL` | 否 | 默认 `https://ilinkai.weixin.qq.com`，仅 mock / 私有化需要改 |
| `WECHAT_GROUP_POLICY` | 否 | 默认忽略群消息，`open` 才处理 |

扫码流程：

```bash
butler setup --env ~/butler-lab/env          # 向导只问微信；模型请编辑 env
# 或：butler wechat-login --env ~/butler-lab/env
```

1. 用专用测试微信扫描终端二维码；二维码只显示在本机终端，不要截图提交到仓库或报告。
   终端会用半块字符（白底黑块）直接渲染二维码，SSH / MobaXterm 连服务器也能扫；终端需为 UTF-8。
   同时把二维码渲染成 PNG（env 同目录的 `wechat-login-qr.png`，512×512）并打印路径，方便转发到手机。
   服务端二维码约 2 分钟过期，过期会自动刷新（最多 3 次），每次都重新渲染并覆盖同一 PNG。
2. 确认后命令会保存 bot token、account ID，并将扫码确认用户写入 `BUTLER_OWNER_WECHAT_ID`。
3. 新绑定默认 `WECHAT_DM_POLICY=allowlist`；重启对应服务：`systemctl --user restart butler`。
4. 从 owner 账号发送文本，再验证审批和完成通知。

注意：

- 扫码登录的是 **bot 凭据**，owner allowlist 决定哪些微信用户可以进入 Butler；两者不是一回事。
- `WECHAT_ALLOWED_USERS` 可追加其他授权用户，`BUTLER_OWNER_WECHAT_ID` 同时用于 owner 审批和告警。
- `WECHAT_DM_POLICY=disabled` 关闭私聊；`open` 会允许所有能联系 bot 的用户，**仅限隔离测试环境显式使用**。非法策略或 allowlist 为空会阻止微信 poller 启动。
- 群消息默认忽略，只有显式设置 `WECHAT_GROUP_POLICY=open` 才改变该行为。
- 重新扫码会先备份原 env 文件（权限 600），并保留已有 owner 与显式 DM policy。
- 真机验收只记录脱敏后的消息 ID 和结果，不记录 token、二维码、完整聊天 ID 或聊天内容。

---

## 源码运行（开发者）

```bash
git clone https://github.com/XiaZiHunDun/WFXM.git
cd WFXM
pnpm install
pnpm build

# 方式一：CLI 自动读取当前目录 .env（不存在时回退 ~/.config/butler-v5/env）
cp .env.example .env
pnpm start

# 方式二：运行构建产物
pnpm start:dist

# 自检 / 备份 / 恢复
node cli/dist/index.js doctor
node cli/dist/index.js backup --output ./backups/manual
```

`pnpm start` 使用 `tsx` 直接运行 TypeScript，适合开发；生产优先使用 `pnpm start:dist` 或服务启动器。

---

## 配置加载规则

优先级从高到低：

1. 显式进程环境变量；
2. CLI `--env` / `BUTLER_ENV_FILE` 指定的文件；
3. 当前工作目录 `.env`；
4. `~/.config/butler-v5/env`。

加载 `.env` 时只填充缺失或为空的变量，不会覆盖已经注入的非空环境变量。

---

## 运维命令

```bash
butler init                 # 生成最小 .env（不覆盖已有文件）
butler doctor               # 检查 Node、env、数据库目录、LLM key、端口、API；不请求模型
butler doctor --check-model-api --no-api  # 额外发送一次最小真实模型请求，可能产生费用
butler doctor --json        # 机器可读输出
butler backup --output DIR  # 备份 DB + memory + attachments（先停服务）
butler restore DIR          # 恢复；现有数据会改名保留
```

备份/恢复前必须停止 Butler。默认情况下，命令发现 `/health` 可访问会拒绝执行；`--force` 只用于已确认停服或维护窗口，不建议在运行中的 PGlite 上强制复制。

- **PGlite**：备份整个数据目录，同时备份本地 memory、attachments 与 iLink 游标；恢复时原目录改名为 `*.pre-restore-<时间戳>`。
- **Postgres**：使用 `pg_dump -Fc` / `pg_restore --clean --if-exists`，需要本机安装 PostgreSQL client 工具。RC1 尚未完成 Postgres 的完整进程级恢复验收。
- 备份来源由执行命令时的 env 决定。自定义安装若未设置 memory/attachments/iLink 路径，即使 PGlite 使用 `--data-dir`，这些文件仍可能来自用户默认目录；因此隔离验收必须检查 manifest 的 `memorySource`、`attachmentsSource`、`ilinkSyncSource`，不能只看备份成功。
- 不支持跨后端直接恢复；`manifest.json` 会记录 `kind`，类型不匹配会拒绝。
- 备份目录包含私人对话与文件，权限应视为敏感数据（建议 `chmod 700`）。`inbound_receipts.response_json` 还保存用于跨重启重放的机器人回复，不保存原始入站消息或密钥；数据库导出与备份须按聊天业务数据同等保护。

---

## 升级与回滚

### Linux 原生安装

```bash
butler backup --output "$HOME/butler-backups/pre-upgrade"  # 先停止服务
# 安装器会校验新版本的 SHA256SUMS；版本不一致时拒绝替换
bash scripts/install.sh --version v0.1.0-rc.2 --dir "$HOME/.local/share/butler"
# 启动服务并检查
butler doctor
```

---

## 下一步

- 完整参数、监控、故障排查：[SELF-HOSTING.md](SELF-HOSTING.md)
- 生产加固与网络暴露：[production-hardening.md](production-hardening.md)
- 环境变量清单：[../ENV.md](../ENV.md)
- 部署路线图：[DEPLOYMENT-ROADMAP.md](DEPLOYMENT-ROADMAP.md)
