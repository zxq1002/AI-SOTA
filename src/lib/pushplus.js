// 管理员通知：PushPlus（https://www.pushplus.plus/doc/guide/api.html），默认走“新消息ClawBot”渠道
// 发送契约：请求受理（HTTP 成功且业务码 200）即停止并返回结构化回执；未确认受理时拒绝 Promise，
// 错误携带分类、HTTP 状态、业务码、实际尝试次数与送达结果，供内部动态记录。
// 重试分类采用白名单：只有明确可短时重试的故障（超时/连接失败、HTTP 429/5xx、业务码 500）按退避重试；
// PushPlus 官方要求收到业务码 900 后停止继续请求，其余明确拒绝的业务码同样立即停止。
// 已经超时且始终没有确认受理的请求可能实际已被上游接收，重试可能产生重复提醒，故超时类终态记为「送达未知」。
export const PUSH_CHANNELS = { cmcc: '新消息ClawBot', wechat: '微信服务号' };
export const DEFAULT_PUSH_CHANNEL = 'cmcc';
// 仅接受自有属性：避免 constructor、__proto__ 等继承属性被当作有效渠道
export const isPushChannel = (c) => typeof c === 'string' && Object.hasOwn(PUSH_CHANNELS, c);
// 未配置令牌时返回 null，通知功能关闭

// 立即停止的业务码：拒绝的含义明确，重试只会重复打扰
// 900 账号受限、903 令牌无效、905 未实名、999 服务端校验错误
export const PUSH_CODE_STOP_ACCOUNT = new Map([
  [900, '账号受限'], [903, '令牌无效'], [905, '未实名'], [999, '服务端校验错误'],
]);
// 302 未登录、401 请求未授权、403 请求 IP 未授权、600 数据异常、805 无权查看、888 积分不足（需充值）
// 标签与官方返回码说明（https://www.pushplus.plus/doc/guide/code.html）一致
export const PUSH_CODE_STOP_OTHER = new Map([
  [302, '未登录'], [401, '请求未授权'], [403, '请求IP未授权'], [600, '数据异常'], [805, '无权查看'], [888, '积分不足'],
]);
// 明确可短时重试的业务码：500 为 PushPlus 系统异常
const CODE_RETRY = new Set([500]);

/** 发送失败错误：分类与终态供调用方记录；outcome 为 unknown 表示送达未知（请求可能已被上游接收） */
export class PushPlusError extends Error {
  constructor(message, { category, httpStatus = null, code = null, attempts = 0, outcome = 'failed' } = {}) {
    super(message);
    this.name = 'PushPlusError';
    this.category = category;
    this.httpStatus = httpStatus;
    this.code = code;
    this.attempts = attempts;
    this.outcome = outcome;
  }
}

// 生产退避等待：不阻止 Node 退出的定时器；测试注入等待函数以断言 3 秒、9 秒等参数
const unrefWait = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

/**
 * @param {{ pushplus?: { token: string, channel: string } }} config
 * @returns {{ send(msg: { title: string, content: string, channel?: string }, options?: { maxAttempts?: number, backoffMs?: number[], waitImpl?: (ms: number) => Promise<void> }): Promise<{ status: 'accepted', serial: string | null, attempts: number }> } | null}
 */
