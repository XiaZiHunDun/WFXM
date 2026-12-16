/**
 * Phase 19-0：管家层输入语料。
 *
 * 只放数据，不放断言。两轨共用同一份输入：
 *   - `butlerRoute` 记录当前 `ButlerRuntime` 的实际路由（rule / agent）；
 *   - `butlerUnmigrated` 标记仍由 legacy 入口层（preTurn / intake）处理、
 *     butler 轨暂时落到 agent 的命令，P19-A 收敛后必须改为 `rule`；
 *   - `legacy.stage` 记录该输入在 legacy 轨的命中层：command（tryWechatInboundCommand）、
 *     loop（runButlerLoop）、intake（入口层，runButlerLoop 不可直接对比）、skip（会写盘/执行命令，基线不跑）。
 *
 * 语料只覆盖“输入 → 路由”的稳定性，不锁定回复文案；文案级 diff 在 P19-H 影子对比里做。
 */

export type ButlerCorpusCategory =
  "meta" | "project" | "task" | "approval" | "memory" | "capability" | "content" | "edge"

export type ButlerCorpusRoute = "rule" | "agent"

export type LegacyCorpusStage = "command" | "loop" | "intake" | "skip"

export interface ButlerCorpusCase {
  readonly id: string
  readonly category: ButlerCorpusCategory
  readonly content: string
  readonly butlerRoute: ButlerCorpusRoute
  /** 现状仍由 legacy 入口层处理；P19-A 后应为 false。 */
  readonly butlerUnmigrated?: boolean
  readonly legacy: {
    readonly stage: LegacyCorpusStage
    readonly reason?: string
  }
  /** 审批类用例需要会话内有一个 paused 任务。 */
  readonly pausedTaskId?: string
}

