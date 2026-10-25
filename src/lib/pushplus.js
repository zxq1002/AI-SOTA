// 管理员通知：PushPlus（https://www.pushplus.plus/doc/guide/api.html），默认走“新消息ClawBot”渠道
export const PUSH_CHANNELS = { cmcc: '新消息ClawBot', wechat: '微信服务号' };
export const DEFAULT_PUSH_CHANNEL = 'cmcc';
// 仅接受自有属性：避免 constructor、__proto__ 等继承属性被当作有效渠道
export const isPushChannel = (c) => typeof c === 'string' && Object.hasOwn(PUSH_CHANNELS, c);
// 未配置令牌时返回 null，通知功能关闭

/**
 * @param {{ pushplus?: { token: string, channel: string } }} config
 * @returns {{ send(msg: { title: string, content: string, channel?: string }): Promise<void> } | null}
 */
export function createPushNotifier(config, fetchImpl = globalThis.fetch) {
  const p = config.pushplus || {};
  if (!p.token) return null;
  return {
    async send({ title, content, channel }) {
      const res = await fetchImpl('https://www.pushplus.plus/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: p.token, title: String(title).slice(0, 100), content, template: 'txt', channel: isPushChannel(channel) ? channel : (isPushChannel(p.channel) ? p.channel : DEFAULT_PUSH_CHANNEL) }),
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.code !== 200) throw new Error(`PushPlus 返回 ${data.code ?? res.status}：${data.msg || '未知错误'}`);
    },
  };
}

export function pendingApprovalPush({ topic, adminUrl }) {
  const body = String(topic.body || '').replace(/\s+/g, ' ').trim();
  return {
    title: `待审批议题：${topic.title}`,
    content: `有新议题等待管理员审批\n标题：${topic.title}\n摘要：${body.length > 120 ? `${body.slice(0, 120)}…` : body}${adminUrl ? `\n审批：${adminUrl}` : ''}`,
  };
}

// 完成与中断只提示后台处理，不把尚未审核的终稿、审议要求或错误详情发往通知渠道。
export function topicResultNotice({ topic, adminUrl }) {
  const review = topic.kind === 'report_review';
  const failed = topic.status === 'failed';
  const result = `${review ? '报告再次审议' : '议题讨论'}${failed ? '中断' : '完成'}`;
  const action = failed ? '请在后台查看原因并处理。'
    : review ? '请审核终稿并更新原报告，原报告尚未更新。' : '请审核终稿并上架报告，报告尚未发布。';
  return {
    title: `${result}：${topic.title}`,
    content: `${result}\n标题：${topic.title}\n${action}${adminUrl ? `\n处理：${adminUrl}` : ''}`,
  };
}
