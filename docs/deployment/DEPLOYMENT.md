# Butler v5 部署方式选择

> 目标：先选对运行方式，再按对应文档操作。所有方式默认使用 PGlite，不强制 Docker 或 Postgres。

## 决策表

| 你的情况 | 推荐方式 | 数据位置 | 升级方式 |
|---|---|---|---|
| 已有 Node.js 20+，想不 clone 仓库试用或升级 | [GitHub Release + npm 包](#github-release--npm-包) | `~/.butler/v5-data` | 下载新的 `wfxm.tgz` 后重新 `npm install -g` |
| 只有一台 Linux/macOS 机器，希望开机自启 | [原生安装脚本](#原生安装linux--macos) + systemd/launchd | `~/.butler/v5-data` | 重新运行安装脚本 |
| 已安装 Docker，希望隔离运行 | [Docker Compose](#docker-compose推荐) | `butler-data` 卷 | `TAG=<版本> docker compose up -d butler` |
| 想先试用、二次开发或改源码 | [源码运行](#源码运行开发者) | `~/.butler/v5-data` | `git pull && pnpm install && pnpm build` |
| 需要多副本或独立数据库运维 | Docker Compose + [可选 Postgres](#可选-postgres) | `pgdata` 卷 | 备份后升级，再执行数据库迁移 |
| Windows | Docker Desktop + WSL2 | Docker 卷 | 按 Docker 方式操作；不提供原生 Windows 服务 |

**不建议**：把 Butler 直接暴露到公网。默认只绑定 `127.0.0.1`，远程访问请使用 SSH tunnel、WireGuard 或带鉴权的 Cloudflare Tunnel。

---

## GitHub Release + npm 包

要求 Node.js 20+。版本统一从 [GitHub Releases](https://github.com/XiaZiHunDun/WFXM/releases) 发布，**不依赖 npm registry**。每个 Release 附带：

- `wfxm-<version>.tgz`：版本化 npm 安装包；
- `wfxm.tgz`：固定文件名，便于脚本下载最新稳定版；
- `SHA256SUMS`：两个 tarball 的校验值；
- `docker-compose.yml`、`.env.example`、`install.sh` 和 SBOM。

包内提供 `wfxm` / `butler` 两个命令，已包含构建产物、SQL migrations 和 PGlite 运行资源，**不需要 pnpm、克隆仓库或单独安装数据库**。

### 下载、校验、安装

```bash
VERSION=v5.0.1   # 替换为 Release tag；预览版请使用具体版本
BASE="https://github.com/XiaZiHunDun/WFXM/releases/download/$VERSION"

curl -fLO "$BASE/wfxm.tgz"
curl -fLO "$BASE/SHA256SUMS"
grep ' wfxm.tgz$' SHA256SUMS | sha256sum -c -

npm install -g ./wfxm.tgz
wfxm --version
```

> macOS 没有 `sha256sum` 时，执行 `shasum -a 256 wfxm.tgz` 并与 `SHA256SUMS` 中 `wfxm.tgz` 的值对比。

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

> 需要开机自启、崩溃重启时，使用下面的安装脚本 + systemd/launchd，或用 npm 全局安装后自行配置服务。
>
> `backup` / `restore` 使用 Postgres 后端时，机器上仍需安装与服务器版本兼容的 `pg_dump` / `pg_restore`。
>
> `config/mcp-manifest.json`、`config/wechat-*.json`、`config/quality-gate.json` 和 `config/project-knowledge-sources.json` 是可选的本机项目配置，可能含个人路径，不随包发布；需要时复制仓库中对应的 `*.example.json` 并通过 env 指定路径。

---

## 原生安装（Linux / macOS）

要求：Node.js 20+、pnpm 9.15、curl/tar（远程安装时）。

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

macOS 使用同样的 `--service`，会安装 launchd agent。

固定版本：

```bash
bash scripts/install.sh --version v5.0.1 --dir "$HOME/.local/share/butler"
```

安装脚本会：

1. `pnpm install --frozen-lockfile` 并执行 `pnpm build`；
2. 生成 `~/.local/bin/butler` 启动器；
3. 在配置不存在时创建权限为 `600` 的 env 文件；
4. 可选安装 systemd user service / launchd agent；
5. 执行 `butler doctor`。

> Linux 开机后保持用户服务运行：`loginctl enable-linger "$USER"`。
> 服务日志：`journalctl --user -u butler -f`；macOS：`~/Library/Logs/butler/`。

---

## Docker Compose（推荐）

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
butler doctor               # 检查 Node、env、数据库目录、LLM key、端口、API
butler doctor --json        # 机器可读输出
butler backup --output DIR  # 备份 DB + memory + attachments（先停服务）
butler restore DIR          # 恢复；现有数据会改名保留
```

备份/恢复前必须停止 Butler。默认情况下，命令发现 `/health` 可访问会拒绝执行；`--force` 只用于已确认停服或维护窗口，不建议在运行中的 PGlite 上强制复制。

- **PGlite**：备份整个数据目录，同时备份本地 memory 与 attachments；恢复时原目录改名为 `*.pre-restore-<时间戳>`。
- **Postgres**：使用 `pg_dump -Fc` / `pg_restore --clean --if-exists`，需要本机安装 PostgreSQL client 工具。
- 不支持跨后端直接恢复；`manifest.json` 会记录 `kind`，类型不匹配会拒绝。
- 备份目录包含私人对话与文件，权限应视为敏感数据（建议 `chmod 700`）。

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
bash scripts/install.sh --version v5.0.2 --dir "$HOME/.local/share/butler"
# 启动服务并检查
butler doctor
```

---

## 下一步

- 完整参数、监控、故障排查：[SELF-HOSTING.md](SELF-HOSTING.md)
- 生产加固与网络暴露：[production-hardening.md](production-hardening.md)
- 环境变量清单：[../ENV.md](../ENV.md)
- 部署路线图：[DEPLOYMENT-ROADMAP.md](DEPLOYMENT-ROADMAP.md)
