/**
 * Phase 9 M1 — 渠道无关的出站呈现出口。
 *
 * `runButlerLoop`（路径 A）与 `ButlerRuntime`（路径 C）共用同一个
 * `present()`：负责按渠道 profile 渲染、写 audit 指标，并在返回前
 * `flush()`，避免 audit 与关闭中的存储竞争。
 */
import type { RuntimeStore } from "@butler/domain/runtime.js"
import {
  present,
  type ChannelProfile,
  type PresentedMessage,
  type RawOutbound,
} from "@butler/runtime/butler/presentation-pipeline.js"
import { createPresentationObserver } from "./presentation-observer.js"
import {
  combinePresentationObservers,
  createAuditPresentationObserver,
} from "./presentation-audit.js"

/** stderr 指标出口：两条管家路径共用一次实例。 */
const stderrObserver = createPresentationObserver()

export interface OutboundPresentation {
  readonly message: PresentedMessage
  /** 等 audit 写入落地；失败或超时（1s）直接返回。 */
  flush(): Promise<void>
}

export function presentOutbound(args: {
  readonly raw: RawOutbound
  readonly conversationId?: string | null
  readonly store?: RuntimeStore | null
  readonly profile?: ChannelProfile
}): OutboundPresentation {
  const audit = createAuditPresentationObserver({
    store: args.store ?? null,
    conversationId: args.conversationId ?? null,
  })
  const observer =
    combinePresentationObservers(stderrObserver, audit) ?? stderrObserver
  const message = present(args.raw, {
    observer,
    ...(args.profile === undefined ? {} : { profile: args.profile }),
  })
  return {
    message,
    flush: async () => {
      await audit?.flush()
    },
  }
}
