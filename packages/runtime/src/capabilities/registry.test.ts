import { describe, expect, it, vi } from "vitest"
import { capabilityDigest } from "./digest.js"
import { fetchRegistryIndex, verifyRegistryIndex } from "./registry.js"

const manifest = {
  schemaVersion: 1,
  kind: "tool",
  name: "demo-pack",
  version: "1.0.0",
  description: "demo",
  exposure: "task",
  tool: { include: ["get_current_time"] },
}
const digest = capabilityDigest(manifest)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("verifyRegistryIndex", () => {
  it("保留摘要匹配条目，拒绝不匹配与缺字段条目", () => {
    const result = verifyRegistryIndex({
      version: 1,
      entries: [
        { name: "demo-pack", digest, manifest },
        { name: "tampered", digest: "deadbeef", manifest },
        { name: "missing" },
      ],
    })
    expect(result.entries.map((entry) => entry.name)).toEqual(["demo-pack"])
    expect(result.rejected).toHaveLength(2)
    expect(result.rejected[0]?.reason).toBe("摘要不匹配")
  })
})

describe("fetchRegistryIndex", () => {
  it("拒绝非 https 与未授权 host", async () => {
    const fetchImpl = vi.fn()
    await expect(
      fetchRegistryIndex({
        url: "http://registry.test/index.json",
        allowHosts: ["registry.test"],
        fetchImpl,
      }),
    ).resolves.toMatchObject({ ok: false })
    await expect(
      fetchRegistryIndex({
        url: "https://evil.test/index.json",
        allowHosts: ["registry.test"],
        fetchImpl,
      }),
    ).resolves.toMatchObject({ ok: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("拉取并校验索引", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ version: 1, entries: [{ name: "demo-pack", digest, manifest }] }),
    )
    const result = await fetchRegistryIndex({
      url: "https://registry.test/index.json",
      allowHosts: ["registry.test"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.entries).toHaveLength(1)
    expect(result.rejected).toHaveLength(0)
  })

  it("索引 version 非 1 时拒绝", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ version: 2, entries: [] }))
    const result = await fetchRegistryIndex({
      url: "https://registry.test/index.json",
      allowHosts: ["registry.test"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
  })
})
