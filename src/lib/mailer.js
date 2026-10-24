// 发信：SMTP（nodemailer）。未配置时返回 null，议题申请入口随之关闭
import nodemailer from 'nodemailer';

/**
 * @param {{ smtp: { host, port, secure, user, pass }, mailFrom: string }} config
 * @returns {{ send(msg: { to: string, subject: string, text: string, headers?: object }): Promise<void> } | null}
 */
export function createMailer(config) {
  const s = config.smtp || {};
  // 本地开发：MAIL_DEV_LOG=1 时把邮件打印到控制台，便于不配置 SMTP 预览议题流程
  if (!s.host && config.mailDevLog) {
    return { async send(m) { console.log(`\n[开发邮件] 收件人 ${m.to}\n主题：${m.subject}${m.headers ? `\n邮件头：${JSON.stringify(m.headers)}` : ''}\n${m.text}\n`); } };
  }
  if (!s.host || !config.mailFrom) return null;
  const transport = nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: s.user ? { user: s.user, pass: s.pass } : undefined,
    // 发信不能拖住请求：连接、问候、发送各自限时
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  return {
    // headers：附加邮件头（如订阅通知的 List-Unsubscribe），由调用方保证不含换行
    async send({ to, subject, text, headers }) {
      await transport.sendMail({ from: config.mailFrom, to, subject, text, ...(headers ? { headers } : {}) });
    },
  };
}

// 邮箱脱敏：保留用户名前两位与域名首字母和后缀，如 zh***@g***.com
export function maskEmail(email) {
  const [local, domain = ''] = String(email || '').split('@');
  const keep = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${keep}***@${host.slice(0, 1)}***${tld}`;
}

// 邮箱格式：只做基本校验（真实性由验证邮件确认）
export function normEmail(v) {
  const s = String(v || '').trim().toLowerCase();
  if (s.length > 254 || !/^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(s)) return '';
  return s;
}
