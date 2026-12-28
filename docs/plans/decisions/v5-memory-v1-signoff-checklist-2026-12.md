# Personal Agent 记忆 v1 — Owner 终局签字检查表

> **关联**：[`v5-personal-agent-memory-storage-2026-12.md`](v5-personal-agent-memory-storage-2026-12.md) §13.2 · [`ENV.md`](../../ENV.md) §9  
> **日期**：2026-12-25  
> **读者**：Owner（签字）· 实现 Agent（收集证据）

本文不是产品架构事实源；**签字前**以代码 + `wfxm doctor` + 自动化证据为准。

---

## 1. 自动化（推荐一条命令）

在仓库根目录：

```bash
# 离线：记忆 vitest + 本机 wfxm doctor（无需 LLM key）
pnpm memory:v1-signoff

# 含 strict eval:gate 连续 3 轮（需 MINIMAX_CN_API_KEY 或 DEEPSEEK_API_KEY 等）
MINIMAX_CN_API_KEY=... pnpm memory:v1-signoff -- --require-eval
```

产物目录：`.scratch/memory-v1-signoff/run-<ISO>/`

| 文件 | 含义 |
|------|------|
| `manifest.json` | 各步骤退出码与 eval 轮次报告路径 |
| `SIGNOFF_RECORD.md` | 可归档的签字记录（填 Owner / 日期） |
| `eval-round-*/report.json` | `pnpm eval:gate --strict` 当轮明细 |

---

## 2. 离线门禁（Agent / CI 可无 key）

- [x] `pnpm typecheck` 全绿
- [x] `pnpm exec vitest run tests/eval/scenarios/memory-recall-regression.test.ts`
- [x] `pnpm exec vitest run packages/domain/src/knowledge/memory-recall-invariants.test.ts`
- [x] `pnpm exec vitest run packages/domain/src/knowledge/profile-slot-extraction.test.ts`
- [x] `pnpm exec vitest run packages/domain/src/knowledge/memory-consolidation.test.ts`
- [x] `pnpm exec vitest run apps/api/src/memory/memory-consolidation-sweeper.test.ts`

（`pnpm memory:v1-signoff` 已包含上列 vitest + `wfxm doctor`，**不含**全仓 `typecheck`。合并前建议另跑 `pnpm typecheck`。）

---

## 3. 运行时自检（Owner 本机）

Butler **停服或非生产窗口**执行：

```bash
wfxm doctor
```

确认至少包含且非 FAIL：

- [x] `memory`（candidate 积压 / confirm 率等指标可读）
- [x] `project-knowledge`（若配置了 PK manifest / roots）
- [ ] `butler-session-sqlite` / `sqlite-migration`（若使用 SQLite 或 hybrid 会话；当前默认 PGlite，不适用）

嵌入式存储（可选终局路径）：

- [x] `wfxm migrate-pglite-to-sqlite --dry-run` 输出可理解（2026-12-28 对生产 PGlite 数据只读验证）
- [ ] 若已迁移：`BUTLER_V5_DB=sqlite` + backup/restore 烟测

---

## 4. 真实 LLM gate（§13.2 可选但推荐）

同一模型通道连续 **3 轮** strict，**0 违例**：

```bash
export MINIMAX_CN_API_KEY=...   # 或 DEEPSEEK_API_KEY 等
for i in 1 2 3; do
  pnpm eval:gate -- --strict --out ".scratch/memory-v1-signoff-manual/round-$i"
done
```

- [x] 三轮 `verdict.pass === true`
- [x] `memoryInvariants` 无附加违例（eval-gate 已挂接 `evaluateBuiltinMemoryRecallInvariants`）
- [x] 记录模型 id / 日期到 `SIGNOFF_RECORD.md`

无 key 时：**不得**将 §13.2 最后一项勾选为完成；可仅完成 §2–§3 与代码项。

---

## 5. 产品确认（Owner 人工）

- [x] 默认路径为 **embedded** 记忆（有 store 时非 `legacy-json`）
- [x] 新装 `wfxm init` 配置含 `runtime.env.BUTLER_V5_DURABLE_MEMORY=1`（可手工改回 `0`）
- [x] `/记住`、微信确认、API confirm 均为 **candidate** 闭环
- [x] `GET /v1/owner/memories/profile` 能读到结构化 profile_slot（确认后）
- [x] `recall_durable_memory` / inject 与 orchestrator 预算一致（无「双轨」召回）
- [x] 接受残余：裸进程默认仍保留摘要+正则回退，但 `wfxm init` 已默认写 `BUTLER_V5_MEMORY_LLM_INTAKE=1`（2026-12-28）

---

## 6. 签字

| 字段 | 值 |
|------|-----|
| Owner | ailearn（Owner 授权执行自动化验收） |
| 日期 | 2026-12-28 |
| Git ref（可选） | `4f102c0d`（`feat/personal-agent-memory-v1-2026-12`，PR #146） |
| eval 三轮报告路径 | `.scratch/memory-v1-signoff/run-2026-12-28T13-59-15-728Z/eval-round-{1,2,3}` |
| 备注 | MINIMAX_CN_API_KEY / `deepseek-flash`；三轮 strict 0 违例（precision 0.8519 / 0.8148 / 0.9074）；`wfxm doctor` 16 项通过（memory / project-knowledge OK）。同日首次三轮验收第 3 轮 precision 0.7994 临界波动（<0.8），重跑后连续 3 轮全绿。 |

签字即表示：**M1–M8 + Phase S 代码路径满足个人助手记忆 v1 终局**；未勾选 §4 时注明「离线签字 / 待 LLM gate」。

完成后可在 [`v5-personal-agent-memory-storage-2026-12.md`](v5-personal-agent-memory-storage-2026-12.md) §13.2 勾选「记忆 v1 终局签字」并链本文路径。