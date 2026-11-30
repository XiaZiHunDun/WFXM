# Phase 7 收尾报告：用 WFXM Web 对话驱动真实仓库开发

> 状态：✅ 完成（2026-11-25 启动，2026-11-30 收尾）
> 主文档：[spec.md](spec.md)（逐轮实测记录）｜[tasks.md](tasks.md)（T1–T67 清单）
> 结论：WFXM 已能在真实仓库（LingWen，Next.js + SQLite）上完成「读码 → 改动 → 跑门禁 → 浏览器验证」的闭环；本阶段共修掉 45 项闭环缺陷，并把 LingWen 从半成品推进到可日常写作的产品。

## 1. 验收结果（spec §2 A1–A5）

| # | 验收项 | 结果 | 证据 |
|---|--------|------|------|
| A1 | 修复暴露的 P0 闭环缺陷 | ✅ | F1–F45 全部有单测或 4522 实测；最终全仓 2646 passed / 5 skipped |
| A2 | LingWen 代码由 WFXM Web 对话产出 | ✅ | 所有批次经 `POST /demo/api/chat` 派发；owner 只做只读核查、门禁、curl、Playwright |
| A3 | LingWen `pnpm build` 通过 | ✅ | 最终 14 个静态页 + 36 个 API 路由，clean build exit 0 |
| A4 | 浏览器可用 | ✅ | 书架、三栏工作台、卷分组、批量操作、版本 diff、390px 响应式；最近 AW 12/12 |
| A5 | 阶段报告 | ✅ | spec §6.1–§6.55 + 本文件 |

## 2. LingWen 里程碑（M1–M5 + 产品批次）

| 里程碑 | 内容 | 结果 |
|--------|------|------|
| M1 | 骨架（`src/app` + scripts + build） | 4 个静态页，build 通过 |
| M2 | 数据层（五表 + repo） | `db.js` + `repo.js`，测试 8 passed |
| M3 | API（books/bible/outline/chapters/generate/check/export） | 10 个路由，build 通过 |
| M4 | UI（书架 + 三栏工作台） | 书架/工作台/流式续写/体检可用 |
| M5 | 收口（build + 真实 LLM 烟测 + 浏览器） | 全链路通过 |

M5 之后按批次推进到 AW，累计交付：章节 CRUD/排序/批量、版本历史与 diff、全局搜索与查找替换、导入导出（MD/TXT/DOCX/EPUB/JSON）、写作统计与日历/目标、响应式与编辑器排版、草稿/定稿、流式润色与撤销、卷/分册（设置/分组/批量设卷/整卷改名）、复制书、数据备份等。现状与缺口见 LingWen 仓库 `docs/STATUS.md`。

## 3. WFXM 闭环缺陷修复（45 项，按主题）

| 主题 | 代表编号 | 关键改动 |
|------|----------|----------|
| 委派与子代理生命周期 | F1–F6、F11、F12、F17、F19、F20、F27、F32、F35、F36、F39、F40、F45 | 未知工具自纠、子代理 prompt 重写、任务全文透传、轮次/工具预算、重复派发拦截、失败信封、门禁补跑、完成回复附落盘证据、预算拆分（20 轮 / 40 次工具调用） |
| 工具与编辑能力 | F7、F13–F16、F18、F21–F23、F41 | 工具近似名提示、`read_file` 分页、`edit_file` 增量替换、审批后续跑、`run_command` argv 超时与进程组回收、大文件上限、JSDoc/前端检查清单 |
| 可观测与 Demo | F10、F24、F25、F30 | `GET /demo/api/status`、`/demo/api/messages` 轮询渲染、LLM 超时 env、bot 侧观测补齐 |
| 产品与交互 | F26、F28、F29、F31、F33、F34、F37、F38、F42–F44 | 停止污染演示数据、章节状态、导出格式、错误码与 owner 文案、上下文排除、设定相关性注入等 |

逐条现象、根因、改动与验证命令在 [spec.md](spec.md) §6。

## 4. 验证基线（2026-11-30 复跑）

| 项 | 结果 |
|----|------|
| WFXM `pnpm typecheck` | 通过（全包） |
| WFXM `pnpm test` | 302 文件通过 / 1 skipped；2646 passed / 5 skipped |
| WFXM 验收场景 | 58/58（`_analyze.md` 为生成物，不入库） |
| LingWen `pnpm test` | 218/218 |
| LingWen `pnpm typecheck` / clean build | 通过 / exit 0 |
| 浏览器（人工 Playwright） | 批次 AW 12/12；历史批次均留档在 spec |

## 5. 本阶段收尾清理

- 删除死代码：`findRecentlyCompletedDuplicate`（被 F35 的 `findRecentDuplicate` 取代，已无调用方）、`enrichSubagentDevReply`（只被测试/注释引用，生产统一走 `enrichSubagentDevReplyWithVerify`）。
- 删除生成物：`tests/acceptance/scenarios/_analyze.md` 移出版本库，并加入 `.gitignore`；每次全量验收仍会在本地重新生成。
- 文档收敛：新增本收尾报告；更新 `docs/PROGRESS.md`、`docs/plans/README.md`、`docs/HANDOFF.md`；
  spec §7 的过时边界改为收尾口径。
- 未删除：spec/tasks 的逐轮记录保留，作为缺陷证据与回归索引。

## 6. 遗留与移交（不阻塞收尾）

| 级别 | 项 | 说明 |
|------|----|------|
| P2 | Demo chat 提前返回 | 父代理 Respond 即回 `ok:true`，后台子代理仍在跑；调用方读 `statusUrl`/`workerBusy` 轮询 |
| P2 | 主代理无 `list_files` | 工作区真实工具是 `list_dir`；F7 已给近似名提示，F45 已修正提示词 |
| P2 | `E-LLM-01` 间歇失败 | 上游 DeepSeek 偶发超时/断连；子代理已自动重试一次且不重复写盘，父代理仍可能收到失败信封 |
| P3 | 验收依赖真实 LLM | `_fixtures` 场景可离线跑，但真实仓库闭环仍以 4522 + 真模型为准 |
| P3 | 预算仍是硬上限 | 子代理 40 次工具调用；更大任务应拆需求而非继续抬预算 |

LingWen 侧的产品缺口（鉴权/备份/卷实体化/上下文工程/人物关系与时间线等）已整理在其仓库 `docs/STATUS.md`，不属于 WFXM Phase 7 范围。

## 7. 关闭口径

- 本阶段不再接受新的 F 编号修复；后续 WFXM 问题进入新的阶段计划。
- LingWen 产品迭代继续独立批次推进（卷实体化、人物卡/关系、时间线、上下文工程为优先候选）。
- `spec.md` / `tasks.md` 冻结为历史记录，除非需要补证据，不再追加轮次。
