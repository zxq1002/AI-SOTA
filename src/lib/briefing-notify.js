// 简报待审通知：机器提交进入待审时，按后台“设置”页的管理员通知方式（PushPlus、邮件）提醒审核。
// 待审稿是未经人工确认的原文，可能正因命中敏感规则而待审，所以通知只含元数据，
// 不含标题、摘要或正文，避免原文经第三方推送渠道外传。
import { readNotifySettings } from './admin-notify.js';
import { trustedSiteOrigin } from './site-url.js';

export const BRIEFING_REVIEW_REASONS = {
  existing_slot_revision: '同一归属日已有简报，新提交作为修订待审',
  manual_policy: '系列发布策略为全部待审',
  global_paused: '全局自动上架已暂停',
  configuration_changed: '处理期间扫描规则或发布配置发生变化',
  sensitive_decision: '命中需人工处置的敏感规则',
  scan_error: '敏感扫描出错',
  scan_incomplete: '敏感扫描未完整完成',
  redaction_validation_failed: '脱敏后校验未通过',
  storage_retry: '存储重试后转人工审核',
};
const reasonText = (reason) => (Object.hasOwn(BRIEFING_REVIEW_REASONS, reason) ? BRIEFING_REVIEW_REASONS[reason] : '需要人工审核');

/** 生成通知标题与正文；只使用系列、日期、原因等元数据。 */
export function briefingPendingNotice({ receipt, feed, credential, transport, adminUrl }) {
  const feedName = feed?.name || receipt.feed_id;
  const source = feed?.channel_name || feed?.channel_key || '未知来源';
  const via = `${transport === 'http' ? 'HTTP API' : 'MCP'}（${credential === 'oauth' ? 'OAuth 授权' : '固定令牌'}）`;
  return {
    title: `待审核简报：${feedName} ${receipt.brief_date}`,
    content: [
      '有机器提交的科技简报等待审核',
      `来源：${source}`,
      `系列：${feedName}`,
      `归属日：${receipt.brief_date}`,
      `原因：${reasonText(receipt.review_reason)}`,
      `提交方式：${via}`,
      ...(receipt.briefing_status === 'published' ? ['当前公开版本保持不变，审核通过后才会替换。'] : []),
      ...(adminUrl ? [`审核：${adminUrl}`] : []),
    ].join('\n'),
  };
}

/**
 * 创建待审通知发送器。返回的函数不会抛出：发送失败只写日志，不影响提交回执。
 * @returns {(input: { receipt: object, credential?: string, transport?: string }) => Promise<{ attempted: number, delivered: number }>}
 */
export function createBriefingPendingNotifier({ db, config, briefings, pusher, mailer, log }) {
  return async ({ receipt, credential, transport }) => {
    try {
      const settings = readNotifySettings(db, config);
      const origin = trustedSiteOrigin(config.publicUrl);
      const notice = briefingPendingNotice({
        receipt,
        feed: briefings.getFeed(receipt.feed_id),
        credential,
        transport,
        adminUrl: origin ? `${origin}/admin/briefings/${encodeURIComponent(receipt.briefing_id)}` : '',
      });
      const jobs = [];
      if (pusher && settings.push.enabled) jobs.push(['PushPlus', () => pusher.send({ ...notice, channel: settings.push.channel })]);
      if (mailer && settings.mail.enabled && settings.mail.to) {
        jobs.push(['邮件', () => mailer.send({
          to: settings.mail.to,
          subject: `【${config.brandName || config.siteTitle}】${notice.title}`.slice(0, 160),
          text: `${notice.content}\n\n——\n${config.siteTitle}\n此邮件由系统自动发送，请勿直接回复。`,
        })]);
      }
      const results = await Promise.allSettled(jobs.map(([, run]) => Promise.resolve().then(run)));
      results.forEach((result, i) => {
        if (result.status === 'rejected') log?.warn?.({ code: 'BRIEFING_PENDING_NOTICE_FAILED', channel: jobs[i][0], briefingId: receipt.briefing_id, err: result.reason?.message }, '简报待审通知发送失败');
      });
      return { attempted: jobs.length, delivered: results.filter((result) => result.status === 'fulfilled').length };
    } catch (error) {
      log?.warn?.({ code: 'BRIEFING_PENDING_NOTICE_FAILED', briefingId: receipt?.briefing_id, err: error?.message }, '简报待审通知发送失败');
      return { attempted: 0, delivered: 0 };
    }
  };
}
