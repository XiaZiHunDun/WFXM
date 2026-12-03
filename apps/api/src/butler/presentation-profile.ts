/**
 * Phase 9 P3 — 从入站请求选择呈现 profile。
 *
 * 微信网关与 demo 客户端共用 `/v1/wechat/inbound`；只有调用方显式声明
 * `x-presentation-profile: demo` 时才启用 Markdown/长消息 profile，其余一律
 * 走微信纯文本，避免 demo 规则污染真实渠道。
 */
import {
  DEMO_PROFILE,
  WECHAT_PROFILE,
  type ChannelProfile,
} from "@butler/runtime/butler/presentation-pipeline.js"

export const PRESENTATION_PROFILE_HEADER = "x-presentation-profile"

export function resolvePresentationProfile(headerValue?: string | null): ChannelProfile {
  return (headerValue ?? "").trim().toLowerCase() === "demo" ? DEMO_PROFILE : WECHAT_PROFILE
}
