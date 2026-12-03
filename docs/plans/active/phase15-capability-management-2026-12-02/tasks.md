# Phase 15 — 任务清单

> 对应设计：[`spec.md`](./spec.md)
> 执行顺序：P15-A → P15-B → P15-C → P15-D。每批完成即跑该批验证，不合并批次提交。
> 约束：不新增第二套审批状态机；不执行第三方代码（P15-D 除外）；所有写操作必须审计。

---

## P15-A 基础设施 + Skill 闭环

### A1 领域模型与策略

- [x] 新增 `packages/domain/src/capability/types.ts`：`CapabilityKind/Source/Scope/Status/Record`、`CapabilityInstallInput`、`CapabilityActor`。
- [x] 新增 `packages/domain/src/capability/manifest.ts`：
  - `parseCapabilityManifest(raw)`：schemaVersion=1、name 正则、kind 与 payload 互斥、`plugin.entry` 在 `allowCodeExecution=false` 时拒绝；
  - `capabilityDigest(manifest, payload)`：`canonicalJson`（复用 `policy-gate.ts` 的排序逻辑，提取为共享函数）+ sha256。
- [x] 新增 `packages/domain/src/capability/policy.ts`：
  - `loadCapabilityPolicy({cwd, env})`：项目文件 > env 文件 > env 单项 > 默认；
  - 解析失败回落默认并返回 `warnings`（fail-closed，不放宽）；
  - `export const DEFAULT_CAPABILITY_POLICY`。
- [x] 新增 `packages/domain/src/capability/index.ts` 导出。
- [x] 单测：`manifest.test.ts`、`policy.test.ts`（含损坏 JSON、未知 kind、超长 name、`../` entry）。

验证：

```bash
pnpm --filter @butler/domain test
pnpm --filter @butler/domain typecheck
```

### A2 存储端口与迁移

- [x] 新增 `packages/ports/src/core/capability-store.ts`：`CapabilityStore`、`CapabilityInstallRequestRecord`。
- [x] 新增 `packages/persistence/src/migrations/0021_capabilities.sql`（内容见 spec §4.3，全部 `IF NOT EXISTS`）。
- [x] `packages/persistence/src/schema.ts` 增加 `capabilityInstalls`、`capabilityRequests`。
- [x] 新增 `packages/persistence/src/capability-store.ts`：`DrizzleCapabilityStore`，jsonb 字段显式 `JSON.parse/stringify` 边界处理。
- [x] 迁移注册：`run-migrations.ts` 加 0021；`migrations-registry.test.ts` 期望列表更新。
- [x] 测试：迁移幂等（跑两遍）、唯一索引冲突、请求状态机 pending→approved/rejected/expired、按 kind/project 过滤。

验证：

```bash
pnpm --filter @butler/persistence test
```

### A3 CapabilityManager（Skill）

- [x] 新增 `packages/runtime/src/capabilities/manager.ts`：
  - `createCapabilityManager({ store, projects, env, logger })`；
  - `requestInstall` 严格按 spec §4.4 第 1–8 步；
  - `approve` 重新校验 digest 后落盘；
  - `enable/disable/uninstall` 走请求表（`requireApproval=true` 时）；
  - `version` 单调递增；写操作串行（进程内 Promise 队列）。
- [x] 新增 `packages/runtime/src/capabilities/installers/skill.ts`：
  - 写 `<project>/.butler/capabilities/<name>/SKILL.md`（临时文件 + rename，0644）；
  - `uninstall` 只删托管目录，`realpath` 必须位于 `.butler/capabilities` 下；
  - digest 漂移检测 → `status="modified"`（不自动禁用，控制台告警）。
- [x] 新增 `packages/runtime/src/capabilities/exposure.ts`（P15-A 只处理 skill 与内置目录；MCP/tool 分支留空返回 `[]`）。
- [x] 新增 `packages/runtime/src/capabilities/noop.ts`：`createNoopCapabilityManager()`（默认 Wiring 用）。
- [x] 修改 `packages/runtime/src/skills/skill-registry.ts`：
  - `SkillRoot` 支持托管根 `<project>/.butler/capabilities/skills`，优先级最高；
  - `SkillRegistryOptions.extraRoots`；
  - `SkillSummary` 增加 `digest`/`managed?: boolean`（不改变既有调用方）。
- [x] 单测：安装→启用→投影可见；禁用后不可见；卸载删文件并撤权；批准前替换文件被拒；路径穿越被拒；漂移标记。

