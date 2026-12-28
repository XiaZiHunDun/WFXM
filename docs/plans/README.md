# 规划文档索引

> **文档体系**：[`../DOCUMENTATION.md`](../DOCUMENTATION.md)
> **提需求 / 边界**：[`decisions/v5-product-boundaries-2026-08.md`](decisions/v5-product-boundaries-2026-08.md)
> **当前路线**：[`active/v5-post-boundary-roadmap-2026-08.md`](active/v5-post-boundary-roadmap-2026-08.md)

## 目录结构

| 子目录 | 内容 |
|--------|------|
| [`active/`](active/) | v5 活跃计划：剩余开发、post-boundary 路线、各期 handoff |
| [`decisions/`](decisions/) | v5 决策：产品边界、工程交接、边界与取舍 |

v4 时期的 archive / comparisons / corpus / roadmaps / templates / pilot-reports 已随 v4 退役删除，仅存于 git 历史。

---

## 决策入口

| 文档 | 用途 |
|------|------|
| [`decisions/v5-product-boundaries-2026-08.md`](decisions/v5-product-boundaries-2026-08.md) | v5 硬边界、条件准入、按需立项 |
| [`decisions/v5-engineering-handoff-2026-08.md`](decisions/v5-engineering-handoff-2026-08.md) | 工程交接规约 |
| [`decisions/v5-followons-2026-08-20.md`](decisions/v5-followons-2026-08-20.md) | 四项跟进要 / 不要 |
| [`decisions/v5-optional-debt-triage-2026-08-20.md`](decisions/v5-optional-debt-triage-2026-08-20.md) | v5 可选债清账 |
| [`decisions/v5-monorepo-convergence-2026-08.md`](decisions/v5-monorepo-convergence-2026-08.md) | monorepo 收敛 |
| [`decisions/v5-wechat-dev-exec-child-run-2026-08.md`](decisions/v5-wechat-dev-exec-child-run-2026-08.md) | 微信 dev 执行子 Run |
| [`decisions/v5-wechat-product-test-harness-2026-08.md`](decisions/v5-wechat-product-test-harness-2026-08.md) | 微信产品测试 harness |
| [`decisions/v4-butler-home-retention-2026-08-20.md`](decisions/v4-butler-home-retention-2026-08-20.md) | `~/.butler` 保留口径 |
| [`decisions/v5-real-llm-over-trigger-decision-2026-09.md`](decisions/v5-real-llm-over-trigger-decision-2026-09.md) | 真实 LLM 触发决策 |
| [`decisions/v5-personal-agent-memory-storage-2026-12.md`](decisions/v5-personal-agent-memory-storage-2026-12.md) | Personal agent 记忆：**Implemented**（M1–M8 + Phase S）；§13.2 Owner 签字仍为门禁 |
| [`decisions/v5-memory-v1-signoff-checklist-2026-12.md`](decisions/v5-memory-v1-signoff-checklist-2026-12.md) | 记忆 v1 终局签字检查表 + `pnpm memory:v1-signoff` |
| [`decisions/v5-m4-pk-and-session-search-fts-2026-12.md`](decisions/v5-m4-pk-and-session-search-fts-2026-12.md) | M4：PK 一致性与 `session_search` SQLite FTS5 设计（实施在 Phase S） |

---

## 活跃计划

