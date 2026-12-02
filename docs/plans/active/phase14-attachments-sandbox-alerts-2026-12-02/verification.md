# Phase 14 全局验证计划

- 日期：2026-12-02
- 基线提交：`b3c794d6`（feat(phase14): 任务沙箱、卡住告警、浏览器审批与附件一期）
- 范围：本轮落地的 A/B/C/D 四项 + 同批 P14-B/C/D/E 能力 + 既有主链路回归
- 原则：先局部、后整体；先确定性测试、后 Web 模拟器；不跑真机/真模型

## 1. 验证分层

| 层 | 目标 | 入口 | 通过标准 |
| --- | --- | --- | --- |
| L0 环境 | 依赖与产物完整 | `pnpm install --frozen-lockfile`（如 node_modules 完整可跳过） | 无缺失依赖 |
| L1 静态 | 类型、规范、构建 | `pnpm typecheck`、`pnpm lint`、`pnpm build` | 全部 0 error |
| L2 单元/集成 | 全仓库回归 | `pnpm test` | 全绿（允许既有 skip） |
| L3 验收 | 微信入站真实链路 | `pnpm test:acceptance` | 全绿 |
| L4 E2E | wiring/persistence/demo 控制台 | `pnpm vitest run tests/e2e`、`pnpm test:e2e:demo` | 全绿 |
| L5 冒烟 | 部署级脚本 | `pnpm smoke:regression:quick`、`smoke:sandbox`、`smoke:document-ingest` | 退出码 0 |
| L6 模拟器对话 | 本机 Web 控制台真实入站 | `pnpm demo:web` → `http://127.0.0.1:4520` | 5 个场景全部符合预期 |
| L7 专项 | 新功能真实执行 | 临时脚本 + 定向测试 | 见 §4 |

## 2. 局部验证（按改动面）

### 2.1 任务层 sandbox（A）

- `pnpm vitest run packages/runtime/src/execution/pi-native-tools.test.ts apps/api/src/butler-assembly.test.ts`
- 真实 bwrap 执行（临时脚本，不入库）：
  - 用 `resolveTaskBashSandbox({ BUTLER_V5_SANDBOX: "bubblewrap" })` + `createPiNativeTools` 执行 `echo sandbox-ok`；
  - 断言 `details.sandboxed === true`、输出含 `sandbox-ok`；
  - 再执行 `cat /etc/hostname` 之外的文件（如 `ls /home`）验证 workspace 外不可见（预期为空或报错）。
- `pnpm smoke:sandbox`（bwrap preflight）。
- 负向：`BUTLER_V5_SANDBOX=bubblewrap` 且 PATH 中无 bwrap 时应 fail-closed（单测覆盖，必要时用临时脚本改 PATH 验证）。

### 2.2 卡住告警（B）

- `pnpm vitest run apps/api/src/diagnostics.test.ts apps/api/src/observability-heartbeat.test.ts`
- 断言：
  - running 任务 `updatedAt` 超过阈值 → `oldest_running_age_ms` 有值；
  - 信号 key 为 `run_stuck:<runId>`；
  - 小于阈值、或 run 已结束时无该信号。

### 2.3 浏览器审批（C）

- `pnpm vitest run packages/runtime/src/execution/pi-task-runner.test.ts`
- 断言默认 `risky`：click/type/press_key/select_option/handle_dialog 需审批；snapshot/navigate 不需要；`off/always/never` 生效。

### 2.4 附件一期（D）

- `pnpm vitest run packages/domain/src/knowledge/attachment.test.ts packages/adapters/src/attachments/attachment-parser.test.ts packages/persistence/src/attachment-store.test.ts apps/api/src/attachment-service.test.ts apps/api/src/owner-routes/attachments.test.ts packages/adapters/src/wechat/ilink-media.test.ts`
- 额外端到端（临时脚本）：
  - 用真实 Hono + `createOwnerRoutes` + PGlite + 临时附件目录；
  - `POST /v1/owner/attachments` 上传 `txt` 与 `png`；
  - 断言 txt `parseStatus=parsed`、png `metadata_only`；
  - `GET .../content` 二进制一致；`DELETE` 后目录清理、404。

## 3. 整体验证

按 L0 → L7 顺序执行；每层记录命令、退出码、耗时、失败详情。

重点回归（P14 同批）：
- 会话历史检索（P14-B）：`pnpm vitest run packages/runtime/src/execution/task-context.test.ts` 及相关 session store 测试；
- 提示词/Skill（P14-C）：`pnpm vitest run packages/runtime/src/skills packages/runtime/src/prompts`；
- web/browser 工具（P14-D）：`pnpm vitest run packages/runtime/src/web`；
- 写后验证（P14-E）：`pnpm vitest run packages/runtime/src/execution/write-verify.test.ts`。

## 4. Web 模拟器对话验证（L6）

启动：

```bash
pnpm demo:web
# 打开 http://127.0.0.1:4520
```

脚本化剧本：第 1 轮文本 → 第 2 轮 `write_file`（触发审批）→ 第 3 轮文本。

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| S1 健康检查 | `curl -fsS http://127.0.0.1:4520/health` | 200 |
| S2 普通对话 | 控制台发送「你好」 | 返回脚本化文本，消息进入会话 |
| S3 审批通过 | 发送「写一个 demo 文件」→ 在审批面板批准 | 审批列表清空；run 终态成功；工作区出现 `demo-note.txt` |
| S4 审批拒绝 | `POST /demo/api/reset` 后重复触发写文件 → 拒绝 | run 不落文件，返回拒绝/未执行语义 |
| S5 重置 | `POST /demo/api/reset` | 会话清空、健康仍 200 |
| S6 长/异常消息 | 发送超长或重复字符消息 | 被 spam guard 拦截，不崩溃、不消耗 fixture |

优先用 `pnpm test:e2e:demo` 自动跑；若本机缺 Playwright 浏览器，则用 `browser_use` 子代理操作上述页面，或直接 curl 对应 API。

> 真机（真实微信 / 真模型）本轮不跑；OTLP、OCR、浏览器 bwrap 共享 session 未实现，不在本轮验证范围。

## 5. 缺陷处理

- 任何一层失败：记录命令、首个错误、影响面；能安全修复的当场修复并重跑该层；
- 修复涉及代码时，补充对应测试，最终重跑 `pnpm typecheck` + 受影响测试 + `pnpm test`；
- 不提交，除非用户另行要求。

## 6. 交付物

- 本计划：`verification.md`
- 执行报告：`verification-report.md`（每层命令、结果、失败与修复、最终结论）