验证：

```bash
pnpm --filter @butler/runtime test
```

### A4 接线与默认关闭

- [x] `apps/api/src/wiring.ts`：`Wiring.capabilities: CapabilityManagerPort`，默认 noop。
- [x] `apps/api/src/bootstrap-wiring.ts`：构造 `DrizzleCapabilityStore` + manager，`await manager.reload()`；关停调用 `dispose()`。
- [x] `apps/api/src/butler-assembly.ts`：
  - `skills` 改为 `(cwd) => manager.skillRegistryFor(cwd)`；
  - 注入 `capabilityTools`（P15-A 返回 `[]`，保留接口）。
- [x] `apps/api/src/butler-extra-tools.ts`：skill 注册表改走 manager；追加 `capability_manage` 工具。
- [x] `apps/api/src/butler-runtime-provider.ts`：
  - `assembly()` 记录 `manager.version`，变化时重建；
  - `preTurn` 最前面调用 `tryCapabilityCommand`（记忆命令规则保持不变）。
- [x] `apps/api/src/capability-commands.ts`：实现 spec §4.7 表格全部语法；未绑定项目时拒绝 install。
- [x] `apps/api/src/capability-tool.ts`：`capability_manage`（list 只读；其余只创建请求）。
- [x] 测试：命令解析、非法参数、未绑定项目、`capability_manage` 不落安装记录、assembly 在 version 变化后重建。

验证：

```bash
pnpm --filter @butler/api test
pnpm typecheck
```

### A5 Owner REST + 控制台（只读 + 安装/启停）

- [x] 新增 `apps/api/src/capability-routes.ts`：实现 spec §4.9 全部路由；每个写操作 `appendAuditEvent`；错误 `safeOwnerError`。
- [x] 新增 `apps/api/src/capability-console.ts`：`GET /console`（HTML）与 `/console.js`；CSP `default-src 'self'`；页面包含「已安装 / 待确认 / 生效策略」三块。
- [x] `apps/api/src/owner-routes.ts`：注册 `registerCapabilityRoutes`。
- [x] 测试：未授权 401、批准/拒绝状态流转、审计字段、XSS 转义（名称来自用户输入）。

验证：

```bash
pnpm --filter @butler/api test
```

### A6 对话闭环验证

- [x] 对话闭环由 `apps/api/src/capability.test.ts` 覆盖：`/能力 安装 skill <path>` → `/确认能力 <id>` → `/能力` → 停用/卸载。
- [x] `scripts/demo-server.ts` 不需要改协议；仅确认 fixture 目录可覆盖。
- [x] 持久化：`packages/persistence/src/capability-store.test.ts` 覆盖写入后重新读取（同 PGlite 库）。

验证（已完成）：

```bash
pnpm typecheck
pnpm test                 # 334 files / 2929 tests 全绿
pnpm smoke:regression:quick --api=http://127.0.0.1:3101  # L0 迁移 21 个 + healthz 通过；/验 因本机无真实模型未跑通
```

**P15-A 退出标准**：spec §5 P15-A；类型检查 + 全量测试通过，迁移 0021 可重复执行。

---

## P15-B MCP 管理

### B1 运行期 MCP supervisor

- [x] `apps/api/src/mcp-bootstrap.ts`：导出 `bootstrapSingleMcpServer`（不改内部逻辑）。
- [x] 新增 `apps/api/src/mcp-supervisor.ts`：
  - `install(serverConfig, { projectId? })`：连接 + 发现 + 命名空间化；
  - `remove(serverId)`：关闭 transport + `revokeScopedGrantsForMcpServer`；
  - `reload()`：按 DB enabled 记录重建；
  - `current(): McpToolBundle`；变更后 `manager.version += 1`。
- [x] `apps/api/src/wiring.ts`：`mcpBundle` 改读 supervisor；保留 `wiring.mcp`（初始快照）兼容。
- [x] 更新读取点：`butler-extra-tools.ts`、`butler-runtime-provider.ts`、`owner-routes/mcp.ts`。

### B2 installer 与策略

- [x] `packages/runtime/src/capabilities/installers/mcp.ts`：校验 transport/URL/stdio 策略/tokenEnv；拒绝私网（`isBlockedMcpHost`）。
- [x] exposure：MCP 工具按项目 scope 启用（supervisor 记录 scope，`wiring.mcpFor(projectId)` 只返回 global + 该项目；管家层只读白名单沿用现状）。
- [x] 卸载：断连 + 撤权 + 记录 `uninstalled`。
- [x] 测试：安装→启用→`mcp_<id>_<tool>` 可见；停用即时消失；私网拒绝；stdio 默认拒绝；重启恢复。

