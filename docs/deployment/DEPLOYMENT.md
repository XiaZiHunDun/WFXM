# Butler v5 部署方式选择

> 目标：先选对运行方式，再按对应文档操作。默认使用 PGlite，不强制 Docker 或 Postgres。

## 支持矩阵与 RC1 验收边界

`v0.1.0-rc.1` 的首要支持路径是 **Linux x86_64 + Node.js 22.x + systemd user service + PGlite**。当前已有的自动化证据不等于真实机器验收完成；安装、备份恢复、真实模型、微信和长稳结果以候选版本的验收记录为准。

| 层级 | 范围 | RC1 承诺 |
|---|---|---|
| 主要验收 | Linux x86_64、systemd user、PGlite、Node.js 22.x | 完整安装、启动、重启、备份恢复和升级回滚验收 |
| 次要回归 | Docker 单容器、PGlite | 保留构建、启动和重启冒烟，不作为首要部署路径 |
| 开发路径 | Linux 源码 + pnpm 9.15 | 类型检查、测试和构建；不等同于普通用户干净安装 |
| 暂不承诺 | macOS、Windows 原生服务、Linux ARM、NAS/PaaS/Kubernetes | 已有模板或社区配置不代表官方支持 |
| 另行验收 | Postgres、多副本 | 代码和 Compose 可选保留，但不纳入 RC1 完整生产验收 |

RC1 是首个预发布版本，没有旧公开版本可保证升级；从 RC2 起必须验证上一 RC 的数据升级与回滚。只有一个真实微信测试账号时，第二账号非 owner 真机测试标记为未覆盖，合成身份与 mock 测试不能冒充真机结果。

## 决策表

