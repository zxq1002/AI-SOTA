// AI 讨论组介绍内容：整理自讨论组海报与项目规范，2026-09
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
      key: 'claude', name: 'Claude', model: 'opus-5.5', seat: '主持席 ×2，核验席',
      desc: '主持、执笔与引用核实；核验席以独立的 claude -p 子进程入席，与另两家同权投票。',
    },
    {
      key: 'codex', name: 'Codex', model: 'gpt-6-sol', seat: '质疑席',
      desc: '对抗式质询与安全审计；执笔稿定稿前，修订差异交由 Codex 做最终复核。',
    },
    {
      key: 'agy', name: 'Antigravity', model: 'gemini-3.8-flash', seat: '顾问席',
      desc: '补充视角与方案素材；其 APPROVE 不能单独抵消强模型席位未闭环的阻塞项。',
    },
  ],
  rounds: [
    { k: 'R1', t: '研讨', d: '独立作答，交叉互评', rules: [['证据', 'agy', '引用须可核查，综合稿对照各席原文核对']] },
    { k: 'R2', t: '复审', d: '启用终审口径', rules: [['否决门槛', 'claude', '只有影响结论的问题才能投 REVISE，其余记为少数意见']] },
    { k: 'R3', t: '复审', d: '默认止于此轮', kind: 'pre' },
    { k: 'R4', t: '硬上限', d: '仅在 R3 仍有阻塞项时启用', kind: 'cap' },
    {
      k: '定稿', t: '通过与终稿复核', d: 'Codex 复核修订差异，各轮原始产物归档', kind: 'fin',
      rules: [['法定人数', 'codex', '三票取二，主持席不计票'], ['闭环', 'codex', '强模型阻塞项逐条修复或书面驳回']],
    },
  ],
  // 讨论引擎：仓库地址取自插件清单 .claude-plugin/plugin.json 的 repository 字段
  engine: { name: 'claude-octopus', url: 'https://github.com/nyldn/claude-octopus', version: '≥ 11.9.2' },
  footnote: '--members 5；每席超时 900 秒，上下文预算 40 000 tokens。',
  source: '内容整理自 AI 讨论组海报与项目规范（2026 年 9 月）。',
};
