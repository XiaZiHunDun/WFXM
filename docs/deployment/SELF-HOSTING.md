# Butler v5 自托管指南

> **D79 T3 · 2026-09-22** | 适用范围：单 Owner 的个人 self-host Butler v5；RC1 支持边界以 [DEPLOYMENT.md](DEPLOYMENT.md#支持矩阵与-rc1-验收边界) 为准
> **关联**：[`production-hardening.md`](production-hardening.md)（生产加固细节） · [`README.md`](../../README.md)（项目根） · [`../../README.md`](../../README.md)（开发指南）

本指南覆盖从 0 到 production-ready 的完整 self-host 路径。先看 §0 一键启动，30 秒跑起来；再按需深入 §1-§10。

> **首次部署先读**：[部署方式选择与平台步骤](DEPLOYMENT.md)。RC1 仅支持 Linux 源码部署与 GitHub Release 部署；本文中的 Docker、GHCR、Compose/Postgres 和多平台内容均为搁置的历史参考，不作为验收或发布承诺。

---

## §0 Quick start（30 秒）

### 0.1 本机轻量启动（推荐，无 Docker / Postgres）

源码运行需要 Node.js 22.x 和 pnpm 9.15；Release tarball 不需要 pnpm：

```bash
pnpm install
cp .env.example .env
# 至少填一个模型 key，例如 DEEPSEEK_API_KEY
pnpm start
curl http://127.0.0.1:3000/health   # 期望 {"status":"ok"}
```

默认使用 PGlite，数据保存在 `~/.butler/v5-data`，不需要 Docker，也不需要单独启动数据库。
PGlite 是文件持久化的 Postgres WASM，重启不丢数据；适合个人单 owner、单进程运行。

> PGlite 模式限制：只运行一个实例；不要多个 API/CLI 同时写同一个数据目录；
> 备份方式是在停服务后复制 `~/.butler/v5-data`。

零真实 LLM 试玩（无需 API key / Docker / Postgres）：

```bash
pnpm chat
```

### 0.2 Docker（可选，默认仍是 PGlite）

```bash
cp .env.example .env
# 填模型 key
docker compose up -d butler
curl http://127.0.0.1:3000/health
```

数据（PGlite 与本地记忆）保存在 `butler-data` 卷的 `/app/data`，不需要 Postgres 容器。

从源码构建镜像：

```bash
docker build -t wfxm:local .
docker run -d --name butler \
  -p 127.0.0.1:3000:3000 \
  --env-file .env \
  -v butler-data:/app/data \
  wfxm:local
```

### 0.3 Postgres（可选，多实例 / 大历史）

在 `.env` 中设置：

```bash
BUTLER_V5_DB=postgres
DATABASE_URL=postgres://butler:<密码>@postgres:5432/butler_v5
POSTGRES_PASSWORD=<密码>
```

然后启动：

```bash
docker compose --profile postgres up -d
```

只有需要多副本、大历史或独立数据库运维时，才需要这一层。

---

## §1 Prerequisites

| 项 | 最低 | 推荐 | 备注 |
|----|------|------|------|
| Node.js | 22.x | 22 LTS | RC1 的构建、CI 与原生验收基线；其他大版本暂不承诺 |
| pnpm | 9.15 | 9.15 | 与 `packageManager` 一致 |
| Docker | 24.0+ | 26.0+ | 可选，仅容器部署需要 |
| Docker Compose | v2.24+ | v2.27+ | 可选；`env_file.required:false` 需要 v2.24+ |
| CPU | 1 核 | 2 核 | PGlite 模式；Postgres 另计 |
| 磁盘 | 2 GB | 10 GB | PGlite 数据 + 日志；Postgres 另计 |
| 内存 | 512 MB | 1 GB | PGlite 模式；Postgres 另计 |
| 端口 | 3000 | — | 5432 仅在启用 Postgres 时需要 |
| LLM API key | 任一支持的模型 | — | 例如 `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY` |

**架构前提**：butler-v5 是 self-hosted 单 owner 设计，不支持多用户 / 多租户（D-series §6 维度 4 候选）。

---

## §2 Install

### 2.1 获取代码

```bash
git clone https://github.com/xiazihundun/wfxm.git
cd wfxm
git checkout main   # 或具体 tag 如 v0.1.0-rc.1
```

### 2.2 准备 secrets

```bash
cp .env.example .env
chmod 600 .env
# 编辑 .env：
#   至少填一个模型 key，例如 DEEPSEEK_API_KEY=...
#   仅在启用 Postgres profile 时才需要 POSTGRES_PASSWORD 和 DATABASE_URL
```

### 2.3 拉取镜像

```bash
docker compose pull butler
# 默认 PGlite 模式不需要拉取 postgres 镜像
```

### 2.4 启动

```bash
docker compose up -d butler
# 查看启动日志：
docker compose logs -f butler
```

可选 Postgres：

```bash
docker compose --profile postgres up -d
```

### 2.5 验证

```bash
# 1. 容器状态
docker compose ps
# 默认期望：butler (healthy)；启用 Postgres 后额外有 postgres (healthy)

# 2. /health endpoint
curl -fsS http://127.0.0.1:3000/health
# 期望：{"status":"ok",...}；liveness 可用 /health/live

# 3. 数据库连通性（仅 Postgres profile）
docker compose exec postgres pg_isready -U butler -d butler_v5
```

如果 §2.5 全部 ✅，self-host 启动成功。继续 §3 配置参数。

---

## §3 Configuration

`.env` 文件是配置的唯一真值源（compose.yml 不内嵌 secrets）。下表是所有可调 env vars：

| Env var | 必填 | 默认 | 用途 |
|---------|------|------|------|
| `POSTGRES_PASSWORD` | 仅 Postgres | `butler_dev` | Postgres 用户密码（生产请改强密码） |
| `POSTGRES_USER` | — | `butler` | Postgres 用户名 |
| `BUTLER_V5_DB` | — | `pglite` | 数据库类型：`pglite` / `sqlite` / `postgres` |
| `DATABASE_URL` | 仅 Postgres | — | `postgres://butler:<密码>@postgres:5432/butler_v5` |
| 模型 API key（如 `DEEPSEEK_API_KEY`） | ✅ | — | LLM 调用 |
| `LOG_LEVEL` | — | `info` | `debug` / `info` / `warn` / `error` |
| `PORT` | — | `3000` | butler HTTP 监听端口 |
| `TAG` | — | `latest` | butler 镜像 tag；生产建议固定版本 |
| `BUTLER_VERSION` | — | 镜像构建版本 | `/health` 返回的版本号 |
| `BUTLER_ENV_FILE` | — | `.env`，回退 `~/.config/butler-v5/env` | CLI 读取的 env 文件 |
| `BUTLER_V5_MEMORY_PATH` | — | `~/.butler/memory/memory.json`；容器内 `/app/data/memory/memory.json` | 本地记忆文件 |
| `BUTLER_V5_ATTACHMENTS_DIR` | — | `./.butler/attachments`；容器内 `/app/data/attachments` | 附件目录 |

完整变量以 [`../ENV.md`](../ENV.md) 和 [`.env.example`](../../.env.example) 为准。

**多 key 轮换**：暂不支持。改 key 后需重启 butler 容器：

```bash
docker compose restart butler
```

**数据库连接**：默认 PGlite 无需数据库连接配置；启用 Postgres 时在 `.env` 设置
`BUTLER_V5_DB=postgres` 与 `DATABASE_URL`。

**PGlite → SQLite（Phase S，可选）**：personal 嵌入式终局为单文件 SQLite。停服后：
`wfxm migrate-pglite-to-sqlite --dry-run`，确认后 `wfxm migrate-pglite-to-sqlite --write-config`。
发布包已内嵌 `better-sqlite3` 原生模块；请使用 Node 22 最新 LTS（实测 22.23.x 正常，22.13 下原生模块会崩溃）。
变量与路径见 [`../ENV.md`](../ENV.md)；`wfxm init` 完成后也会打印相同提示。

---

## §4 Deploy

### 4.1 单机（默认）

`docker compose up -d butler` 即单实例部署，默认 PGlite，不需要 Postgres。
适合个人 / 小团队（< 100 次对话/天）。需要 Postgres 时再加 `--profile postgres`。

### 4.2 反向代理（公网访问）

在 butler 前加 Nginx / Caddy 终止 TLS：

```nginx
# /etc/nginx/sites-available/butler.conf
server {
  listen 443 ssl http2;
  server_name butler.example.com;

  ssl_certificate /etc/letsencrypt/live/butler.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/butler.example.com/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

**注意**：reverse proxy 必须设置 `X-Forwarded-For`（用于 audit / rate-limit）。但ler 不解析 trust-strip header（避免 SSRF）；具体详见 [`production-hardening.md`](production-hardening.md) §4。

### 4.3 数据卷挂载

compose.yml 默认创建 `butler-data` 卷（PGlite 数据）；启用 Postgres profile 时额外创建 `pgdata` 卷。备份见 §6。

### 4.4 资源限制

compose.yml 已设置但ler 容器：
- CPU limit 2 核 / reserve 0.5 核
- Memory limit 2 GB / reserve 512 MB

postgres 容器未限制（建议手动加）。

详细加固（容器 hardening / 镜像签名 / SBOM）见 [`production-hardening.md`](production-hardening.md)。

---

## §5 Monitor

### 5.1 /health endpoint

```bash
curl http://127.0.0.1:3000/health
# {"status":"ok","version":"5.0.1","uptime_seconds":1234,"checks":{"db":{"status":"up",...}}}
curl http://127.0.0.1:3000/health/live
# {"status":"ok","timestamp":"..."}  # 不检查依赖，供 liveness 使用
```

`/health` 是 readiness：包含数据库检查，数据库不可用时返回 503。
`/health/live` 是 liveness：不检查依赖，适合 K8s / 负载均衡。

### 5.2 日志

```bash
# 实时日志
docker compose logs -f butler

# 最近 1000 行 + grep error
docker compose logs --tail=1000 butler | grep -i error
```

日志格式 JSON（`LOG_LEVEL=info` 时 INFO/WARN/ERROR）。`LOG_LEVEL=debug` 输出 LLM request/response（**含 prompt**，小心敏感信息）。

### 5.3 Postgres 监控（仅 Postgres 模式）

```bash
docker compose exec postgres psql -U butler -d butler_v5 -c "
  SELECT pid, state, query_start, LEFT(query, 80)
  FROM pg_stat_activity
  WHERE state != 'idle';
"
```

### 5.4 推荐 alerts

| 指标 | 阈值 | 触发 |
|------|------|------|
| `/health` 5xx | 3 次/5 分钟 | butler 容器崩了 |
| postgres 连接数 > 80 | 持续 10 分钟 | 连接泄漏 |
| 磁盘使用 > 80% | 持续 30 分钟 | 数据卷满 |
| CPU 持续 > 90% | 持续 15 分钟 | 资源不足 |

推荐 Prometheus + Grafana 自托管（详见 [prometheus.io/docs](https://prometheus.io/docs/)）。但ler 内置 `/metrics` endpoint（Prometheus 格式）可用。

---

## §6 Backup & restore

### 6.1 推荐：butler backup / restore

原生安装或源码运行时，先停止服务，再执行：

```bash
butler backup --output ./backups/manual-$(date +%Y%m%d-%H%M%S)
butler restore ./backups/<目录名>
```

备份包含数据库、本地 memory 与 attachments；恢复前现有数据会改名为 `*.pre-restore-<时间戳>`。
Postgres 模式需要 `pg_dump` / `pg_restore`，且不支持直接恢复到 PGlite。

容器部署也可以在停止 butler 后，用一次性容器执行下面的卷备份。

### 6.2 PGlite 卷备份（Docker）

**PGlite（默认）**：停服务后复制数据目录，再启动：

```bash
docker compose stop butler
docker run --rm -v butler-data:/from -v "$(pwd)":/to alpine \
  tar czf /to/butler-pglite-$(date +%Y%m%d).tar.gz -C /from .
docker compose start butler
```

本机非容器启动时，直接复制 `~/.butler/v5-data`。

**Postgres（可选）**：每日 1 次 pg_dump + 保留 7 天：

```bash
# /opt/butler-backup.sh
#!/bin/bash
set -euo pipefail
BACKUP_DIR="/var/backups/butler"
mkdir -p "$BACKUP_DIR"
docker compose exec -T postgres pg_dump -U butler butler_v5 \
  | gzip > "$BACKUP_DIR/butler_$(date +%Y%m%d_%H%M%S).sql.gz"
find "$BACKUP_DIR" -name "butler_*.sql.gz" -mtime +7 -delete
```

加 cron：

```cron
# 每日 03:00 备份（避开 [00:00] / [00:30] 高峰）
3 3 * * * /opt/butler-backup.sh >> /var/log/butler-backup.log 2>&1
```

### 6.3 恢复 Postgres 逻辑备份

```bash
# 1. 停 butler（避免连接）
docker compose stop butler

# 2. 恢复数据
gunzip -c /var/backups/butler/butler_20260922_030000.sql.gz \
  | docker compose exec -T postgres psql -U butler -d butler_v5

# 3. 重启但ler
docker compose start butler

# 4. 验证
curl http://127.0.0.1:3000/health
```

### 6.4 Postgres 数据卷物理备份

pg_dump 是逻辑备份（推荐）。如需物理备份：

```bash
docker compose stop postgres
docker run --rm -v pgdata:/from -v $(pwd):/to alpine \
  tar czf /to/pgdata_$(date +%Y%m%d).tar.gz -C /from .
docker compose start postgres
```

---

### 6.5 SQLite 切换后生产检查清单（Phase S）

适用：`config.yaml` 中 `server.database: sqlite`、单文件 `data/v5.sqlite`。

**运行中检查**

- 健康与版本：`curl -fsS http://127.0.0.1:3010/health` 返回 `status: ok`、`checks.db.status: up`，版本为当前线上版本。
- 进程与端口：`bin/butler status` 正常；`readlink /proc/<pid>/exe` 使用 Node 22.23.x（better-sqlite3 在 22.13 下会崩溃）。
- 自检：`bin/butler doctor --no-api --config <安装根>/config.yaml` 无 FAIL/WARN；`data/butler.log` 无 `unrecognized token` / `no such function` 等 SQL 报错，`observability-heartbeat` 为 healthy。
- 数据文件：`data/v5.sqlite` 存在且权限合理；观察 WAL 文件 `v5.sqlite-wal` 无持续异常增长。
- 配置：`config.yaml` 为 `database: sqlite` 且 `sqlitePath` 指向数据文件；`runtime.env` 保留 `BUTLER_V5_BUTLER_SESSION_STORE=drizzle`。

**备份与恢复（先停服）**

```bash
bin/butler stop
bin/butler backup --output backups/manual-$(date +%Y%m%d-%H%M%S)
# 检查 manifest.json: kind=sqlite，且包含 v5.sqlite / memory.json / attachments/ / ilink/ilink-sync.json
bin/butler restore backups/<目录名>
bin/butler start --daemon
```

- 运行中备份会被 `ensureStopped` 拒绝（不建议 `--force`，避免 SQLite 文件与 WAL 不一致）。
- 恢复前现有数据会改名为 `*.pre-restore-<时间戳>`；恢复后校验 `PRAGMA integrity_check` 与核心表行数再启动。
- 观察期内保留切换前 PGlite 备份与旧版本目录；确认真实微信消息、任务、提醒、记忆录入稳定后再清理旧 PGlite 数据。
- 旧 `memory.json` 迁入 SQLite：先停服并备份，执行 `bin/butler memory-import-legacy <memory.json> --config <安装根>/config.yaml --env <安装根>/env --project wechat --dry-run`，确认后去掉 `--dry-run`；旧记录的 `owner` 会自动映射到配置的 owner subject（`BUTLER_V5_OWNER_ID` > `wechat.ownerId` > `owner`），`--project` 让旧候选在微信 `/记忆候选` 与 `/记忆` 的项目作用域内可见。
- 生产记忆 v1 开关（`runtime.env`）：`BUTLER_V5_DURABLE_MEMORY=1`、`BUTLER_V5_MEMORY_LLM_INTAKE=1`、`BUTLER_V5_BUTLER_SESSION_STORE=drizzle`。

---

## §7 Upgrade

```bash
# 1. 拉取新版本（commit by SHA 或 main）
git pull
git log --oneline -5   # 看 changelog

# 2. 拉新镜像
TAG=v5.0.2 docker compose pull

# 3. 重启容器（默认 PGlite；启用 Postgres 时加 --profile postgres）
docker compose up -d butler

# 4. 自动跑 db migrations（但ler 启动时执行）
docker compose logs -f butler | grep migration

# 5. 验证
curl http://127.0.0.1:3000/health
```

**回滚**：默认 PGlite 模式保留 `butler-data` 卷；Postgres 模式保留 `pgdata` 卷。
升级前先备份（PGlite 停服务后复制数据目录；Postgres 用 `pg_dump`）。

---

## §8 Troubleshoot

### 8.1 端口占用（"bind: address already in use"）

```bash
sudo lsof -i :3000   # 查占用进程
sudo lsof -i :5432
# 解决：杀掉进程 / 改 compose ports 映射 / 加 reverse proxy
```

### 8.2 Postgres 连不上（"ECONNREFUSED 127.0.0.1:5432"）

```bash
docker compose ps                 # 期望 postgres (healthy)
docker compose logs postgres      # 看是否有 migration 失败
docker compose exec postgres pg_isready -U butler
```

### 8.3 ANTHROPIC_API_KEY 无效（"401 invalid api key"）

```bash
# 验证 key 格式：sk-ant-api03-...
grep ANTHROPIC_API_KEY .env
# 解决：从 console.anthropic.com 重新生成，编辑 .env，docker compose restart butler
```

### 8.4 wechat-mock 未起（仅 dev profile）

```bash
# wechat-mock 在 compose profiles=["dev","test"]，默认 prod 不起
docker compose --profile dev up -d wechat-mock
```

### 8.5 OOM（butler 容器 killed）

```bash
docker compose logs butler | grep -i "killed\|oom"
dmesg | grep -i "oom\|killed process"   # 看内核 OOM killer
# 解决：增加 memory limit（compose.yml `deploy.resources.limits.memory`）
```

### 8.6 渠道连不上（微信 / Slack / Telegram）

每个 channel 有独立 secret（`BUTLER_V5_WECHAT_*` / `SLACK_*` / `TELEGRAM_*`）。检查：

```bash
docker compose logs butler | grep -i "channel\|secret\|auth"
```

详见 [`production-hardening.md`](production-hardening.md) §4。

### 8.7 approval 卡死（"waiting_approval 超时"）

```bash
docker compose exec postgres psql -U butler -d butler_v5 -c "
  SELECT id, status, created_at FROM approvals WHERE status = 'waiting';
"
```

### 8.8 db migration 失败（容器起不来）

```bash
docker compose logs butler | grep -i migration
# 看具体失败的 migration 文件 → 手动跑或回滚（详 production-hardening §0）
```

---

## §9 FAQ

**Q: 数据存在哪？**
A: 默认 PGlite，数据在 `butler-data` 卷的 `/app/data/pglite`（本机启动时是 `~/.butler/v5-data`）；
本地 memory 与 attachments 也在同一数据卷 `/app/data` 下。启用 Postgres profile 后数据库在 `pgdata` 卷。

**Q: 怎么改端口？**
A: 编辑 `compose.yml` `services.butler.ports`（启用 Postgres 时再加 `services.postgres.ports`），然后 `up -d`。

**Q: 能跑多 owner 吗？**
A: 不能。当前是单 owner 设计（v5 范围）；多 owner 是 D-series §6 维度 4 长期候选。

**Q: 怎么回滚 / 备份 / 监控 / 贡献 / 报漏洞？**
A: 回滚 `git checkout <old-sha>` + `TAG=<old-tag> docker compose up -d`（migration 可能单向，详 §7）；备份见 §6；监控见 §5；贡献见 [`../../CONTRIBUTING.md`](../../CONTRIBUTING.md)；漏洞见 [`../../SECURITY.md`](../../SECURITY.md)（均 D76 闭环）。

---

## §10 指针

| 需求 | 读这里 |
|------|--------|
| 30 秒跑起来 / 真实启动 / 配置 | → §0 / §2 / §3 |
| 公网部署 + TLS | → §4.2 |
| 加固细节 | → [`production-hardening.md`](production-hardening.md) |
| 监控 / 备份 / 升级 / 报错 | → §5 / §6 / §7 / §8 |
| 容器架构 / Dockerfile | → [`../../docker-compose.yml`](../../docker-compose.yml) / [`../../Dockerfile`](../../Dockerfile) |
| v5 架构 + 调用链 | → [`../../docs/architecture/v5-production-architecture-2026-08.md`](../../docs/architecture/v5-production-architecture-2026-08.md) |
| D-series 累计 + 维度 | → [`../ROADMAP.md`](../ROADMAP.md) §3 |
| demo / 本地无 LLM 试玩 | → [`../../README.md`](../../README.md) `pnpm demo` |

---

**End of SELF-HOSTING** | D79 T3 · 2026-09-22 · 维度 2 demo-batch 之一