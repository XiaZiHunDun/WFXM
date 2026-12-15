/**
 * 部署契约 CI 锚点 2/3：契约 ↔ 真实 /health 路由。
 *
 * 安装/升级冒烟里用 `contract.ts health` 判定「部署成功」，这里用同一套
 * 契约校验真实路由输出，保证冒烟判定与实现不会漂移。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Hono } from "hono"
import health from "./health"
import { verifyHealthPayload, verifyLivenessPayload } from "@butler/ports/core/deploy-contract.js"

const mockDbHolder = globalThis as unknown as {
  __butlerWiringDb?: { execute: (q: unknown) => Promise<unknown> }
}

describe("GET /health 满足部署契约", () => {
  beforeEach(() => {
    mockDbHolder.__butlerWiringDb = { execute: async () => [{ "?column?": 1 }] }
  })
  afterEach(() => {
    delete mockDbHolder.__butlerWiringDb
  })

  it("数据库可用时 /health 与 /health/live 均零违规", async () => {
    const app = new Hono().route("/", health)
    const res = await app.request("/health")
    const body = (await res.json()) as unknown
    expect(res.status).toBe(200)
    expect(verifyHealthPayload(body)).toEqual([])

    const liveness = await app.request("/health/live")
    expect(verifyLivenessPayload(await liveness.json())).toEqual([])
  })

  it("数据库不可用时仍满足契约（status=degraded + 503）", async () => {
    mockDbHolder.__butlerWiringDb = {
      execute: async () => {
        throw new Error("db down")
      },
    }
    const app = new Hono().route("/", health)
    const res = await app.request("/health")
    const body = (await res.json()) as unknown
    expect(res.status).toBe(503)
    expect(verifyHealthPayload(body)).toEqual([])
    expect((body as { status?: string }).status).toBe("degraded")
  })
})
