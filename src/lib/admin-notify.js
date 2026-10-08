// 管理员通知设置：存放在 meta.admin_notify，后台“设置”页维护
// push：PushPlus 渠道（需部署时配置 PUSHPLUS_TOKEN）；mail：经站点 SMTP 发给指定接收邮箱
import { isPushChannel, DEFAULT_PUSH_CHANNEL } from './pushplus.js';
import { normEmail } from './mailer.js';
import { UserError } from '../services/store.js';

/** 读取设置；未保存过时：PushPlus 按部署配置启用，渠道取 PUSHPLUS_CHANNEL（缺省新消息ClawBot），邮件关闭 */
export function readNotifySettings(db, config) {
  let s = {};
  try { s = JSON.parse(db.getMeta('admin_notify') || '{}') || {}; } catch { s = {}; }
  const envChannel = isPushChannel(config.pushplus?.channel) ? config.pushplus.channel : DEFAULT_PUSH_CHANNEL;
  return {
    push: {
      enabled: s.push?.enabled !== undefined ? !!s.push.enabled : true,
      channel: isPushChannel(s.push?.channel) ? s.push.channel : envChannel,
    },
    mail: { enabled: !!s.mail?.enabled, to: normEmail(s.mail?.to) },
  };
}

/** 校验并保存；返回规范化后的设置 */
export function saveNotifySettings(db, input, { pushAvailable, mailAvailable }, config = {}) {
  const b = input || {};
  const cur = readNotifySettings(db, config);
  const channel = String(b.pushChannel || '');
  if (!isPushChannel(channel)) throw new UserError('通知渠道无效');
  const rawTo = String(b.mailTo || '').trim();
  if (mailAvailable && rawTo && !normEmail(rawTo)) throw new UserError('接收邮箱格式不正确');
  // 方式不可用时页面禁用其字段、浏览器不会提交：保留原设置，仅暂停发送，恢复后无需重填
  const next = {
    push: { enabled: pushAvailable ? b.pushEnabled === '1' : cur.push.enabled, channel },
    mail: mailAvailable ? { enabled: b.mailEnabled === '1', to: normEmail(rawTo) } : cur.mail,
  };
  if (mailAvailable && next.mail.enabled && !next.mail.to) throw new UserError('启用邮件通知需要填写接收邮箱');
  db.setMeta('admin_notify', JSON.stringify(next));
  return next;
}
