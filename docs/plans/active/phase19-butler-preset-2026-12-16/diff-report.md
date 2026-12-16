# P19-H2 双跑差异报告

> 生成依据：`apps/api/src/butler/shadow-diff.test.ts`（P19-H1 harness）
> 语料：[`butler-command-corpus.ts`](../../../../apps/api/src/butler/__fixtures__/butler-command-corpus.ts) 中 `legacy.stage === "command"` 的 20 条
> 运行环境：2026-12-16，fake model（固定文案，无工具调用），记忆/任务端口为内存实现

## 结论

- 20/20 条语料在 butler 轨都产出非空回复，**无回归**（`regression = 0`）。
- legacy command 轨在同一 harness 下：12 条返回 `null`（P19-A 后这些命令由 preTurn + 注册表拥有，`tryWechatInboundCommand` 不再是它们的入口），8 条返回降级文案（harness 未注入 durable memory / task store）。
- 因此本层能证明的是「butler 轨覆盖完整且不退化」，文案级等价性改由外部契约断言（`inbound-command-registry.test.ts`、`command-help` 相关测试）继续锁定。

## 逐条归因

| 语料 | 归类 | butler 回复 | legacy command 回复 | 结论 |
|------|------|-------------|---------------------|------|
| m-config | butler-only | 好的，我记下了。 | —（null） | 该命令在 preTurn 阶段由渠道命令拥有，legacy 入口不再处理 |
| m-logs | butler-only | 好的，我记下了。 | —（null） | 同上 |
| m-replay | butler-only | 好的，我记下了。 | —（null） | 同上 |
| m-diagnose | butler-only | 好的，我记下了。 | —（null） | 同上 |
| m-weekly | butler-only | 好的，我记下了。 | 周报生成失败：任务存储暂不可用 | legacy 因缺 store 降级；butler 交给 agent，生产由渠道命令处理 |
| m-detail | butler-only | 好的，我记下了。 | 没有找到 task-1 对应的任务或运行记录 | legacy 缺 run 记录；butler 交给 agent |
| m-confirm-memory | butler-only | 好的，我记下了。 | 记忆存储不可用。 | `/确认记忆` 由渠道记忆命令拥有（Q3），未注入 store 时 legacy 降级 |
| p-status | butler-only | 当前项目：WFXM。说「切到 <项目名>」切换。 | —（null） | rule 轨已覆盖，legacy command 不再重复 |
| p-project | butler-only | 已切换到项目 WFXM。 | —（null） | 同上 |
| t-new | butler-only | 已创建任务 task-1（idle），完成后我会汇总改动。 | —（null） | 任务规则已迁入注册表 |
| t-new-slash | butler-only | 已创建任务 task-1（idle），完成后我会汇总改动。 | —（null） | 同上 |
| t-continue-goal | butler-only | 这个会话还没有可继续的任务，可以让我「新建任务：…」。 | —（null） | 同上 |
| t-retry | butler-only | 当前没有可重试的任务。 | —（null） | 同上 |
| t-status | butler-only | 当前没有任务。 | —（null） | 同上 |
| t-list | butler-only | 当前没有任务。 | —（null） | 同上 |
| t-status-id | butler-only | 没有找到任务 task-1，可以说「任务列表」查看项目任务。 | —（null） | 同上 |
| mem-colon | butler-only | 当前没有接入记忆候选队列，这条信息还没有保存。 | 记忆存储不可用。 | **Q3 已决差异**：显式记忆候选化，未注入候选端口时不写 |
| mem-slash | butler-only | 当前没有接入记忆候选队列，这条信息还没有保存。 | 记忆存储不可用。 | 同上 |
| mem-candidates | butler-only | 好的，我记下了。 | 记忆存储不可用。 | 记忆候选列表由渠道命令拥有 |
| mem-correct | butler-only | 好的，我记下了。 | 记忆存储不可用。 | 记忆纠错由渠道命令拥有 |

## 已决差异与待办

1. **Q3 记忆候选化**：`记住：…` 由「直写长期记忆」改为「写候选 + 回执编号」。这是行为变化，不是缺陷；生产链路里 `stageMemory` 已接 durable memory store（`runtime-provider.ts`），wechat 渠道仍由 `memory-commands.ts` 拥有。
2. **Q4 只读放开**：`read_file` / `list_dir` 新增敏感清单、大小上限、工作区逃逸（含 symlink）防护，见 `read-only-tools.test.ts`。
3. **loop 轨对比**：legacy loop 需要完整 RunEngine，已在 `corpus-baseline.test.ts` 覆盖「不抛异常 + 回复非空」；文案级对比在 legacy 下线前不再追加。
4. **legacy 下线范围**：`inbound-butler.ts` / `inbound-llm.ts` 仍被 `schedule-run.ts`（M2b 待办：per-run allowlist）与 `approval-resume.ts`（`stubReply`）引用，因此本次标记 `@deprecated` 而非物理删除；`channel-inbound.ts` 与 `cli-run.ts` 已不再引用它们。删除条件与回滚方式见 `tasks.md` H3/H5。
