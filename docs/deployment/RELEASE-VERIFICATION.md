# WFXM 发布与安装验收记录

> 日期：2026-12-10
> 环境：Linux x86_64、Node.js 22.x、pnpm 9.15.0；所有安装场景使用独立 `HOME`、安装目录、数据目录和端口。
> 关联：[发布与安装设计稿](RELEASE-PIPELINE-AND-ONBOARDING-DESIGN.md) · [DEPLOYMENT.md](DEPLOYMENT.md) · [release.yml](../../.github/workflows/release.yml)

## 结论

单仓库的 **源码** 与 **GitHub Release** 两条渠道已经打通：版本化 tarball 可生成、可校验、可安装、可启动/重启；配置引导在无微信、无图片能力时可通过 doctor，启用后缺项会明确 FAIL。

2026-12-10 复验：`pnpm verify:release` 已全绿（静态检查、全量测试、integration/acceptance/E2E、打包与安装冒烟）。同日真实 Release [v0.1.0-rc.1](https://github.com/XiaZiHunDun/WFXM/releases/tag/v0.1.0-rc.1) 已作为预发布版发布，全部作业（含 `post-publish`）通过。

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

## 未在本地执行的真实环境项

- **微信真实通道**：`wfxm wechat-login` 需要扫码；本次只验证配置自洽与 doctor 失败/通过路径。
- **真实 MiniMax 图片生成**：需要有效 key；本次验证配置解析、provider 选择和缺 key 的 FAIL。
- **真实 systemd user service**：为避免影响本机运行中的 `butler` / `butler-v5-gateway`，只验证模板渲染，不在真实会话安装服务。
- **GitHub 托管资产下载**：已由 Release run 48530357928 执行并通过。**跨版本升级**仍需 RC2+ 的真实 Release。

## 已处理的既有阻塞（2026-12-10）

1. **butler 路由 4 例 503**：`runtime-provider` 的启动期 procedure reconcile 现在容忍没有 runner 的部分测试装配；生产路径不变。
2. **corrupt-record 文案不匹配**：`PiTaskRunner` 在写入 `lastTurn: "pending"` 之前校验 snapshot，避免展开 `null` 后把「缺失」误报成「版本不支持」。
3. **文件体积门禁**：合并 `updateHostBinding` 的重复分支、压缩审批回复构造，并把冻结基线更新为 `pi-task-runner.ts` 1576 行、`butler-runtime.ts` 1875 行；仍要求只减不增。

复验结果：`pnpm verify:release` PASS；全量测试 3187 passed / 5 skipped。
