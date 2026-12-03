# 会话交接（新对话先读本文）

> 更新：**2026-11-30** | 适用：WFXM / Butler v5 主线
> 用途：新对话没有历史聊天记录时，用本文在 5 分钟内恢复上下文。
> 配套：[`PROGRESS.md`](PROGRESS.md)（阶段台账）、[`FEATURES.md`](FEATURES.md)（能力清单）、
> [`ENV.md`](ENV.md)（环境变量）。

## 0. 一句话现状

Phase 1–6 已完成。Phase 7（用 WFXM Web 对话驱动真实仓库 LingWen）已于 2026-11-30 收尾：
修复 45 项闭环缺陷，LingWen 已成为可日常写作的产品（分支 `WFXM`，现状见其仓库 `docs/STATUS.md`）。

## 1. 新对话先读顺序

1. 本文；
2. [`PROGRESS.md`](PROGRESS.md) 的 Phase 7 小节；
3. [`plans/active/phase7-real-repo-loop-2026-11-25/README.md`](plans/active/phase7-real-repo-loop-2026-11-25/README.md)（收尾报告与遗留）；
4. 需要改代码时再读 [`../AGENTS.md`](../AGENTS.md) 与对应 spec。

## 2. 当前运行态（本机开发，2026-11-30 核对）

| 组件 | 状态 | 检查方式 |
|------|------|----------|
| WFXM Demo 控制台 | 运行中，端口 4522，工作区 `/home/ailearn/projects/LingWen` | `curl -s http://127.0.0.1:4522/demo/api/status` |
| LingWen 生产预览 | 运行中，端口 3210（`next start`） | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3210/` |
| LingWen 仓库 | `/home/ailearn/projects/LingWen`，分支 `WFXM` | `git -C /home/ailearn/projects/LingWen log --oneline -3` |
| 微信网关 | 本阶段未操作；`systemctl --user` 显示 `activating`，使用前需重新核对 | `systemctl --user status butler-v5-gateway.service` |

## 3. 关键提交（主仓库）

| 提交 | 内容 |
|------|------|
| `72bcb2b8` | F45：子代理预算拆分（20 轮 / 40 次工具调用）+ `list_dir` 提示纠偏 |
| `0ecae5ec` | F40/F41：门禁补跑 + 前端检查清单 |
| `4574605a` | F39：子代理门禁核对（提示 + 运行期兜底） |
| `90959072` | F37：完成回复附落盘证据 |
| `f69eac88` | F35：拦截执行中重复派发 |
| `b755c083` | Phase 7 启动：修复真实仓库闭环 P0 缺陷 |

LingWen 仓库（`WFXM`）：`b99b0440`（STATUS 文档补充）、`485fe703`（产品现状）、`9a7784a4`（EPUB + 卷/分册）。

## 4. 能力开关（默认全部关闭）

| 能力 | 变量 | 默认 |
|------|------|------|
| 自然语言提醒 | `BUTLER_V5_REMINDERS_ENABLED` | `0` |
| 审批前预览 | `BUTLER_V5_APPROVAL_PREVIEW` | `0` |
| 每周周报 | `BUTLER_V5_WEEKLY_DIGEST_ENABLED` | `0` |
| 周报接收人 | `BUTLER_V5_WEEKLY_DIGEST_TO` | 空 |

关闭时对应工具 / worker / 命令不注册，已有数据保留。

## 5. 重要文件地图

| 主题 | 文件 |
|------|------|
| 沙箱 Git 身份 | `packages/adapters/src/sandbox/bubblewrap-runner.ts`（`resolveSandboxGitIdentityEnv`） |
| 命令工具接线 | `apps/api/src/project/workspace-tools.ts` |
| 提醒 worker | `apps/api/src/butler/reminder-worker.ts`、`reminder-config.ts`、`reminder-time.ts` |
| 审批预览 | `apps/api/src/task/approval-preview.ts` |
| 周报 | `apps/api/src/butler/weekly-digest.ts`、`weekly-digest-worker.ts`、`wechat-weekly-digest-command.ts` |
| Demo 真实模式 | `scripts/demo-server.ts` |
| Phase 4 spec | `docs/plans/active/phase4-real-project-2026-11-23/spec.md` |
| Phase 2 选点 | `docs/plans/active/phase2-feature-deepening-2026-11-23.md` |

## 6. 未完成 / 下一步

1. ~~`wakeup-cli` 自动测试未补~~ 已补（2026-11-24）：`projects/wakeup-cli/apps/cli/test/wakeup.test.mjs`，
   15 用例覆盖打卡 / 改时 / 连续天数 / 非法输入 / 损坏数据 / status，`node --test apps/cli/test/wakeup.test.mjs` 全过；
   原先卡住的 4521 浏览器端到端仍未复跑。
2. Ledger Lite 可选增强：CSV 金额统一两位小数、编辑交易、分页与图表、多用户鉴权。
3. 若继续真实开发验证，优先用真实微信或浏览器控制台，而不是只跑单测。
   2026-11-24 复验：浏览器可直连 `127.0.0.1:4521`，无需 SSH 端口转发；真实 LLM 完成
   `write_file` / `run_command` 两轮审批闭环（`projects/water-cli`）。

## 7. 验证命令

```bash
pnpm format:check
pnpm typecheck
pnpm lint
pnpm test
```

单文件复跑：

```bash
pnpm exec vitest run packages/adapters/src/sandbox/bubblewrap-runner.test.ts
```

Demo 真实 LLM（浏览器控制台）：

```bash
BUTLER_V5_DEMO_REAL_LLM=1 \
BUTLER_V5_DEMO_WORKSPACE=/home/ailearn/projects/WFXM/projects/wakeup-cli \
BUTLER_V5_DEMO_PORT=4521 \
pnpm demo:real
```

重启网关：

```bash
systemctl --user restart butler-v5-gateway.service
```

## 8. 约束与已知坑

- 所有文档 / 回复用中文；代码注释沿用中文。
- **不自动提交、不自动推送**；提交需 owner 明确指令。
- 受保护文件（见 `AGENTS.md`）修改后提交需在 message 加 `[MANUAL-OVERRIDE]` 并写明理由。
- `pnpm test` 全量在负载高时，`apps/api/src/project/tool-boundary-helpers.test.ts` 可能 10s 超时；
  单独复跑通常通过，先复跑再判断回归。
- 全量测试可能生成 `tests/acceptance/scenarios/_analyze.md`，会导致 `format:check` 失败，
  提交前先格式化或删除该生成物。
- 浏览器代理在 SSH 重连后可能无法访问本机 4521；服务本身正常（`curl` 200），需恢复端口转发。
- 沙箱 HOME 是临时目录；Git 身份通过环境变量注入，不再依赖 `~/.gitconfig`。

## 9. 新对话开场白（可直接复制）

> 先读 `docs/HANDOFF.md` 和 `docs/PROGRESS.md` 的 Phase 2–4 小节，确认当前状态后继续。
> 不要自动提交或推送，完成一步先汇报。
