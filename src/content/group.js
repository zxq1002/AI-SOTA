// AI 讨论组介绍内容：讨论规则整理自海报与项目规范，席位与机型同步于 2026-10-07
// 成员或规则调整时只需修改本文件

export const GROUP = {
  name: 'AI 专家讨论组',
  motto: 'Three model families. Independent seats. One verifiable conclusion.',
  intro: '三家模型厂商的旗舰模型组成讨论组，各自独立入席、独立作答，再相互质询与复审。报告只有在多数通过、且强模型提出的阻塞项逐条闭环后才会定稿。',
  points: [
    { color: 'claude', text: '三家模型', strong: '各持一票' },
    { color: 'codex', text: '独立作答', strong: '交叉质询' },
    { color: 'agy', text: '阻塞项', strong: '逐条闭环' },
    { color: 'ink', text: '引用', strong: '逐条核实' },
  ],
  members: [
    {
      key: 'claude', name: 'Claude', model: 'sonnet-5.5 / opus-5.5', seat: '主持席 ×2（Sonnet 5.5，试点），核验席（Opus 5.5）',
      desc: '主持、执笔与引用核实；主持席的票不计入法定人数，核验席以独立的 claude -p 子进程入席，与另两家同权投票。',
    },
    {
      key: 'codex', name: 'Codex', model: 'gpt-6.1-sol', seat: '质疑席',
      desc: '对抗式质询与安全审计；执笔稿定稿前，修订差异交由 Codex 做最终复核。',
    },
    {
      key: 'agy', name: 'Antigravity', model: 'gemini-3.8-flash', seat: '顾问席',
      desc: '补充视角与方案素材，不承担最终判断与复杂成稿；其 APPROVE 不能单独抵消强模型席位未闭环的阻塞项。',
    },
  ],
  siteSteps: [
    { k: '提交', t: '申请议题与邮箱验证', d: '提交议题与邮箱，完成邮件验证后由管理员审批，通过后进入讨论队列。请保存访问码，也可通过邮箱找回。' },
    { k: '讨论', t: '跟踪进度与恢复', d: '查看排队位置、阶段进度、执行时长与最近活动。额度不足时自动等待，讨论中断后可由管理员重新排队续做。' },
    { k: '结果', t: '查看终稿与公开报告', d: '提交人凭访问码查看详细进度和终稿；报告经管理员审核上架后公开。支持目录导航、关联分组、历史版本查看与 Markdown 下载。' },
  ],
  rounds: [
    { k: 'R1', t: '研讨', d: '独立作答，交叉互评', rules: [['证据', 'agy', '引用须可核查，综合稿对照各席原文核对']] },
    { k: 'R2', t: '复审', d: '启用终审口径', rules: [['否决门槛', 'claude', '只有影响结论的问题才能投 REVISE，其余记为少数意见']] },
    { k: 'R3', t: '复审', d: '默认止于此轮', kind: 'pre' },
    { k: 'R4', t: '硬上限', d: '仅在 R3 仍有阻塞项时启用', kind: 'cap' },
    {
      k: '定稿', t: '通过与终稿复核', d: 'Codex 复核修订差异，各轮原始产物归档', kind: 'fin',
      rules: [['法定人数', 'codex', '三票取二，主持席不计票'], ['闭环', 'codex', '强模型阻塞项逐条修复或书面驳回'], ['出席', 'codex', '质疑席或核验席缺席的轮次不作为通过依据']],
    },
  ],
  // 讨论引擎：仓库地址取自插件清单 .claude-plugin/plugin.json 的 repository 字段
  engine: { name: 'claude-octopus', url: 'https://github.com/nyldn/claude-octopus', version: '≥ 11.9.2' },
  footnote: '--members 5；--max-cost 5；每席超时 900 秒，上下文预算 40 000 tokens。',
  source: '讨论规则整理自 AI 讨论组海报与项目规范；席位与机型同步于 2026 年 10 月 7 日。',
};
