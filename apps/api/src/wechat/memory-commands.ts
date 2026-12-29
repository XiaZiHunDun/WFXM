import {
  rejectDurableMemory,
  type DurableMemoryStatus,
} from "@butler/domain/knowledge/durable-memory.js"
import { createDurableMemoryFromProposal } from "@butler/domain/knowledge/memory-proposal.js"
import { findSimilarMemories } from "@butler/domain/knowledge/dedup.js"
import type { DurableMemoryStore } from "@butler/persistence"
import { getWechatActiveProjectId } from "./active-project.js"
import { resolveOwnerMemorySubject } from "../bootstrap/env-util.js"
import { applyMemoryConfirm } from "../memory/apply-memory-confirm.js"
import { parseDedupConfig } from "../memory/dedup-config.js"
import { resolveProjectLabel } from "../http/owner-jargon.js"
import { safeOwnerError } from "../http/safe-owner-error.js"
import type { ButlerLoopResult } from "./loop-result.js"
import type { Wiring } from "../bootstrap/wiring.js"

function shortenReasons(
  failed: readonly { readonly token: string; readonly reason: string }[],
): string {
  // Map a handful of known English reasons to Chinese; fall back to a count
  // so we never leak raw error text into owner-visible summaries.
  const counts: Record<string, number> = {}
  for (const f of failed) {
    const key =
      f.reason === "not found"
        ? "已不存在"
        : f.reason === "already confirmed"
          ? "已确认过"
          : f.reason === "expired"
            ? "已过期"
            : "其他原因"
    counts[key] = (counts[key] ?? 0) + 1
  }
  return Object.entries(counts)
    .map(([k, n]) => `${k} ${n}`)
    .join("，")
}

// G2 dedup (D41 T5) — module-scoped env-driven config (mirrors owner-routes T4).
// Wechat is owner-facing, no force bypass (owner cannot override via wechat —
// by design; wechat is more constrained than the HTTP API).
const dedupCfg = parseDedupConfig(process.env)

type DedupCheckResult =
  | {
      readonly kind: "hit"
      readonly existingMemoryId: string
      readonly similarity: number
      readonly status: DurableMemoryStatus
    }
  | { readonly kind: "clean" }
  | { readonly kind: "error"; readonly reason: string }

async function checkDedup(opts: {
  readonly store: DurableMemoryStore
  readonly subject: string
  readonly content: string
}): Promise<DedupCheckResult> {
  if (!dedupCfg.enabled) return { kind: "clean" }
  try {
    const result = await findSimilarMemories({
      store: opts.store,
      subject: opts.subject,
      content: opts.content,
      threshold: dedupCfg.threshold,
      statuses: ["candidate", "confirmed", "rejected"],
      recentMs: dedupCfg.recentMs,
      limit: dedupCfg.limit,
    })
    if (result.best === null) return { kind: "clean" }
    return {
      kind: "hit",
      existingMemoryId: result.best.id,
      similarity: result.best.similarity,
      status: result.best.status,
    }
  } catch (err) {
    // Fail-open: dedup DB error must not block owner writes (§20 #11
    // 守住 owner 自主权). D55 SF-02: surface reason to caller so the
    // /记住 handler can append an owner-visible warning (in addition to
    // stderr log) — silent fail-open hides dedup outages and lets
    // unbounded duplicates accumulate.
    // D62 T1 (audit #3 F-13): replace raw err.message with safe fallback
    // in the structured-return path. Caller /记住 surfaces this string to
    // owner; full error stays in stderr.
    const reason = safeOwnerError(err, "去重检查失败", {
      operation: "memory-dedup-check",
    })
    return { kind: "error", reason }
  }
}

function done(
  reply: string,
  traces: readonly string[],
  extra?: Pick<ButlerLoopResult, "memoryRedaction">,
): ButlerLoopResult {
  return {
    reply,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: [...traces],
    ...extra,
  }
}

/**
 * Phase 6 P1: an explicit correction must leave a trail.
 * Best-effort — a failed audit write must not lose the owner's correction.
 */