export function createPushNotifier(config, fetchImpl = globalThis.fetch) {
  const p = config.pushplus || {};
  if (!p.token) return null;

  // 单次请求：受理返回 { serial }；否则抛出带分类的 PushPlusError（retryable 表示可在额度内重试）
  async function requestOnce(msg) {
    let res;
    try {
      res = await fetchImpl('https://www.pushplus.plus/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: p.token, title: String(msg.title).slice(0, 100), content: msg.content, template: 'txt', channel: isPushChannel(msg.channel) ? msg.channel : (isPushChannel(p.channel) ? p.channel : DEFAULT_PUSH_CHANNEL) }),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      // 请求阶段超时或连接失败：可恢复，进入退避重试
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new PushPlusError(timeout ? '请求超时' : `连接失败：${e?.message || e}`, {
        category: timeout ? 'timeout' : 'network', outcome: 'unknown',
      });
    }
    // 每次请求与读取响应共用同一 10 秒时限（AbortSignal 覆盖响应体读取）。
    // 响应体读取超时或断连与请求阶段同样进入重试；只有 JSON 格式错误归为无法判读。
    // 已知 HTTP 状态为明确拒绝（非 429 的 4xx）时，响应体读取失败仍按 HTTP 拒绝处理，不重试；
    // 200、429 与 5xx 的响应体读取失败保留为暂时故障重试。
    const rejectedStatus = () => res.status >= 400 && res.status < 500 && res.status !== 429;
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        if (rejectedStatus()) {
          throw new PushPlusError(`HTTP ${res.status}（响应体读取超时）`, { category: 'http_rejected', httpStatus: res.status, code: null, outcome: 'unknown' });
        }
        throw new PushPlusError('请求超时', { category: 'timeout', outcome: 'unknown' });
      }
      if (!(e instanceof SyntaxError)) {
        if (rejectedStatus()) {
          throw new PushPlusError(`HTTP ${res.status}（响应体读取失败）`, { category: 'http_rejected', httpStatus: res.status, code: null, outcome: 'unknown' });
        }
        throw new PushPlusError(`连接失败：${e?.message || e}`, { category: 'network', outcome: 'unknown' });
      }
      data = null;
    }
    const body = data && typeof data === 'object' ? data : null;
    // 业务码只接受数字或非空数字串：null/空串/布尔等缺失形态不隐式转成 0，归为响应无法判读
    const rawCode = body === null ? undefined : body.code;
    const code = (typeof rawCode === 'number' && Number.isFinite(rawCode))
      || (typeof rawCode === 'string' && rawCode.trim() !== '' && Number.isFinite(Number(rawCode)))
      ? Number(rawCode) : null;

    if (res.ok) {
      if (code === 200) {
        // 官方 /send 异步响应把消息流水号直接放在 data 字段（字符串）；缺失时为 null，
        // 由调用方标记「已受理（缺少流水号）」。data 为对象时按 batchSend 形态取 shortCode/data 兜底，
        // 只接受字符串或数字，避免把嵌套对象 stringify 成垃圾流水号。
        const raw = body.data;
        const pick = (v) => (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim() : null;
        let serial = null;
        if (typeof raw === 'string' || typeof raw === 'number') serial = pick(raw);
        else if (raw && typeof raw === 'object') serial = pick(raw.shortCode) ?? pick(raw.data);
        return { serial };
      }
      if (code !== null && CODE_RETRY.has(code)) {
        throw new PushPlusError(`PushPlus 系统异常（业务码 ${code}）`, { category: 'server_busy', httpStatus: res.status, code, outcome: 'unknown' });
      }
      if (code !== null && PUSH_CODE_STOP_ACCOUNT.has(code)) {
        throw new PushPlusError(`PushPlus 拒绝：${PUSH_CODE_STOP_ACCOUNT.get(code)}（业务码 ${code}）`, { category: 'rejected', httpStatus: res.status, code, outcome: 'failed' });
      }
      if (code !== null && PUSH_CODE_STOP_OTHER.has(code)) {
        throw new PushPlusError(`PushPlus 拒绝：${PUSH_CODE_STOP_OTHER.get(code)}（业务码 ${code}）`, { category: 'rejected', httpStatus: res.status, code, outcome: 'failed' });
      }
      // HTTP 成功但业务码未知或响应无法判读：停止并记录错误，缺少可判读回执标记送达未知
      throw new PushPlusError(code !== null ? `PushPlus 返回未知业务码 ${code}` : 'PushPlus 响应无法判读', {
        category: code !== null ? 'unknown_code' : 'unreadable', httpStatus: res.status, code, outcome: 'unknown',
      });
    }

    // HTTP 拒绝：分开解析 HTTP 状态与响应体业务码，明确拒绝的业务码优先停止
    if (code !== null && !CODE_RETRY.has(code) && (PUSH_CODE_STOP_ACCOUNT.has(code) || PUSH_CODE_STOP_OTHER.has(code))) {
      throw new PushPlusError(`PushPlus 拒绝：${PUSH_CODE_STOP_ACCOUNT.get(code) || PUSH_CODE_STOP_OTHER.get(code)}（业务码 ${code}，HTTP ${res.status}）`, {
        category: 'rejected', httpStatus: res.status, code, outcome: 'failed',
      });
    }
    if (res.status === 429 || res.status >= 500) {
      throw new PushPlusError(`HTTP ${res.status}`, { category: 'http_retryable', httpStatus: res.status, code, outcome: 'unknown' });
    }
    throw new PushPlusError(`HTTP ${res.status}${code !== null ? `（业务码 ${code}）` : ''}`, {
      category: 'http_rejected', httpStatus: res.status, code, outcome: 'unknown',
    });
  }

  return {
    /**
     * 发送一条通知。默认单次请求（简报等共用方沿用）；议题管理员通知显式启用三次请求策略：
     * 首次立即发出，之后每次失败分别等待 backoffMs 中的 3 秒、9 秒再重试，受理即停。
     * 受理时返回 { status: 'accepted', serial, attempts }；未确认受理时拒绝 Promise。
     */
    async send(msg, { maxAttempts = 1, backoffMs = [], waitImpl = unrefWait } = {}) {
      const total = Math.max(1, Math.min(3, Number(maxAttempts) || 1));
      let lastError = null;
      let sawTimeout = false;
      for (let attempt = 1; attempt <= total; attempt++) {
        if (attempt > 1) await waitImpl(Number(backoffMs[attempt - 2]) || 0);
        try {
          const { serial } = await requestOnce(msg);
          return { status: 'accepted', serial, attempts: attempt };
        } catch (e) {
          lastError = e instanceof PushPlusError ? e : new PushPlusError(`发送异常：${e?.message || e}`, { category: 'unknown', outcome: 'unknown' });
          lastError.attempts = attempt;
          if (lastError.category === 'timeout') sawTimeout = true;
          if (!RETRYABLE.has(lastError.category)) break;
        }
      }
      // 已有超时请求且最终未确认受理（含后续明确拒绝）：整次通知保留「请求超时，送达未知」——
      // 首次超时的请求可能已被上游受理，明确拒绝的业务码与尝试次数仍保留在错误信息中。
      if (lastError && sawTimeout) lastError.timedOut = true;
      throw lastError;
    },
  };
}

