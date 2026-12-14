# 稳定部署保障方案

> 日期：2026-12-14
> 当前部署：`0.1.0-rc.11`（Release 安装，`~/butler-lab`，真实 iLink）
> 关联：[RELEASE-VERIFICATION.md](RELEASE-VERIFICATION.md) · [DEPLOYMENT.md](DEPLOYMENT.md) · [ENV.md](../ENV.md) · [release.yml](../../.github/workflows/release.yml)

## 1. 结论

当前版本的“可用性验证”基本完成，但“可持续的稳定部署能力”尚未闭环。

- rc.9：Release 从 0、源码从 0、模拟器全能力、真实微信均验证过
- rc.10：原地升级、doctor、自然语言“确认记忆”、真实 iLink 连接已验证
- rc.11：新门禁（CI/Release 冒烟 + 升级回滚）随发布自动执行；lab 机器按新流程升级并完成 30 分钟发布后检查（真实微信收发通过）

成熟度评估：**Level 5 / 6**。安装、配置门禁、功能验证、CI/Release 冒烟与自动升级回滚已具备；剩余 env 漂移检测与长期 soak。

## 2. 已完成验证

| 层次 | 状态 | 证据 |
|---|---|---|
| 构建与资产正确性 | 完成 | `verify:release`、SHA256、manifest、SBOM |
| Release 从 0 安装/启动/重启 | 完成 | `smoke-install-tarball.sh`；rc.10 `post-publish` 通过 |
| 源码从 0 安装 | 完成（rc.9） | `install.sh --from-source`，独立端口/数据目录 |
| 配置门禁 | 完成 | `doctor` 覆盖模型、图片、微信、路径、端口 |
| 模拟器功能验证 | 完成（rc.9 全量，rc.10 单点） | 对话、项目命令、图片生成/理解、记忆、提醒、开发任务、allowlist、幂等 |
| 升级 | 完成 | rc.2 → rc.10 多次原地升级，env/data 保留；rc.9 → rc.10 自动冒烟 |
| 回滚 | 完成 | rc.2 全量备份回滚 rc.1；rc.10 → rc.9 自动冒烟（恢复数据 + 旧版本启动） |
| 真实微信 | 完成（rc.9） | 真实收发；rc.10 已连接真实 iLink |

## 3. 现有自动化能力

- [ci.yml](../../.github/workflows/ci.yml)：静态、单测、集成/验收/E2E、网关冒烟、打包安装
- [release.yml](../../.github/workflows/release.yml)：`verify:release` + 网关冒烟 + 发布后下载资产/安装/启动 + 升级回滚冒烟
- [smoke-install-tarball.sh](../../scripts/cutover/smoke-install-tarball.sh)：校验和 → 安装 → 启动 → health + doctor → 入站请求 → 重启
- [smoke-upgrade-rollback.sh](../../scripts/cutover/smoke-upgrade-rollback.sh)：N-1 安装 → 写 durable memory → 升级 N → 断言 env/数据 → 恢复备份回滚 N-1
- [ci-smoke-regression.sh](../../scripts/cutover/ci-smoke-regression.sh)：真实网关 + WS + commands/surface/productivity/memory/ingest
- [smoke-regression.mjs](../../scripts/cutover/smoke-regression.mjs)：离线 LLM fixture 多能力回归
- [openclaw-mock.mjs](../../scripts/cutover/openclaw-mock.mjs)：iLink 模拟器
- [RELEASE-VERIFICATION.md](RELEASE-VERIFICATION.md)：历史验收矩阵

## 4. 主要缺口

1. env 模板漂移检测缺失；本次部署 env 仍是旧模板（微信重复段）。
2. 模拟器 E2E 是临时脚本，未沉淀为仓库脚本。
3. 缺少长时间稳定性验证（poller 重连、内存/DB 增长、提醒跨天）。

## 5. 保障分层

### L0 提交与 CI（每次改动）

- `pnpm verify:static`
- `pnpm verify:unit`
- `pnpm verify:integration`
- `pnpm verify:package`
- **新增：`ci-smoke-regression.sh`（真实网关 + 离线 LLM fixture）**

### L1 发布门禁（每个 RC）

- `pnpm verify:release`
- **新增：CI smoke regression（Release 工作流内再跑一次）**
- 安装冒烟断言升级：
  - `doctor --require-llm`
  - 入站 `/v1/wechat/inbound` 返回 200
  - 重启后 health 与数据保留

### L2 发布后复验（每个 RC）