### B3 控制台与冒烟

- [x] 控制台增加 MCP 连接区（mode / serverId / discovered / active grants 数）。
- [x] `/能力 安装 mcp <path|json>` 与附件安装。

验证（已完成）：

```bash
pnpm typecheck
pnpm test        # 335 files / 2934 tests 全绿
```
真机 MCP 连通性需在 `BUTLER_V5_MCP_ENABLED=1` 且配置真实 server 的环境补测。

---

## P15-C Tool pack 与曝光

- [x] `installers/tool-pack.ts`：`include` 全部存在才允许安装；`exclude` 必须属于 include。
- [x] `exposure.ts` 完整实现：layer/scope/delegatable/上限/稳定排序/diagnostics。
- [x] `pi-task-runner.ts`：工具包先与 `snapshot.capabilities` 过滤后的集合求交；回调新增 `restricted` 标记（子代理只暴露 `delegatable` 工具包）。
- [x] 子代理授权：通过 `exposure({ subagent: true })` 实现，只暴露 `delegatable=true` 的工具包。
- [x] 测试：同工具跨项目曝光差异；子代理未授权不可见；上限截断；顺序稳定。
- [x] 回归：两个遗留脚本按旧 Scheme A/JSON Delegate 协议断言，与当前委派工具不兼容，已删除（`smoke-wechat-allowlist-owner.mjs`、`smoke-scheme-b-delegate-allowlist.mjs` 及对应 script）；对应安全覆盖保留在 dev-session-grant / bubblewrap / 委派单测。

---

## P15-D 声明式插件 + 策略编辑 + 远程 registry

> 本批涉及执行第三方代码，**开工前需 Owner 再次确认**。

- [x] `installers/plugin.ts`：`composes` 校验、环检测、依赖必须已安装/启用（曝光侧按依赖展开）。
- [x] `host-api.ts`：`CapabilityPluginContext` v1 + `createDeclarativePluginContext`（注册/释放/命名空间 storage/audit）。
- [ ] 代码插件执行：本轮仅声明式，未实现（需单独批准）。
- [ ] 策略编辑 UI：本轮保持只读（需单独批准）。
- [ ] 远程 registry：本轮未实现（需单独批准）。

> 2026-12-02 P0 复核：暂无远程分发/第三方插件执行的真实需求；三项保持延后。启动任一项目需 Owner 给出范围并做安全评审，不随运维闭环批次实施。
- [x] 测试：`entry` 在关闭时拒绝（domain 单测）；插件依赖/环检测与宿主 API 单测。

---

## P15-E P0 运维闭环（2026-12-02）

- [x] `CapabilityManager.upgrade/rollback`：同 id 重装保留上一版 manifest/digest（Skill 额外保存内容），回滚一步；两步都走请求 + 确认。
- [x] 迁移 `0022_capability_versions.sql` + schema/store 字段：`previous_manifest/previous_digest/previous_content`。
- [x] Owner 详情：`GET /v1/owner/capabilities/:id`（记录、曝光影响、待确认请求、MCP 状态、grants）。
- [x] 列表分页：`limit/offset/total`（limit ≤ 100，默认 50）。
- [x] `McpSupervisor.status()/reconnect()`：保留最近错误；控制台展示状态并提供重连。
- [x] 对话命令：`/能力 升级`、`/能力 回滚`、`/能力 详情`。
- [x] 文档：FEATURES §4、ENV §7.1；冒烟脚本清单见 [`docs/TESTS.md`](../../../TESTS.md) §冒烟巡检。
- [x] 测试：manager 升级/回滚、supervisor 状态/重连、迁移注册。

验证：

```bash
pnpm typecheck
pnpm test
```

---

## 通用验收（每批都要跑）

```bash
pnpm typecheck
pnpm exec eslint <changed files> --max-warnings 0
pnpm test
pnpm smoke:regression:quick
```

- [ ] 不修改既有审批语义（管家 PolicyGate / 任务 PiApprovalPolicy）。
- [ ] 不删除原始转录、不新增第二套记忆。
- [x] 新增 ENV 同步写入 `docs/ENV.md`。
- [ ] 新增迁移可重复执行。
- [ ] 控制台无 `unsafe-inline`，所有输出转义。
