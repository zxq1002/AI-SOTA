// 议题通知邮件（纯文本）
import { config } from '../config.js';
import { dateTime } from './html.js';
import { REJECTED_TTL_DAYS } from '../services/topics.js';

export const sign = () => `\n\n——\n${config.siteTitle}\n此邮件由系统自动发送，请勿直接回复。`;
const quoteTitle = (t) => `《${t.title}》`;

export function verifyMail({ topic, verifyUrl, verifyCode, detailUrl, accessCode }) {
  if (topic.kind === 'interpretation') return {
    subject: `【${config.brandName}】请校验邮箱以提交翻译解读：${topic.title}`.slice(0, 160),
    text: `你好，

你在 ${config.siteTitle} 提交了科技资讯翻译解读${quoteTitle(topic)}。请任选一种方式完成邮箱校验（30 分钟内有效）：

1. 打开验证链接：
${verifyUrl}

2. 在提交页面输入验证码：${verifyCode}

校验后翻译解读进入管理员审批。之后可凭以下信息随时查看审批与执行进度：

访问链接：${detailUrl}
访问码：${accessCode}

如果不是你本人提交，请忽略本邮件，未校验的申请会在 24 小时后自动删除。${sign()}`,
  };
  return {
    subject: `【${config.brandName}】请校验邮箱以提交议题：${topic.title}`.slice(0, 160),
    text: `你好，

你在 ${config.siteTitle} 提交了讨论议题${quoteTitle(topic)}。请任选一种方式完成邮箱校验（30 分钟内有效）：

1. 打开验证链接：
${verifyUrl}

2. 在提交页面输入验证码：${verifyCode}

校验后议题进入管理员审批。之后可凭以下信息随时查看审批与讨论进度：

访问链接：${detailUrl}
访问码：${accessCode}

如果不是你本人提交，请忽略本邮件，未校验的申请会在 24 小时后自动删除。${sign()}`,
  };
}

export function approvedMail({ topic, detailUrl, position }) {
  if (topic.kind === 'interpretation') return {
    subject: `【${config.brandName}】翻译解读已通过审批：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的翻译解读${quoteTitle(topic)}已通过管理员审批，进入待执行队列${position ? `（当前排第 ${position} 位）` : ''}。系统会抓取原文并由指定执行器完成翻译与解读，开始执行、中断与恢复、完成时会再发邮件通知你。

查看进度：${detailUrl}
访问码见提交时的验证邮件；遗忘时可在该页面申请发送新访问码。${sign()}`,
  };
  return {
    subject: `【${config.brandName}】议题已通过审批：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}已通过管理员审批，进入待讨论队列${position ? `（当前排第 ${position} 位）` : ''}。排队位次包含后台报告审议任务，部分任务不在前台列表展示。讨论组同一时间只讨论一个议题，开始讨论、讨论中断与恢复、讨论完成时会再发邮件通知你。

查看进度：${detailUrl}
访问码见提交时的验证邮件；遗忘时可在该页面申请发送新访问码。${sign()}`,
  };
}

export function rejectedMail({ topic, reason, detailUrl = '', deadline = '', canResubmit = false }) {
  const by = deadline ? `在北京时间 ${dateTime(deadline)} 前` : `在 ${REJECTED_TTL_DAYS} 天内`;
  const at = deadline ? `于北京时间 ${dateTime(deadline)}` : `在 ${REJECTED_TTL_DAYS} 天后`;
  const next = canResubmit
    ? `你可以${by}按上述原因修改后重新提交（打开下方链接，凭访问码进入，在“修改后重新提交”中编辑标题与说明），议题会回到管理员审批；也可以直接删除。逾期未重新提交的，议题将自动删除，无法恢复。`
    : `此议题不能修改后重新提交，将${at} 自动删除，无法恢复；在此之前你可以凭访问码查看或删除。如有新的想法，欢迎另行提交议题。`;
  return {
    subject: `【${config.brandName}】议题未通过审批：${topic.title}`.slice(0, 160),
    text: `你好，

很抱歉，你提交的议题${quoteTitle(topic)}未通过管理员审批。

原因：${reason}

${next}${detailUrl ? `

查看议题：${detailUrl}
访问码见提交时的验证邮件；遗忘时可在该页面申请发送新访问码。` : ''}${sign()}`,
  };
}

