/**
 * 测试支撑：从注入的 Wiring 构建一个挂载生产入站路由的全新 Hono app。
 *
 * 仅供 tests/acceptance 使用 —— 之所以放在 apps/api/src：`hono` 与
 * `createRoutes` 只在 apps/api 内部解析（hono 是 apps/api 的直接依赖，root
 * 不可见），tests/ 直接 import hono 会失败。此处只做薄封装，不接生产 wiring、
 * 不触发副作用；真实入站逻辑仍在 `createRoutes` 内未被绕过。
 *
 * D70 T1 (audit #11 SO-002): also mounts `createOwnerRoutes` so the
 * three C-O-* acceptance scenarios deferred from D69 (and the HTTP
 * surface tests for /v1/owner/audit/fatigue) have a real router to
 * exercise. Owner auth is loopback-only and `ownerAuthorizedFromAddress`
 * returns true for the harness's `app.request()` calls (no socket →
 * VITEST env short-circuit), so no separate auth setup is required.
 */
import { Hono } from "hono"
import { createRoutes, type RoutesOptions } from "../http/routes.js"
import { createOwnerRoutes } from "../http/owner-routes.js"
import type { Wiring } from "../bootstrap/wiring.js"

// ts-prune-ignore-next: 仅被 tests/acceptance 使用（tests 不参与 ts-prune 扫描）。
export function buildHonoApp(
  wiring: Wiring,
  options: RoutesOptions = {},
): {
  readonly request: (path: string, init: RequestInit) => Promise<Response>
  readonly fetch: (req: Request, env?: unknown) => Promise<Response>
} {
  const app = new Hono()
  createRoutes(app, wiring, options)
  createOwnerRoutes(app, wiring)
  // Hono 的 `app.request` 签名为 `Response | Promise<Response>`，统一收敛为
  // `Promise<Response>` 以匹配 tests/acceptance harness 的 typed request 接口。
  return {
    request: (path, init) => Promise.resolve(app.request(path, init)),
    // 真实 socket 场景（scripts/demo-server.ts）：调用方显式传入 env，
    // owner 路由据 `env.incoming.socket.remoteAddress` 判定 loopback。
    fetch: (req, env) => Promise.resolve(app.fetch(req, env as Record<string, unknown>)),
  }
}
