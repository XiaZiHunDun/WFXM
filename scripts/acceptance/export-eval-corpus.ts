/**
 * P22-D：把 P22-A 的 TS 语料（cases + variants）导出为 JSON，供纯 Node 的
 * human-sim 套件在 `--corpus` 时加载。不写库、不联网。
 */
import {
  BUTLER_INPUT_CASES,
  BUTLER_INPUT_VARIANTS,
  caseStatus,
} from "../../tests/eval/corpus/butler-input-cases.js"

const payload = {
  cases: BUTLER_INPUT_CASES.map((input) => ({
    id: input.id,
    group: input.group,
    domain: input.domain,
    turns: input.turns,
    slots: input.slots,
    state: input.state,
    risk: input.risk,
    expect: input.expect,
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.allowExtra === undefined ? {} : { allowExtra: input.allowExtra }),
    ...(input.clarifyAbout === undefined ? {} : { clarifyAbout: input.clarifyAbout }),
    ...(input.gaps === undefined ? {} : { gaps: input.gaps }),
    ...(input.note === undefined ? {} : { note: input.note }),
    status: caseStatus(input),
  })),
  variants: BUTLER_INPUT_VARIANTS,
}

process.stdout.write(JSON.stringify(payload))
