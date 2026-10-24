// 报告订阅邮件（纯文本）：验证码邮件与更新通知
import { config } from '../config.js';
import { sign } from './topic-mail.js';
import { SUB_VERIFY_TTL_MIN } from '../services/subscriptions.js';

// 写入主题与正文单行位置的文字：去掉换行与控制字符，防止邮件头注入与版式错乱
export const oneLine = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, max);
const quoteTitle = (t) => `《${oneLine(t)}》`;

export function subscribeVerifyMail({ reportTitle, code }) {
  return {
    subject: `【${config.brandName}】订阅验证码：${quoteTitle(reportTitle)}`.slice(0, 160),
    text: `你好，

你在 ${config.siteTitle} 申请订阅报告${quoteTitle(reportTitle)}的更新通知。

验证码：${code}

请在订阅页面输入验证码完成订阅，${SUB_VERIFY_TTL_MIN} 分钟内有效。

如果不是你本人操作，请忽略本邮件，不会产生任何订阅。${sign()}`,
  };
}

/** 更新通知：版本号、日期与备注取自待发记录指向的版本；附 RFC 8058 一键退订邮件头 */
export function reportUpdateMail({ item, reportUrl, unsubscribeUrl }) {
  const ver = oneLine(item.label, 40) || `r${item.seq}`;
  const date = item.doc_date ? `（文档日期 ${oneLine(item.doc_date, 20)}）` : '';
  const note = oneLine(item.note, 200);
  return {
    subject: `【${config.brandName}】报告已更新：${quoteTitle(item.title)} ${ver}`.slice(0, 160),
    text: `你好，

你订阅的报告${quoteTitle(item.title)}已更新至 ${ver}${date}。
${note ? `\n更新说明：${note}\n` : ''}
阅读：${reportUrl}

——
不想再收到此报告的更新？退订：${unsubscribeUrl}${sign()}`,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}