async function recordCorrectionAudit(args: {
  readonly wiring: Wiring
  readonly subject: string
  readonly memoryId: string
  readonly project: string
}): Promise<void> {
  try {
    await args.wiring.runtimeStore.appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: null,
      correlationId: null,
      action: "memory.correction",
      actor: "owner-direct",
      subject: args.subject || "owner",
      detail: { memoryId: args.memoryId, project: args.project },
      createdAt: new Date(),
    })
  } catch (err) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error("[wechat-memory] correction audit failed:", err)
  }
}

function shortId(id: string): string {
  return id.slice(0, 8)
}

/**
 * Pure digest for the memory-candidates segment (used by `/记忆候选` and the
 * combined `task_digest` intent handler). Returns the same text the
 * `/记忆候选` slash command emits when `emptyMessage` is omitted. The helper
 * intentionally does NOT fall back to unscoped candidates (mirrors the
 * conservative scoping in the original `/记忆候选` handler — see the
 * "candidate 不应该跨 project 泄露" comment). Empty default is already
 * "暂无 …" so the digest handler usually passes nothing; the option exists
 * for future wording changes without touching the slash command output.
 */
export async function formatMemoryCandidatesDigest(
  args: {
    readonly wiring: Wiring
    readonly fromUserId: string
    readonly env?: NodeJS.ProcessEnv
  },
  options?: { readonly emptyMessage?: string },
): Promise<{ readonly text: string; readonly isEmpty: boolean }> {
  const env = args.env ?? process.env
  const fromUserId = args.fromUserId.trim()
  const subject = resolveOwnerMemorySubject(env, fromUserId)
  const active = getWechatActiveProjectId(fromUserId, env)
  const store = args.wiring.durableMemoryStore
  if (!store) {
    return { text: "记忆存储不可用。", isEmpty: true }
  }
  const candidates = await store.listBySubject({ subject, status: "candidate", limit: 20 })
  const scoped = candidates.filter(
    (item) => !item.provenance.note || item.provenance.note.includes(active),
  )
  if (scoped.length === 0) {
    return { text: options?.emptyMessage ?? "暂无待审记忆。", isEmpty: true }
  }
  const lines = [`候选 ${scoped.length} 条（${resolveProjectLabel(active, env)}）：`]
  for (const item of scoped) {
    lines.push(
      `• ${shortId(item.id)} ${item.content.slice(0, 100)}${item.content.length > 100 ? "…" : ""}`,
    )
  }
  return { text: lines.join("\n"), isEmpty: false }
}

