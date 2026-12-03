/**
 * 媒体用量与估算费用（纯函数，无 I/O）。
 *
 * 定价以估算为准：内置默认表只覆盖常见 MiniMax 模型，可通过
 * `BUTLER_V5_MEDIA_PRICING_JSON` 覆盖或扩展；未知模型只记用量、不估算费用。
 */
export type MediaKind = "image" | "speech" | "video"

export type MediaUnit = "image" | "second" | "character"

export interface MediaPrice {
  readonly unit: MediaUnit
  readonly usdPerUnit: number
}

export interface MediaUsageInput {
  readonly kind: MediaKind
  readonly model: string
  readonly units: number
}

export interface MediaUsageEstimate {
  readonly kind: MediaKind
  readonly model: string
  readonly units: number
  readonly unit: MediaUnit | null
  readonly costUsd: number | null
}

const DEFAULT_PRICING: Readonly<Record<string, MediaPrice>> = {
  // 以下为估算值，仅用于预算闸门；真实账单以供应商为准。
  "image-01": { unit: "image", usdPerUnit: 0.004 },
  "speech-2.8-hd": { unit: "character", usdPerUnit: 0.0001 },
  "speech-2.8-turbo": { unit: "character", usdPerUnit: 0.00005 },
  "MiniMax-Hailuo-2.3": { unit: "second", usdPerUnit: 0.03 },
  "MiniMax-Hailuo-2.3-Fast": { unit: "second", usdPerUnit: 0.02 },
  "MiniMax-Hailuo-02": { unit: "second", usdPerUnit: 0.025 },
}

function isMediaUnit(value: unknown): value is MediaUnit {
  return value === "image" || value === "second" || value === "character"
}

/** 解析 env 里的定价覆盖表；非法项忽略，不抛错。 */
export function parseMediaPricing(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, MediaPrice>> {
  const raw = (env["BUTLER_V5_MEDIA_PRICING_JSON"] ?? "").trim()
  if (raw === "") return DEFAULT_PRICING
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return DEFAULT_PRICING
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return DEFAULT_PRICING
  }
  const merged: Record<string, MediaPrice> = { ...DEFAULT_PRICING }
  for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const unit = record["unit"]
    const usdPerUnit = record["usdPerUnit"]
    if (!isMediaUnit(unit)) continue
    if (typeof usdPerUnit !== "number" || !Number.isFinite(usdPerUnit) || usdPerUnit < 0) continue
    merged[model] = { unit, usdPerUnit }
  }
  return merged
}

export function resolveMediaPrice(
  model: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MediaPrice | undefined {
  return parseMediaPricing(env)[model]
}

/** 估算单次媒体调用费用；未知模型返回 costUsd=null。 */
export function estimateMediaUsage(
  input: MediaUsageInput,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MediaUsageEstimate {
  const units = Number.isFinite(input.units) && input.units > 0 ? input.units : 0
  const price = resolveMediaPrice(input.model, env)
  if (price === undefined) {
    return { kind: input.kind, model: input.model, units, unit: null, costUsd: null }
  }
  return {
    kind: input.kind,
    model: input.model,
    units,
    unit: price.unit,
    costUsd: Number((units * price.usdPerUnit).toFixed(6)),
  }
}
