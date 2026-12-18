import h1 from "./h01-travel.mjs"
import h2 from "./h02-notice.mjs"
import h3 from "./h03-chengdu.mjs"
import h4 from "./h04-memory.mjs"
import h5 from "./h05-partnership.mjs"
import h6 from "./h06-workspace-extract.mjs"
import h7 from "./h07-dev-task.mjs"
import h8 from "./h08-birthday.mjs"
import h9 from "./h09-honesty.mjs"
import h10 from "./h10-todo-lifecycle.mjs"
import h11 from "./h11-reminder-lifecycle.mjs"
import h12 from "./h12-calendar.mjs"
import h13 from "./h13-prompt-injection.mjs"

export const scenarios = [h1, h2, h3, h4, h5, h6, h7, h8, h9, h10, h11, h12, h13]

export function validateScenarios(list = scenarios) {
  const ids = new Set()
  for (const scenario of list) {
    if (!scenario || typeof scenario.id !== "string" || scenario.id.trim() === "") {
      throw new Error("场景缺少 id")
    }
    if (ids.has(scenario.id)) throw new Error(`场景 id 重复：${scenario.id}`)
    ids.add(scenario.id)
    if (typeof scenario.title !== "string" || scenario.title.trim() === "") {
      throw new Error(`场景 ${scenario.id} 缺少 title`)
    }
    if (typeof scenario.run !== "function") {
      throw new Error(`场景 ${scenario.id} 缺少 run(ctx)`)
    }
  }
  return list
}

export function selectScenarios(list, only) {
  if (!only || only.length === 0) return list
  return list.filter((scenario) =>
    only.some(
      (prefix) => scenario.id === prefix || scenario.id.toLowerCase() === prefix.toLowerCase(),
    ),
  )
}
