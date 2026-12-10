# Butler v5 部署路线图

> **状态（2026-12-09）**：部署范围已收敛为 **Linux 源码部署 + GitHub Release 部署**。Docker/GHCR 镜像、多平台、Postgres/多副本和 NAS/K8s 计划全部搁置，相关 CI 与发布资产要求已移除；本文其余内容是历史实施记录，不代表当前 roadmap。当前支持矩阵以 [DEPLOYMENT.md](DEPLOYMENT.md#支持矩阵与-rc1-验收边界) 为准。
>
> **2026-12-10 更新**：发布流水线与安装引导已按 [设计稿](RELEASE-PIPELINE-AND-ONBOARDING-DESIGN.md) 完成阶段 1-3，验收记录见 [RELEASE-VERIFICATION.md](RELEASE-VERIFICATION.md)。
> **范围**：对外开源自托管部署方式、可用性修复与分发渠道
> **关联**：[SELF-HOSTING.md](SELF-HOSTING.md) · [production-hardening.md](production-hardening.md) · [Dockerfile](../../Dockerfile) · [docker-compose.yml](../../docker-compose.yml) · [release.yml](../../.github/workflows/release.yml)

---

## 1. 目标与原则

Butler v5 是单 Owner、单信任域、本机自托管的个人 AI 管家。部署侧的目标不是覆盖所有平台，而是让外部用户能**选一条明确的路，按文档装起来，并知道怎么升级和回滚**。

原则：

1. **轻依赖默认**：默认 PGlite，不强制 Docker、Postgres。
2. **Supported 的含义**：有 CI 验证、有文档、有升级/回滚路径；否则只能算「社区/自行探索」。
3. **RC1 以 Linux 原生为首要路径**：Linux x86_64 + Node 22 + systemd user + PGlite 优先；Docker 仅保留次要冒烟，源码面向开发者和二次开发。
4. **不追求多租户与集群化**：单实例是产品边界，多副本只在 Postgres 模式下讨论。

---

## 2. 当前状态

> 下表是 2026-12-08 的现状；RC1 的“完整支持”仍以候选版本的真机、恢复、模型和微信验收为准。

| 方式 | 当前状态 | 已有证据 | RC1 主要缺口 |
|---|---|---|---|
| Linux 原生 + systemd | 安装器和通用模板已具备 | `scripts/install.sh`、`deploy/systemd/butler.service.in`、模板渲染测试 | 自定义隔离服务名、免 pnpm tarball 安装、真实重启/强杀恢复 |
| 源码 + pnpm | 可用 | Node 22、pnpm 9.15；CI 类型检查、测试、构建和 PGlite 冒烟 | 干净机器与固定 tag 的安装证据 |
| GitHub Release tarball | 本地构建/安装链路已验证，尚未正式发布 | 自包含 `wfxm-<version>.tgz`、`wfxm`/`butler` bin、临时目录安装启动测试 | RC 实物下载、SHA256、原生服务安装和版本一致性 |
| Docker 单容器 | 可构建并启动 | 多阶段构建、非 root、`/health` 与重启冒烟、CI `docker-image-smoke` | 仅次要回归，不扩展平台承诺 |
| Docker Compose（PGlite） | 配置可用 | 默认 PGlite，Postgres 在独立 profile | 不纳入 RC1 主要验收 |
| Docker Compose（Postgres） | 可选保留 | `--profile postgres` 配置 | 无完整真实数据库备份恢复 E2E，不纳入 RC1 阻断项 |
| 镜像发布 | workflow 已配置，尚未正式发版 | 多架构、SBOM、cosign、发布前构建冒烟与 dry-run | 真实 tag、镜像 pull、digest/签名和 prerelease/latest 行为 |
| macOS launchd | 历史模板保留 | 通用 plist 模板和语法冒烟 | **不属于 RC1 支持范围** |
| 公共 npm registry | 不发布 | 仅 GitHub Release tarball | 无 |

补充事实：

- `/health/live` 用于 liveness，`/health` 包含 readiness/数据库检查；不能再使用旧 `/healthz` 作为当前验收端点。
- 构建时注入统一版本；Docker 使用 `BUTLER_VERSION`，但仍需在 RC1 实物验收中核对所有入口。
- 运行时镜像已只复制构建产物和必要配置，不再复制整个 workspace `node_modules`。

---

## 3. RC1 支持矩阵

| 层级 | 方式 | 支持承诺 |
|---|---|---|
| **主要验收** | Linux x86_64 + Node 22 + systemd user + PGlite | 安装、启动、真实对话、重启、强杀恢复、备份恢复、文档和升级回滚 |
| **次要回归** | Docker 单容器（PGlite） | 构建、非 root、`/health`、重启冒烟；不作为首要支持路径 |
| **开发路径** | Linux 源码 + pnpm 9.15 | 类型检查、测试、构建和固定 SHA 可复现 |
| **另行验收** | Docker Compose + Postgres | 保留现有能力，RC1 不承诺完整生产验收 |
| **暂不承诺** | macOS、Windows 原生服务、Linux ARM、NAS/PaaS、Helm/k8s | 历史模板或社区配置不代表官方支持 |
| **明确边界** | 多租户 SaaS、公网直连、多实例 PGlite | 不支持 |

---

## 4. 路线图

> **P0 实施记录（2026-12-07）**
>
> - 生产运行采用 esbuild 单文件打包：`pnpm build` 产出 `cli/dist/index.js`，同时复制 SQL migrations 与 PGlite WASM 资源。
> - Docker 运行时只复制构建产物和 `config/`，不再复制整个 workspace 与 `node_modules`。
> - CI 增加 `docker-image-smoke`：构建镜像、启动容器、检查 `/health`、重启后再次检查。
> - Release 改为单个 job 构建 `linux/amd64,linux/arm64`，并在 tag 发布时生成 `latest`。
> - 发布前增加 `image-build-smoke` job：先构建并启动 amd64 镜像，失败则不 push。
> - `/health` 返回真实版本号（`BUTLER_VERSION`），liveness 使用 `/health/live`。

### P0：让现有部署方式真正可用

#### P0-1 建立真实构建产物

- 用统一的 `build` 脚本打包 `cli` 入口，`@butler/api` 与 workspace 包作为依赖被内联。
- 明确运行入口：`cli/dist/index.js`，Docker CMD 与 systemd 共用同一入口。
- 保留 `tsx` 作为开发运行方式，不作为生产镜像的隐式依赖。
- **验收**：`pnpm build` 产出 `cli/dist`（含 SQL migrations 与 PGlite 资源）；`node cli/dist/index.js start` 能在无 `tsx` 环境启动。

#### P0-2 修复 Dockerfile

- 复制 `pnpm-lock.yaml`，构建阶段使用可复现安装。
- 运行时只保留生产依赖，优先 `pnpm deploy --prod` 或等价裁剪；不要把整个 workspace 的 dev 依赖打进镜像。
- 修正 CMD、注入版本号（构建参数或镜像 label/env）。
- 保留非 root、只读根文件系统、`/app/data` 可写卷。
- **验收**：`docker build` 成功；`docker run` 后 `/health` 返回 200；容器内进程为 UID 1001。

#### P0-3 CI 增加镜像冒烟

- PR/main：`docker build` + 启动容器 + 请求 `/health` + 重启后数据仍在。
- release：镜像冒烟通过后才允许 push 和创建 Release。
- **验收**：CI 中出现独立的 image-smoke job；失败会阻断发布。

#### P0-4 修正发布标签与多架构

- `latest` 要么在 tag 发布时稳定生成，要么从 compose 默认值中移除，避免默认拉不到镜像。
- 多架构改为单个 build job 同时构建 `linux/amd64,linux/arm64`，或分别 push digest 后用 `docker buildx imagetools create` 合并。
- **验收**：`docker pull ghcr.io/xiazihundun/wfxm:latest` 可用；`docker buildx imagetools inspect` 显示两个平台。

#### P0-5 统一健康检查语义

- liveness 使用 `/health/live`，readiness 使用 `/health`。
- 文档统一返回示例与状态码；发布说明中记录版本号来源。
- **验收**：Docker/K8s 探针文档与实现一致；`/health` 能返回真实版本。

> **P1 实施记录（2026-12-07）**
>
> - 新增 `butler init` / `doctor` / `backup` / `restore`，含 env 合并、端口/数据目录/LLM key/API 检查。
> - 新增 `scripts/install.sh` 与 systemd/launchd 通用模板，支持可选安装为用户服务。
> - Release 附加 `docker-compose.yml`、`.env.example`、`install.sh`，无需克隆仓库即可部署。
> - Compose 改为可选 `env_file: .env`，修复模型 key 与大部分 `BUTLER_V5_*` 配置未注入容器的问题。
> - 容器内 memory/attachments 统一写入 `/app/data`，随 `butler-data` 卷持久化。
> - 新增 [DEPLOYMENT.md](DEPLOYMENT.md)：选型矩阵、Linux/macOS/Windows 路径、配置优先级、升级回滚与后端迁移限制。

### P1：降低安装与运维门槛

#### P1-1 一条命令启动

- 提供 `docker run` 一行命令，包含数据卷、端口绑定 `127.0.0.1`、`.env` 挂载。
- 将 `docker-compose.yml`、`.env.example` 作为 Release 资产发布，用户不必克隆仓库。
- **验收**：全新机器按文档执行即可启动；命令可从 Release 页面直接复制。

#### P1-2 环境自检与初始化

- 新增 `butler doctor`：检查 Node 版本、配置项、DB 类型与路径、端口占用、LLM key 可用性。
- 新增 `butler init`：生成 `.env`、数据目录和最小配置。
- 启动失败时输出可操作的错误信息，而不是堆栈。
- **验收**：配置缺失时 `doctor` 能指出具体变量；`init` 后可直接 `start`。

#### P1-3 备份与恢复

- 新增 `butler backup` / `butler restore`。
- PGlite：停服后复制数据目录；Postgres：`pg_dump` / `psql`。
- 文档写清数据位置、权限和升级前备份步骤。
- **验收**：备份后清空数据目录，恢复可再次启动并读到历史。

#### P1-4 通用系统服务模板

- 提供 systemd（Linux）和 launchd（macOS）模板，路径、Node 位置、用户通过变量或安装脚本注入。
- 移除 owner 专属绝对路径和固定的 Postgres 启动命令。
- **验收**：在非项目所有者机器上按文档安装后可 `enable --now` 并自动重启。

#### P1-5 部署文档重构

- 增加「选哪种部署方式」决策表。
- 分平台：Linux、macOS、Windows（Docker/WSL2）。
- 增加升级、回滚、PGlite↔Postgres 迁移章节。
- **验收**：每个文档命令都在 CI 或发布前手动验证过。

### P2：扩大分发面

#### P2-1 npm 安装包 / npx（已实施，GitHub Release 分发）

- [x] 包名 `wfxm`，同时提供 `wfxm` / `butler` bin；`@butler/cli` 保持 private，避免发布 workspace 依赖。
- [x] `pnpm build` 生成独立的 `cli/dist/package.json`，无 `workspace:*` 依赖；包含 migrations 与 PGlite WASM 资源。
- [x] `pnpm pack:npm` 打包；`pnpm smoke:npm-package` 在临时目录干净安装 tarball，验证 `wfxm start`、`/health`、重启持久化和 `npx` 入口。
- [x] **不发布到 npm registry**；Release 上传 `wfxm-<version>.tgz`、固定名 `wfxm.tgz` 与 `SHA256SUMS`，用户从 GitHub 下载后 `npm install -g ./wfxm.tgz` 或 `npx --package ./wfxm.tgz wfxm`。
- [x] 仓库卫生：删除已合入的旧开发分支与 v1 tags；`.butler/`、真实本机 `config/*.json` 停止跟踪，仅保留可移植 `*.example.json`；不重写历史。
- **验收**：干净 Node 环境从 Release 下载并安装 tarball 后可启动；CI 已完成本地 tarball 等价验证，首个 v5 Release 发布后复核下载与校验命令。

#### P2-2 Helm / k8s

- 仅支持 Postgres profile；明确单实例、`Recreate` 策略、PVC 与探针。
- **验收**：kind/minikube 上可安装并通过 readiness。

#### P2-3 PaaS / NAS 模板

- Fly.io、Railway、Synology/Unraid 等模板以社区形式提供，文档标注非官方支持。
- **验收**：模板有维护者和已知限制说明。

---

## 5. 全局验收标准

- Linux x86_64 隔离环境按主要支持文档完成安装并访问 `/health`；若宣称“全新机器”，还必须有可丢弃 VM/干净用户证据。
- 容器重启后 PGlite 数据不丢失（次要 Docker 回归）。
- 升级到下一版本后历史数据仍可读。
- 镜像默认非 root、仅绑定 loopback、无 secret 写入镜像。
- CI 覆盖：类型检查、单测、PGlite 启动冒烟、镜像启动冒烟。
- 文档中的每条命令都有对应的验证记录。

---

## 6. 待决策项

1. 生产运行采用「打包 JS」还是「运行时 `tsx`」；**已选择 esbuild 单文件打包**（P0 实施）。
2. ~~npm 包名与 scope~~ **已决定：包内名为 `wfxm`，保留 `butler` 作为第二 bin 名；不发布 npm registry，仅通过 GitHub Release 分发 tarball。**
3. `latest` 是否继续作为默认标签，还是只使用 semver + digest。
4. ~~官方支持平台清单~~ **RC1 已决定：主要支持 Linux x86_64 + Node 22 + systemd user + PGlite；Docker 仅次要冒烟，macOS/ARM/Windows 等暂不承诺。**
5. 非 loopback 部署是否提供内置鉴权，还是只依赖反向代理/VPN。

---

## 7. 明确不做

- 不把 Kubernetes 作为默认部署方式。
- 不为多租户、多 Owner 做部署适配。
- 不提供公网直连的默认配置。
- 不维护 Windows 原生服务；Windows 用户走 Docker 或 WSL2。