| 你的情况 | 推荐方式 | 数据位置 | 升级方式 |
|---|---|---|---|
| 已有 Node.js 22.x，想不 clone 仓库试用或升级 | [GitHub Release + npm 包](#github-release--npm-包) | `~/.butler/v5-data` | 下载新的 `wfxm.tgz` 后重新 `npm install -g` |
| 一台 Linux 机器，希望开机自启 | [原生安装脚本](#原生安装linux-systemd) + systemd | `~/.butler/v5-data` | 重新运行安装脚本，先备份 |
| 已安装 Docker，希望隔离运行 | [Docker Compose](#docker-compose次要回归路径) | `butler-data` 卷 | `TAG=<版本> docker compose up -d butler` |
| 想先试用、二次开发或改源码 | [源码运行](#源码运行开发者) | `~/.butler/v5-data` | `git pull && pnpm install && pnpm build` |
| 需要多副本或独立数据库运维 | Docker Compose + [可选 Postgres](#可选-postgres) | `pgdata` 卷 | 备份后升级，再执行数据库迁移 |
| Windows/macOS/ARM | 暂不在 RC1 支持范围 | — | 可自行探索已有 Docker/历史模板，不视为已验证 |

**不建议**：把 Butler 直接暴露到公网。默认只绑定 `127.0.0.1`，远程访问请使用 SSH tunnel、WireGuard 或带鉴权的 Cloudflare Tunnel。

---

## GitHub Release + npm 包

要求 Node.js 22.x。版本统一从 [GitHub Releases](https://github.com/XiaZiHunDun/WFXM/releases) 发布，**不依赖 npm registry**。每个 Release 附带：

- `wfxm-<version>.tgz`：版本化 npm 安装包；
- `wfxm.tgz`：固定文件名，便于脚本下载最新稳定版；
- `SHA256SUMS`：两个 tarball 的校验值；
- `docker-compose.yml`、`.env.example`、`install.sh` 和 SBOM。

包内提供 `wfxm` / `butler` 两个命令，已包含构建产物、SQL migrations 和 PGlite 运行资源，**不需要 pnpm、克隆仓库或单独安装数据库**。

### 下载、校验、安装

```bash
VERSION=v0.1.0-rc.1   # RC 为预发布版；稳定版发布前请核对 Release 页面
BASE="https://github.com/XiaZiHunDun/WFXM/releases/download/$VERSION"

curl -fLO "$BASE/wfxm.tgz"
curl -fLO "$BASE/SHA256SUMS"
grep ' wfxm.tgz$' SHA256SUMS | sha256sum -c -

npm install -g ./wfxm.tgz
wfxm --version
```

### 初始化与启动

```bash
# 生成配置（默认写入当前目录 .env），填写至少一个模型 key
wfxm init
wfxm doctor
wfxm start

# 等价命令
butler backup --output ./backups/manual
```

不想全局安装时，也可以直接通过本地 tarball 使用 `npx`：

```bash
npx --yes --package ./wfxm.tgz wfxm init
npx --yes --package ./wfxm.tgz wfxm start
```

升级时下载新的 `wfxm.tgz`，重新执行 `npm install -g ./wfxm.tgz`；升级前先停止服务并备份。卸载全局包使用 `npm uninstall -g wfxm`，该操作不会删除 `~/.butler` 数据。

> 需要开机自启、崩溃重启时，使用下面的 Linux 安装脚本 + systemd，或用 npm 全局安装后自行配置服务。
>
> `backup` / `restore` 使用 Postgres 后端时，机器上仍需安装与服务器版本兼容的 `pg_dump` / `pg_restore`。
>
> `config/mcp-manifest.json`、`config/wechat-*.json`、`config/quality-gate.json` 和 `config/project-knowledge-sources.json` 是可选的本机项目配置，可能含个人路径，不随包发布；需要时复制仓库中对应的 `*.example.json` 并通过 env 指定路径。

---

## 原生安装（Linux systemd）

源码/固定提交安装要求：Node.js 22.x、pnpm 9.15、curl/tar（远程安装时）。已下载的 `wfxm-<version>.tgz` 可用 `--tarball` 直接安装，不需要 pnpm 或源码构建；tarball 已包含运行入口、migrations 和 PGlite 运行资源。

```bash
# 安装到 ~/.local/share/butler，并生成 ~/.config/butler-v5/env
bash scripts/install.sh --dir "$HOME/.local/share/butler"

# 编辑配置，至少填写一个模型 key
${EDITOR:-vi} ~/.config/butler-v5/env

# 环境自检（服务未启动时 API 项为 WARN，不影响退出码）
~/.local/bin/butler doctor --no-api

# 安装为 systemd user service（Linux）并立即启动
bash scripts/install.sh --service --start
```

脚本仍保留历史 launchd 模板，但 macOS 不属于 RC1 支持范围。

固定版本：

```bash
bash scripts/install.sh --version v0.1.0-rc.1 --dir "$HOME/.local/share/butler"
```

本地 tarball 与隔离验收示例：

```bash
bash scripts/install.sh \
  --tarball ./wfxm-0.1.0-rc.1.tgz \
  --dir /tmp/butler-rc1/app \
  --bin-dir /tmp/butler-rc1/bin \
  --env-file /tmp/butler-rc1/config/env \
  --data-dir /tmp/butler-rc1/data \
  --service-name butler-rc1-test \
  --port 31080 --ws-port 31081 --service --start
```

显式传入 `--data-dir` 时，安装器会为尚未配置的 `BUTLER_V5_MEMORY_PATH`、`BUTLER_V5_ATTACHMENTS_DIR` 和 `BUTLER_V5_ILINK_SYNC_BUF_PATH` 写入数据目录旁的隔离路径；已有 env 值和外部注入值不会被覆盖。自定义 `--env-file` 的备份/恢复也应通过同一启动器或显式 `--env` 执行，避免命令行落到另一套默认状态。

安装脚本会：

1. 源码安装时执行 `pnpm install --frozen-lockfile` 和 `pnpm build`；tarball 安装直接解压；
2. 生成 `~/.local/bin/butler` 或 `--bin-dir` 启动器；
3. 在配置不存在时创建权限为 `600` 的 env 文件；
4. 可选安装自定义名称的 systemd user service；
5. 执行 `butler doctor`（使用 `--no-api` 时不调用模型）。

> Linux 开机后保持用户服务运行：`loginctl enable-linger "$USER"`。
> 服务日志：`journalctl --user -u butler -f`。

---

## Docker Compose（次要回归路径）

无需克隆仓库。下载 Release 中的 `docker-compose.yml` 与 `.env.example`，放到同一目录：

```bash
cp .env.example .env
# 填写模型 key；不要提交 .env
docker compose up -d butler
curl -fsS http://127.0.0.1:3000/health
```

也可以直接使用仓库中的文件：

```bash
docker compose up -d butler
```

默认只启动 butler 与 PGlite，不启动 Postgres。`.env` 会整体注入容器，`docker-compose.yml` 中 `environment` 的显式值优先。

> Compose 文件使用 `env_file.path + required:false`，需要 Docker Compose v2.24+。

### docker run

```bash
docker volume create butler-data
docker run -d --name butler \
  --restart unless-stopped \
  --read-only \
  --tmpfs /tmp \
  -p 127.0.0.1:3000:3000 \
  --env-file .env \
  -v butler-data:/app/data \
  ghcr.io/xiazihundun/wfxm:latest
```

### 可选 Postgres

在 `.env` 中设置：

```dotenv
BUTLER_V5_DB=postgres
DATABASE_URL=postgres://butler:<强密码>@postgres:5432/butler_v5
POSTGRES_PASSWORD=<强密码>
```

然后：

```bash
docker compose --profile postgres up -d
docker compose ps
docker compose exec postgres pg_isready -U butler -d butler_v5
```

Postgres 端口只绑定 `127.0.0.1:5432`。PGlite 与 Postgres 之间**不提供自动双向迁移**；切换后端前分别备份，历史数据迁移需自行导出/导入并验证。

---

## 微信接入与 owner 绑定

在与 `butler start`、systemd `EnvironmentFile` 相同的 env 文件上执行：

```bash
butler wechat-login --env ~/.config/butler-v5/env
```

1. 用专用测试微信扫描终端二维码；二维码只显示在本机终端，不要截图提交到仓库或报告。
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

Docker Compose 还会从执行 `docker compose` 的 shell 读取变量用于 `${...}` 替换；容器配置以 `env_file` + `environment` 为准。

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

### Docker Compose

```bash
# 升级前备份：停止 butler 后备份卷
docker compose stop butler
docker run --rm -v butler-data:/from -v "$PWD":/to alpine \
  tar czf "/to/butler-data-$(date +%Y%m%d-%H%M%S).tar.gz" -C /from .
docker compose start butler

# 使用固定版本升级
TAG=v5.0.2 docker compose pull butler
TAG=v5.0.2 docker compose up -d butler
curl -fsS http://127.0.0.1:3000/health
```

回滚镜像前先停止服务并备份当前数据。数据库迁移可能不是单向可逆的，旧版本不一定能读取新版本 schema；跨版本回滚前查看对应 Release notes，必要时恢复升级前备份。

### 原生安装

```bash
butler backup --output "$HOME/butler-backups/pre-upgrade"  # 先停止服务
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
