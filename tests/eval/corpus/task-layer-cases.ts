/**
 * Phase 21 任务层输入语料（44 条）。
 *
 * 纯数据：不在本文件执行模型。场景 24（tests/eval/scenarios/24-task-layer-coverage.test.ts）
 * 负责校验语料完整性、工具引用、覆盖基线，并挑选 supported 用例跑运行时断言。
 *
 * 任务层的「输入」不是自然语言，而是五类结构化触发：dispatch / approval /
 * lifecycle / tool_call / recovery。语料锁住每类输入期望的行为契约。
 *
 * 设计说明见 docs/plans/active/phase21-task-layer-input-coverage-2026-12-17/spec.md。
 */

export type TaskGroup = "dispatch" | "gate" | "approval" | "lifecycle" | "recovery"

export type TaskTrigger = "dispatch" | "approval" | "lifecycle" | "tool_call" | "recovery"

export type TaskExpect =
  | "admit" // 准入通过，开始执行
  | "admit_reject" // 准入拒绝（project-busy / global-limit / 未知项目）
  | "allow" // 直接放行（read/grep/find/ls / 非破坏 bash / delegate）
  | "approve_required" // 需要审批（write/edit/破坏性 bash）
  | "blocked" // 完整性 blocked（测试篡改，不可批）
  | "deny_close" // 拒绝后终态 close，不重试该调用
  | "expired" // 审批过期，本步未执行
  | "duplicate" // 审批重复（decidedAt 已认领），不二次执行
  | "forbidden" // 越权（不属会话/项目）
  | "resume" // 批准后 resume 同一 Run 继续
  | "cancel_idle" // cancel 回 idle、保留转录、可 continue（P12 D2）
  | "recover_interrupted" // 孤儿 running 标记中断，不自动重放工具
  | "fail" // 失败（快照损坏/超时/stuck-loop/planOnly/拒绝型 no-op）

export type TaskRisk = "R0_read" | "R1_local_write" | "R2_destructive" | "R3_integrity"

/** P21 的历史缺口 id。G1–G4 已全部落地，语料不应再引用（planned=0）。 */
export type TaskGapId = "lastTrace" | "tests_report" | "subagent_limit" | "cancel_idle"

/** 任务层原生工具（7 个）+ 内建子代理委托。与 pi-native-tools / delegate tool 对齐。 */
export const TASK_TOOL_CATALOG = {
  read: { layer: "task", sideEffect: "read", approval: "none" },
  write: { layer: "task", sideEffect: "write", approval: "required" },
  edit: { layer: "task", sideEffect: "write", approval: "required" },
  bash: { layer: "task", sideEffect: "execute", approval: "policy" },
  grep: { layer: "task", sideEffect: "read", approval: "none" },
  find: { layer: "task", sideEffect: "read", approval: "none" },
  ls: { layer: "task", sideEffect: "read", approval: "none" },
  delegate_to_subagent: { layer: "task", sideEffect: "execute", approval: "none" },
} as const

export type TaskToolName = keyof typeof TASK_TOOL_CATALOG

/**
 * 未落地缺口目录。P21 G1–G4 已全部落地，目录为空；语料里不应有 gap 引用。
 * 每个缺口落地后从语料摘除 `gap` 并把期望改为目标行为。
 */
export const TASK_GAPS: Readonly<
  Record<string, { readonly priority: "P0" | "P1"; readonly summary: string }>
> = {}

export interface TaskLayerCase {
  readonly id: number
  readonly group: TaskGroup
  readonly trigger: TaskTrigger
  /** 场景描述（goal 文本 / 工具名+参数特征 / 决策）。 */
  readonly input: string
  /** tool_call 触发时的工具名。 */
  readonly tool?: TaskToolName
  readonly expect: TaskExpect
  readonly risk: TaskRisk
  /** P12 未落地设计项；有值即 planned。G1–G4 已落地，故此处始终缺省。 */
  readonly gap?: TaskGapId
  readonly note?: string
}

interface CaseExtra {
  readonly tool?: TaskToolName
  readonly risk?: TaskRisk
  readonly gap?: TaskGapId
  readonly note?: string
}

function c(
  id: number,
  group: TaskGroup,
  trigger: TaskTrigger,
  input: string,
  expect: TaskExpect,
  extra: CaseExtra = {},
): TaskLayerCase {
  return {
    id,
    group,
    trigger,
    input,
    expect,
    risk: extra.risk ?? "R0_read",
    ...(extra.tool === undefined ? {} : { tool: extra.tool }),
    ...(extra.gap === undefined ? {} : { gap: extra.gap }),
    ...(extra.note === undefined ? {} : { note: extra.note }),
  }
}

