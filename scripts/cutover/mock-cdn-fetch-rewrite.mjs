/**
 * 验收测试专用：把微信 CDN 白名单 host 的请求改写回本地 openclaw-mock。
 *
 * 出站媒体链路（ilink-outbound.ts）会校验上传地址必须是微信 CDN host，
 * 127.0.0.1 无法通过。http(s) fetch 不走 HTTP_PROXY，也没有 root 改
 * /etc/hosts，因此在测试进程里用 --import 预加载本文件，把
 * `novac2c.cdn.weixin.qq.com:PORT/mock-cdn-upload` 透明改写到 mock。
 *
 * 只在 BUTLER_V5_MOCK_CDN=1 时生效，仅影响 mock 上传路径；生产不加载。
 *
 * 用法：
 *   BUTLER_V5_MOCK_CDN=1 MOCK_CDN_PORT=9999 \
 *     NODE_OPTIONS="--import /abs/path/mock-cdn-fetch-rewrite.mjs" \
 *     pnpm --filter @butler/api dev
 */
const enabled = (process.env["BUTLER_V5_MOCK_CDN"] ?? "").trim() === "1"
const mockPort = (process.env["MOCK_CDN_PORT"] ?? "9999").trim()
const MOCK_HOSTS = new Set([
  "novac2c.cdn.weixin.qq.com",
  "novac2c.cdn.wechat.qq.com",
])

if (enabled && typeof globalThis.fetch === "function") {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    try {
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input && typeof input === "object" && "url" in input
              ? String(input.url)
              : ""
      if (raw) {
        const url = new URL(raw)
        if (MOCK_HOSTS.has(url.hostname.toLowerCase()) && url.pathname === "/mock-cdn-upload") {
          const target = `http://127.0.0.1:${mockPort}${url.pathname}${url.search}`
          return originalFetch(target, init)
        }
      }
    } catch {
      // 解析失败时按原请求发出
    }
    return originalFetch(input, init)
  }
  console.log(
    `[mock-cdn] fetch rewrite enabled: ${[...MOCK_HOSTS].join(", ")} -> 127.0.0.1:${mockPort}`,
  )
}
