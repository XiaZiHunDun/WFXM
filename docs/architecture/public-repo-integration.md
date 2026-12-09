# 公共仓库对接约定（agent-rag / agent-eval）

> 读者：改 WFXM 运行时、记忆、评测的开发者。
> 一句话：**两条链都不走 pi 扩展/hook**。进程内依赖用「端口 + 组合根适配器」，跨仓离线工具用「进程契约」。

## 1. 总览

| 公共仓 | 方向 | 机制 | 入口 | 失败语义 |
|--------|------|------|------|----------|
| agent-rag | WFXM 消费共享记忆（**可选**） | 端口注入 + 适配器链 `http → durable → local` | `apps/api/src/butler/memory-bootstrap.ts` | 永不抛错；未部署/未安装时使用自带本地记忆 |
| agent-eval | 评测引擎消费 WFXM | 子进程驱动契约（stdin JSON / stdout `__EVAL_RESULT__`） | `scripts/eval/run-task.ts`、`run-butler.mts` | 驱动报错→引擎判失败，不影响生产进程 |

## 2. agent-rag：组合根端口注入

- 端口定义在 `packages/ports/src/core/butler-memory.ts`，运行时只依赖端口，不 import 存储。
- **agent-rag 是可选依赖**：`@agent-rag/client` 通过动态 import 加载，未安装/未部署时不会导致构建或启动失败；`apps/api/package.json` 不再声明 `link:` 依赖。
- **唯一装配点**：`apps/api/src/butler/memory-bootstrap.ts`。
- 适配器链：
  - 主适配器 `butler-memory-http.ts`（agent-rag client，项目解析失败会懒重试）；
  - 兜底 `local-memory.ts`（本地 `durable_memories` 表）；
  - 默认 `local-memory-store.ts`（WFXM 自带 JSON，**零依赖**，`auto` 无 URL 或 agent-rag 不可用时使用）；
  - 编排 `memory-runtime.ts`（读 800ms / 写 1500ms 超时、3 次熔断、`state()` 诊断）。
- 调用点：轮首召回 `wechat-inbound-butler.ts`、轮末任务上报同文件、会话摘要 `butler-runtime.ts`。
- 配置见 `docs/ENV.md`：`BUTLER_V5_MEMORY_URL` > `_PATH`，`BUTLER_V5_MEMORY_MODE=auto|http|local|off`。
- **新增适配器**：实现 `SharedMemoryPorts` → 在 bootstrap 加一个 `MemoryAdapter` → 补单测断言请求体；不要改 loop。

## 3. agent-eval：进程级驱动契约

- agent-eval 的 `adapters/wfxm.mjs` / `wfxm-butler.mjs` 用子进程拉起 WFXM 驱动，WFXM **不 import** agent-eval 代码。
- 协议：stdin 一个 `EvalTaskInput` JSON；stdout 最后一行 `__EVAL_RESULT__<json>`（`scripts/eval/eval-utils.ts` 的 `emitResult`）。
- 观测字段是契约：`reply/replies/steps/turns/toolNames/toolCalls/workspaceChanges/durationMs/trace` 等，改名前必须同步 agent-eval。
- 契约测试：`scripts/eval/driver-contract.test.ts` 真实跑一次最小 fixture，校验协议、字段集合与类型；本地/ release CI 存在 `agent-eval/schema/run-result.schema.json` 时，额外校验 RunResult 必填字段与 `steps/durationMs` 类型。
- **release eval 策略**：稳定版必须设置仓库变量 `AGENT_EVAL_ENABLED=true`，且 checkout 成功、`DEEPSEEK_API_KEY` 存在、全部必需评测步骤成功；任一缺失或失败都会阻断 `eval-gate` 及后续 `release`。未启用时不 checkout，但稳定版不再静默放行。
- 开启后固定 agent-eval 版本（`AGENT_EVAL_REF` 可覆盖），引擎主干变更不会直接卡发版。
- **RC 显式豁免**：只有 prerelease tag 可豁免，且 `AGENT_EVAL_RC_WAIVER_TAG` 必须精确等于当前 tag、`AGENT_EVAL_RC_WAIVER_REASON` 非空；豁免会写 warning 与 `GITHUB_STEP_SUMMARY`，不代表真实模型验收通过。稳定版不能使用该豁免。
- **agent-eval 不存在时**：运行时零影响（无依赖、无 import）；但 release 门禁会明确失败，而不是把 checkout 失败当成评测成功。评测能力不是 WFXM 运行前提，却是稳定版发布前提。当前本地验收同时使用 DeepSeek 与 MiniMax；release workflow 的必需真实模型步骤仍以其已配置 provider 为准。

## 4. 为什么不用 hook / 扩展

pi 的 hook 面（`beforeToolCall` / `afterToolCall`）是**工具调用级**的：

- 记忆召回在轮首、投影在轮末，hook 覆盖不到；
- 记忆是每轮热路径，放进 hook 会把「记忆不可用」变成新的故障源，且仍需自己做降级；
- 评测是离线/CI 能力，挂进生产 loop 会把评测依赖和隐藏检查带进热路径，也破坏 agent-eval「任何 agent 都能接入」的定位。

现有做法同时满足可测试、可降级、跨进程/跨语言；dsh-wfxm 用插件做适配器是它自己的运行时形态，与 WFXM 的组合根端口等价。

## 5. hook 的适用边界

hook 保留给工具级策略：审批阻塞、调用额度、工具轨迹采集（见 `packages/runtime/src/execution/pi-task-runner.ts`）。不要用它承载记忆、评测或跨仓数据同步。

## 6. 变更检查清单

- 改 agent-rag 请求/响应：改 `butler-memory-http.ts` + 单测；跑 `pnpm typecheck`。
- 改 eval 驱动输出：同步 `driver-contract.test.ts` 的 `ALLOWED_OBSERVATION_KEYS` 与 agent-eval 消费方，跑该测试。
- 新增公共仓对接：先判断是「进程内依赖」（端口 + 组合根）还是「离线工具」（进程契约），不要默认加 hook。
