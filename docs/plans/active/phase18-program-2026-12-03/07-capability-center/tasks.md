# P18-7 能力中心 P1：任务清单

状态：已完成（代码插件执行不实施）  
日期：2026-12-03

## 已完成

- [x] T1 策略编辑：`CapabilityManager.updatePolicy` 严格校验（任一 warning 即拒绝），原子写入并热重载。
- [x] T2 策略回滚：写入前保留 `.bak`，`rollbackPolicy` 恢复上一版。
- [x] T3 Owner API：`PUT /v1/owner/capabilities/policy`、`POST /v1/owner/capabilities/policy/rollback`。
- [x] T4 控制台策略区从只读改为可编辑，带 JSON 解析与校验错误提示。
- [x] T5 远程 registry 索引：`GET /v1/owner/capabilities/registry?url=`，仅 https、host 白名单（`BUTLER_V5_CAPABILITY_REGISTRY_HOSTS`）、大小/超时限制。
- [x] T6 registry 摘要校验：manifest 重算 digest 与 `pinned digest` 不一致的条目进入 rejected。
- [x] T7 `CapabilityInstallInput.expectedDigest`：安装/升级时摘要不匹配直接拒绝。
- [x] T8 单测：策略保存/非法拒绝/回滚/非 Owner、registry 校验与拉取、digest 不匹配拒绝安装。
- [x] T9 `pnpm typecheck`、`pnpm lint`、定向测试、`tests/architecture`、全量 `pnpm test`。

## 决策：不实施

- [x] 代码插件执行：2026-12-03 决定不实施，`plugins.allowCodeExecution` 保持关闭。
  声明式插件仅做依赖组合校验；外部能力统一走 MCP + bwrap 子进程沙箱。
  后续如确需进程内扩展，需单独立项做 threat model 与安全评审。

## 说明

- registry 只做索引发现与摘要校验，不自动安装、不执行远程代码。
- 策略文件优先级与 `loadCapabilityPolicy` 一致：项目 `.butler/capabilities.json` > `BUTLER_V5_CAPABILITY_POLICY_PATH`。
