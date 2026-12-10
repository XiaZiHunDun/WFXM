# WFXM 单仓库发布流水线与安装引导设计

> 状态：设计稿，关键决策已确认（2026-12-10），待评审后进入实施
> 范围：本仓库（WFXM / butler-v5）单仓库发布；只覆盖 **源码** 与 **GitHub Release** 两条渠道
> 非目标：Docker/GHCR、公共 npm registry、macOS/Windows 原生服务、Postgres/多副本验收、agent-rag/agent-eval 作为发布门禁

---

## 1. 结论先行

1. **只保留两条发布渠道**：源码（开发者）和 GitHub Release（用户）。Docker、GHCR、公共 npm registry、launchd 从"支持范围"和发布资产中移除。
2. **Release 只产出一个可安装包**：`wfxm-<version>.tgz`。所有使用方式（`install.sh`、`npm install -g`、`npx`）都安装同一份字节，并用 `SHA256SUMS` 校验。
3. **`install.sh` 只服务 Release 渠道**：默认下载并校验当前 Release 的 tarball，不再默认拉取 `main` 源码；源码安装作为独立的 `--from-source` 路径或直接走 git clone。
4. **发布流水线不再依赖外接仓库**：agent-eval 从发布阻断门禁中移除，改为独立的、非阻断的评测工作流；本仓库发版只依赖本仓库的验证。
5. **建立单一发布门禁命令**：`pnpm verify:release` 覆盖静态检查、测试、构建、打包、干净安装启动、服务模板和 Release 资产校验；CI 与 Release 复用同一组脚本。
6. **配置引导以能力分组**：`wfxm init` 生成按"运行 / 模型 / 图片能力 / 微信 / 安全 / 路径"分组的模板；`wfxm doctor` 按同一份配置注册表校验，不再只查 5 项。
7. **版本只有一个来源**：根 `package.json` → 构建注入 → CLI `--version` → Release tag → 安装包 `package.json`，五处必须一致，并由脚本和 Release 后验证共同保证。

---

## 2. 现状盘点

### 2.1 发布

| 项 | 现状 | 证据 |
|---|---|---|
| 触发 | `v*` tag 或手动 dispatch | [release.yml](../../.github/workflows/release.yml) |
| 版本校验 | tag 必须 semver、checkout tag SHA、tag 与 workspace 版本一致 | [release.yml](../../.github/workflows/release.yml)、[version.mjs](../../scripts/version.mjs) |
| 发布门禁 | 强制 checkout 外接 `XiaZiHunDun/agent-eval` 固定 SHA 并跑评测 | [release.yml](../../.github/workflows/release.yml) |
| 产物 | 版本化 tarball、`wfxm.tgz`、`SHA256SUMS`、SBOM、`.env.example`、`scripts/install.sh` | [release.yml](../../.github/workflows/release.yml) |
| 打包验证 | `pnpm smoke:npm-package`（干净安装 + 启动 + 重启 + `/health`） | [smoke-npm-package.sh](../../scripts/cutover/smoke-npm-package.sh) |
| 发布后验证 | 无。资产只在构建机内验证，没有"从 Release 下载再验一遍"的步骤 | — |

问题：

- **渠道实际有三条**：源码、Release tarball，以及 `install.sh` 默认下载的 `main` 源码包。最后一条不受 tag 控制，Release 资产与用户实际安装内容不一致。
- **Release 被外接仓库卡住**：单仓库无法独立发版，与"先保证本仓库发布可用"的目标冲突。
- **发布逻辑分散**：打包、别名、校验和生成写在 workflow 内联 shell；本地无法一键复现。
- **Docker 残留**：`Dockerfile`、`docker-compose.yml`、CI 中的镜像冒烟仍存在，但支持矩阵已声明搁置，文档与资产不一致。

### 2.2 安装

