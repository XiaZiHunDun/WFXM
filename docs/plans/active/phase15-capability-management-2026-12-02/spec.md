# Phase 15 — 能力管理中心（Tool / Skill / MCP / 插件）

> 状态：声明式范围已完成（P15-A/B/C + P15-D 声明式插件）。代码插件、策略编辑、远程 registry 按 Owner 决定延后，需单独批准。
> 日期：2026-12-02
> 定位：让用户通过对话或控制台安装、启用、停用、卸载 tool / skill / MCP / 插件，并把策略、权限、宿主 API、设置入口收敛成一套。
> 前置：
> - [`../phase14-agent-capability-gaps-2026-12-01/spec.md`](../phase14-agent-capability-gaps-2026-12-01/spec.md)（Skill/工具/浏览器能力已落地）
> - [`../phase12-task-layer-design-2026-12-01/spec.md`](../phase12-task-layer-design-2026-12-01/spec.md)（任务层边界）
> - [`../../../../DESIGN.md`](../../../../DESIGN.md)

---

## 0. 一句话结论

WFXM 现在具备「能力执行」，不具备「能力管理」：工具集合硬编码、Skill 只能扫描文件、MCP 只能靠环境变量/manifest 在启动时固定、插件体系不存在、策略与权限分散在管家和任务两套、没有设置入口。

Phase 15 建一个**能力管理中心（Capability Center）**，不重写执行层：

- 新增统一的 `CapabilityManager`（注册、安装请求、审批、启停、卸载、投影）；
- 新增声明式 manifest + 策略文件 + 持久化表；
- 对话入口统一为 `/能力 ...` 与 `capability_manage` 工具，安装类操作必须二次确认；
- 对外只暴露「声明式插件」；任意代码插件默认关闭，单独一批再做；
- 控制台页面由网关直接托管，不新建前端应用。

**推荐的最小闭环**：`P15-A`（基础设施 + Skill 安装/启停/卸载 + 对话 + 控制台）。

---

## 1. 现状盘点（已核对代码）

