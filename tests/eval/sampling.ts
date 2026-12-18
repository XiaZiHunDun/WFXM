/**
 * 评测采样（P22-B）。把 P22-A 语料的「分层抽样」抽成共享纯函数，
 * 供 `eval:tool-selection` 与 `eval:gate` 复用，保证两处抽样口径一致。
 *
 * 抽样规则：
 *   - 主语料：supported 且 `expect === "butler_tool"` 且带 `tools`，按 group 分层，
 *     每组按 id 顺序取前 N 条（默认 1）。
 *   - 表面变体：全量（继承父用例 tools），父用例需带 tools。
 */
import {
  BUTLER_INPUT_CASES,
  BUTLER_INPUT_VARIANTS,
  caseStatus,
  variantParent,
  type ButlerInputCase,
  type ButlerInputVariant,
} from "./corpus/butler-input-cases.js"

export interface EvalSample {
  readonly id: string
  readonly source: "case" | "variant"
  readonly kind: string
  readonly group: string
  readonly input: string
  readonly turns: readonly string[]
  readonly expectedTools: readonly string[]
  /** 语料声明允许的附带只读工具（子集语义；空表示严格集合） */
  readonly allowExtra?: readonly string[]
}

export function sampleCaseSamples(
  cases: readonly ButlerInputCase[] = BUTLER_INPUT_CASES,
  samplePerGroup = 1,
): readonly EvalSample[] {
  const byGroup = new Map<string, ButlerInputCase[]>()
  for (const input of cases) {
    if (caseStatus(input) !== "supported") continue
    if (input.expect !== "butler_tool") continue
    if ((input.tools?.length ?? 0) === 0) continue
    const list = byGroup.get(input.group) ?? []
    list.push(input)
    byGroup.set(input.group, list)
  }
  const out: EvalSample[] = []
  for (const group of [...byGroup.keys()].sort()) {
    for (const input of (byGroup.get(group) ?? []).slice(0, samplePerGroup)) {
      out.push({
        id: `case-${input.id}`,
        source: "case",
        kind: input.group,
        group,
        input: input.turns.join(" / "),
        turns: input.turns,
        expectedTools: [...(input.tools ?? [])],
        ...(input.allowExtra === undefined ? {} : { allowExtra: [...input.allowExtra] }),
      })
    }
  }
  return out
}

export function sampleVariantSamples(
  variants: readonly ButlerInputVariant[] = BUTLER_INPUT_VARIANTS,
  cases: readonly ButlerInputCase[] = BUTLER_INPUT_CASES,
): readonly EvalSample[] {
  const out: EvalSample[] = []
  for (const variant of variants) {
    const parent = variantParent(variant, cases)
    if (!parent?.tools || parent.tools.length === 0) continue
    out.push({
      id: variant.id,
      source: "variant",
      kind: variant.kind,
      group: parent.group,
      input: variant.turns.join(" / "),
      turns: variant.turns,
      expectedTools: [...parent.tools],
      ...(parent.allowExtra === undefined ? {} : { allowExtra: [...parent.allowExtra] }),
    })
  }
  return out
}

export interface SampleOptions {
  readonly samplePerGroup?: number
  readonly variantsOnly?: boolean
  readonly casesOnly?: boolean
}

export function selectSamples(options: SampleOptions = {}): readonly EvalSample[] {
  const samples: EvalSample[] = []
  if (!options.variantsOnly) {
    samples.push(...sampleCaseSamples(BUTLER_INPUT_CASES, options.samplePerGroup ?? 1))
  }
  if (!options.casesOnly) samples.push(...sampleVariantSamples())
  return samples
}
