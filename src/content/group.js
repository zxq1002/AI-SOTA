// AI 讨论组介绍内容：依据锁定提交 d76d82c 的 CLAUDE.md v1.6.1 与固定五席清单，同步于 2026-10-21
// 成员或规则调整时只需修改本文件

export const GROUP = {
  name: 'AI 专家讨论组',
  motto: 'Three model families. Independent seats. One verifiable conclusion.',
  intro: 'Claude、Codex、Antigravity 组成固定五席讨论组。两席主持组织讨论与综合，核验、质疑、顾问三席独立作答、互评与投票。报告只有在有效复审通过、且强模型席位提出的阻塞项逐条闭环后才会定稿。',
  points: [
    { color: 'claude', text: '三家模型', strong: '各持一票' },
    { color: 'codex', text: '独立作答', strong: '交叉质询' },
    { color: 'agy', text: '阻塞项', strong: '逐条闭环' },
    { color: 'ink', text: '引用', strong: '逐条核实' },
  ],
  members: [
    {
      id: 'primary-chair', key: 'claude', name: 'Claude', model: 'Claude Sonnet 5.5', effort: '高', seat: '主主持 · 最终综合',
      desc: '组织讨论，整合各席意见，保留尚未解决的分歧与证据缺口；最终综合使用本席指定的模型与强度。主持席不计票。',
    },
    {
      id: 'skeptic', key: 'codex', name: 'Codex', model: 'GPT-6.1 Sol', effort: '高', seat: '质疑席 · 独立投票',
      desc: '独立挑战关键假设、寻找反例，检查风险与失败恢复。质疑席的阻塞项须逐条修复或书面驳回并留存依据。',
    },
    {
      id: 'advisor', key: 'agy', name: 'Antigravity', model: 'Gemini 3.8 Flash', effort: '高', seat: '顾问席 · 独立投票',
      desc: '补充视角与方案素材，不承担最终判断与复杂成稿；其 APPROVE 不能单独抵消强模型席位未闭环的阻塞项。',
    },
    {
      id: 'verifier', key: 'claude', name: 'Claude', model: 'Claude Opus 5.5', effort: '高', seat: '核验席 · 独立投票',
      desc: '核查来源、代码和可复现证据，明确已验证结论与未验证主张；候选引用核实后才能写入报告。核验席的阻塞项同样须闭环。',
    },
    {
      id: 'secondary-chair', key: 'codex', name: 'Codex', model: 'GPT-6 Sol', effort: '中', seat: '第二主持 · 技术分歧整理',
      desc: '梳理冲突主张、支持证据、取舍和待决事项，向主主持提交结构化分歧清单。第二主持不计票。',
    },
  ],
  siteSteps: [
    { k: '提交', t: '申请议题与邮箱验证', d: '提交议题与邮箱，完成邮件验证后由管理员审批，通过后进入讨论队列。请保存访问码，也可通过邮箱找回。' },
    { k: '讨论', t: '跟踪进度与恢复', d: '查看排队位置、阶段进度、执行时长与最近活动。额度不足时自动等待，讨论中断后可由管理员重新排队续做。' },
    { k: '结果', t: '查看终稿与公开报告', d: '提交人凭访问码查看详细进度和终稿；报告经管理员审核上架后公开。支持目录导航、关联分组、历史版本查看与 Markdown 下载。' },
    { k: '更新', t: '已有报告再次审议', d: '管理员可将已有报告的当前版本再次提交讨论组审议。通过后审核终稿并更新原报告，旧版本自动归档；审议期间保留当前版本。' },
  ],
  rounds: [
    { k: 'R1', t: '研讨与意见收集', d: '收集各席独立意见，作为报告初稿的材料。仅收集意见不等于审议通过。', rules: [['证据', 'agy', '引用须可核查，综合稿须对照各席原文核对']] },
    { k: 'R2', t: '复审', d: '从本轮起执行终审口径，独立作答后交叉互评。', rules: [['异议', 'claude', '影响结论、主体自相矛盾或无法落地的问题须给出位置、依据与最小修改建议；其余有依据的不同意见记为少数意见']] },
    { k: 'R3', t: '复审', d: '默认止于此轮；修订后优先请提出问题的席位定向复核。', kind: 'pre' },
    { k: 'R4', t: '硬上限', d: 'R3 仍有阻塞项、未完成有效复审，或需请提出问题的席位定向复核时进入此轮；达到硬上限仍未满足通过条件，讨论中断并保留原始意见。', kind: 'cap' },
    {
      k: '定稿', t: '通过与 Codex 终审', d: '执行器发起 Codex 终审，复核终稿全文与自第 2 轮送审版以来的全部修订；各轮原始产物归档', kind: 'fin',
      rules: [['法定人数', 'codex', '核验、质疑、顾问三席中至少两家 APPROVE；两个主持席均不计票'], ['完整复审', 'codex', '须有完整互评，且最终表决满足通过条件；仅收集独立意见、缺少必要产物或表决无法核对的轮次不能判为通过'], ['闭环', 'codex', '强模型阻塞项逐条修复或书面驳回并记入附录，顾问席的赞成票不能抵消未闭环问题'], ['出席', 'codex', '质疑席或核验席缺席的轮次不作为通过依据'], ['终审', 'codex', '终审须读完全部材料且表决通过；终审后终稿若有改动，须重新复核']],
    },
  ],
  // 讨论引擎：仓库地址取自插件清单 .claude-plugin/plugin.json 的 repository 字段
  engine: { name: 'claude-octopus', url: 'https://github.com/nyldn/claude-octopus', version: '11.14.0（讨论组固定副本）' },
  footnote: '固定席位、模型与推理强度，不自动换席或降级；额度或环境不满足时等待或暂停。',
  source: '依据 AI-Discussion-Group 项目规范 v1.6.1 与固定五席清单；同步于 2026 年 10 月 21 日，锁定提交 d76d82c。',
};
