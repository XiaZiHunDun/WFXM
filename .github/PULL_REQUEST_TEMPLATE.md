## 关联

<!-- closes #XX / fixes #XX / refs #XX -->

## 变更摘要

<!-- 1-3 句话讲做了什么 -->

## 变更类型

- [ ] feat（新功能）
- [ ] fix（bug 修复）
- [ ] refactor（重构，无行为变化）
- [ ] docs（文档）
- [ ] test（测试）
- [ ] chore（杂项）
- [ ] 🔒 security（安全修复）

## 影响面

- [ ] 触及 §3 边界（domain / adapters / apps）
- [ ] 触及 KNOWN_ENTRY_POINTS（routes/inbound.ts 等）
- [ ] 触及 audit emit（actor 字段）
- [ ] 触及 owner-jargon 文案（用 safeOwnerErrorString 等 helper）
- [ ] 触及 secrets（Secret<T> 包装）

> 💡 如不确定上述某项是否适用，可问 owner。

## 测试与候选证据

- 候选版本 / tag：
- 候选 commit SHA：
- 工作区状态：[ ] clean [ ] dirty（列出文件并说明为何不影响结论；发布 tag 不得 dirty）
- 执行时间 / OS / Node：
- [ ] `pnpm format:check` 通过
- [ ] `pnpm lint` 通过
- [ ] `pnpm typecheck` / `bash scripts/typecheck-gate.sh` 通过
- [ ] `pnpm test:full` 通过（含本变更覆盖）
- [ ] `pnpm acceptance` 或对应场景通过（如触及验收行为）
- [ ] 新增/修改测试覆盖本变更
- 真实模型证据（provider/model、重复次数、任务集、结果、脱敏日志位置；未执行须明确写“未执行”，不得用 mock 冒充）：
- 微信真机 / 故障注入证据（场景、重启/重投/恢复结果、脱敏时间线；未执行须标明限制）：
- 证据索引或失败分类（含历史结果是否属于当前 SHA；不得把“未运行”写成通过）：

## 密钥与隐私检查

- [ ] 未提交 API key/token/二维码/环境密钥，CI 与日志未输出真实值
- [ ] 截图、trace、报告与聊天记录已脱敏，不含完整聊天 ID、owner ID、个人信息或敏感路径
- [ ] 新增 Secrets 只记录名称和“是否存在”，未把真实值传给脚本或命令行

## 风险与回滚

- 风险 / 兼容性 / 数据与迁移影响：
- 回滚步骤（镜像/npm 版本、tag/Release、配置与数据恢复；说明是否需要停服）：
- [ ] 不通过扩大豁免、删除测试或改写历史掩盖失败

## 自检清单

- [ ] commit message 符合 conventional commits（feat/fix/refactor/...）
- [ ] 代码遵循 [docs/architecture/](https://github.com/XiaZiHunDun/WFXM/tree/main/docs/architecture) 已记录的模式
- [ ] 无 hardcoded secrets / credentials
- [ ] 无 console.log / 调试残留
- [ ] [CHANGELOG.md](https://github.com/XiaZiHunDun/WFXM/blob/main/CHANGELOG.md)（如适用）已更新
- [ ] [AGENTS.md](https://github.com/XiaZiHunDun/WFXM/blob/main/AGENTS.md) / [STRUCTURE.md](https://github.com/XiaZiHunDun/WFXM/blob/main/STRUCTURE.md)（如有目录变更）已同步

## 截图 / 录屏

<!-- UI / owner-jargon 文案 / 错误处理可视化等 -->

## 上游同步检查
