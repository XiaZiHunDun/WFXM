/**
 * M2 — 任务层端口注册表。
 *
 * 路径 C（ButlerRuntime）与 legacy `/任务` 共用同一个 `ButlerTaskPort`：
 * `routes.ts` 创建 provider 后注册，`runTaskGoal` 在需要时取用，避免
 * 再建一个 PiTaskRunner 实例导致 in-flight 与会话状态分叉。
 */
import type { ButlerTaskPort } from "@butler/ports/core/butler-task.js"

type TaskLayerFactory = () => Promise<ButlerTaskPort>

let factory: TaskLayerFactory | null = null

export function registerTaskLayerPort(next: TaskLayerFactory | null): void {
  factory = next
}

export function hasTaskLayerPort(): boolean {
  return factory !== null
}

export async function resolveTaskLayerPort(): Promise<ButlerTaskPort | null> {
  return factory === null ? null : factory()
}

/** 仅测试用：清理模块级注册，避免用例之间串状态。 */
export function resetTaskLayerPortForTests(): void {
  factory = null
}
