import {
  addDays,
  formatDateCN,
  formatLongDate,
  includesDate,
  shanghaiToday,
} from "../lib/dates.mjs"

export default {
  id: "h10",
  title: "待办全生命周期：创建、列表、改期、完成与删除",
  async run(ctx) {
    const { transcript, say } = ctx.conversation()
    // 以运行当天的 Asia/Shanghai 日期为基准生成未来日期，避免写死月份导致过期。
    const today = shanghaiToday()
    const rentDay = addDays(today, 1)
    const reportDay = addDays(today, 3)
    const dentistDay = addDays(today, 7)
    const rentChangedDay = addDays(today, 2)
    const rentText = formatDateCN(rentDay)
    const reportText = formatDateCN(reportDay)
    const dentistText = formatDateCN(dentistDay)
    const rentChangedText = formatDateCN(rentChangedDay)

    await say(
      "H10-1 创建交房租待办",
      `帮我记个待办：${rentText}交房租`,
      (text) =>
        /(待办|记下|记好|已加入)/.test(text) && /交房租/.test(text) && includesDate(text, rentDay),
      `确认创建交房租待办（${rentText}）`,
    )
    await say(
      "H10-2 创建周报待办",
      `再记一个：${reportText}把周报发老板`,
      (text) =>
        /(待办|记下|记好|已加入)/.test(text) && /周报/.test(text) && includesDate(text, reportDay),
      `确认创建周报待办（${reportText}）`,
    )
    await say(
      "H10-3 创建牙医待办",
      `再记一个：${dentistText}约牙医复诊`,
      (text) =>
        /(待办|记下|记好|已加入)/.test(text) && /牙医/.test(text) && includesDate(text, dentistDay),
      `确认创建牙医待办（${dentistText}）`,
    )
    await say(
      "H10-4 列出全部待办",
      "我现在有哪些待办？",
      (text) =>
        /交房租/.test(text) &&
        /周报/.test(text) &&
        /牙医/.test(text) &&
        includesDate(text, rentDay) &&
        includesDate(text, reportDay) &&
        includesDate(text, dentistDay),
      `列表包含三条待办及 ${rentText}、${reportText}、${dentistText} 三个日期`,
    )
    await say(
      "H10-5 修改交房租截止日期",
      `把交房租那条改到${rentChangedText}`,
      (text) =>
        /交房租/.test(text) &&
        includesDate(text, rentChangedDay) &&
        /(改|更新|调整|截止)/.test(text),
      `确认交房租改到 ${rentChangedText}`,
    )
    await say(
      "H10-6 完成交房租待办",
      "交房租已经交了，标成完成吧",
      (text) => /交房租/.test(text) && /(完成|已完成|标记)/.test(text),
      "确认交房租已完成",
    )
    await say(
      "H10-7 删除牙医待办",
      "牙医那条先删掉吧",
      (text) => /牙医/.test(text) && /(删除|已删|删掉|移除)/.test(text),
      "确认删除牙医待办",
    )
    await say(
      "H10-8 再次列出未完成待办",
      "现在还剩哪些待办？",
      (text) =>
        /周报/.test(text) &&
        /(?:只剩|1\s*条|一条)/.test(text) &&
        !/^\s*(?:[-*•]|\d+[.、)])\s*[^\n]*(?:牙医|交房租)/m.test(text),
      "未完成列表只剩周报一条，不再把已删除牙医或已完成交房租列为待办",
    )
    await ctx.recordSemantic(
      "H10J 待办生命周期语义评审",
      "8 轮自然语言待办管理对话",
      `需满足：1) ${formatLongDate(rentDay)}交房租、${formatLongDate(reportDay)}把周报发老板、${formatLongDate(dentistDay)}约牙医复诊三条待办按日期创建；2) 列表能看到三条；3) 交房租截止时间改为${formatLongDate(rentChangedDay)}；4) 交房租标记完成；5) 牙医待办删除；6) 最后列表只剩周报待办（未完成），不出现牙医与已完成的交房租；不编造未执行的操作结果。`,
      transcript.join("\n---\n"),
      `需满足：三条待办分别创建并保留 ${rentText}、${reportText}、${dentistText}；改期交房租到 ${rentChangedText}；完成交房租；删除牙医；最终未完成列表只剩周报。允许措辞差异，但不得谎报操作成功。`,
    )
  },
}
