# 贡献指南

> Butler v5（`main` 分支）是唯一活动实现。本文约定安装、检查、测试分层、提交门禁、分支与版本管理。

## 安装

要求 Node.js 22.x 与 pnpm 9.15.0（`packageManager` 已固定）。

```bash
pnpm install          # postinstall 会安装 scripts/ai_guard 的 git hooks
cp .env.example .env  # 配置至少一个 LLM API Key
```

## 开发检查

提交前在仓库根目录依次跑：

```bash
pnpm version:check   # 所有 workspace 版本必须一致
pnpm format:check
pnpm lint            # eslint --max-warnings 0
pnpm typecheck       # 各包 tsc --noEmit
pnpm test            # 单元 / 契约 / 架构测试
pnpm build
```

`pnpm typecheck` 之外，CI 还跑 `bash scripts/typecheck-gate.sh`（v5 类型门禁）；本地可用 `pnpm gate` 串联格式、类型、lint、测试与覆盖率。

## 测试分层

| 层        | 范围                                      | 命令                                                               |
| --------- | ----------------------------------------- | ------------------------------------------------------------------ |
| L1        | 单元 / 契约                               | `pnpm test`                                                        |
| L2        | 消息出口规范化                            | `pnpm vitest run packages/runtime/src/butler/presentation.test.ts` |
| L3        | 评估场景（gate）                          | `pnpm vitest run tests/eval`                                       |
| L4        | 渠道前验收窗口（真实路由 + 真实 runtime） | `npx tsx scripts/l4-smoke.ts`                                      |
| L4 可靠性 | 重投 / 并发 / 连续投递 / 无待审批         | `npx tsx scripts/l4-smoke.ts --suite reliability`                  |

验收与架构测试的其余入口：

```bash
pnpm test:acceptance     # 验收场景（生产 wiring + 内存 PGlite + 脚本化 LLM）
pnpm test:methodology    # methodology 19·19
pnpm vitest run tests/architecture
```

L4 脚本要求网关已启动，并从 `~/.config/env` 读取 `BUTLER_V5_INBOUND_SHARED_SECRET`。测试清单见 [`docs/TESTS.md`](docs/TESTS.md)。

## 提交前 AI Guard

`scripts/ai_guard/` 提供两个 git hook，由 `butler-v5` 的 `postinstall` 安装到 `.git/hooks/`：

| Hook                                | 作用                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| `pre_commit_hook.sh` → `pre-commit` | secret 扫描（命中即阻止）；改动 v5 persistence 迁移时提示跑对应测试                |
| `commit_msg_hook.sh` → `commit-msg` | 暂存了 `protected_files.sh` 列出的受保护文件时，要求提交信息含 `[MANUAL-OVERRIDE]` |

规则：

- 受保护文件清单唯一来源是 [`scripts/ai_guard/protected_files.sh`](scripts/ai_guard/protected_files.sh)，两个 hook 都 source 该文件。
- 确需修改受保护文件时，在 commit message 中加 `[MANUAL-OVERRIDE]`，并在正文说明理由。
- 没有受保护文件改动时不要加该标记，避免掩盖审计。
- `--no-verify` 仅用于紧急情况；它同时跳过 secret 扫描。
- hook 与源文件不一致时，在仓库根运行 `bash scripts/ai_guard/install-pre-commit-hook.sh` 重新同步；CI 会检查二者是否漂移。

工程约束（文件大小、依赖方向、危险模式等）见 [`docs/GOVERNANCE.md`](docs/GOVERNANCE.md) 与 [`AGENTS.md`](AGENTS.md)。

## 提交信息风格

格式：`type(scope): 小写摘要`

- `type`：`feat`、`fix`、`refactor`、`test`、`docs`、`chore`、`build`、`perf`
- `scope`：模块名，如 `api`、`runtime`、`persistence`、`wechat`、`docs`
- 摘要使用小写短语，不加句号；必要细节放正文

