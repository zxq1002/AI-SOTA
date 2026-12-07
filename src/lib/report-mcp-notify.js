// 报告发布 MCP 的待审通知：转发给管理员，正文只含标题、待审原因与后台链接。
// 不附正文、扫描命中或任何稿件片段（信息边界与简报待审通知一致）。
import { readNotifySettings } from './admin-notify.js';
import { trustedSiteOrigin } from './site-url.js';

export function createReportMcpPendingNotifier({ db, config, pusher, mailer, log }) {
  return async ({ receipt }) => {
    try {
      const settings = readNotifySettings(db, config);
      const origin = trustedSiteOrigin(config.publicUrl);
      const reviewUrl = receipt.review_url || (origin ? `${origin}/admin/drafts/${encodeURIComponent(receipt.draft_id)}` : '');
      const reason = receipt.mcp_reason === 'manual-only'
        ? '站点已关闭自动上架或客户端显式要求待审'
        : receipt.mcp_reason === 'interpretation-draft'
          ? '科技资讯翻译解读成稿待审'
          : receipt.mcp_reason === 'interpretation-needs-review'
            ? '科技资讯翻译解读成稿待审，且敏感扫描需要人工确认'
            : '敏感扫描需要人工确认';
      const title = receipt.mcp_reason === 'interpretation-draft' || receipt.mcp_reason === 'interpretation-needs-review'
        ? '科技资讯翻译解读待审' : '报告解读待审';
      const content = `《${String(receipt.title || '未命名报告').slice(0, 100)}》已转入人工审核（${reason}）。${reviewUrl ? `\n${reviewUrl}` : ''}`;
      const jobs = [];
      if (pusher && settings.push.enabled) jobs.push(['PushPlus', () => pusher.send({ title, content, channel: settings.push.channel })]);
      if (mailer && settings.mail.enabled && settings.mail.to) {
        jobs.push(['邮件', () => mailer.send({
          to: settings.mail.to,
          subject: `【${config.brandName || config.siteTitle}】${title}`.slice(0, 160),
          text: `${content}\n\n——\n${config.siteTitle}\n此邮件由系统自动发送，请勿直接回复。`,
        })]);
      }
      const results = await Promise.allSettled(jobs.map(([, run]) => Promise.resolve().then(run)));
      results.forEach((result, i) => {
        if (result.status === 'rejected')
          log?.warn?.({ code: 'REPORT_MCP_PENDING_NOTICE_FAILED', channel: jobs[i][0], draftId: receipt.draft_id, err: result.reason?.message }, '报告解读待审通知发送失败');
      });
      return { attempted: jobs.length, delivered: results.filter((result) => result.status === 'fulfilled').length };
    } catch (error) {
      log?.warn?.({ code: 'REPORT_MCP_PENDING_NOTICE_FAILED', draftId: receipt?.draft_id, err: error?.message }, '报告解读待审通知发送失败');
      return { attempted: 0, delivered: 0 };
    }
  };
}