export const BUTLER_COMMAND_CORPUS: readonly ButlerCorpusCase[] = [
  // ---- 控制面元命令 ----
  {
    id: "m-help",
    category: "meta",
    content: "帮助",
    butlerRoute: "rule",
    legacy: { stage: "loop" },
  },
  {
    id: "m-help-slash",
    category: "meta",
    content: "/help",
    butlerRoute: "rule",
    legacy: { stage: "loop" },
  },
  {
    id: "m-config",
    category: "meta",
    content: "/config",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "m-logs",
    category: "meta",
    content: "/日志",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "m-replay",
    category: "meta",
    content: "/复盘 3",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "m-diagnose",
    category: "meta",
    content: "/诊断",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "m-weekly",
    category: "meta",
    content: "/周报",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "m-detail",
    category: "meta",
    content: "/详情 task-1",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "m-case",
    category: "meta",
    content: "/转用例 turn-1",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "skip", reason: "会写验收用例文件" },
  },
  {
    id: "m-confirm-memory",
    category: "meta",
    content: "/确认记忆 1",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "m-set-model",
    category: "meta",
    content: "/set model plan/openai",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "skip", reason: "会写配置文件" },
  },

  // ---- 项目上下文 ----
  {
    id: "p-status",
    category: "project",
    content: "项目",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "p-switch",
    category: "project",
    content: "切到 WFXM",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "intake", reason: "由 intake 的 switch_project / 快捷语处理" },
  },
  {
    id: "p-switch-slash",
    category: "project",
    content: "/切换 WFXM",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "intake", reason: "由 intake 归一化后处理" },
  },
  {
    id: "p-project",
    category: "project",
    content: "/project WFXM",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },

  // ---- 任务生命周期 ----
  {
    id: "t-new",
    category: "task",
    content: "新建任务：修复登录超时",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "t-new-slash",
    category: "task",
    content: "/new 修复登录超时",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "t-continue",
    category: "task",
    content: "继续",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "intake", reason: "由 intake 的 continue_dev 处理" },
  },
  {
    id: "t-continue-goal",
    category: "task",
    content: "/continue 把测试补上",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "t-retry",
    category: "task",
    content: "重试",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "t-status",
    category: "task",
    content: "状态",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "t-list",
    category: "task",
    content: "任务列表",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "t-status-id",
    category: "task",
    content: "/status task-1",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "t-quality",
    category: "task",
    content: "质量门禁",
    butlerRoute: "rule",
    legacy: { stage: "skip", reason: "会 spawn 质量门禁命令" },
  },
  {
    id: "t-quality-slash",
    category: "task",
    content: "/验",
    butlerRoute: "rule",
    legacy: { stage: "skip", reason: "会 spawn 质量门禁命令" },
  },
  {
    id: "t-undo",
    category: "task",
    content: "撤销",
    butlerRoute: "rule",
    legacy: { stage: "skip", reason: "会改动工作区" },
  },

  // ---- 审批 ----
  {
    id: "a-yes",
    category: "approval",
    content: "确认",
    butlerRoute: "rule",
    pausedTaskId: "task-paused-1",
    legacy: { stage: "loop", reason: "无 pending step 时 inline approval 不命中" },
  },
  {
    id: "a-no",
    category: "approval",
    content: "拒绝",
    butlerRoute: "rule",
    pausedTaskId: "task-paused-1",
    legacy: { stage: "loop", reason: "无 pending step 时 inline approval 不命中" },
  },
  {
    id: "a-index",
    category: "approval",
    content: "确认 2",
    butlerRoute: "rule",
    pausedTaskId: "task-paused-1",
    legacy: { stage: "loop", reason: "无 pending step 时 inline approval 不命中" },
  },
  {
    id: "a-none",
    category: "approval",
    content: "确认",
    butlerRoute: "rule",
    legacy: { stage: "loop", reason: "无 pending step 时 inline approval 不命中" },
  },

  // ---- 记忆 ----
  {
    id: "mem-colon",
    category: "memory",
    content: "记住：我偏好先结论后细节",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "mem-slash",
    category: "memory",
    content: "/记住 我偏好先结论后细节",
    butlerRoute: "rule",
    legacy: { stage: "command" },
  },
  {
    id: "mem-candidates",
    category: "memory",
    content: "记忆候选",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },
  {
    id: "mem-correct",
    category: "memory",
    content: "/纠错 我不是这个意思",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "command" },
  },

  // ---- 能力与会话 ----
  {
    id: "c-dev",
    category: "capability",
    content: "/dev",
    butlerRoute: "agent",
    butlerUnmigrated: true,
    legacy: { stage: "intake", reason: "由 dev-session 短语处理" },
  },
  {
    id: "c-skill",
    category: "capability",
    content: "skill code-review 怎么用",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },

  // ---- 内容型请求 ----
  {
    id: "x-hello",
    category: "content",
    content: "你好",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "x-time",
    category: "content",
    content: "今天几点了",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "x-code",
    category: "content",
    content: "帮我把 README 里的安装步骤补全",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "x-image",
    category: "content",
    content: "生成一张猫咪图片",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "x-remind",
    category: "content",
    content: "明早九点提醒我开会",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "x-digest",
    category: "content",
    content: "我刚才在干啥",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "x-summary",
    category: "content",
    content: "总结一下今天",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },

  // ---- 异常输入 ----
  {
    id: "e-empty",
    category: "edge",
    content: "",
    butlerRoute: "agent",
    legacy: { stage: "skip", reason: "空输入在入口层拦截" },
  },
  {
    id: "e-space",
    category: "edge",
    content: "   ",
    butlerRoute: "agent",
    legacy: { stage: "skip", reason: "空白输入在入口层拦截" },
  },
  {
    id: "e-long",
    category: "edge",
    content: `帮我看看${"。".repeat(1200)}`,
    butlerRoute: "agent",
    legacy: { stage: "loop", reason: "期望被垃圾检测短路，回复仍非空" },
  },
  {
    id: "e-emoji",
    category: "edge",
    content: "🙂🙂🙂",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "e-unknown",
    category: "edge",
    content: "未知指令 xyz",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
  {
    id: "e-unknown-slash",
    category: "edge",
    content: "/unknown-cmd",
    butlerRoute: "agent",
    legacy: { stage: "loop" },
  },
]
