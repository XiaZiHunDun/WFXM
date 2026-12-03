/** Shared WeChat tool surface: plan (read-only) vs exec (write/command). */
import { WEIBUTLER_LLM_TOOLS } from "../project/tools.js"
import { envTruthy } from "../bootstrap/env-util.js"
import { isRemindersEnabled } from "../butler/reminder-config.js"
import { REMINDER_TOOL_NAMES } from "../butler/reminder-tools.js"

export type WechatIntakeIntentKind =
  "chat" | "dev_task" | "dev_session" | "switch_project" | "continue_dev" | "task_digest"

const EXEC_TOOL_NAMES = ["run_command", "write_file", "edit_file"] as const

function allWechatCoreToolNames(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const names: string[] = WEIBUTLER_LLM_TOOLS.map((t) => t.name)
  if (isRemindersEnabled(env)) names.push(...REMINDER_TOOL_NAMES)
  return names
}

/** Opt-in legacy: main Loop direct write/run (scheme B default is Child Run only). */
export function isDevDirectExecEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_DEV_DIRECT_EXEC"])
}

export function isDevWorkIntent(kind: WechatIntakeIntentKind): boolean {
  return kind === "dev_task" || kind === "continue_dev"
}

/**
 * Scheme B (default): dev_task → plan + delegate, no exec on main Loop.
 * Legacy: BUTLER_V5_DEV_DIRECT_EXEC=1 → exec on main Loop, hide delegate.
 */
export function resolveToolNamesForIntake(args: {
  readonly intentKind: WechatIntakeIntentKind
  readonly baseAllowlist?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}): readonly string[] {
  const env = args.env ?? process.env
  const base = args.baseAllowlist ?? allWechatCoreToolNames(env)
  const execSet = new Set<string>(EXEC_TOOL_NAMES)
  const devWork = isDevWorkIntent(args.intentKind)
  const directExec = devWork && isDevDirectExecEnabled(env)

  if (directExec) {
    return base
  }

  return base.filter((name) => !execSet.has(name))
}

/** M5: delegation now happens inside the task layer, never via this surface. */
export function shouldAdvertiseDelegate(args: {
  readonly includeExecTools: boolean
  readonly env?: NodeJS.ProcessEnv
}): boolean {
  void args
  return false
}

export function isExecCapability(name: string): boolean {
  return (EXEC_TOOL_NAMES as readonly string[]).includes(name)
}

export function toolSurfaceMatchesCorpus(args: {
  readonly intentKind: WechatIntakeIntentKind
  readonly allowedToolNames: readonly string[]
  readonly expectToolSurface: string
  readonly env?: NodeJS.ProcessEnv
}): boolean {
  const hasExec = args.allowedToolNames.some((n) => isExecCapability(n))
  switch (args.expectToolSurface) {
    case "plan":
      return !hasExec
    case "plan+delegate":
      // M5: delegation is no longer a visible tool; execution goes through the
      // task layer, so the owner-facing surface stays plan-only (no exec).
      return !hasExec
    default:
      return false
  }
}
