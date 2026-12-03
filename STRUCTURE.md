# 仓库目录与模块划分

> **更新**：2026-12-03 | **读者**：Owner、贡献者、Agent
> **定位**：本文是**仓库目录与模块边界**的 SSOT；文档分层见 [`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md)。
> **目标架构**：[`DESIGN.md`](DESIGN.md)｜**当前生产调用链**：[`docs/architecture/v5-production-architecture-2026-08.md`](docs/architecture/v5-production-architecture-2026-08.md)
> `reference/` 为主公维护的外部对照标本区（gitignore），整理时不修改。

## 1. 目录树

```text
WFXM/
├── apps/api/                 # 网关与装配：src/{bootstrap,http,wechat,task,mcp,butler,project,memory,observability,dev,acceptance}/
├── cli/                      # 运维 CLI：start、wechat-login、sandbox 预检与探测
├── packages/
│   ├── domain/               # 纯领域类型与治理策略（零 I/O）
│   ├── ports/                # Port 接口定义
│   ├── adapters/             # LLM、微信、沙箱、存储等外部适配
│   ├── runtime/              # 管家循环、Run 引擎、策略门、任务执行
│   └── persistence/          # 运行时存储、事件桥、数据库迁移
├── vendor/pi-agent/          # vendored agent core（loop / 状态 / 工具钩子）
├── tests/                    # 跨模块测试分层：architecture/contracts/acceptance/e2e/eval
├── scripts/                  # acceptance / cutover / eval / ai_guard 与本地工具
├── config/                   # LLM 夹具、OpenAPI、MCP manifest、项目与调度配置
├── tools/                    # 覆盖率、死代码、待办盘点等工具产物
├── docs/                     # 架构、ADR、部署、计划、模板
├── projects/                 # 试点与用户项目工作区（每个项目独立）
├── logs/                     # 运行日志（仅 .gitkeep 入库，*.log 忽略）
├── .github/workflows/        # CI 与发布工作流
├── playwright-report/        # Playwright 报告（产物，忽略）
└── test-results/             # Playwright 结果（产物，忽略）
```

隐藏目录：`.github/`（CI）、`.claude/` `.cursor/`（Agent 规则）、`.butler/`（本地运行态，忽略）、`.scratch/`（临时，忽略）。

## 2. 模块职责与依赖方向

### 2.1 包依赖（单向，禁止反向）

```text
packages/domain  ←  packages/ports  ←  packages/adapters
                          ↑          ←  packages/persistence
                          │
                    packages/runtime  ←  vendor/pi-agent
                          ↑
                      apps/api  ←  cli
```

| 模块                   | 职责                            | 允许依赖                         | 禁止                                        |
| ---------------------- | ------------------------------- | -------------------------------- | ------------------------------------------- |
| `packages/domain`      | 领域类型、治理策略              | 无项目包                         | 任何 I/O、任何其他包                        |
| `packages/ports`       | Port 接口                       | `domain`                         | 其他包                                      |
| `packages/adapters`    | 外部适配（LLM/微信/沙箱/存储）  | `domain`、`ports`                | `runtime`、`apps`、`cli`                    |
| `packages/persistence` | 存储、事件桥、迁移              | `domain`、`ports`                | `runtime`、`adapters`、`apps`               |
| `packages/runtime`     | 管家循环、Run、策略门、任务执行 | `domain`、`ports`、`pi-agent`    | `adapters`、`persistence`、`config`、`apps` |
| `apps/api`             | 驱动适配与装配                  | 上述所有包                       | 直连上游 LLM、第二套 policy/loop            |
| `cli`                  | 运维入口                        | `api`、`adapters`、`persistence` | 业务逻辑                                    |

守卫测试（`tests/architecture/`）已覆盖这些约束，代表项：

- [`dependency-direction.test.ts`](tests/architecture/dependency-direction.test.ts)：domain/ports/runtime 的 import 方向
- [`domain-zero-io.test.ts`](tests/architecture/domain-zero-io.test.ts)：domain 零 I/O
- [`apps-layer-boundaries.test.ts`](tests/architecture/apps-layer-boundaries.test.ts)：apps 不直连 LLM、不引入第二套 intake/policy
- [`task-layer-boundary.test.ts`](tests/architecture/task-layer-boundary.test.ts)：任务层边界
- [`package-membership.test.ts`](tests/architecture/package-membership.test.ts)：workspace 包成员

> 这些测试包含按**文件路径**断言的用例。任何物理移动都要先改守卫测试，再移动文件。

### 2.2 `apps/api/src` 物理目录

`src/` 根只保留入口 `index.ts`，其余文件全部按域归入子目录。新增文件直接落入对应目录，不再往根堆散文件。

| 物理目录         | 内容                                                                                                                               | 职责                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `bootstrap/`     | `bootstrap-wiring`、`wiring`、`env-util`、`cli-run`                                                                                | 装配、启动、环境解析                |
| `http/`          | `routes/`、`owner-routes/`、`routes.ts`、`owner-*`、`safe-owner-*`、`diagnostics`、`ws-*`                                          | HTTP/WS 与 owner 控制面             |
| `wechat/`        | 原 `wechat-*`、`ilink-*`、`channel-*`、`attachment-*`、`inbound-*`、`send-wechat-file`、`slack-intake`                             | 微信/iLink 接入、媒体、去重、上下文 |
| `task/`          | 原 `task-*`、`approval-*`、`exec-*`、`delegation-*`、`p4-*`                                                                        | 任务、审批、执行、子代理            |
| `mcp/`           | 原 `mcp-*`                                                                                                                         | MCP 装配、门禁与 supervisor         |
| `butler/`        | 原 `butler-*`、`presentation-*`、`reminder-*`、`schedule-*`、`weekly-*`、`conversation-*`、`outbound-summarizer`、`spam-detectors` | 管家循环、呈现、提醒与日程          |
| `project/`       | 原 `project-*`、`workspace-*`、`audit-*`、`capability-*`、`tool-*`、`tools`                                                        | 项目、工作区、能力、审计            |
| `memory/`        | `auto-promote-*`、`candidate-expires-*`、`dedup-*`、`durable-memory-inject`、`local-memory*`、`memory-runtime`                     | 记忆写入、去重与淘汰                |
| `observability/` | `observability-heartbeat`、`failure-clusters`、`eval-baseline`、`llm-pricing`                                                      | 可观测性与成本                      |
| `dev/`           | `dev-quality-gate`、`dev-session-grant`                                                                                            | 本地开发与验证                      |
| `acceptance/`    | `acceptance-app`                                                                                                                   | 验收与演示 harness                  |
| `lib/`           | `lib/`                                                                                                                             | 跨域小工具                          |

## 3. 目录与命名约定

### 3.1 放文件

- 新增 `apps/api` 文件直接放入 §2.2 对应目录；`src/` 根只保留 `index.ts` 入口。
- 测试默认与源码 colocate（`foo.ts` ↔ `foo.test.ts`）；跨模块、架构、契约、验收测试放 `tests/<layer>/`。
- 一次性脚本放 `scripts/cutover/` 或 `scripts/acceptance/`，不新增 `scripts/` 根散脚本。

### 3.2 命名

- 文件一律 `kebab-case`；测试 `*.test.ts`；脚本 `smoke-*.mjs` / `run-*.mjs`。
- 包入口 `src/index.ts` 只做 re-export，不写业务逻辑。
- 路由文件以 `-routes.ts` 结尾；命令解析以 `-commands.ts` 结尾；配置解析以 `-config.ts` 结尾。

### 3.3 导入

- 跨包只走包入口 `@butler/<pkg>`；禁止 `@butler/<pkg>/src/...` 深路径。
- 包内相对导入保留 `.js` 后缀（ESM + NodeNext）。
- `packages/runtime` 不得直接 import `adapters`/`persistence`/`config`；由 `apps/api` 装配注入。

### 3.4 测试分层

| 目录                                   | 用途                     |
| -------------------------------------- | ------------------------ |
| `tests/architecture/`                  | 分层、依赖方向、边界守卫 |
| `tests/contracts/`                     | 消息/状态/工具契约       |
| `tests/acceptance/`                    | 功能与场景验收           |
| `tests/integration/`                   | 跨模块集成               |
| `tests/e2e/`、`e2e-demo/`、`e2e-real/` | 端到端                   |
| `tests/eval/`、`trajectories/`         | 评估与轨迹               |

### 3.5 配置与项目

- `config/` 只放可提交的配置与夹具，不放密钥；密钥走 `.env` / `~/.config/butler-v5/`。
- `projects/<name>/` 是独立工作区；项目产物、`.butler/`、日志不得跨项目混放。

## 4. 产物与忽略

以下目录不提交：`playwright-report/`、`test-results/`、`.turbo/`、`coverage/`、`dist/`、`.butler/`、`.scratch/`、`logs/*.log`（保留 `logs/.gitkeep`）、`projects/*/.butler/`、`reference/`。

## 5. 常用命令

```bash
pnpm install                      # postinstall 同步 scripts/ai_guard 的 git hooks
pnpm typecheck
pnpm lint
pnpm test
pnpm deadcode                     # knip 死代码扫描
pnpm demo:web                     # 脚本化 Demo Console（fixture，不跑真实任务）
pnpm demo:real                    # 生产 C 路径 + 真实 LLM（管家/任务层验收）
pnpm smoke:ilink                  # iLink 真实连通性探测
```

## 6. 文档入口

| 文档                                                                                                                 | 说明                                |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| [`README.md`](README.md)                                                                                             | 项目总览与快速开始                  |
| [`AGENTS.md`](AGENTS.md)                                                                                             | Agent 必读索引与事实规则            |
| [`CONTRIBUTING.md`](CONTRIBUTING.md)                                                                                 | 安装、测试分层、AI Guard 与提交规范 |
| [`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md)                                                                     | 文档分层与维护规则                  |
| [`DESIGN.md`](DESIGN.md)                                                                                             | v5 目标架构                         |
| [`docs/architecture/v5-production-architecture-2026-08.md`](docs/architecture/v5-production-architecture-2026-08.md) | 当前生产调用链与包边界              |
| [`docs/TESTS.md`](docs/TESTS.md)                                                                                     | 测试分层与命令                      |

## 7. 维护规则

1. 目录或模块职责变化 → 更新本文，并在 PR 勾选 `STRUCTURE.md` 已同步。
2. 物理移动文件 → 先更新 `tests/architecture/` 的路径断言，再移动并跑全量 `pnpm typecheck && pnpm test`。
3. 新增包 → 同步 `pnpm-workspace.yaml`、`tsconfig.json` references、`knip.json` 与本文。