| 文档 | 用途 |
|------|------|
| [`active/v5-post-boundary-roadmap-2026-08.md`](active/v5-post-boundary-roadmap-2026-08.md) | v5 P0–P4 后续路线 |
| [`active/v5-followon-projects-2026-08-20.md`](active/v5-followon-projects-2026-08-20.md) | v5 跟进立项 R8.x.20–22 |
| [`active/v5-steady-state-handoff-2026-08-25.md`](active/v5-steady-state-handoff-2026-08-25.md) | 稳态交接 |
| [`active/v5-acceptance-handoff-2026-08.md`](active/v5-acceptance-handoff-2026-08.md) | 验收交接 |
| [`active/v5-real-llm-v8-iteration-2026-09.md`](active/v5-real-llm-v8-iteration-2026-09.md) | 真实 LLM v8 迭代 |
| [`active/phase2-test-eval-system-2026-11-19.md`](active/phase2-test-eval-system-2026-11-19.md) | 测试清理与分层任务书（已完成） |
| [`active/phase2-findings-2026-11-19.md`](active/phase2-findings-2026-11-19.md) | T1 清理记录与遗留缺陷 |
| [`active/phase3-eval-system-2026-11-19.md`](active/phase3-eval-system-2026-11-19.md) | 测评体系设计与实施记录（已完成） |
| [`active/phase3-task-layer-foundation-2026-11-20.md`](active/phase3-task-layer-foundation-2026-11-20.md) | 任务层地基十层打磨与关键点测评（已完成） |
| [`active/phase3b-butler-layer-2026-11-20.md`](active/phase3b-butler-layer-2026-11-20.md) | 管家层体检与 B11–B16 打磨方案（已全部交付） |
| [`active/phase3c-channel-product-2026-11-23.md`](active/phase3c-channel-product-2026-11-23.md) | 渠道层与产品能力体检及 C1–C6 打磨方案（已交付；C3 暂不切换） |
| [`active/phase1-approval-ttl-ordering-2026-11-23/spec.md`](active/phase1-approval-ttl-ordering-2026-11-23/spec.md) | Phase 1 遗留补齐：审批 TTL 可配置与到期语义、入站乱序防护（已交付） |
| [`active/demo-console-2026-11-23/spec.md`](active/demo-console-2026-11-23/spec.md) | 本地 Demo 控制台 + Playwright E2E（已交付） |
| [`active/phase2-c1-reminders/spec.md`](active/phase2-c1-reminders/spec.md) | Phase 2 C1：自然语言提醒 / 个人定时任务（已交付） |
| [`active/phase2-c2-approval-preview/spec.md`](active/phase2-c2-approval-preview/spec.md) | Phase 2 C2：审批前预览 diff / 命令全文（已交付） |
| [`active/phase2-c3-weekly-digest/spec.md`](active/phase2-c3-weekly-digest/spec.md) | Phase 2 C3：每周周报 / 主动摘要（已交付） |
| [`active/phase4-real-project-2026-11-23/spec.md`](active/phase4-real-project-2026-11-23/spec.md) | Phase 4：用 WFXM 真实开发 Ledger Lite 记账应用（已交付并验收） |
| [`active/phase7-real-repo-loop-2026-11-25/README.md`](active/phase7-real-repo-loop-2026-11-25/README.md) | Phase 7：用 Web 对话驱动真实仓库 LingWen（已收尾；spec/tasks 冻结） |
| [`active/phase8-agent-rag-2026-11-30/spec.md`](active/phase8-agent-rag-2026-11-30/spec.md) | Phase 8：接入 agent-rag 公共记忆仓库（HTTP 共享模式，进行中） |
| [`active/phase10-layered-architecture-anchoring-2026-12-01/spec.md`](active/phase10-layered-architecture-anchoring-2026-12-01/spec.md) | Phase 10：分层需求与边界锚定（管家层先行；配 ADR-0003） |
| [`active/phase11-task-concurrency-detached-2026-12-01/spec.md`](active/phase11-task-concurrency-detached-2026-12-01/spec.md) | Phase 11：按项目串行 + 全局并发上限、detached 默认、完成通知带改动文件 |
| [`active/phase12-task-layer-design-2026-12-01/spec.md`](active/phase12-task-layer-design-2026-12-01/spec.md) | Phase 12：任务层需求与功能设计（工具面、审批、沙箱、报告、取消、子代理、恢复；§9 决策已定） |
| [`active/phase13-layered-requirements-design-2026-12-01/spec.md`](active/phase13-layered-requirements-design-2026-12-01/spec.md) | Phase 13：全层需求与功能设计总纲（渠道、呈现、治理、记忆、控制面、端口、运行时、持久化、适配器、调度、观测、评测、配置；P13-A~H 任务清单见同目录 `tasks.md`） |
| [`active/phase14-agent-capability-gaps-2026-12-01/spec.md`](active/phase14-agent-capability-gaps-2026-12-01/spec.md) | Phase 14：Agent 能力补齐（七项必备：系统提示词、Skill 资产、内置工具、上下文工程、Skill 框架、Web 搜索、浏览器；另含 spill、会话搜索、写后验证、prompt caching；任务清单见同目录 `tasks.md`） |
| [`active/phase19-butler-preset-2026-12-16/spec.md`](active/phase19-butler-preset-2026-12-16/spec.md) | Phase 19：管家预设与双轨收敛（命令/工具/提示词/记忆/hook 单一事实源；P19-0~H 见同目录 `tasks.md`，双跑差异见 `diff-report.md`） |
| [`active/phase20-butler-input-coverage-2026-12-16/spec.md`](active/phase20-butler-input-coverage-2026-12-16/spec.md) | Phase 20：管家输入用例与能力缺口规划（150 条语料 + 场景 23 覆盖基线；P0/P1 个人事务与外部只读能力已落地） |
| [`active/phase21-task-layer-input-coverage-2026-12-17/spec.md`](active/phase21-task-layer-input-coverage-2026-12-17/spec.md) | Phase 21：任务层输入覆盖与边界收口（六条边界逐条确认 + 4 项 P12 未落地缺口 G1–G4 已全部落地；语料 `task-layer-cases.ts` 44 条 + 场景 24） |
| [`active/phase22-verification-mechanisms-2026-12-18/spec.md`](active/phase22-verification-mechanisms-2026-12-18/spec.md) | Phase 22：全方位测试验证机制（意图语料矩阵 / 采样判分+体验指标 / 失败回归闭环 / 自适应真人模拟器 四件套；G1–G7 缺口清单；P22-A/B/C/D 已落地） |

其余 `v5-*.md` 为各专题 handoff / proposal / 触发说明，按文件名查阅。

`reference/`（gitignore）由主公维护，不在此索引内。