export async function tryWechatMemoryCommand(args: {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<ButlerLoopResult | null> {
  const env = args.env ?? process.env
  const trimmed = args.content.trim()
  const fromUserId = args.fromUserId.trim()
  const subject = resolveOwnerMemorySubject(env, fromUserId)
  const active = getWechatActiveProjectId(fromUserId, env)
  const store = args.wiring.durableMemoryStore

  // Owners write "记住：…" in plain language far more often than "/记住".
  // Both must land in durable memory: otherwise the model answers with an
  // optimistic "已记住" while nothing is persisted (L4-4), and later turns
  // contradict it. Only an explicit remember marker + separator qualifies,
  // so "你还记得吗" / "记住我刚才说的" stay on the conversational path.
  const naturalRemember = /^(?:请?帮我记住|记住)\s*[:：,，]\s*([\s\S]+)$/.exec(trimmed)
  if (trimmed.startsWith("/记住") || naturalRemember) {
    if (!store) {
      return done("记忆存储不可用。", ["wechat-memory: no store"])
    }
    const text = trimmed.startsWith("/记住")
      ? trimmed.slice("/记住".length).trim()
      : (naturalRemember?.[1] ?? "").trim()
    if (!text) {
      return done("用法：直接说「记住：<要记住的内容>」。", ["wechat-memory: remember usage"])
    }
    const created = createDurableMemoryFromProposal({
      _tag: "ExplicitRemember",
      subject,
      content: text,
      evidence: { scopeProjectId: active },
    })
    if (!created.ok) {
      return done(`无法保存：${created.reason}`, ["wechat-memory: create failed"])
    }
    // G2 dedup guard (D41 T5): block /记住 when a near-duplicate memory already
    // exists for the same subject. Wechat has no force bypass — owner cannot
    // override via this channel (by design; wechat is more constrained than
    // HTTP). Fail-open inside helper — DB errors fall through to create,
    // with a warning suffix appended so the owner knows dedup is degraded.
    const dedupHit = await checkDedup({
      store,
      subject: created.value.subject,
      content: created.value.content,
    })
    if (dedupHit.kind === "hit") {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error(
        `[memory-dedup] wechat hit existingId=${dedupHit.existingMemoryId} similarity=${dedupHit.similarity.toFixed(3)} status=${dedupHit.status}`,
      )
      return done(
        `这条记忆与已有记忆相似度 ${(dedupHit.similarity * 100).toFixed(0)}%，请先确认是否重复`,
        ["wechat-memory: dedup hit"],
      )
    }
    const saved = await store.create(created.value)
    const baseReply = `已记录候选记忆（${shortId(saved.id)}）：${text.slice(0, 120)}${text.length > 120 ? "…" : ""}\n回复「/确认记忆」后生效。`
    if (dedupHit.kind === "error") {
      const reply = `${baseReply}\n（注：去重检查失败：${dedupHit.reason}，记忆已保存但未做重复检查）`
      return done(reply, [
        "wechat-memory: dedup failed",
        `wechat-memory: remember-candidate ${saved.id}`,
      ])
    }
    return done(baseReply, [`wechat-memory: remember-candidate ${saved.id}`])
  }

  // Phase 6 P1: explicit correction entry. When the owner notices a wrong
  // memory, `/记住` alone has no notion of "replace the old belief" — the
  // loop stays open. Corrections reuse the same candidate + `/确认记忆`
  // review flow (owner stays judge), differ only in intent marker and audit
  // action.
  if (trimmed.startsWith("/纠错")) {
    if (!store) {
      return done("记忆存储不可用。", ["wechat-memory: no store"])
    }
    const text = trimmed.slice("/纠错".length).trim()
    if (!text) {
      return done("用法：/纠错 <正确的做法或内容>", ["wechat-memory: correction usage"])
    }
    const created = createDurableMemoryFromProposal({
      _tag: "Correction",
      subject,
      content: text,
      evidence: { scopeProjectId: active },
    })
    if (!created.ok) {
      return done(`无法保存：${created.reason}`, ["wechat-memory: correction failed"])
    }
    const dedupHit = await checkDedup({
      store,
      subject: created.value.subject,
      content: created.value.content,
    })
    if (dedupHit.kind === "hit") {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error(
        `[memory-dedup] wechat correction hit existingId=${dedupHit.existingMemoryId} similarity=${dedupHit.similarity.toFixed(3)} status=${dedupHit.status}`,
      )
      return done(
        `这条纠错与已有记忆相似度 ${(dedupHit.similarity * 100).toFixed(0)}%，请先说「记忆」查看，避免重复`,
        ["wechat-memory: correction dedup hit"],
      )
    }
    const saved = await store.create(created.value)
    await recordCorrectionAudit({
      wiring: args.wiring,
      subject,
      memoryId: saved.id,
      project: active,
    })
    const baseReply = `已记录纠错候选（${shortId(saved.id)}）：${text.slice(0, 120)}${text.length > 120 ? "…" : ""}\n回复「/确认记忆」后生效。`
    if (dedupHit.kind === "error") {
      return done(
        `${baseReply}\n（注：去重检查失败：${dedupHit.reason}，纠错已保存但未做重复检查）`,
        [
          "wechat-memory: correction dedup failed",
          `wechat-memory: correction-candidate ${saved.id}`,
        ],
      )
    }
    return done(baseReply, [`wechat-memory: correction-candidate ${saved.id}`])
  }

  if (trimmed === "/记忆候选" || trimmed === "/memories-pending" || trimmed === "记忆候选") {
    const digest = await formatMemoryCandidatesDigest({
      wiring: args.wiring,
      fromUserId: args.fromUserId,
      env,
    })
    if (!args.wiring.durableMemoryStore) {
      // Mirror the original `wechat-memory: no store` trace; helper returns
      // a generic empty string when store is missing.
      return done(digest.text, ["wechat-memory: no store"])
    }
    return done(digest.text, [
      digest.isEmpty ? "wechat-memory: candidates empty" : "wechat-memory: candidates list",
    ])
  }

  const naturalReject =
    /^(?:\/拒绝记忆|拒绝记忆|(?:删掉|删除|不要|拒绝|不用)(?:这条|该条|刚才那条)?(?:候选)?记忆)(?:\s+([\s\S]*?))?\s*[。！!]?\s*$/u.exec(
      trimmed,
    )
  if (naturalReject) {
    if (!store) {
      return done("记忆存储不可用。", ["wechat-memory: no store"])
    }
    const tokenRaw = (naturalReject[1] ?? "").trim()
    const candidates = await store.listBySubject({
      subject,
      status: "candidate",
      limit: tokenRaw.length > 0 ? 1000 : 20,
    })
    const target = tokenRaw
      ? candidates.find((c) => c.id === tokenRaw || shortId(c.id) === tokenRaw)
      : candidates[0]
    if (!target) {
      return done(tokenRaw.length > 0 ? "没有找到对应的待审记忆。" : "没有待审的记忆。", [
        "wechat-memory: reject none",
      ])
    }
    await store.update(rejectDurableMemory(target, Date.now()))
    return done(`已丢弃候选记忆 ${shortId(target.id)}。`, [`wechat-memory: reject ${target.id}`])
  }

  if (trimmed.startsWith("/忘记")) {
    if (!store) {
      return done("记忆存储不可用。", ["wechat-memory: no store"])
    }
    const token = trimmed.slice("/忘记".length).trim()
    if (!token) {
      return done("用法：/忘记 <记忆短编号或完整 id>", ["wechat-memory: forget usage"])
    }
    const rows = await store.listBySubject({ subject, limit: 50 })
    const record = rows.find((r) => r.id === token || shortId(r.id) === token)
    if (!record) {
      return done("未找到对应记忆。", ["wechat-memory: forget miss"])
    }
    if (record.status === "rejected" || record.status === "superseded") {
      return done("该记忆已不可用，已清理相关会话历史。", ["wechat-memory: forget noop"], {
        memoryRedaction: { memoryId: record.id, content: record.content },
      })
    }
    await store.update(rejectDurableMemory(record, Date.now()))
    return done(`已忘记记忆 ${shortId(record.id)}。`, [`wechat-memory: forget ${record.id}`], {
      memoryRedaction: { memoryId: record.id, content: record.content },
    })
  }

  if (trimmed === "/记忆" || trimmed === "/memories" || trimmed === "记忆") {
    if (!store) {
      return done("记忆存储不可用。", ["wechat-memory: no store"])
    }
    const confirmed = await store.listBySubject({ subject, status: "confirmed", limit: 10 })
    // 严格按项目隔离：只保留 provenance 里带 `project:<active>` 标记的记忆。
    // 不再回退到全量 confirmed，否则切换项目后会泄漏其他项目的记忆（S9）。
    const projectToken = `project:${active}`
    const items = confirmed.filter((item) =>
      (item.provenance.note ?? "")
        .split(";")
        .map((token) => token.trim())
        .includes(projectToken),
    )
    if (items.length === 0) {
      return done(
        `暂无已确认记忆（项目 ${resolveProjectLabel(active, env)}）。直接说「记住：…」添加。`,
        ["wechat-memory: empty"],
      )
    }
    const lines = [`记忆（${resolveProjectLabel(active, env)}，最近 ${items.length} 条）:`]
    for (const item of items) {
      lines.push(
        `• ${shortId(item.id)} ${item.content.slice(0, 100)}${item.content.length > 100 ? "…" : ""}`,
      )
    }
    return done(lines.join("\n"), ["wechat-memory: list"])
  }

  // 候选提示文案是“回复「/确认记忆」”，但用户经常直接回“确认记忆”。
  // 两种写法都必须落到命令处理器，否则 LLM 会回“已生效”造成假成功。
  const naturalConfirm =
    /^(?:\/确认记忆|确认记忆|确认(?:这条|该条|刚才那条)?(?:候选)?记忆)(?:\s+([\s\S]*?))?\s*[。！!]?\s*$/u.exec(
      trimmed,
    )
  if (naturalConfirm) {
    if (!store) {
      return done("记忆存储不可用。", ["wechat-memory: no store"])
    }
    const tokenRaw = (naturalConfirm[1] ?? "").trim()
    // 指定编号时扫描更多候选，避免 /记忆候选 展示的编号被期间新增的候选挤出前 20。
    const candidates = await store.listBySubject({
      subject,
      status: "candidate",
      limit: tokenRaw.length > 0 ? 1000 : 20,
    })

    const legacyConfirm = async (record: (typeof candidates)[number] | undefined) => {
      if (!record) {
        return done(tokenRaw.length > 0 ? "没有找到对应的待审记忆。" : "没有待审的记忆。", [
          "wechat-memory: confirm none",
        ])
      }
      const result = await applyMemoryConfirm(store, record)
      if (!result.ok) {
        return done(`无法确认：${result.reason}`, ["wechat-memory: confirm failed"])
      }
      const supersedeHint =
        result.supersededId !== null
          ? `（已取代旧记忆 ${shortId(result.supersededId)}）`
          : result.warnings.length > 0
            ? "（提示：存在可能冲突的已确认记忆，请核对）"
            : ""
      return done(`已确认记忆 ${shortId(result.confirmed.id)}。${supersedeHint}`, [
        `wechat-memory: confirm ${result.confirmed.id}`,
        ...(result.supersededId ? [`wechat-memory: superseded ${result.supersededId}`] : []),
      ])
    }

    if (!tokenRaw.includes(",")) {
      // legacy: 无逗号 → 无参（最近 1 个，listBySubject 按 updatedAt desc，[0] 是最新）
      //                    OR 单 token（兼容旧用法，保留"已确认记忆 <shortId>。"格式）
      const target = tokenRaw
        ? candidates.find((c) => c.id === tokenRaw || shortId(c.id) === tokenRaw)
        : candidates[0]
      return legacyConfirm(target)
    }

    // batch: 逗号分隔 tokenRaw
    // 注：tokens 受 listBySubject limit=20 自然上限约束（按 updatedAt desc），
    //     超出范围 token 进 failed[] with "not found"。owner 想看全量先 /记忆候选。
    const tokens = Array.from(
      new Set(
        tokenRaw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    )
    if (tokens.length === 0) {
      // 仅逗号退化（如 `/确认记忆 ,`）：按无参处理，确认最近 1 个
      return legacyConfirm(candidates[0])
    }

    const targets: { readonly token: string; readonly record: (typeof candidates)[number] }[] = []
    const failed: { readonly token: string; readonly reason: string }[] = []
    for (const token of tokens) {
      const record = candidates.find((c) => c.id === token || shortId(c.id) === token)
      if (!record) {
        failed.push({ token, reason: "not found" })
        continue
      }
      targets.push({ token, record })
    }

    const confirmed: string[] = []
    // 注：不加 per-id try/catch（与 owner-routes handleBatch 不同）——
    //     wechat 是 owner 直连 channel，store.update 失败意味着 channel 全局
    //     异常，没必要 partial-success；abort + 让 caller 重试更直接。
    for (const { record } of targets) {
      const result = await applyMemoryConfirm(store, record)
      if (!result.ok) {
        failed.push({ token: record.id, reason: result.reason })
        continue
      }
      confirmed.push(shortId(result.confirmed.id))
    }

    const okLine = confirmed.length > 0 ? `已确认 ${confirmed.length} 条记忆。` : null
    const failLine =
      failed.length > 0 ? `${failed.length} 条未确认（${shortenReasons(failed)}）。` : null
    const parts = [okLine, failLine].filter((p): p is string => p !== null)
    // 注：tokens.length===0 已在 line 133 early-return，targets/failed 至少一个非空 ⇒ summary 必非空。
    const summary = parts.join("；")
    return done(summary, [`wechat-memory: confirm-batch n=${confirmed.length} m=${failed.length}`])
  }

  return null
}
