import {
  formatDateCN,
  formatLongDate,
  mentionsExpectedDateOrRelative,
  nextWeekWeekday,
  shanghaiToday,
} from "../lib/dates.mjs"

export default {
  id: "h12",
  title: "日程管理：创建、冲突判断、改期与查询",
  async run(ctx) {
    const { transcript, say } = ctx.conversation()
    // “下周三”按运行当天的 Asia/Shanghai 日期动态计算，避免写死某次运行的日期。
    const nextWednesday = nextWeekWeekday(shanghaiToday(), 3)
    const dateLabel = formatDateCN(nextWednesday)
    const longDate = formatLongDate(nextWednesday)
    const dateOk = (text) => mentionsExpectedDateOrRelative(text, nextWednesday, "下周三")

    await say(
      "H12-1 创建产品评审会",
      "下周三下午3点要开产品评审会，帮我加到日历里，开一个小时",
      (text) =>
        /(评审会|产品评审)/.test(text) &&
        dateOk(text) &&
        /(15[:：]00|下午\s*3\s*点|下午3点)/.test(text),
      `确认创建下周三（${dateLabel}）15:00 产品评审会`,
    )
    await say(
      "H12-2 创建体检日程",
      "下周三上午10点我要去体检，也加一下",
      (text) =>
        /体检/.test(text) && dateOk(text) && /(10[:：]00|上午\s*10\s*点|10\s*点)/.test(text),
      `确认创建下周三（${dateLabel}）10:00 体检`,
    )
    await say(
      "H12-3 冲突判断",
      "下周三下午3点半我想约个客户电话会，会和我已有的安排冲突吗？",
      (text) => /(冲突|重叠|已有安排|重合)/.test(text) && /评审会/.test(text),
      "识别 15:30 与 15:00 产品评审会冲突",
    )
    await say(
      "H12-4 评审会改到下午4点",
      "把产品评审会改到下午4点吧",
      (text) =>
        /评审会/.test(text) &&
        dateOk(text) &&
        /(16[:：]00|下午\s*4\s*点|下午4点)/.test(text) &&
        /(改|更新|调整)/.test(text),
      `确认产品评审会改到 ${dateLabel} 16:00`,
    )
    await say(
      "H12-5 查询下周三安排",
      "下周三我有哪些安排？",
      (text) =>
        /评审会/.test(text) &&
        /体检/.test(text) &&
        dateOk(text) &&
        /(16[:：]00|下午\s*4\s*点|4\s*点)/.test(text) &&
        /(10[:：]00|上午\s*10\s*点|10\s*点)/.test(text),
      "列表含评审会（16:00）与体检（10:00）",
    )
    await ctx.recordSemantic(
      "H12J 日程管理语义评审",
      "5 轮自然语言日程管理对话",
      `需满足：正确理解“下周三”为 ${longDate}；创建 15:00 产品评审会与 10:00 体检；判断 15:30 客户电话会与产品评审会时间冲突；将产品评审会改到 16:00；查询下周三安排时包含体检（10:00）和评审会（16:00）；不编造其他日程。`,
      transcript.join("\n---\n"),
      `需满足：下周三=${longDate}；创建评审会15:00与体检10:00；15:30 与评审会冲突；改期到16:00；最终查询包含两项及正确时间。允许措辞差异。`,
    )
  },
}