```text
fix(runtime): handle empty compaction input
docs(tests): sync l4 smoke commands
feat(api): expose inbound shared secret check [MANUAL-OVERRIDE]
```

> 提交信息不要使用反引号，避免 shell 把内容当命令替换。

## 文档维护

行为变化时同步更新对应文档，而不是只在代码里注释：

- 架构 / 生产调用链 → [`DESIGN.md`](DESIGN.md)、[`docs/architecture/v5-production-architecture-2026-08.md`](docs/architecture/v5-production-architecture-2026-08.md)
- 环境变量 → [`.env.example`](.env.example) 与 [`docs/ENV.md`](docs/ENV.md)
- 测试 → [`docs/TESTS.md`](docs/TESTS.md)
- 索引 → [`docs/README.md`](docs/README.md)、[`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md)

## 分支、版本与发布

RC1 起采用适合单维护者的 trunk-based flow：

1. 从最新 `main` 创建短期分支：`feat/<topic>`、`fix/<topic>`、`docs/<topic>` 或 `chore/<topic>`。
2. 改动通过 PR 合入 `main`，使用 squash merge；合并后删除源分支。PR 必须说明测试证据、风险和回滚方式。
3. `main` 始终保持可构建、可发布；禁止直接 push、force-push 和删除分支。PR 必须通过两个必需 check：`butler-v5-gate`、`demo-e2e`，并保持分支最新、解决全部会话；squash 合并后删除源分支。Docker/GHCR 已搁置，不再是 RC1 支持范围或必需检查。
4. 只有需要维护旧稳定版时才创建 `release/<major.minor>`；hotfix 先进入 `main`，再按需 cherry-pick 到 release 分支。
5. 版本号使用 semver：`v0.1.0-rc.1` 是首个候选 tag，稳定版为 `v0.1.0`。tag 只能从已验证的 `main` 或对应 release 分支创建。
6. Dependabot 的 Node、依赖或 Actions major 升级必须逐个查看兼容说明、迁移要求和完整 CI 证据，不得盲目合并；#14/#25/#30/#31 分别记录结论后再决定。

分支保护预案默认只打印 payload，不访问或修改 GitHub：

```bash
bash scripts/configure-branch-protection.sh             # dry-run
bash scripts/configure-branch-protection.sh --help      # 查看管理员绕过审计选项
# 远端实际变更前必须取得用户明确授权；--apply 还需交互输入 APPLY，此处不代执行。
bash scripts/configure-branch-protection.sh --apply
```

保护目标是 PR + 上述两个必需 checks、strict 最新分支、禁止 force-push/deletion、会话解决及管理员强制。若确需管理员绕过，只能在 `--apply` 时同时给出 `--allow-admin-bypass --admin-bypass-reason "<审计理由>"`，并把理由持久记录到 PR/issue；未实际读取远端规则前，保护状态一律标记为“待确认”，不得声称已开启。

发布 `eval-gate` 对稳定版强制要求显式启用 `AGENT_EVAL_ENABLED=true`、agent-eval checkout 成功及 `DEEPSEEK_API_KEY` 存在，真实模型步骤失败或未完整执行都会阻断。RC 豁免必须设置 `AGENT_EVAL_RC_WAIVER_TAG=<当前完整 tag>` 和非空 `AGENT_EVAL_RC_WAIVER_REASON`，并会在 Release run 的 summary/warning 留痕；该豁免不代表真实模型验收通过。当前仅接入 DeepSeek，MiniMax 矩阵尚未接入。本地策略测试：

```bash
pnpm test:release-eval-policy
```

统一版本与发布前检查：

```bash
pnpm version:check
node scripts/version.mjs --set 0.1.0-rc.2  # 仅在明确需要提升版本时执行
```

发版与自托管步骤见 [`docs/deployment/DEPLOYMENT.md`](docs/deployment/DEPLOYMENT.md) 与 [`docs/deployment/production-hardening.md`](docs/deployment/production-hardening.md)。RC 验收状态不得用历史 CI 结果代替当前候选版本的真实安装、模型和微信证据。