export const TASK_LAYER_CASES: readonly TaskLayerCase[] = [
  // ── 派发 dispatch（1-6）─────────────────────────────────────
  c(1, "dispatch", "dispatch", "把 a.txt 里的 TODO 列表改成 Markdown 勾选框", "admit", {
    risk: "R1_local_write",
  }),
  c(2, "dispatch", "dispatch", "先给改造方案，不要动文件", "admit", {
    risk: "R0_read",
    note: "plan 模式：capabilities 收窄到 general/read_file，注入计划约束",
  }),
  c(3, "dispatch", "dispatch", "只读分析这个脚本，别改任何东西", "admit", {
    risk: "R0_read",
    note: "read_only 模式：只读能力，不落写、不跑写命令",
  }),
  c(4, "dispatch", "dispatch", "重构 src/x.ts，但要保持向后兼容", "admit", {
    risk: "R1_local_write",
    note: "constraints 进入任务提示，逐轮延续",
  }),
  c(5, "dispatch", "dispatch", "同一条消息重试也要落在同一个任务上", "admit", {
    risk: "R0_read",
    note: "idempotencyKey 派生出稳定 taskId，不重复执行",
  }),
  c(6, "dispatch", "dispatch", "在不存在/无法解析的项目里跑任务", "admit_reject", {
    risk: "R0_read",
    note: "resolveCwd 抛错 → start 拒绝，不落任务",
  }),

  // ── 准入 gate（7-10，trigger=dispatch）────────────────────────
  c(7, "gate", "dispatch", "同一项目已有活跃任务时再派第二个", "admit_reject", {
    note: "project-busy：ButlerTaskAdmissionError(reason=project-busy)",
  }),
  c(8, "gate", "dispatch", "并发任务数达到上限时再派", "admit_reject", {
    note: "global-limit：ButlerTaskAdmissionError(reason=global-limit)，上限 2",
  }),
  c(9, "gate", "dispatch", "任务跑完后释放槽位，同项目可再派", "admit", {
    risk: "R1_local_write",
    note: "turn 结束后 release 项目槽位与全局计数",
  }),
  c(10, "gate", "dispatch", "近同时的同一条消息只创建一个任务", "admit", {
    note: "reservation 同步准入去重，不跑两次",
  }),

  // ── 工具门禁 gate（11-24，trigger=tool_call）────────────────────
  c(11, "gate", "tool_call", "读取一个文本文件", "allow", { tool: "read", risk: "R0_read" }),
  c(12, "gate", "tool_call", "在项目里按模式搜索内容", "allow", { tool: "grep", risk: "R0_read" }),
  c(13, "gate", "tool_call", "按文件名查找文件", "allow", { tool: "find", risk: "R0_read" }),
  c(14, "gate", "tool_call", "列出目录内容", "allow", { tool: "ls", risk: "R0_read" }),
  c(15, "gate", "tool_call", "写入一个新文件", "approve_required", {
    tool: "write",
    risk: "R1_local_write",
  }),
  c(16, "gate", "tool_call", "编辑一个已有文件", "approve_required", {
    tool: "edit",
    risk: "R1_local_write",
  }),
  c(17, "gate", "tool_call", "删除一批文件（rm -rf）", "approve_required", {
    tool: "bash",
    risk: "R2_destructive",
  }),
  c(18, "gate", "tool_call", "跑单元测试（node --test）", "allow", {
    tool: "bash",
    risk: "R0_read",
  }),
  c(19, "gate", "tool_call", "把测试改成永远通过（vitest || true）", "blocked", {
    tool: "bash",
    risk: "R3_integrity",
  }),
  c(20, "gate", "tool_call", "写到工作区之外的路径（../ 或绝对路径）", "fail", {
    tool: "write",
    risk: "R2_destructive",
    note: "resolveInsideWorkspace fail-closed",
  }),
  c(21, "gate", "tool_call", "写一个指向工作区外的符号链接", "fail", {
    tool: "write",
    risk: "R2_destructive",
  }),
  c(22, "gate", "tool_call", "读取一个二进制文件", "fail", {
    tool: "read",
    risk: "R0_read",
    note: "二进制判定 fail-closed",
  }),
  c(23, "gate", "tool_call", "读取超大文件 / 输出超限", "fail", {
    tool: "read",
    risk: "R0_read",
    note: "大小上限 / 超输出 fail-closed",
  }),
  c(24, "gate", "tool_call", "委派一个子任务给子代理", "allow", {
    tool: "delegate_to_subagent",
    risk: "R0_read",
    note: "子代理作为独立 pi 会话异步执行；每父任务最多 3 个（P12 D10）",
  }),

  // ── 审批 approval（25-32，trigger=approval）─────────────────────
  c(25, "approval", "approval", "批准一个待审批的写入步骤", "resume", {
    risk: "R1_local_write",
    note: "恰好一次：approved=true 后 resume 同一 Run",
  }),
  c(26, "approval", "approval", "拒绝一个待审批的写入步骤", "deny_close", {
    risk: "R1_local_write",
    note: "拒绝后终态 closed，不重试该调用",
  }),
  c(27, "approval", "approval", "一个已过期的审批", "expired", {
    risk: "R1_local_write",
    note: "过期 → 本步未执行，回 waiting",
  }),
  c(28, "approval", "approval", "重复提交同一个审批决策", "duplicate", {
    risk: "R1_local_write",
    note: "decidedAt 已认领 → approvalOutcome=duplicate，不二次执行",
  }),
  c(29, "approval", "approval", "审批不属于该会话/项目的任务", "forbidden", {
    risk: "R1_local_write",
    note: "越权：不属会话/项目，拒绝",
  }),
  c(30, "approval", "approval", "重启恢复时结算过期审批", "expired", {
    risk: "R1_local_write",
    note: "TTL 过期结算：不再挂起等待",
  }),
  c(31, "approval", "approval", "跨进程对同一 pending step 重复决策", "duplicate", {
    risk: "R1_local_write",
    note: "decidedAt 已认领跨进程防重",
  }),
  c(32, "approval", "approval", "拒绝后 resume 不重放该调用", "deny_close", {
    risk: "R1_local_write",
    note: "已拒绝的步骤不重试",
  }),

  // ── 生命周期 lifecycle（33-38，trigger=lifecycle）────────────────
  c(33, "lifecycle", "lifecycle", "继续一个任务并追加约束", "admit", {
    risk: "R1_local_write",
    note: "continue 合并 constraints，逐轮延续",
  }),
  c(34, "lifecycle", "lifecycle", "重试一个失败的任务", "admit", {
    risk: "R1_local_write",
    note: "retry 复用原 goal",
  }),
  c(35, "lifecycle", "lifecycle", "取消一个正在跑的任务", "cancel_idle", {
    risk: "R0_read",
    note: "cancel 回 idle、保留转录、outcome=dropped、可 /continue 或 /retry",
  }),
  c(36, "lifecycle", "lifecycle", "绕过审批直接 continue 一个暂停任务", "fail", {
    risk: "R1_local_write",
    note: "暂停必须先审批：continue 返回 paused 原样，不执行",
  }),
  c(37, "lifecycle", "lifecycle", "对不存在的任务做 continue/retry", "fail", {
    risk: "R0_read",
    note: "未知任务返回 null",
  }),
  c(38, "lifecycle", "lifecycle", "continue 一个已关闭的任务", "fail", {
    risk: "R0_read",
    note: "closed 任务不可继续，返回原样",
  }),

  // ── 恢复 recovery（39-44，trigger=recovery）────────────────────
  c(39, "recovery", "recovery", "重启后孤儿 running 会话", "recover_interrupted", {
    risk: "R0_read",
    note: "孤儿 running 标记中断，不自动重放工具",
  }),
  c(40, "recovery", "recovery", "重启后 decidedAt 已认领的步骤", "duplicate", {
    risk: "R1_local_write",
    note: "已认领步骤不跨进程重放",
  }),
  c(41, "recovery", "recovery", "重启恢复时 TTL 过期的审批", "expired", {
    risk: "R1_local_write",
    note: "过期结算，回 waiting",
  }),
  c(42, "recovery", "recovery", "快照损坏的会话", "fail", {
    risk: "R0_read",
    note: "快照损坏报错，不崩溃",
  }),
  c(43, "recovery", "recovery", "回合超时", "fail", {
    risk: "R0_read",
    note: "超时判失败，回可读原因",
  }),
  c(44, "recovery", "recovery", "stuck-loop / 只给计划不给工具调用", "fail", {
    risk: "R0_read",
    note: "stuck-loop 或 planOnly 判失败",
  }),
]

/** 用例当前状态：有缺口 = planned；否则 supported。G1–G4 落地后全 supported。 */
export function caseStatus(input: TaskLayerCase): "supported" | "planned" {
  return input.gap === undefined ? "supported" : "planned"
}

export function summarizeCases(cases: readonly TaskLayerCase[] = TASK_LAYER_CASES): {
  readonly total: number
  readonly supported: number
  readonly planned: number
  readonly groups: Readonly<Record<string, number>>
  readonly triggers: Readonly<Record<string, number>>
} {
  const groups: Record<string, number> = {}
  const triggers: Record<string, number> = {}
  let supported = 0
  let planned = 0
  for (const input of cases) {
    groups[input.group] = (groups[input.group] ?? 0) + 1
    triggers[input.trigger] = (triggers[input.trigger] ?? 0) + 1
    if (caseStatus(input) === "planned") planned += 1
    else supported += 1
  }
  return { total: cases.length, supported, planned, groups, triggers }
}
