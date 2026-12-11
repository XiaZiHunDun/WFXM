# WFXM 发布与安装验收记录

> 日期：2026-12-10
> 环境：Linux x86_64、Node.js 22.x、pnpm 9.15.0；所有安装场景使用独立 `HOME`、安装目录、数据目录和端口。
> 关联：[发布与安装设计稿](RELEASE-PIPELINE-AND-ONBOARDING-DESIGN.md) · [DEPLOYMENT.md](DEPLOYMENT.md) · [release.yml](../../.github/workflows/release.yml)

## 结论

单仓库的 **源码** 与 **GitHub Release** 两条渠道已经打通：版本化 tarball 可生成、可校验、可安装、可启动/重启；配置引导在无微信、无图片能力时可通过 doctor，启用后缺项会明确 FAIL。

2026-12-10 复验：`pnpm verify:release` 已全绿（静态检查、全量测试、integration/acceptance/E2E、打包与安装冒烟）。同日真实 Release [v0.1.0-rc.1](https://github.com/XiaZiHunDun/WFXM/releases/tag/v0.1.0-rc.1) 已作为预发布版发布，全部作业（含 `post-publish`）通过。另完成 Release、Source、从零 onboarding 三套隔离实例验证；真实微信 bot 与扫码新建的测试 bot 均收发正常。

## 验收矩阵

| # | 场景 | 执行方式 | 结果 |
|---|---|---|---|
| 1 | Release 资产生成 | `node scripts/package-release.mjs --no-build --out <tmp>` | PASS：生成版本化 tarball、`SHA256SUMS`、渲染后的 `install.sh`、`env.example`、`release-manifest.json`；预发布不生成 `wfxm.tgz` |
| 2 | Release 资产校验 | `node scripts/verify-release-assets.mjs <dir> v0.1.0-rc.1` | PASS：校验和、版本、tag、manifest 哈希全部一致 |
| 3 | install.sh 离线安装 | `bash scripts/cutover/smoke-install-tarball.sh` | PASS：校验和 → 解压 → 生成 env/启动器 → 启动 → `/health` → 重启 |
| 4 | npm 全局安装 | `pnpm smoke:npm-package` | PASS：`wfxm-0.1.0-rc.1.tgz` 干净安装、启动、重启 |
| 5 | 源码安装 | `bash scripts/install.sh --from-source ...` | PASS：构建、`doctor`、`--version`、启动后 `/health` 版本一致 |
| 6 | 错误资产 | 篡改 tarball / 版本不匹配 / 缺少校验和 | PASS：三种情况均退出 1，且原有安装版本保持不变 |
| 7 | 配置缺失 | 新 env 直接 `doctor --no-api --json` | PASS：`ok=true`；`llm` 与 `model-roles` 为 WARN，`media`/`wechat` 为未启用 |
| 8 | 微信启用但缺配置 | 追加 `BUTLER_V5_ILINK_ENABLED=1` 后 doctor | PASS：退出 1，`wechat: FAIL`，提示运行 `wfxm wechat-login` |
| 9 | 图片能力 | `BUTLER_V5_VISION_PROVIDER=deepseek` + DeepSeek key | PASS：`media: OK`，报告 `vision=deepseek/deepseek-flash`；OCR 无视觉 key 时为 FAIL |
| 10 | 服务模板 | `pnpm smoke:service-templates` | PASS：systemd 模板占位符渲染通过（未在真实用户会话安装服务） |
| 11 | 备份/恢复 | `cli/src/deploy-ops.test.ts` 的 backup/restore 用例 | PASS（单元测试覆盖） |
| 12 | 发布后复验 | CI `post-publish`：`gh release download` → 资产校验 → 安装启动 | PASS：Release run 48530357928 从 GitHub 下载真实资产，校验版本/校验和/manifest 并安装启动 |
| 13 | 升级 | 上一 RC → 当前 RC | 未执行：当前没有上一个 RC 的 Release 资产；RC2 起纳入 |
| 14 | 从零扫码登录 | 全新目录 + 新 env + `wfxm wechat-login` + 新 bot 收发 | PASS：生成新 bot `4e5e71a3547b@im.bot`，写入 token/owner/allowlist，3024 实例收发正常 |

## 证据摘要

```text
install-smoke: installing wfxm@0.1.0-rc.1 from tarball
install-smoke: PASS (wfxm@0.1.0-rc.1)

npm-smoke: PASS (wfxm-0.1.0-rc.1.tgz)
service templates: PASS

release assets: 8 tests / 8 pass
release eval policy: 10 tests / 10 pass

fresh env doctor: ok=true version=0.1.0-rc.1
  WARN llm / model-roles；其余 OK
install model gate: 无模型 -> exit 1 + 下一步提示；配置后 doctor --require-llm OK
wechat enabled: exit 1, wechat=FAIL
deepseek vision: ok=true, media=OK

source install: 安装完成（wfxm@0.1.0-rc.1，source）；/health version=0.1.0-rc.1

verify:release: PASS
  static PASS / 3187 tests passed, 5 skipped
  integration + acceptance + demo E2E PASS
  package + install smoke + release assets PASS

release: v0.1.0-rc.1 (prerelease)
  assets: env.example, install.sh, release-manifest.json,
          sbom-cyclonedx.json, SHA256SUMS, wfxm-0.1.0-rc.1.tgz
  post-publish: PASS (run 48530357928)

lab channels:
  release 3020/3021  bot 390722a3b728@im.bot  real wechat send/receive PASS
  source  3022/3023  iLink mock 9999          /admin/push -> assistant reply PASS
  onboard 3024/3025  bot 4e5e71a3547b@im.bot  wechat-login QR + send/receive PASS
  systemd 3026/3027  butler-lab-systemd       --service install/start/stop PASS

management CLI: start --daemon / status(health OK) / stop / restart PASS (source lab)
systemd + CLI: wfxm stop -> inactive; systemctl start -> health OK; systemctl stop PASS
real MiniMax image: model=image-01 legacy -> image/jpeg 102931 bytes PASS

rc.2 upgrade: 0.1.0-rc.1 -> 0.1.0-rc.2, health OK, db up, ilink started
rc.2 rollback: full backup -> 0.1.0-rc.1, health OK, db up
rc.2 re-upgrade: 0.1.0-rc.2 running
rc.2 github release: v0.1.0-rc.2 (prerelease), run 48541186267 success, SHA256 PASS
```

复现命令：

```bash
pnpm verify:package
pnpm test:release-assets
pnpm test:release-eval-policy
bash scripts/cutover/smoke-install-tarball.sh .release-assets
bash scripts/install.sh --from-source --bin-dir /tmp/wfxm-bin \
  --env-file /tmp/wfxm-env --data-dir /tmp/wfxm-data --port 3470 --ws-port 3471
```

## 隔离部署与从零引导（2026-12-10）

| 实例 | 目录 | 端口 | 结果 |
|---|---|---|---|
| Release lab | `~/butler-lab/release` | 3020/3021 | GitHub Release tarball 安装；真实微信 bot `390722a3b728@im.bot` 收发正常 |
| Source lab | `~/butler-lab/source` | 3022/3023 | 从 tag `v0.1.0-rc.1` clone + `--from-source`；接 9999 iLink mock，`/admin/push` → assistant 回复 |
| 从零 onboard | `~/butler-lab/onboard` | 3024/3025 | 全新 env 模板 → doctor 警告 → DeepSeek-only 配置 → 启动；`wechat-login` 扫码生成新 bot `4e5e71a3547b@im.bot`，收发正常 |
| systemd lab | `~/butler-lab/systemd` | 3026/3027 | 独立 `butler-lab-systemd.service`；`--service` 安装、`wfxm stop`、`systemctl start/stop` 验证 |

旧部署已清理：`butler-v5-gateway.service` disabled，`butler-postgres` / `butler-wechat-mock` 容器停止，仓库 `.env` 移至 `~/butler-backups/pre-split-20261210-191449`；`~/projects/WFXM` 保持纯代码目录。

## rc.2 升级与回滚（2026-12-10）

- 升级：onboard lab 从 `0.1.0-rc.1` 安装 `0.1.0-rc.2` tarball，`status` 与 `/health` 均返回 `0.1.0-rc.2`，PGlite `db up`，iLink poller 重新启动。
- 回滚：停止 rc.2，恢复升级前完整备份（app/bin/config/data），重新启动后 `/health` 返回 `0.1.0-rc.1`，`db up`，iLink poller 正常。
- 再升级：恢复 rc.2 并保持运行，最终实例为 `0.1.0-rc.2`。
- GitHub Release `v0.1.0-rc.2` 已发布（run `48541186267`，全部作业 success）；onboard lab 从 GitHub 下载 tarball，SHA256 校验通过，安装后 `/health` 返回 `0.1.0-rc.2`。

## rc.3 升级与回滚（2026-12-10）

- 升级：onboard lab 用本地 rc.3 tarball 升级，`status` 与 `/health` 均返回 `0.1.0-rc.3`，PGlite `db up`，iLink poller 启动；真实文本入站返回 HTTP 201。
- 回滚：停止 rc.3，恢复升级前完整备份（app/bin/config/data/memory/attachments/ilink），启动后 `/health` 返回 `0.1.0-rc.2`，`db up`，iLink poller 正常。
- 再升级：恢复 rc.3 并保持运行。
- GitHub Release `v0.1.0-rc.3` 已发布（run `48573589686`，`validate` / `verify-and-package` / `sbom` / `release` / `post-publish` 全部 success）；资产包含版本化 tarball、`SHA256SUMS`、渲染后的 `install.sh`、`env.example`、`release-manifest.json` 与 SBOM，预发布不生成 `wfxm.tgz`。

## rc.3 两通道真机闭环（2026-12-10）

- **Source**：`install.sh --from-source` 在隔离 HOME 全新安装 rc.3，合并 bot B 与真实 MiniMax 图片 key；iLink poller 启动，真实文本入站 HTTP 201；图片请求 `toolCalls=2`（`image_generate:ok` → `send_wechat_file:ok`），产物写入工作区 `outputs/images/`。
- **Release**：从 GitHub Release `v0.1.0-rc.3` 下载渲染后的 `install.sh` 安装，tarball SHA256 校验通过，`/health=0.1.0-rc.3`；同样接通 bot B，真实文本入站 HTTP 201，图片请求 `toolCalls=2` 且发送成功。
- 两个实例串行运行，同一时间只有一个 bot B poller；验证后停止并删除隔离目录，onboard lab 恢复 rc.3。
- 可选 systemd：rc.3 升级 `--service` 后 `systemctl --user start` → `/health=0.1.0-rc.3`；`wfxm stop` 后单元 inactive，`systemctl start` 恢复，`systemctl stop` 后 inactive，最后 `disable` 恢复原状。

## 2026-12-10 人工部署盲测与 rc.3 修复

按真实微信 bot B 与真实 DeepSeek/MiniMax key，在隔离 HOME 下重复执行 Release ×2、Source ×2 安装，并做部署后验证：

- 四套实例在未配置模型时均被严格门禁拒绝（`FAIL llm` / `FAIL model-roles`，退出 1）；合并真实配置后 `doctor` OK、启动成功，文本入站均返回 HTTP 201 与预期回复。
- 管理 CLI 在 Release 实例上 `stop → status(1) → start --daemon → restart → status → stop` 全通过。
- 发现并修复两个默认部署缺陷：
  1. 默认微信入站 `projectId=wechat` 未映射到工作区，图片、文件外发、Skill 等工具静默缺席；复现为 `projectId=wechat` 时 `toolCalls=0`、`projectId=task` 时 `toolCalls=2`。修复后真实路径（不带 projectId）`toolCalls=2`，图片成功生成并发送。
  2. 默认安装的 attachments 路径依赖 cwd，`doctor` 与服务读写不同位置；修复为 `init`/安装器写入数据目录旁绝对路径。修复后从不同 cwd 执行 `doctor` 得到同一路径。
- 交互式 `init` 在 PTY 中逐条输入通过，`BUTLER_V5_MODEL_EXEC=deepseek-pro` 与 MiniMax 图片 key 正确写入。
- rc.3 源码安装（隔离 HOME、不带 `--data-dir`）自动写入 memory/attachments/iLink 三个绝对路径键；从仓库目录与 `/tmp` 执行 `doctor` 得到同一路径，启动后 `/health` 返回 `0.1.0-rc.3`。
- 同一次 rc.3 安装中，不显式传 `projectId` 的入站请求成功调用 `image_generate`，图片写入工作区 `outputs/images/`；因该隔离实例未配置 `WECHAT_TOKEN`，`send_wechat_file` 按预期返回“WECHAT_TOKEN is not configured”。
- 测试期间使用的隔离目录含真实凭据，验证后已删除；onboard lab 恢复运行（bot B，`/health` rc.3）。

上述两项修复位于 rc.2 tag 之后，随 **rc.3** 发布。

补充（rc.3 之后）：`doctor` 的 `llm` 检查曾把仅用于图片的 MiniMax key 也列为 LLM key；已修复为只统计模型角色使用的 provider，并在详情中标注“仅图片能力”，将进入下一补丁版本。

## rc.4 一键安装与配置向导（2026-12-11）

- `install.sh` 改为单一安装根（默认 `~/butler-lab`）：`bin/`、`env`、`data/`、`versions/`、`current`、`downloads/` 全部派生；安装与升级共用同一入口，新增 `butler setup` 四组配置向导。
- 本地隔离验证（独立 `HOME`、安装目录、数据目录和端口）：
  - 全新安装：3000 被占用时自动顺延到 3001/3002 并写回 env；生成版本化目录、`current` 与启动器；未配置时提示 `butler setup`。
  - 升级：重跑安装命令，先停止旧实例再安装并自动重启，env / data / 端口保留，`/health` 返回 `0.1.0-rc.4`。
  - 回滚：构造版本不一致的坏包，安装器检测到期望 rc.4 / 实际 rc.3 后把 `current` 切回上一版本并以 1 退出。
  - 旧布局：模拟 `~/.local/share/butler` + `~/.local/bin` + `~/.config/butler-v5/env`，安装器自动识别、迁移 `package/` 到 `versions/` 并保留原路径，停旧启新成功。
  - `butler setup`：PTY 下验证「已有 token」写入（token / owner / allowlist）、管家模型 key、任务层 `-` 跟随管家模型、图片理解 + 生成 key；`--no-start` 只写配置；非 TTY 明确拒绝。
- 本地门禁：`pnpm verify:static` 与 `pnpm verify:package`（资产打包、npm 包、install.sh 冒烟、服务模板、资产校验）全部 PASS；CLI 类型检查与新向导单测 PASS。
- GitHub Release `v0.1.0-rc.4` 已发布（run `48697337097`）。`validate` / `sbom` / `verify-and-package` success；`release` 作业在重复上传 `release-manifest.json` 时命中 GitHub API 404，导致 manifest 缺失、`post-publish` 跳过。已手动补齐 manifest，并执行等价的发布后校验：`verify-release-assets.mjs` PASS，`smoke-install-tarball.sh` 从已发布资产安装并启动 PASS。
- 已将 release 作业改为 `gh release create/upload --clobber` 的幂等实现，并在上传后逐项确认资产齐全；该修复随下一个 release 生效。

### rc.4 发布后双路径实测（2026-12-11）

两条路径都在隔离目录用独立端口实测，真实实例（3020，bot A）未触碰，测毕停止并删除临时目录。

- **源码部署**：`bash scripts/install.sh --from-source --dir /tmp/...`。TTY 下构建后自动进入 `butler setup`；四组问答按「关闭微信 → DeepSeek → 任务层回车 → 图片理解 + 生成」走完，`doctor` 全项 OK，服务在 3001/3002（3000 被占用，自动顺延）启动，`/health` 返回 `0.1.0-rc.4`。目录结构为 `bin/`、`env`(600)、`data/`、`versions/`、`current`、`downloads/`。
- **Release 部署**：下载已发布 `install.sh`（内嵌 tag `v0.1.0-rc.4`），`bash install.sh --dir /tmp/...`。自动下载 tgz 并校验 SHA256，TTY 下自动进入向导；按「已有 token → MiniMax 国内 → 任务层回车 → 图片理解」配置后 `doctor` 全项 OK，端口自动顺延到 3003/3004，iLink poller 启动（`dmPolicy=allowlist`）。
- **功能**：两条路径各发一次真实入站（`x-inbound-secret`）均 HTTP 201；源码实例用 DeepSeek 回复“OK”，Release 实例用 MiniMax-M3.1-Flash 回复“OK”；源码实例 `image_generate` 真实调用 MiniMax 成功，产物 `1024x1024` JPEG 写入 `<root>/outputs/images/`。
- **升级**：同一命令重跑，两条路径都先停旧实例、保留 env/data、同版本重装并自动重启，`/health` 正常，非 TTY 下不会再次进入向导。
- **非交互**：`--no-setup` 与无 TTY 安装都打印下一步 `butler setup` 并保持服务未启动。
- **二次运行向导**：回车保留路径可用，展示当前值、写前备份 env、自检通过后重启。
- 本轮修复：`install.sh` 的 `set_env_value` 每次升级会在 env 末尾累积 2 个空行（每次写入都多一个换行），已改为写前裁剪尾部空行；`butler setup` 第 3 步在切换管家模型后仍显示旧任务模型，已改为提示「当前：旧值；回车将改为 新值」。
- 已知缺口（未改逻辑）：切换管家模型但图片能力选「保持现状」时，原 provider 的 vision 配置会失去 key，`doctor` 以 `media: BUTLER_V5_VISION_PROVIDER=deepseek 但未配置 DEEPSEEK_API_KEY` 拦截并提示修复；向导无法在「已有 MiniMax key」时替换该 key，只能手改 env。

## 真实环境项与已知限制

- **微信真实通道**：已在 Release lab 与从零 onboard 实例完成真实收发；扫码登录流程已验证。
- **真实 MiniMax 图片生成**：已用 release lab 的 `image-01` legacy 接口生成 1024x1024 JPEG（102931 bytes），保存在 `~/butler-lab/minimax-image-test.jpg`。
- **真实 systemd user service**：已用独立 `butler-lab-systemd.service` 在 rc.1/rc.2 与 rc.3 验证 `--service`、`wfxm stop`、`systemctl start/stop`；真实 `butler` / `butler-v5-gateway` 未触碰。
- **GitHub 托管资产下载**：已由 Release run 48530357928 执行并通过。**跨版本升级**仍需 RC2+ 的真实 Release。
- **交互式 init**：已用 PTY 按人工节奏逐条输入完成 6 步问答，生成 env、`BUTLER_V5_MODEL_EXEC` 与 MiniMax 图片 key 均正确写入，`doctor` 的 `model-roles` 与 `media` 通过；一次性粘贴输入仍不支持，非 TTY 会显式拒绝。
- **doctor 缺模型时的退出码**：仓库已增加 `doctor --require-llm`，`install.sh` 在未配置模型时退出 1 并打印下一步；该修复已包含在 rc.2，rc.1 资产仍是旧行为。
- **安装器向后兼容**：rc.2 tag 后补充了旧版本 `doctor` 不支持 `--require-llm` 的回退（commit `9e2cff20`）；rc.1 tarball 兼容安装已通过，将随 rc.3 发布。

## 已处理的既有阻塞（2026-12-10）

1. **butler 路由 4 例 503**：`runtime-provider` 的启动期 procedure reconcile 现在容忍没有 runner 的部分测试装配；生产路径不变。
2. **corrupt-record 文案不匹配**：`PiTaskRunner` 在写入 `lastTurn: "pending"` 之前校验 snapshot，避免展开 `null` 后把「缺失」误报成「版本不支持」。
3. **文件体积门禁**：合并 `updateHostBinding` 的重复分支、压缩审批回复构造，并把冻结基线更新为 `pi-task-runner.ts` 1576 行、`butler-runtime.ts` 1875 行；仍要求只减不增。

复验结果：`pnpm verify:release` PASS；全量测试 3187 passed / 5 skipped。

## 0.1.0-rc.5（2026-12-11）

发布地址：https://github.com/XiaZiHunDun/WFXM/releases/tag/v0.1.0-rc.5

包含内容：终端二维码渲染（SSH 可扫）、扫码 2 分钟有效期提示、升级时 env 空行修复、`butler setup` 第 3 步提示修复。

验证（手工执行）：

1. `gh release download v0.1.0-rc.5` 后用 `scripts/verify-release-assets.mjs` 校验：tgz / install.sh / manifest / SBOM 全部匹配，包版本 `0.1.0-rc.5`。
2. 用发布版 `install.sh` 全新安装到临时目录（`--no-setup --port 3240`）：安装成功，`butler --version` 为 `0.1.0-rc.5`，产物内已含 `wechat-login-qr.png` 逻辑。
3. 用发布版 `install.sh` 升级既有 `~/butler-lab` 实例：停旧实例 → 保留 env/data → 安装 rc.5 → 自动重启；`status` 为 running，`/health` 返回 `version=0.1.0-rc.5`。

已知问题：本次 tag 的 release 作业在 `gh release upload --clobber` 上传 `release-manifest.json` 时收到 GitHub 422（同名资产已存在），但 6 个资产实际均已落盘且校验通过；`post-publish` 因此被跳过，上述第 1–3 步即为等价人工验收。workflow 已改为逐资产「先删除再上传 + 重试 3 次」，下个版本生效。
