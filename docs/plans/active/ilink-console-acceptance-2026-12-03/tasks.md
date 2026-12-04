# 修复任务清单

- [x] T1 D1-1：扩展任务端口/快照/适配器，落库 `userId`，`toRef` 回填。
- [x] T2 D1-2：ButlerRuntime `/切换` 后更新会话项目，任务锁启动项目。
- [x] T3 D1/F2-3：审批候选按 owner 跨项目解析，支持序号；归属校验放行同 owner。
- [x] T4 D1-4：wechat legacy `tryPiTaskApproval` 改为全量扫描 + owner 过滤。
- [x] T5 D2：`/记忆` 严格 `project:<active>` 过滤，删除全量回退。
- [x] T6 D3：extra tool 失败标记 + `send_wechat_file` 失败覆盖最终回复。
- [x] T7 D4：图像/语音/视频产物保存写入 `projectId`，任务工具透传项目。
- [x] T8 单测：runtime 审批/失败回复、adapter userId、memory 隔离、media projectId。
- [x] T9 定向验收：S6、S9/S10、M1/M3/M5/M6/M7/M8、F2。
- [x] T10 全量验收 + 更新 validation-plan 第 9 节 + typecheck/ESLint/pnpm test。

## 验收判定

- S6：`alpha/notes/task-a.txt` 存在且内容含 `alpha-task`；`beta/notes/task-a.txt` 不存在。
- S9：beta `/记忆` 不出现 WFXM/alpha 记忆。
- S10：`/v1/owner/artifacts` 中生成物 `projectId` 非 null。
- M1/M3/M5/M6/M7/M8：失败时回复含可读失败原因，成功时卡片与上传一致。
- F2：两任务暂停时裸「确认」给编号；`确认 1` 只推进第 1 个。