| 项 | 现状 | 证据 |
|---|---|---|
| 入口 | `scripts/install.sh`，支持远程源码、源码目录、`--tarball` | [install.sh](../../scripts/install.sh) |
| 默认版本 | `VERSION="main"` | [install.sh](../../scripts/install.sh#L13) |
| tarball 校验 | 不校验 `SHA256SUMS` | [install.sh](../../scripts/install.sh) |
| 服务 | Linux systemd user + macOS launchd 都保留 | [install.sh](../../scripts/install.sh)、[butler.service.in](../../deploy/systemd/butler.service.in) |
| 配置 | env 不存在时调用 `butler init --env`，然后提示填 key | [install.sh](../../scripts/install.sh) |
| 升级/回滚 | 文档给出备份 + 重装，无安装器级回滚 | [DEPLOYMENT.md](./DEPLOYMENT.md) |

问题：

- `install.sh` 同时承担"下载源码、装依赖、构建、安装服务、初始化配置"，任一环节失败都难以定位。
- Release 资产里的 `install.sh` 默认安装 `main`，用户按 Release 文档操作却得到非该 Release 的代码。
- launchd 与支持矩阵矛盾：文档说 macOS 不支持，安装器仍会安装 launchd。
- 下载的 tarball 没有强制校验和，供应链校验只在文档里提示。
- 安装目录是单份覆盖，升级失败后没有"上一版本可回退"的本地结构。

### 2.3 配置与安装引导

| 项 | 现状 | 证据 |
|---|---|---|
| 配置面 | ENV.md 声称 132 个 `BUTLER_V5_*`，另有大量非前缀变量 | [ENV.md](../ENV.md) |
| `wfxm init` | 只生成 10 行最小配置 | [deploy-ops.ts](../../cli/src/deploy-ops.ts) |
| `wfxm doctor` | 只检查 Node、env 文件、数据库、LLM key 是否存在、端口 | [deploy-ops.ts](../../cli/src/deploy-ops.ts) |
| 图片能力 | 代码已实现视觉理解与图片生成，但配置变量没有进入 `.env.example`、ENV.md、init、doctor | [minimax-media.ts](../../packages/adapters/src/media/minimax-media.ts)、[phase16 spec](../plans/active/phase16-media-understanding-generation-2026-12-03/spec.md) |
| 微信配置 | `wechat-login` 可写入 token 和 owner，但 doctor 不校验微信配置是否自洽 | [wechat-login.ts](../../cli/src/wechat-login.ts) |
| 不安全默认 | `.env.example` 中 `WECHAT_TOKEN=butler-dev-token`；入站 secret 有 demo 默认值 | [.env.example](../../.env.example)、[ENV.md](../ENV.md) |

问题：

- **配置项与真实能力脱节**：用户提到的"管家层模型、任务层模型、图片能力模型"中，前两者只有注释级说明，图片能力模型完全没有进入引导。
- **doctor 不够作为安装验收**：它不校验模型名与 key 的匹配、不校验微信启用后的必填项、不校验媒体配置、不校验 env 文件权限、不报告版本/安装方式。
- **模板不安全**：复制 `.env.example` 会把开发 token 带进生产。
- **文档漂移**：ENV.md 未收录媒体变量，`.env.example` 与 DEPLOYMENT.md 的说明也不完整。

### 2.4 CI 与本地验证

- CI 是"一个大 job 跑全量测试 + 多个冒烟"，与 Release 各自维护一份验证顺序。
- `verify:release` 目前只有 `typecheck + lint + test`，不包含构建、打包、安装、服务模板和资产校验。
- 结果：本地说"通过"、CI 说"通过"、Release 说"通过"，三者验证集合不同，无法互相替代。

---

## 3. 参考项目对照

| 项目 | 发布渠道 | 安装/升级 | 配置引导 | 可借鉴点 |
|---|---|---|---|---|
| pi | npm、安装脚本、GitHub Release 源码包、Nix | 安装脚本 / npm；Release 附 `SHA256SUMS`；`release.mjs` 本地编排版本、构建、CHANGELOG、tag、CI 发布 | 首次启动 `/login` 交互式配置模型 | 单一发布脚本；Release 资产带校验和；发布前检查包安装 |
| opencode | 安装脚本、npm/bun、Homebrew、AUR、Nix；Release 产物 | `install` 脚本支持 `--version`/`--binary`/`--no-modify-path`；发布脚本按 channel 计算版本并拒绝重复发布 | CLI/TUI 引导 | 安装器参数化；发布脚本校验目标版本未发布；发布 commit 只改版本和 changelog |
| deepseek-harness | npx、源码 checkout、桌面安装包 | 源码需先 build；`verify-packed-install` 验证打包产物；安装隔离测试 | CLI 首次使用自动从模板初始化 profile；支持 `--dump-config`/`--dump-config-schema` | 配置模板自动初始化；配置 schema 可导出；打包安装单独验证 |
| hermes-agent | 安装脚本（`--channel stable/main`）、桌面安装器 | `hermes update` 按 channel 检查 release；安装状态与修复命令 | `config.yaml` 带 `_config_version`，按版本迁移 | channel 概念；配置版本戳与迁移；更新检查独立命令 |

对本项目的直接启发：

1. **一个安装入口 + 明确的 channel/tag**，不要同时维护三条下载路径。
2. **发布产物必须被"当作成品"验证**：CI 里安装打包后的 tarball，而不是只验证源码。
3. **配置模板与 schema 同源**，否则文档和引导必然漂移。
4. **升级需要显式命令和版本检查**，不能只靠"重新跑安装脚本"。
5. **发布编排脚本化**，本地和 CI 共用，减少 workflow 内联逻辑。

---

## 4. 目标设计

### 4.1 渠道边界

| 渠道 | 面向 | 入口 | 产物 | 支持承诺 |
|---|---|---|---|---|
| 源码 | 开发者/二次开发 | `git clone` + `pnpm install` + `pnpm build` | 仓库源码 | Linux x86_64 + Node 22 + pnpm 9.15 |
| GitHub Release | 自托管用户 | `install.sh` 或 `npm install -g ./wfxm.tgz` | Release tarball | Linux x86_64 + Node 22；PGlite；可选 systemd user |
| 明确不支持 | — | Docker/GHCR、公共 npm registry、launchd、Windows | — | 不进入发布资产、CI 门禁和文档主路径 |

Docker 与 launchd 文件保留在仓库中作为历史参考，但不再出现在 README、DEPLOYMENT 的推荐路径和 Release 资产中；本轮不删除文件。

### 4.2 Release 产物契约

| 资产 | 必需 | 内容 | 验证方式 |
|---|---|---|---|
| `wfxm-<version>.tgz` | 是 | 单文件 CLI 产物、migrations、PGlite 运行资源、`package.json` | 解包检查入口、版本、Node engines |
| `wfxm.tgz` | 稳定版必需 | 与版本化 tarball 完全相同的字节 | 两文件 SHA256 必须一致 |
| `SHA256SUMS` | 是 | 两个 tarball 的校验和 | 下载后 `sha256sum -c` |
| `install.sh` | 是 | 渲染后的安装器，内嵌默认 Release tag | `bash -n`、`--help`、默认 tag 与 Release 一致 |
| `.env.example` | 是 | 面向新用户的安全模板（不含开发 token） | 与配置注册表比对，必需分组齐全 |
| `sbom-cyclonedx.json` | 是 | CycloneDX SBOM | 版本与 Release 一致 |
| `release-manifest.json` | 建议 | version、commit、node range、assets 哈希 | 发布后校验脚本读取 |
| Release notes | 是 | 变更列表与安装/升级命令 | 发布后人工抽查 |

约定：

- 预发布版本（`-rc.N`）不更新 `wfxm.tgz` 稳定别名，只提供版本化 tarball；稳定版两者都提供。
- 所有资产由同一个打包脚本生成，本地 `pnpm package:release` 与 CI 使用同一代码。
- Release 发布后必须从 GitHub 下载资产再跑一次 `verify-release-assets.mjs`，防止"构建机通过、上传后损坏"。

### 4.3 流水线分层

| 层 | 内容 | 入口命令 | CI job | Release 阶段 |
|---|---|---|---|---|
| L0 静态 | format、lint、typecheck、hooks、版本一致性、测试预算 | `pnpm verify:static` | `static` | `validate` |
| L1 单元/契约 | architecture、contracts、unit | `pnpm verify:unit` | `unit` | `verify` |
| L2 集成/E2E | integration、acceptance、demo E2E | `pnpm verify:integration` | `integration`、`e2e` | `verify` |
| L3 打包/安装 | build、pack、干净安装、启动、重启、服务模板、资产校验 | `pnpm verify:package` | `package` | `package` |
| L4 发布 | 上传资产、发布后下载复验 | `pnpm verify:release` 汇总 L0-L3 + `package:release` | — | `publish`、`post-publish` |

设计要点：

- `pnpm verify:release` = L0 + L1 + L2 + L3，是本地和 Release 的唯一"发版前必须全绿"命令。
- CI 可以按 job 拆分以并行，但每个 job 调用的仍是上述脚本，不另写内联逻辑。
- Release 的 `validate` 仍负责 tag/semver/版本一致；`verify` 复用 CI 脚本；`package` 生成资产；`publish` 只做上传；`post-publish` 做下载复验。
- agent-eval 移到独立工作流（手动或定时），不参与 Release 的 `needs` 链。

### 4.4 版本与验证

单一来源与流向：

```
根 package.json version
  ├─ scripts/version.mjs --check（所有 workspace 包一致）
  ├─ build-cli.mjs 注入 __BUTLER_NPM_VERSION__ / commit
  ├─ CLI --version 输出
  ├─ Release tag（必须等于 v<version>）
  ├─ tarball 内 package.json version
  └─ /health 返回的 BUTLER_VERSION
```

必须补强的验证：

1. `wfxm --version` 增加 `--json`：输出 version、commit、node、安装方式（source / tarball / global）。
2. `doctor` 增加 `version` 检查：CLI 注入版本、env 中 `BUTLER_VERSION` 覆盖值、tarball 版本三者不一致时给出 WARN/FAIL。
3. 安装器在安装后执行 `wfxm --version`，与请求的 tag 比对，不一致直接失败。
4. Release 后验证：下载资产 → 校验和 → 解包检查版本 → 干净安装 → 启动 → `/health` 版本等于 tag。
5. `vitest` 全量之外，保留一个"打包产物启动"冒烟作为发布阻断项。

### 4.5 安装引导

推荐给用户的两条命令：

```bash
# Release 渠道：下载安装器并安装指定版本（默认使用安装器内嵌的 Release tag）
curl -fsSLO https://github.com/XiaZiHunDun/WFXM/releases/download/<tag>/install.sh
bash install.sh --version <tag>

# 或直接使用 Release tarball
npm install -g ./wfxm-<version>.tgz
```

`install.sh` 的职责收敛为：

1. 预检：OS/架构、Node 22（从 `package.json engines` 读取）、`curl`、`tar`；root 不允许安装 user service。
2. 解析版本：`--version` 优先；否则使用脚本内嵌的默认 tag；不再默认 `main`。
3. 下载 `wfxm-<version>.tgz` 与 `SHA256SUMS` 到临时目录，强制校验；校验失败停止。
4. 安装：解压到安装目录，校验 `package/index.js` 与 `package.json`，写入启动器。
5. 配置：env 不存在时调用 `wfxm init --env`；已有 env 永不覆盖。
6. 自检：执行 `wfxm doctor --no-api`，失败时输出明确修复项。
7. 服务：仅 Linux systemd user；其他平台明确提示"不自动安装服务"。
8. 可选启动：`--start` 时重启服务并等待 `/health` 通过。

参数保留并补齐：

| 参数 | 语义 |
|---|---|
| `--version <tag>` | Release tag；默认取脚本内嵌 tag |
| `--tarball <path>` | 离线安装已下载的 tarball，仍要求同目录有 `SHA256SUMS` 或 `--sha256` |
| `--from-source` | 使用当前源码目录构建；不再用于远程安装 |
| `--dir` / `--bin-dir` / `--env-file` / `--data-dir` | 隔离安装 |
| `--service` / `--start` / `--service-name` | systemd user service |
| `--port` / `--ws-port` | 端口 |
| `--dry-run` | 只打印将要执行的动作 |
| `--help` | 用法 |

明确移除：`launchd` 安装分支；远程 `codeload` 源码下载；以 `main` 为默认安装源。

### 4.6 首次配置引导

目标不是把 132 个变量全部问一遍，而是保证"装完能启动、能对话、能按需开启微信和图片能力"，其余高级项保留在完整模板中。

`wfxm init` 生成按能力分组的模板：

```dotenv
# ── 1. 运行（默认即可） ─────────────────────────────
BUTLER_V5_DB=pglite
BUTLER_V5_PGLITE_DATA_DIR=~/.butler/v5-data
PORT=3000
WS_PORT=3001
BUTLER_V5_INBOUND_SHARED_SECRET=<自动生成>

# ── 2. 管家层模型（至少配置一个 provider） ───────────
DEEPSEEK_API_KEY=
BUTLER_V5_MODEL_PLAN=deepseek-flash
BUTLER_V5_MODEL_INTAKE=deepseek-flash

# ── 3. 任务层模型 ───────────────────────────────────
BUTLER_V5_MODEL_EXEC=deepseek-flash

# ── 4. 图片能力（可选） ─────────────────────────────
# MINIMAX_CN_API_KEY=
# MINIMAX_VISION_MODEL=MiniMax-M3.1-Flash
# MINIMAX_IMAGE_MODEL=image-01
# MINIMAX_IMAGE_ENDPOINT=legacy
# BUTLER_V5_VISION_PROVIDER=minimax
# DEEPSEEK_VISION_MODEL=deepseek-flash
# BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760

# ── 5. 微信（可选） ─────────────────────────────────
# BUTLER_V5_ILINK_ENABLED=1
# WECHAT_TOKEN=
# WECHAT_DM_POLICY=allowlist
# BUTLER_OWNER_WECHAT_ID=

# ── 6. 路径（默认派生自数据目录） ───────────────────
# BUTLER_V5_MEMORY_PATH=
# BUTLER_V5_ATTACHMENTS_DIR=
# BUTLER_V5_ILINK_SYNC_BUF_PATH=
```

引导形态：

- 默认非交互，适合脚本和文档复制。
- `wfxm init --interactive`（TTY）只问 4 个问题：模型 provider、API key、是否启用微信、是否启用图片能力；答案写入同一模板。
- `wfxm wechat-login` 保持独立：扫码后写入 `WECHAT_TOKEN`、账号 ID 和 owner，并在结束时提示重启服务。
- `wfxm init` 永不覆盖已有 env；`--force` 必须显式确认。

配置注册表（单一事实来源）：

新增一个小型配置注册表（例如 `cli/src/onboarding/config-groups.ts`），只覆盖"引导相关变量"，不追求描述全部 132 项：

| 组 | 变量 | 默认 | 必填条件 | 校验 |
|---|---|---|---|---|
| 运行 | `BUTLER_V5_DB` | `pglite` | 总是 | 枚举 |
| 运行 | `BUTLER_V5_PGLITE_DATA_DIR` | `~/.butler/v5-data` | 非 postgres | 路径可写 |
| 运行 | `PORT` / `WS_PORT` | 3000 / 3001 | 总是 | 1-65535、互不冲突 |
| 安全 | `BUTLER_V5_INBOUND_SHARED_SECRET` | 自动生成 | 总是 | 非 demo 默认值 |
| 模型 | `DEEPSEEK_API_KEY` / `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` / `ANTHROPIC_API_KEY` / `DASHSCOPE_API_KEY` | 空 | 至少一个 | 至少一个非空 |
| 模型 | `BUTLER_V5_MODEL_PLAN` | `deepseek-flash` | 总是 | 模型名与 key 的 provider 匹配 |
| 模型 | `BUTLER_V5_MODEL_EXEC` | 跟随 plan | 总是 | 同上 |
| 模型 | `BUTLER_V5_MODEL_INTAKE` | 跟随 plan | 总是 | 同上 |
| 图片 | `MINIMAX_VISION_MODEL` | `MiniMax-M3.1-Flash` | 启用视觉理解 | provider 有 key |
| 图片 | `MINIMAX_IMAGE_MODEL` | `image-01` | 启用图片生成 | provider 有 key |
| 图片 | `MINIMAX_IMAGE_ENDPOINT` | `legacy` | 生成启用 | `legacy` / `h3` |
| 图片 | `BUTLER_V5_VISION_PROVIDER` | `minimax` | 理解启用 | `minimax` / `deepseek` |
| 图片 | `DEEPSEEK_VISION_MODEL` | `deepseek-flash` | 视觉走 DeepSeek | DeepSeek key 存在 |
| 图片 | `BUTLER_V5_IMAGE_MAX_INPUT_BYTES` | 10 MiB | 可选 | 正整数 |
| 图片 | `BUTLER_V5_OCR_ENABLED` | 关 | 需要 OCR | 开启时必须能构造 vision port |
| 微信 | `BUTLER_V5_ILINK_ENABLED` | `0` | 可选 | 布尔 |
| 微信 | `WECHAT_TOKEN` | 空 | iLink 启用 | 非空且非开发默认值 |
| 微信 | `WECHAT_DM_POLICY` | `allowlist` | iLink 启用 | `allowlist` / `open` / `disabled` |
| 微信 | `WECHAT_ALLOWED_USERS` / `BUTLER_OWNER_WECHAT_ID` | 空 | allowlist 启用 | 至少一个非空 |
| 路径 | `BUTLER_V5_MEMORY_PATH` / `BUTLER_V5_ATTACHMENTS_DIR` / `BUTLER_V5_ILINK_SYNC_BUF_PATH` | 派生 | 显式数据目录时 | 父目录可写 |

`wfxm doctor` 改为按注册表输出检查项，至少覆盖：

1. Node、安装方式、CLI 版本、commit、与服务端 `/health` 版本一致性。
2. env 文件存在、权限 600（过宽给 WARN）、是否含 demo secret。
3. 数据库类型、数据目录可写、Postgres 时 `DATABASE_URL`。
4. 三个模型角色各自解析出的 provider/model；显式模型名与 key 不匹配时 FAIL。
5. 图片能力：是否启用、使用哪个 provider/model、OCR 开启但无 vision 时 FAIL。
6. 微信：启用后 token/owner/policy 是否自洽；`open` 给安全提示。
7. 三个本地数据路径可写。
8. 端口占用与 `/health`（保留 `--no-api`）。
9. `--json` 输出稳定字段，便于脚本和文档使用。

### 4.7 升级与回滚

- 升级前必须 `wfxm backup --output <dir>`（服务停止状态）。
- 升级命令：`bash install.sh --version <new-tag>`；安装器校验新版本、替换产物、保留旧 env。
- 升级后：`wfxm doctor`；失败则 `wfxm restore <backup-dir>` 并回到旧版本安装包。
- 数据迁移只向前：SQL migrations 在启动时应用；不承诺自动降级。RC2 起在验收矩阵中加入"上一 RC → 当前 RC"的升级与回滚实测。
- 不在本设计范围内实现"多版本并存 + 原子切换"；先保证备份/恢复和可重复安装。

### 4.8 文档收敛

- README 快速开始只保留 Release 渠道三步：下载/校验 → `install.sh` 或 `npm -g` → `init`/`doctor`/`start`。
- DEPLOYMENT.md 作为部署事实来源，删除与 Docker/launchd 推荐路径冲突的段落。
- ENV.md 增加"安装引导相关变量"分组，并补上图片能力变量；长期可由配置注册表导出或校验。
- DEPLOYMENT-ROADMAP.md 保留历史记录并明确标注"非当前 roadmap"。
- 所有文档命令必须能在验收矩阵中原样执行。

---

## 5. 实施顺序

### 阶段 1：配置引导（不影响发布）

- 新增配置注册表与分组模板。
- 改造 `wfxm init`（非交互模板 + 可选交互）。
- 改造 `wfxm doctor`（按注册表检查、`--json`、版本检查）。
- `.env.example` 去掉开发 token，补齐图片能力变量。
- 更新 ENV.md 的引导分组。
- 退出标准：新 env 在无微信、无图片能力时可通过 doctor；启用微信/图片后缺项能给出明确 FAIL。

### 阶段 2：安装器收敛

- `install.sh` 默认使用内嵌 Release tag；删除远程源码下载和 launchd 分支。
- 增加 `SHA256SUMS` 强制校验、`--dry-run`、安装后版本比对。
- 安装完成自动执行 doctor。
- 保留 `--from-source` 作为开发者路径。
- 退出标准：干净临时目录可从本地 tarball 安装、启动、重启；校验和错误时拒绝安装。

### 阶段 3：发布编排与 CI

- 新增 `scripts/package-release.mjs`：生成 tarball、别名、校验和、渲染 install.sh、manifest。
- 新增 `verify:static` / `verify:unit` / `verify:integration` / `verify:package` / `verify:release` 脚本。
- 改造 `ci.yml` 为分层 job，复用上述脚本。
- 改造 `release.yml`：移除 agent-eval 阻断链；增加 package 和 post-publish 下载复验；预发布不更新稳定别名。
- 新增独立的可选评测工作流，不进入 Release `needs`。
- 退出标准：本地一条 `pnpm verify:release` 全绿；Release 后脚本能从下载资产验证版本与安装。

### 阶段 4：文档与验收矩阵

- 按第 6 节执行干净环境验收并记录证据。
- 收敛 README、DEPLOYMENT、ENV、DEPLOYMENT-ROADMAP。
- 退出标准：文档中的每条命令都有对应验收记录。

---

## 6. 验收矩阵

| 场景 | 环境 | 步骤 | 通过标准 |
|---|---|---|---|
| 源码安装 | 干净 Linux + Node 22 + pnpm 9.15 | clone → install → build → `doctor --no-api` → `start` | 健康检查通过，版本等于仓库版本 |
| Release tarball | 干净 Linux + Node 22，无 pnpm | 下载 tarball + SHA256SUMS → 校验 → `npm -g` → `init` → `doctor` → `start` | 校验和通过，版本等于 tag，健康检查通过 |
| install.sh | 干净 Linux + Node 22 | 下载 Release 的 `install.sh` → `--version` 安装 → `doctor` → `--service --start` | 安装版本等于 tag，systemd 服务 active，日志无启动错误 |
| 离线安装 | 无网络目标机 | 预下载 tarball + checksums → `--tarball` | 不访问网络即可安装启动 |
| 错误资产 | 篡改 tarball | 安装 | 校验和失败，拒绝安装，不覆盖现有版本 |
| 配置缺失 | 空 env | `doctor` | 模型 key 缺失给 FAIL/WARN 且提示修复命令 |
| 微信配置 | iLink 启用 | `wechat-login` → `doctor` → 重启 | token/owner/policy 自洽，pollers 启动 |
| 图片能力 | MiniMax key | `doctor` | 报告 vision/image model；缺 key 时明确未启用 |
| 备份恢复 | 运行前停止 | backup → restore | 数据目录与 memory/attachments 一致 |
| 升级 | 上一 RC → 当前 RC（RC2 起） | backup → install 新版本 → doctor | 数据可用，失败可 restore 回滚 |
| 发布后复验 | GitHub Release | 下载全部资产 → `verify-release-assets.mjs` | 全部必需资产存在、校验和与版本一致 |

---

## 7. 风险与约束

- 当前工作树有 19 个未提交的 RC1 修复文件；本设计不触碰、不提交、不丢弃这些改动。
- 安装器永不覆盖已有 env；所有隔离验收使用独立 `--dir`、`--bin-dir`、`--env-file`、`--data-dir`、`--service-name` 和端口，不影响真实 `butler` / `butler-v5-gateway` 服务。
- 所有验证不得打印密钥；doctor 只报告变量名和是否存在。
- 移除 agent-eval 发布阻断后，评测能力不消失，但不再阻止单仓库发版；评测结果作为独立质量信号。
- 预发布版本与稳定版本的别名策略必须在脚本层实现，避免人工操作差异。

---

## 8. 已确认决策

以下决策已于 2026-12-10 确认，作为实施前提：

1. `wfxm init` 默认生成按能力分组的非交互模板；TTY 下提供 `--interactive`，只询问模型 provider/key、是否启用微信、是否启用图片能力。
2. agent-eval 完全移出 Release 的 `needs` 链，改为独立、非阻断的手动或定时评测工作流；评测结果保留为质量信号。
3. Docker 与 launchd 历史文件保留在仓库中，但本轮同时移出 README/DEPLOYMENT 推荐路径、CI 发布门禁和 Release 资产，不删除文件。