| 维度 | 现状 | 关键位置 |
| --- | --- | --- |
| tool 管理 | 两套固定集合，无运行期注册/启停/白名单管理。管家层 `makeWeibutlerTools` 固定 13 个；任务层 `createPiNativeTools` 固定 7 个 + `skill` + web/browser + delegate | [tools.ts](file:///home/ailearn/projects/WFXM/apps/api/src/tools.ts#L845-L890)、`packages/runtime/src/execution/pi-native-tools.ts#L711`、`pi-task-runner.ts#L1075-L1105` |
| skill 管理 | 三根目录扫描（项目 `.butler/skills` > `~/.butler/skills` > 内置），只能 `reload()`；无安装/卸载/启用/版本/来源校验 | `packages/runtime/src/skills/skill-registry.ts`、`skill-tool.ts`、`builtin-skills.ts` |
| mcp 管理 | 环境变量 + `BUTLER_V5_MCP_MANIFEST_PATH` 驱动，启动时一次性 `bootstrapMcpTools`；owner API 只有状态查询与撤销授权 | `apps/api/src/mcp-bootstrap.ts`、`mcp-config.ts`、`mcp-manifest.ts`、`owner-routes/mcp.ts` |
| 插件管理 | 不存在。仓库内无 manifest、无宿主 API、无加载器 | — |
| 策略 policies | 只有 `PermissionPolicy` 的硬编码值；无项目级策略文件、无能力安装策略 | `packages/runtime/src/policy-gate.ts#L219-L229`、`packages/domain/src/governance/types.ts` |
| 权限 permissions | 两套并行：管家 `PolicyGate` + ScopedGrant（工具执行），任务层 `PiApprovalPolicy`（env 模式）。能力安装没有权限模型 | `apps/api/src/tool-boundary.ts`、`pi-task-runner.ts#L383-L416` |
| 宿主 API | 无。只有内部 TS 接口 `ToolDefinition` / `AgentTool` / `ButlerToolSpec` | `packages/runtime/src/tool-runtime.ts`、`packages/runtime/src/butler/butler-runtime.ts#L114` |
| 设置 UI | 无。只有 demo 控制台与 CLI；owner HTTP 是最接近控制面的东西 | `scripts/demo-server.ts`、`apps/api/src/owner-routes.ts` |
| 持久化 | 迁移 0001–0020，无 capability 相关表 | `packages/persistence/src/migrations/` |

补充事实（影响设计）：

1. `CapabilityRegistry` 每次执行时由固定工具列表重建（`makeToolExecutor`），不是进程级注册表。
2. `PiTaskRunnerOptions.tools` 是构造期固定；只有 `extraTools` / `skills` 是按任务动态取。
3. 管家 `extraTools` 每轮动态取，但**执行时不经过 `PolicyGate`**，所以「安装」不能做成普通 extra tool 直接执行。
4. `createButlerRuntimeProvider` 的 assembly 只缓存一次（`cached`），MCP 变更后不会自动生效。
5. 子代理能力白名单 `ALLOWED_CAPABILITIES` 是固定元组，新安装工具默认拿不到授权。

---

## 2. 对照 hermes / pi / dsh

| 模式 | 借鉴点 | 在 WFXM 的落法 |
| --- | --- | --- |
| hermes：中央注册表 + toolset 分组 + 多入口（CLI/桌面 Capabilities） | 注册、筛选、管理三层分开；入口统一 | `CapabilityManager` 做唯一注册表；`exposure` 做筛选；`/能力` + owner API + 控制台做入口 |
| hermes：Skill 多来源目录 + 渐进披露 | 目录优先级与按需加载 | 已有，补「安装/来源/版本/启用」 |
| hermes：MCP 配置驱动 + 信任门控 | manifest + consent | 已有，补「运行期增删 + 重新连接」 |
| pi：统一 tool pipeline + exposure 控制模型可见性 | exposure 是策略，不是工具自身属性 | 新增 `CapabilityExposure`，按 layer/project/subject 计算 |
| pi：Agent Skills 规范 | `SKILL.md` + frontmatter | 已有 |
| pi：插件双体系（ExtensionAPI / Chord facet） | 宿主 API 版本化 | 新增 `CapabilityPluginContext`（apiVersion=1），MVP 只允许声明式 |
| dsh：`ctx.tools` / `ctx.skills` 服务化 + 生命周期 | 一切能力有 register/dispose | 统一 `register → enable → disable → uninstall` 生命周期与 `dispose` |
| dsh：mcp-client + mcp-manager 分离 | 连接与治理分离 | 新增 `McpRuntimeSupervisor`，复用现有 bootstrap 单服务器逻辑 |
| dsh：Loader + plugin_manager / plugin_market | 组合与市场 | 声明式组合（P15-C/D）；远程市场不做进 MVP |

---

## 3. 差距与目标

| # | 维度 | 缺什么 | Phase 15 目标 | 批次 |
| --- | --- | --- | --- | --- |
| 1 | tool 管理 | 运行期注册、启停、按项目/子代理曝光 | `tool pack` 声明式清单（选择/重命名内置与 MCP 工具）+ exposure | C |
| 2 | skill 管理 | 安装、来源、版本、启用/停用/卸载、变更检测 | 本地/附件安装到托管目录，digest 检测漂移 | A |
| 3 | mcp 管理 | 运行期增删、重连、按项目启用 | 安装 manifest 片段 → 连接 → 工具命名空间化 → 可卸载 | B |
| 4 | 插件管理 | 整套 | 声明式插件（组合已有能力）；代码插件 opt-in 另行批准 | D |
| 5 | 策略 policies | 项目级策略文件与安装策略 | `.butler/capabilities.json` + env 覆盖，启动/每次变更重载 | A |
| 6 | 权限 permissions | 安装/启用/卸载的审批与审计 | 两阶段安装请求 + 审批 + 审计事件 + 撤销授权 | A |
| 7 | 宿主 API | 无 | `CapabilityPluginContext` v1（声明式阶段先用于内部装配） | D |
| 8 | 设置 UI | 无 | 网关托管 `/v1/owner/capabilities/console` 单页 + REST | A |

---

## 4. 总体设计

### 4.1 分层与不变量

```
对话/控制台/owner API
        ↓
CapabilityManager（唯一写入口，串行化）
   ├─ CapabilityPolicy（能不能装/装多少/从哪装）
   ├─ CapabilityStore（记录 + 安装请求，持久化）
   ├─ Installer（skill / mcp / tool-pack / plugin）
   └─ CapabilityExposure（投影到 butler / task）
        ↓
现有执行层：PolicyGate + ScopedGrant + PiApprovalPolicy + tool-runtime
```

不变量：

1. **安装不等于启用，启用不等于可执行**。安装只落记录与文件；启用才进入投影；真正执行仍走 `PolicyGate`。
2. 所有写操作必须带 `actor`（owner / butler）并写 `audit_events`。
3. 能力名称全局唯一：`id = `${kind}:${name}``；MCP 工具在模型侧命名空间化为 `mcp_<serverId>_<tool>`。
4. 卸载必须撤销该能力相关 ScopedGrant；MCP 断连。
5. 声明式清单不允许携带明文密钥；MCP token 只能引用环境变量名。
6. 托管文件只写在 `<project>/.butler/capabilities/` 与 `<project>/.butler/skills/`，删除前必须 `realpath` 校验在托管目录内。

### 4.2 领域模型（新增 `packages/domain/src/capability/`）

`types.ts`：

```ts
export type CapabilityKind = "tool" | "skill" | "mcp" | "plugin"
export type CapabilityExposure = "butler" | "task" | "both"
export type CapabilityStatus = "enabled" | "disabled" | "modified" | "error" | "uninstalled"

export type CapabilitySource =
  | { readonly kind: "builtin" }
  | { readonly kind: "local"; readonly path: string }
  | { readonly kind: "attachment"; readonly attachmentId: string }
  | { readonly kind: "inline"; readonly content: string }
  | { readonly kind: "registry"; readonly url: string; readonly digest: string }

export type CapabilityScope =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly projectId: string }

export interface CapabilityRecord {
  readonly id: string
  readonly kind: CapabilityKind
  readonly name: string
  readonly version: string
  readonly description: string
  readonly source: CapabilitySource
  readonly scope: CapabilityScope
  readonly status: CapabilityStatus
  readonly exposure: CapabilityExposure
  readonly manifest: CapabilityManifest
  readonly digest: string
  readonly installedAt: string
  readonly updatedAt: string
  readonly installedBy: string
  readonly lastError?: string
}
```

`manifest.ts`：`parseCapabilityManifest(raw: unknown): { ok: true; manifest } | { ok: false; reason }`

```ts
export interface CapabilityManifest {
  readonly schemaVersion: 1
  readonly kind: CapabilityKind
  readonly name: string          // ^[a-z0-9][a-z0-9._-]{1,63}$
  readonly version: string       // semver 形态，仅校验格式
  readonly description: string
  readonly exposure: CapabilityExposure
  readonly delegatable?: boolean // 是否允许子代理通过 capabilities 获得
  readonly permissions?: {
    readonly network?: readonly string[]
    readonly filesystem?: "none" | "workspace-read" | "workspace-write"
  }
  // 四选一，必须与 kind 匹配
  readonly skill?: { readonly entry: string }
  readonly mcp?: {
    readonly serverId: string
    readonly transport: "http" | "sse" | "stdio"
    readonly url?: string
    readonly command?: string
    readonly args?: readonly string[]
    readonly tokenEnv?: string
    readonly tools?: readonly { readonly name: string; readonly risk?: "low" | "medium" | "high" }[]
  }
  readonly tool?: {
    readonly include: readonly string[]
    readonly exclude?: readonly string[]
  }
  readonly plugin?: {
    readonly composes: readonly { readonly kind: CapabilityKind; readonly name: string }[]
    readonly entry?: string   // 仅 P15-D 代码插件使用；P15-A..C 遇见即拒绝
  }
}
```

`policy.ts`：

```ts
export interface CapabilityPolicy {
  readonly version: 1
  readonly enabledKinds: readonly CapabilityKind[]
  readonly install: {
    readonly allowSources: readonly ("local" | "attachment" | "inline" | "registry")[]
    readonly requireApproval: boolean
    readonly maxInstalled: number
  }
  readonly mcp: { readonly allowStdio: boolean; readonly hostAllowlist: readonly string[] }
  readonly skills: { readonly maxBytes: number }
  readonly plugins: { readonly enabled: boolean; readonly allowCodeExecution: boolean }
  readonly exposure: { readonly maxTaskTools: number; readonly maxButlerTools: number }
}
export function loadCapabilityPolicy(input: { cwd: string; env: NodeJS.ProcessEnv }): CapabilityPolicy
```

默认值：`enabledKinds: ["skill","mcp","tool"]`、`allowSources: ["local","attachment","inline"]`、`requireApproval: true`、`maxInstalled: 50`、`allowStdio: false`、`maxBytes: 65536`、`plugins.enabled: false`、`allowCodeExecution: false`、`maxTaskTools: 32`、`maxButlerTools: 16`。

加载顺序：`<project>/.butler/capabilities.json` > `BUTLER_V5_CAPABILITY_POLICY_PATH` 指向文件 > env 单项覆盖 > 默认值。解析失败 **fail-closed**（回落默认值并 warn），不允许静默放宽。

env 覆盖：`BUTLER_V5_CAPABILITY_KINDS`、`BUTLER_V5_CAPABILITY_ALLOW_SOURCES`、`BUTLER_V5_CAPABILITY_MAX_INSTALLED`、`BUTLER_V5_MCP_ALLOW_STDIO`、`BUTLER_V5_PLUGIN_EXECUTION`（`off|on`，默认 off）。

### 4.3 持久化（迁移 0021）

`packages/persistence/src/migrations/0021_capabilities.sql`（幂等）：

```sql
CREATE TABLE IF NOT EXISTS capability_installs (
  id text PRIMARY KEY,
  kind text NOT NULL,
  name text NOT NULL,
  version text NOT NULL,
  scope_kind text NOT NULL,
  project_id text,
  source jsonb NOT NULL,
  manifest jsonb NOT NULL,
  digest text NOT NULL,
  status text NOT NULL,
  exposure text NOT NULL,
  installed_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  last_error text
);
CREATE UNIQUE INDEX IF NOT EXISTS capability_installs_scope_uniq
  ON capability_installs (kind, name, scope_kind, COALESCE(project_id, ''));

CREATE TABLE IF NOT EXISTS capability_requests (
  request_id text PRIMARY KEY,
  action text NOT NULL,          -- install | enable | disable | uninstall
  capability_id text NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  scope_kind text NOT NULL,
  project_id text,
  payload jsonb NOT NULL,
  status text NOT NULL,          -- pending | approved | rejected | expired
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_by text,
  reason text
);
CREATE INDEX IF NOT EXISTS capability_requests_pending_idx
  ON capability_requests (status, created_at);
```

新增端口 `packages/ports/src/core/capability-store.ts`：

```ts
export interface CapabilityStore {
  list(filter?: { kind?: CapabilityKind; projectId?: string; status?: CapabilityStatus }): Promise<readonly CapabilityRecord[]>
  get(id: string): Promise<CapabilityRecord | null>
  upsert(record: CapabilityRecord): Promise<void>
  delete(id: string): Promise<void>
  createRequest(request: CapabilityInstallRequestRecord): Promise<void>
  getRequest(requestId: string): Promise<CapabilityInstallRequestRecord | null>
  listRequests(status?: "pending" | "approved" | "rejected" | "expired"): Promise<readonly CapabilityInstallRequestRecord[]>
  decideRequest(input: { requestId: string; status: "approved" | "rejected" | "expired"; decidedBy: string; reason?: string; now: Date }): Promise<void>
}
```

实现：`packages/persistence/src/capability-store.ts`（Drizzle）+ 测试用 `MemoryCapabilityStore`（放 runtime 测试目录）。迁移注册沿用 `run-migrations.ts`。

### 4.4 CapabilityManager（新增 `packages/runtime/src/capabilities/`）

`manager.ts` 接口（同时导出到 ports，避免 apps/api 依赖 runtime 内部）：

```ts
export interface CapabilityManagerPort {
  readonly version: number
  list(filter?: CapabilityListFilter): readonly CapabilityRecord[]
  get(id: string): CapabilityRecord | null
  requestInstall(input: CapabilityInstallInput, actor: CapabilityActor): Promise<CapabilityRequestOutcome>
  approve(requestId: string, actor: CapabilityActor): Promise<CapabilityInstallOutcome>
  reject(requestId: string, actor: CapabilityActor, reason?: string): Promise<void>
  enable(id: string, actor: CapabilityActor): Promise<void>
  disable(id: string, actor: CapabilityActor): Promise<void>
  uninstall(id: string, actor: CapabilityActor): Promise<void>
  reload(): Promise<void>
  effectivePolicy(): CapabilityPolicy
  mcpBundle(): McpToolBundle
  skillRegistryFor(cwd: string): SkillRegistry
  exposure(input: CapabilityExposureInput): CapabilityExposureResult
  dispose(): Promise<void>
}
```

`requestInstall` 固定流水线（顺序不可调换）：

1. `policy.enabledKinds` 是否包含该 kind；
2. 来源是否在 `install.allowSources`；
3. 解析/归一化 manifest（kind 必须匹配、字段互斥）；
4. `digest = sha256(canonicalJson(manifest) + payload)`（skill 附正文）；
5. 名称合法性 + 与现有记录冲突检查（同 scope 同名 → 拒绝，除非先卸载）；
6. scope 授权：`project` 必须在 `projects` 映射内；非 owner actor 只能操作自己会话绑定项目；
7. kind 专属校验：
   - skill：`entry` 相对路径，`resolveInsideWorkspace` + `realpath`，文件存在、≤ maxBytes、`parseSkillFile` 通过；
   - mcp：`hostAllowlist` 与 `isBlockedMcpHost` 复用；`stdio` 需 `policy.mcp.allowStdio`；`tokenEnv` 只能是合法环境变量名；
   - tool：`include` 每一项必须在当前能力目录中真实存在；
   - plugin：`entry` 非空 → 直接拒绝（P15-D 才放开）；`composes` 必须可解析、无环；
8. 写入 `capability_requests`（`pending`，TTL 取 `resolveApprovalTtlMs`），**不落安装记录**。

`approve`：

1. 取请求，校验 `pending` 且未过期（过期置 `expired`）；
2. 重新执行 1–7（防批准前文件被替换），digest 不一致 → 拒绝并审计；
3. 执行 installer 落盘/落库；
4. `upsert` 记录 `status=enabled`（沿用安装时的 exposure）；
5. 审计 `capability.installed`；
6. `version += 1`，通知订阅者。

`enable/disable/uninstall`：同样走「请求 → 批准」两阶段（`requireApproval=true` 时）；`disable` 立即从投影移除；`uninstall` 额外做 4.1 第 4 条。

installer（`capabilities/installers/`）：

- `skill.ts`：写 `<project>/.butler/capabilities/<name>/SKILL.md`，并软链/复制到 `.butler/skills/<name>`？**决策：不复制两份**。技能注册表新增托管根 `.butler/capabilities/skills`（优先级最高），避免与用户手写目录混淆。
- `mcp.ts`：调用 `McpRuntimeSupervisor.install(serverConfig)`；不写文件。
- `tool-pack.ts`：只落记录，供 exposure 使用。
- `plugin.ts`：P15-A..C 只做声明式组合（展开 composes）。

### 4.5 曝光（exposure）

`capabilities/exposure.ts`：

```ts
export interface CapabilityExposureInput {
  readonly layer: "butler" | "task"
  readonly projectId?: string
  readonly cwd?: string
  readonly subject: string
  readonly ownerSubject: string
  readonly channelKind?: ChannelKind
}
export interface CapabilityExposureResult {
  readonly tools: readonly AgentTool[]
  readonly butlerTools: readonly ButlerExtraTool[]
  readonly diagnostics: readonly string[]
}
```

规则：

1. 只投影 `status=enabled` 且 scope 匹配（global 或当前 project）的能力；
2. `exposure` 与 layer 匹配（`butler`/`task`/`both`）；
3. 管家层只投只读工具；写/命令类一律拒绝（与 Phase 10 一致）；
4. 子代理：`record.snapshot.capabilities` 过滤应用到**全部**工具；安装工具只有 `delegatable: true` 且名称在授权列表内才可见；
5. 数量上限：`exposure.maxTaskTools` / `maxButlerTools`，超出按名称排序截断并记 diagnostic；
6. 顺序确定（按 id 排序），保证 prompt cache 稳定；
7. 每次投影都返回 diagnostics，写入 trace（`capability:filtered:<n>`），不投给模型。

### 4.6 接线（精确改动点）

| 文件 | 改动 |
| --- | --- |
| `packages/ports/src/core/capability.ts`（新增） | `CapabilityManagerPort`、actor、filter、outcome 类型 |
| `packages/runtime/src/capabilities/index.ts`（新增） | 对外导出 manager/installers/exposure |
| `packages/runtime/src/skills/skill-registry.ts` | `SkillRoot` 增加托管根 `<project>/.butler/capabilities/skills`（最高优先级）；`SkillRegistryOptions` 增加 `extraRoots?: readonly SkillRoot[]` |
| `packages/runtime/src/execution/pi-task-runner.ts` | `PiTaskRunnerOptions` 增加 `capabilityTools?: (input: { cwd; taskId; projectId? }) => readonly AgentTool[]`；`toolsFor` 在 `extraTools` 之后合并，并对合并结果统一应用 capabilities 过滤 |
| `apps/api/src/wiring.ts` | `Wiring` 增加 `capabilities: CapabilityManagerPort`；`makeWiring` 默认 no-op manager（`packages/runtime/src/capabilities/noop.ts`） |
| `apps/api/src/bootstrap-wiring.ts` | 构造 `CapabilityStore` + `CapabilityManager`（`await`），注入 `Wiring`；`dispose` 挂到关停钩子 |
| `apps/api/src/butler-extra-tools.ts` | 注入 manager：① 追加 `exposure({layer:"butler"})`；② 追加 `capability_manage` 工具（见 4.7）；③ skill 注册表改走 `manager.skillRegistryFor(root)` |
| `apps/api/src/butler-assembly.ts` | 把 manager 的 `capabilityTools` 注入 `PiTaskRunner`；`skills` 改走 manager |
| `apps/api/src/butler-runtime-provider.ts` | `assembly()` 比对 `manager.version`，变化则重建（替换当前永久缓存）；`preTurn` 最前面调用 `tryCapabilityCommand` |
| `apps/api/src/owner-routes.ts` | 注册 `registerCapabilityRoutes` |
| `apps/api/src/mcp-bootstrap.ts` | 导出 `bootstrapSingleMcpServer` 供 supervisor 复用（仅导出，不改行为） |
| `apps/api/src/owner-routes/mcp.ts`、`butler-runtime-provider.ts` | MCP 读取从 `wiring.mcp` 改为 `wiring.capabilities.mcpBundle()`（保留 `wiring.mcp` 兼容） |

### 4.7 对话入口

新增 `apps/api/src/capability-commands.ts`：`tryCapabilityCommand(args): Promise<{ reply: string; traces: string[] } | null>`

语法（中英别名）：

| 输入 | 行为 |
| --- | --- |
| `/能力` / `/cap` | 列出已安装能力（id/kind/status/scope/exposure） |
| `/能力 安装 <kind> <path>` | 发起安装请求 |
| `/能力 安装 skill <name>` + 附带附件 | 从附件安装 |
| `/能力 启用/停用/卸载 <id\|name>` | 发起对应请求 |
| `/能力 请求` | 列出 pending 请求 |
| `/确认能力 <requestId>` / `/拒绝能力 <requestId>` | 审批 |
| `/能力 策略` | 展示当前生效策略（只读） |

规则：

- 该命令优先级高于 `matchButlerRule`，在 `preTurn` 最前面拦截（参考现有 `CHANNEL_MEMORY_COMMAND` 的绕过方式）；
- 未绑定项目时，安装类命令要求先 `/项目 <name>`，或显式 `--global`；
- 安装/启停/卸载一律返回「已生成请求 <id>，回复 /确认能力 <id> 生效」，不直接执行；
- 所有请求/审批写审计。

同时新增管家工具 `capability_manage`（`apps/api/src/capability-tool.ts`）：

- `actions`: `list`（只读，直接执行）、`install` / `enable` / `disable` / `uninstall`（只创建请求，返回确认提示）；
- 描述里写清「不能绕过确认」；
- 工具本身不执行安装，避免管家 extra tool 绕过 `PolicyGate`。

### 4.8 宿主 API（P15-D）

`packages/runtime/src/capabilities/host-api.ts`：

```ts
export interface CapabilityPluginContext {
  readonly apiVersion: 1
  readonly plugin: { readonly name: string; readonly version: string }
  readonly tools: { register(spec: HostToolSpec): () => void }
  readonly skills: { register(def: HostSkillDefinition): () => void }
  readonly mcp: { registerServer(config: HostMcpServerConfig): () => void }
  readonly log: { info(msg: string): void; warn(msg: string, extra?: unknown): void }
  readonly storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  readonly audit: { emit(action: string, detail: Record<string, unknown>): Promise<void> }
}
```

MVP 边界：

- P15-A..C 不执行任何第三方代码；`CapabilityPluginContext` 只用于内部装配测试；
- P15-D 才允许 `plugins.enabled=true` + `allowCodeExecution=true`；执行进程走 `child_process` + `bubblewrap`（沿用 `resolveSandboxProfile`），默认 deny 网络，`resourceLimits` 必填；
- 插件只能通过 host API 注册，不允许 `require` 任意模块（宿主侧白名单 + `--experimental-permission` 可选）。

### 4.9 设置 UI

新增 `apps/api/src/capability-routes.ts` + `apps/api/src/capability-console.ts`：

| 路由 | 说明 |
| --- | --- |
| `GET /v1/owner/capabilities` | 列表（支持 kind/status/project 过滤） |
| `GET /v1/owner/capabilities/requests` | pending 请求 |
| `POST /v1/owner/capabilities/requests` | 发起 install/enable/disable/uninstall |
| `POST /v1/owner/capabilities/requests/:id/approve` | 批准 |
| `POST /v1/owner/capabilities/requests/:id/reject` | 拒绝 |
| `PATCH /v1/owner/capabilities/:id` | `{ status: "enabled" \| "disabled" }`（内部走 request） |
| `DELETE /v1/owner/capabilities/:id` | 卸载（内部走 request） |
| `GET /v1/owner/capabilities/policy` | 生效策略（只读） |
| `GET /v1/owner/capabilities/console` | 单页控制台 HTML |
| `GET /v1/owner/capabilities/console.js` | 控制台脚本（独立文件，CSP 不用 `unsafe-inline`） |

要求：全部 `ownerAuthorized`；所有写操作 `appendAuditEvent`；错误走 `safeOwnerError`；subject 走 `isAllowedSubject`；控制台响应头 `Content-Security-Policy: default-src 'self'`。

---

## 5. 分阶段实施

### P15-A（最小闭环，必须先做）

1. domain：types / manifest / policy + 单测；
2. ports：`CapabilityStore`；
3. persistence：迁移 0021 + Drizzle store + 迁移幂等测试；
4. runtime：`CapabilityManager` + skill installer + noop manager + exposure（只处理 skill 与内置目录）；
5. api：wiring/bootstrap 注入、`/能力` 命令、`capability_manage`、owner REST、控制台页面；
6. 审计与审批：`capability.install_requested/approved/rejected/installed/enabled/disabled/uninstalled`。

退出标准：对话里安装一个本地 Skill → `/确认能力` → 任务层 `skill` 工具能看到 → 卸载后消失；重启后记录仍在；无项目时不误装到全局。

### P15-B（MCP）

1. `McpRuntimeSupervisor`（apps/api/src/mcp-supervisor.ts）：`install/remove/reload/current`，复用 `bootstrapSingleMcpServer`；
2. MCP installer + 命名空间化 + 只读白名单 + 按项目启用；
3. 卸载断连 + `revokeScopedGrantsForMcpServer`；
4. 控制台显示 server 状态与 grants 数；
5. 冒烟：`pnpm smoke:mcp` 保持通过。

退出标准：对话安装一个 http MCP server → 确认 → 任务层出现 `mcp_<id>_<tool>`；停用后立即消失；重启后自动恢复；私网/回环地址按现有策略拒绝。

### P15-C（Tool pack）

1. tool-pack installer 校验 `include` 全部存在；
2. exposure 支持 include/exclude、per-project、`delegatable`；
3. 子代理能力白名单动态化（`piToolNamesForCapabilities` 接受 installed names）；
4. 控制台支持启停 per-project。

退出标准：同一工具在不同项目曝光不同；子代理拿不到未授权工具；相关既有冒烟不回归（已废弃的 Scheme A 脚本除外）。

### P15-D（插件 + 策略编辑 + 远程）

1. 声明式插件组合（composes 展开、环检测）；
2. `CapabilityPluginContext` v1 + 子进程沙箱（默认关闭）；
3. 策略编辑（写 `.butler/capabilities.json`，仍需审批）；
4. 远程 registry：下载 → digest 固定 → 安装请求（不自动执行）。

退出标准：代码插件默认不可用；显式开启后受沙箱与资源限制；策略变更可审计可回滚。

---

## 6. 安全与风险

| 风险 | 处置 |
| --- | --- |
| 恶意 Skill（提示注入/超大文件/路径穿越） | 只接受托管目录；`realpath` 校验；大小上限；frontmatter 校验；内容展示给用户确认 |
| MCP SSRF / 私网探测 | 复用 `isBlockedMcpHost`、parse-time + fetch-time DNS 复检；stdio 默认禁用 |
| MCP token 泄露 | manifest 只存 `tokenEnv`；日志与 API 响应脱敏 |
| 安装即执行 | 两阶段请求 + 审批 + 审计；批准时重算 digest |
| 插件任意代码 | 默认关闭；P15-D 子进程 + bubblewrap + 网络默认 deny + 资源上限 |
| 能力膨胀拖垮上下文 | `maxTaskTools` / `maxButlerTools`；按 id 稳定排序；超限记录 diagnostics |
| 多进程并发写 | 管理进程内串行队列；文档声明「网关单写者」；DB 唯一索引兜底 |
| 卸载残留授权 | 卸载统一撤销 ScopedGrant；MCP 断连；审计记录 |
| 名称冲突/覆盖内置 | `id` 唯一；同名跨 scope 允许但不覆盖；内置能力不可卸载 |

---

## 7. 非目标

- 不做远程能力市场（P15-D 仅预留 registry 字段）；
- 不做文件监听热加载（保持显式 `reload` / version 变更重建）；
- 不引入第二套审批状态机（安装请求独立表，但复用 TTL 与审计）；
- 不允许安装裸 npm/pip 包或执行任意 shell 安装脚本；
- 不改管家只路由、任务层唯一执行的边界；
- 不把控制台做成独立前端工程。

---

## 8. 验收与验证

### 8.1 必跑

```bash
pnpm typecheck
pnpm exec eslint <changed files> --max-warnings 0
pnpm test
pnpm smoke:regression:quick
pnpm smoke:mcp          # P15-B 起
pnpm smoke:wechat-commands
pnpm test:e2e:demo      # 新增能力管理场景
```

### 8.2 新增测试

- domain：manifest 四类互斥、名称校验、digest 稳定、策略加载失败 fail-closed；
- persistence：迁移幂等、唯一索引冲突、请求状态机（pending→approved/rejected/expired）；
- runtime：installer 路径穿越拒绝、批准前文件被替换检测、uninstall 撤权、exposure 排序与上限、子代理过滤；
- api：owner 路由鉴权/审计、`/能力` 命令解析、`capability_manage` 不直接执行；
- 安全：私网 MCP 拒绝、stdio 默认拒绝、plugin entry 在关闭时拒绝。

### 8.3 Demo E2E 场景（新增）

1. `/能力 安装 skill ./skills/code-review` → 得到 request id；
2. `/确认能力 <id>` → 列表出现 `skill:code-review`；
3. 任务层对话触发 `skill` 工具 → 返回正文；
4. `/能力 停用 skill:code-review` → 再触发时目录里没有；
5. 重启 gateway → 记录与状态保持；
6. `/能力 卸载 skill:code-review` → 文件删除且记录 `uninstalled`。

---

## 9. 待 Owner 确认（默认值已选，可直接批准）

| # | 问题 | 默认决策 |
| --- | --- | --- |
| Q1 | MVP 安装来源 | 本地路径 + 会话附件 + 内联文本；远程 registry 推迟 |
| Q2 | 默认 scope | 当前项目；显式 `--global` 才全局 |
| Q3 | 插件代码执行是否进 P15 | 否，P15 只做声明式；代码执行单列 P15-D 并需再次批准 |
| Q4 | 对话命令命名 | `/能力`（英文别名 `/cap`） |
| Q5 | 设置 UI 形态 | 网关托管单页 + REST；不新建前端应用 |
| Q6 | 审批复用方式 | 独立 `capability_requests` 表，复用审批 TTL 与审计；不复用 ScopedGrant |
| Q7 | Tool 安装语义 | 只做「声明式工具包」（选择/重命名/曝光），不安装新代码 |

如无异议，回复「批准 Phase 15」即可进入 `tasks.md` 执行；若某项要改，直接指出编号。

---

## 10. 参考

- 现有工具装配：[tools.ts](file:///home/ailearn/projects/WFXM/apps/api/src/tools.ts#L845-L890)、[pi-native-tools.ts](file:///home/ailearn/projects/WFXM/packages/runtime/src/execution/pi-native-tools.ts#L711-L760)、[pi-task-runner.ts](file:///home/ailearn/projects/WFXM/packages/runtime/src/execution/pi-task-runner.ts#L1075-L1105)
- Skill：[skill-registry.ts](file:///home/ailearn/projects/WFXM/packages/runtime/src/skills/skill-registry.ts)、[skill-tool.ts](file:///home/ailearn/projects/WFXM/packages/runtime/src/skills/skill-tool.ts)
- MCP：[mcp-bootstrap.ts](file:///home/ailearn/projects/WFXM/apps/api/src/mcp-bootstrap.ts)、[mcp-config.ts](file:///home/ailearn/projects/WFXM/apps/api/src/mcp-config.ts)、[owner-routes/mcp.ts](file:///home/ailearn/projects/WFXM/apps/api/src/owner-routes/mcp.ts)
- 策略/权限：[policy-gate.ts](file:///home/ailearn/projects/WFXM/packages/runtime/src/policy-gate.ts#L219-L229)、[tool-boundary.ts](file:///home/ailearn/projects/WFXM/apps/api/src/tool-boundary.ts)
- 装配：[butler-assembly.ts](file:///home/ailearn/projects/WFXM/apps/api/src/butler-assembly.ts)、[butler-runtime-provider.ts](file:///home/ailearn/projects/WFXM/apps/api/src/butler-runtime-provider.ts)、[bootstrap-wiring.ts](file:///home/ailearn/projects/WFXM/apps/api/src/bootstrap-wiring.ts)

---

## 11. 附录：参考实现复用评估（2026-12-02）

四个参考仓库均为 MIT，可拷贝，但必须保留版权声明。`prime-agent` 未提供本地路径，未评估。

### 11.1 可直接拷贝（pi，改造成本低）

| 文件 | 内容 | 落法 |
| --- | --- | --- |
| `pi/packages/mcp/src/naming.ts` | MCP 工具名清洗、64 字符 hash 后缀、命名冲突规避 | 仅借鉴冲突处理；前缀保持我们的 `mcp_<server>_<tool>` |
| `pi/packages/mcp/src/output-limit.ts` | 中间截断 + 首尾保留 + 完整输出落盘 | 适配为 `truncateMcpOutput(text): { text; truncated }`，用于 MCP/tool pack 结果 |
| `pi/packages/mcp/src/config.ts` | `mcpServers` schema（stdio/http、env/cwd/headers/timeout） | 只补字段到我们的 manifest；连接解析仍用 `mcp-config.ts` |
| `pi/packages/mcp/src/input-schema.ts` | MCP inputSchema → 工具参数 | 我们已有 `mcp-tools.ts`，仅在有缺口时补 |

拷贝文件统一放 `packages/runtime/src/capabilities/vendor/` 或 `apps/api/src/vendor/`，并附 `NOTICE`（来源仓库、原路径、MIT）。

### 11.2 可适配复用（借设计，不整文件抄）

| 来源 | 借什么 | 限制 |
| --- | --- | --- |
| `pi/packages/mcp/src/client.ts` | 连接状态机、`close/dispose`、断线处理 | 600+ 行，与现有 adapters 的 transport 重叠；只取状态机思路 |
| `opencode/packages/core/src/mcp/index.ts` | `add/remove/reconnect` 服务接口形状 | Effect/Bun 绑定 |
| `deepseek-harness/packages/mcp/mcp-manager` | **P15-B 蓝本**：配置 + 注册两来源 reconcile、状态表、restart/probe | Cordis Service 绑定 |
| `deepseek-harness/packages/core/tools` | 作用域 `allow/deny`、调用分类、拒绝策略 | Cordis + Effect |
| `opencode/packages/core/src/config/plugin/policy.ts` | `mcp.use` / `skill.use` / `tool.use` wildcard 匹配 | 可抽出纯匹配函数 |
| `pi/packages/coding-agent/src/core/extensions/types.ts` | `ExtensionAPI` 注册面（tool/provider/command/event） | 1600+ 行且绑定 pi 运行时；只作为宿主 API 形状参考 |
| `hermes-agent/tools/mcp_tool_registration.py` | `trust: full/untrusted`、per-tool `readOnlyHint` | Python；建议补 `readOnly` 字段 |
| `hermes-agent/tools/skill_manager_tool.py` | Skill 安装前安全扫描 | Python；作为检查清单 |
| `deepseek-harness/packages/client/ui-plugin-manager` | 管理页数据模型（已安装/可选/配置/状态） | 前端框架绑定 |

### 11.3 不适用

- opencode 工具运行时与 `permission/saved.ts`：Bun/Effect + 自有 config。
- hermes `tools/registry.py`、`plugins/plugin_loader.py`：Python 模块发现，仅借「AST 扫描 + toolset 分组」思路。
- 任何 UI 组件：分别绑定 TUI / Solid / React，重写成本低于移植。

### 11.4 对后续批次的落地

- **P15-B**：supervisor 按 dsh 的 reconcile 模型自写；连接/发现/命名仍复用现有 `bootstrapSingleMcpServer` + `mcp-tools`；补 `readOnly` 字段（hermes）。
- **P15-C**：exposure 借 opencode wildcard + dsh 作用域语义。
- **P15-D**：宿主 API 以 pi `ExtensionAPI` 为形状参考；控制台信息结构参考 dsh 管理页；不拷贝代码。