// 可重试分类：超时、确认可恢复的连接故障、HTTP 429/5xx、业务码 500（系统异常）
const RETRYABLE = new Set(['timeout', 'network', 'http_retryable', 'server_busy']);

export function pendingApprovalPush({ topic, adminUrl }) {
  const body = String(topic.body || '').replace(/\s+/g, ' ').trim();
  const interpretation = topic.kind === 'interpretation';
  return {
    title: `${interpretation ? '待审批翻译解读' : '待审批议题'}：${topic.title}`,
    content: `有${interpretation ? '新翻译解读' : '新议题'}等待管理员审批\n标题：${topic.title}\n摘要：${body.length > 120 ? `${body.slice(0, 120)}…` : body}${adminUrl ? `\n审批：${adminUrl}` : ''}`,
  };
}

// 完成与中断只提示后台处理，不把尚未审核的终稿、审议要求或错误详情发往通知渠道。
export function topicResultNotice({ topic, adminUrl }) {
  const review = topic.kind === 'report_review';
  const interpretation = topic.kind === 'interpretation';
  const failed = topic.status === 'failed';
  const result = `${review ? '报告再次审议' : interpretation ? '翻译解读' : '议题讨论'}${failed ? '中断' : '完成'}`;
  const action = failed ? '请在后台查看原因并处理。'
    : review ? '请审核终稿并更新原报告，原报告尚未更新。'
      : interpretation ? '请审核翻译解读成稿并上架报告，报告尚未发布。' : '请审核终稿并上架报告，报告尚未发布。';
  return {
    title: `${result}：${topic.title}`,
    content: `${result}\n标题：${topic.title}\n${action}${adminUrl ? `\n处理：${adminUrl}` : ''}`,
  };
}