- 下载真实资产、校验、安装、启动（已有）
- **新增：N-1 → N 升级 + 回滚冒烟**
  - 安装 N-1，写入 durable memory
  - 升级到 N，断言 env 不变、数据保留、health/version 正确
  - 恢复升级前数据备份并回滚到 N-1，断言可启动

### L3 发版前人工验收（lab 机器）

- `doctor` 全绿
- 真实微信一条收发
- 模拟器 E2E 全量：对话、项目命令、记忆确认、图片生成/理解、任务确认、提醒、allowlist、幂等
- 保留 N-1 版本目录与升级前数据备份

### L4 长期运行

- 24h soak：poller 断线重连、提醒跨天、内存/DB 增长、错误日志计数
- 备份恢复演练：PGlite + attachments + memory
- 监控：`/health`、doctor、错误率、poller 心跳
- 密钥轮换：iLink token、API key；统一脱敏输出

## 6. 发布后 30 分钟检查

```bash
~/butler-lab/bin/butler doctor --env ~/butler-lab/env
curl -s http://127.0.0.1:3001/health
~/butler-lab/bin/butler status --env ~/butler-lab/env
grep -icE 'error|fatal' ~/butler-lab/data/butler.log
```

再补一条真实微信收发和一条任务确认路径。

## 7. 回滚步骤

```bash
# 1. 停止当前实例
~/butler-lab/bin/butler stop --env ~/butler-lab/env

# 2. 恢复升级前数据（如有备份）
rm -rf ~/butler-lab/data
cp -a ~/butler-lab/data.bak ~/butler-lab/data

# 3. 切回上一版本（安装器保留 versions/）
ln -sfn ~/butler-lab/versions/<prev> ~/butler-lab/current

# 4. 启动并验证
~/butler-lab/bin/butler start --daemon --env ~/butler-lab/env
curl -s http://127.0.0.1:3001/health
```

## 8. 当前待办

- [x] 保存本方案文档
- [x] 将 `ci-smoke-regression.sh` 接入 CI 与 Release
- [x] 增强安装冒烟（doctor + 入站请求 + 重启）
- [x] 新增 N-1 升级/回滚冒烟并接入 Release
- [ ] 模拟器 E2E 脚本化（P1）
- [ ] env 模板漂移检查（P1）
- [ ] 24h soak 与备份恢复演练（P2）

本地验证记录（2026-12-12）：

- `bash scripts/cutover/ci-smoke-regression.sh`：PASS
- `bash scripts/cutover/smoke-install-tarball.sh /tmp/wfxm-assets-rc10`：PASS
- `bash scripts/cutover/smoke-upgrade-rollback.sh /tmp/wfxm-assets-rc9 v0.1.0-rc.9 /tmp/wfxm-assets-rc10 v0.1.0-rc.10`：PASS

## 9. 发布后检查记录

### rc.11（2026-12-14，lab 机器 `~/butler-lab`）

Release run [49180853017](https://github.com/XiaZiHunDun/WFXM/actions/runs/49180853017) 全绿：`verify-and-package` 内网关冒烟 PASS、`post-publish` 安装冒烟 PASS、`upgrade-rollback` 自动执行 rc.10 → rc.11 升级与回滚 PASS。

按新流程升级 lab 机器并执行发布后检查：

| 检查项 | 结果 |
|---|---|
| 原地升级 rc.10 → rc.11 | `install.sh --tarball` 升级成功，保留 `versions/0.1.0-rc.10` 供回滚 |
| env 未被改写 | 升级前后 sha256 均 `4b7b48dc…` |
| 数据保留 | `ilink-sync.json` sha256 不变（`54663852…`），数据目录 28M，DB check up |
| doctor | 12 项全绿（node/version/env-file/database/llm/model-roles/media/wechat/paths/inbound-secret/port/api） |
| 真实微信收发 | 收到「在吗」→ 1 次 `llm_call` ok（deepseek-flash，2454 in / 8 out，252ms）→ 用户确认收到回复；`send failed` 0 |
| 30 分钟监控 | 30/30 次采样 `health=ok version=0.1.0-rc.11`、进程存活、`error/fatal` 0、iLink poller 仅升级前后各启动 1 次（无抖动重启） |
| 回滚就绪 | `data.bak.rc10-20261214`、`env.bak.rc10-20261214`、`versions/0.1.0-rc.10` |

监控原始采样：`/tmp/wfxm-rc11-monitor.log`。
