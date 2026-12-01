# Phase 11 — 任务并发模型与 detached 默认：任务清单

> 依据：[`spec.md`](./spec.md)（2026-12-01 已批准）
> 状态：已完成
> 验证：`pnpm typecheck`、改动文件 `eslint --max-warnings 0`、`pnpm test`

---

## A. 契约与文档

| 完成 | ID | 任务 | 文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | A1 | 任务引用增加 `changedFiles`，新增准入错误契约 | `packages/ports/src/core/butler-task.ts` | `ButlerTaskAdmissionError` 可区分 `project-busy` / `global-limit` |
| [x] | A2 | 任务快照增加 `changedFiles` | `packages/ports/src/core/pi-task-session.ts` | 跨轮次可累计 |
| [x] | A3 | ENV 与索引文档 | `docs/ENV.md`、`docs/plans/README.md` | 两个新变量可检索 |

---

## B. 执行层并发

| 完成 | ID | 任务 | 文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | B1 | 调度锁改为按项目 FIFO + 全局上限 | `pi-task-runner.ts` | 不同项目可并行；同项目串行；默认上限 2 |
| [x] | B2 | runner 透传 projectId | `pi-task-runner.ts` | `runExclusive` 使用任务所属项目 |
| [x] | B3 | 轮次结束持久化 `changedFiles` | `pi-task-runner.ts` | write/edit 成功路径被记录，失败轮次保留已成功改动 |

---

## C. 准入层

| 完成 | ID | 任务 | 文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | C1 | 适配器同步准入与释放 | `pi-task-adapter.ts` | 同项目/超上限立即拒绝；settle 后释放 |
| [x] | C2 | 覆盖 `start/continue/retry/approve` | `pi-task-adapter.ts` | 所有轮次入口一致准入 |
| [x] | C3 | 近同时幂等 start | `pi-task-adapter.ts` | 同消息只创建一个任务，另一个返回 running |
| [x] | C4 | `changedFiles` 相对路径暴露 | `pi-task-adapter.ts` | `toRef` 输出去重相对路径 |

---

## D. 管家层

| 完成 | ID | 任务 | 文件 | 验收 |
| --- | --- | --- | --- | --- |
| [x] | D1 | 准入改为按项目 | `butler-runtime.ts` | A 项目 running 不阻塞 B 项目 |
| [x] | D2 | 准入错误转明确中文 | `butler-runtime.ts` | `start/quality/continue/retry/approve` 均有明确提示 |
| [x] | D3 | detached 默认开启 | `butler-runtime-provider.ts`、`env-util.ts` | 缺省为开，`0` 关闭 |
| [x] | D4 | 并发上限解析 | `butler-assembly.ts` | `resolveMaxConcurrentTasks` 默认 2、非法回退 |
| [x] | D5 | 通知增强 | `butler-inbound.ts` | 含项目、任务前 8 位、改动文件 |

---

## E. 测试

| 完成 | ID | 任务 | 文件 |
| --- | --- | --- | --- |
| [x] | E1 | 适配器并发准入测试 | `pi-task-adapter.test.ts` |
| [x] | E2 | runner 并行/串行测试 | `pi-task-runner.test.ts` |
| [x] | E3 | 管家按项目准入测试 | `butler-runtime.test.ts` |
| [x] | E4 | 通知格式测试 | `butler-inbound.test.ts` |
| [x] | E5 | 并发上限解析与布尔开关测试 | `butler-assembly.test.ts`、`env-util.test.ts` |

---

## F. 完成定义（DoD）

- [x] 不同项目任务可并行（默认上限 2），同项目第二个任务明确拒绝。
- [x] detached 默认开启，可用 `BUTLER_V5_DETACHED_TASKS=0` 关闭。
- [x] 近同时 `start_task` 不会双双通过准入。
- [x] 完成/失败通知含项目、任务标识、改动文件。
- [x] 子代理委派在按项目串行下仍正常。
- [x] typecheck / eslint / 全量测试全绿。