// detailUrl 为空的兜底文案属防御性保留：当前路由在未配置有效 PUBLIC_URL 时不会发送这四类通知
export function startedMail({ topic, detailUrl }) {
  if (topic.kind === 'interpretation') return {
    subject: `【${config.brandName}】翻译解读开始执行：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的翻译解读${quoteTitle(topic)}已开始执行。系统会抓取原文并由指定执行器完成翻译与解读，额度不足时会暂停，额度恢复后自动继续。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
  return {
    subject: `【${config.brandName}】议题开始讨论：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}已开始讨论。讨论按讨论组规约进行，默认 1 轮研讨加 2 轮复审，通常需要数小时；额度不足时会暂停，额度恢复后自动继续。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
}

/** 讨论中断：通用文案，不携带面向管理员的内部中断详情（原因在议题详情页查看） */
export function interruptedMail({ topic, detailUrl }) {
  if (topic.kind === 'interpretation') return {
    subject: `【${config.brandName}】翻译解读中断：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的翻译解读${quoteTitle(topic)}暂时中断。管理员处理后重新排队，已完成的阶段不会重做；恢复执行时会再发邮件通知你。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
  return {
    subject: `【${config.brandName}】议题讨论中断：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}的讨论暂时中断。管理员处理后重新排队，讨论将从当前进度继续，已完成的阶段不会重做；恢复讨论时会再发邮件通知你。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
}

/** 重新排队后恢复讨论（断点续做）：与中断通知配对，区别于首次开始的措辞。
 * 自动续修没有发出中途中断通知，使用中性进展表述避免误导提交人。 */
export function resumedMail({ topic, detailUrl, auto = false }) {
  if (topic.kind === 'interpretation') return {
    subject: `【${config.brandName}】翻译解读已恢复执行：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的翻译解读${quoteTitle(topic)}已恢复执行，已完成的阶段不会重做，无需重新提交。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
  if (auto) return {
    subject: `【${config.brandName}】议题继续讨论：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}正在按讨论组规约继续复核，已完成的阶段会保留，无需重新提交。讨论完成后会再通知你。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
  return {
    subject: `【${config.brandName}】议题已恢复讨论：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}已恢复讨论，从中断处的进度继续，已完成的阶段不会重做，无需重新提交。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
}

export function completedMail({ topic, detailUrl }) {
  if (topic.kind === 'interpretation') return {
    subject: `【${config.brandName}】翻译解读完成：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的翻译解读${quoteTitle(topic)}已完成，等待管理员审核上架；上架后会再通知你。

${detailUrl ? `查看进度：${detailUrl}` : '请使用提交时保存的固定链接查看进度。'}${sign()}`,
  };
  return {
    subject: `【${config.brandName}】议题讨论完成：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}已讨论完成，可凭访问码查看讨论结果。报告经管理员审核上架后会再通知你。

${detailUrl ? `查看结果：${detailUrl}` : '请使用提交时保存的固定链接查看结果。'}${sign()}`,
  };
}

/** 报告公开上架；wasPrivate 表示此前已按私密上架通知过，本次是改为公开 */
export function publishedMail({ topic, reportUrl, wasPrivate = false }) {
  return {
    subject: `【${config.brandName}】议题报告已公开发布：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}的讨论报告${wasPrivate ? '已由私密访问改为公开' : '已公开上架'}，所有读者均可阅读：

${reportUrl}

感谢你的提议。${sign()}`,
  };
}

/** 报告按私密访问上架：读者须凭访问口令阅读，不出现在列表与订阅中 */
export function privatePublishedMail({ topic, reportUrl }) {
  return {
    subject: `【${config.brandName}】议题报告已上架（私密访问）：${topic.title}`.slice(0, 160),
    text: `你好，

你提交的议题${quoteTitle(topic)}的讨论报告已上架，设为私密访问：需凭访问口令阅读，不出现在报告列表和订阅中。访问口令由管理员另行提供。

${reportUrl}

如之后改为公开，会再通知你。感谢你的提议。${sign()}`,
  };
}

export function accessMail({ topic, detailUrl, accessCode }) {
  return {
    subject: `【${config.brandName}】议题访问码：${topic.title}`.slice(0, 160),
    text: `你好，

已为议题${quoteTitle(topic)}生成新的访问码，旧访问码随即失效。

访问链接：${detailUrl}
访问码：${accessCode}

如果不是你本人申请，可以忽略本邮件，但请留意保管新访问码。${sign()}`,
  };
}
