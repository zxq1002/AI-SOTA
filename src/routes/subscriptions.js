// 报告订阅路由：前台订阅、校验、退订（含 RFC 8058 一键退订），后台订阅者管理与开放开关
import { UserError } from '../services/store.js';
import { isSubscribable, createSubscriptionSender, verifyShare } from '../services/subscriptions.js';
import { createRateLimiter, clientKey } from '../lib/auth.js';
import { trustedSiteOrigin } from '../lib/site-url.js';
import { subscribeVerifyMail, reportUpdateMail } from '../lib/subscription-mail.js';
import * as sv from '../views/subscriptions.js';

const SEND_FAIL = {
  budget: ['今日订阅邮件已达上限，请明天再试。', 429],
  verify_budget: ['今日订阅申请已达上限，请明天再试。', 429],
  email: ['该邮箱验证邮件过于频繁，请稍后再试。', 429],
  smtp: ['验证邮件发送失败，请确认邮箱地址无误后重试。', 502],
};

/**
 * @param {object} d 依赖：app.js 中的工具函数与状态
 */
export function createSubscriptionRoutes(d) {
  const { config, store, subs, sendHtml, sameOrigin, setFlash, assetVer, notFound, log } = d;
  const siteOrigin = trustedSiteOrigin(config.publicUrl);
  // 发信与固定链接都依赖 SMTP 与有效的 PUBLIC_URL，任一缺失时订阅入口对所有人隐藏
  const available = !!d.mailer && !!siteOrigin;
  const subscribeLimiter = createRateLimiter({ max: 10, windowMs: 60 * 60 * 1000 });
  const verifyLimiter = createRateLimiter({ max: 20 });

  const reportUrl = (slug) => `${siteOrigin}/r/${encodeURIComponent(slug)}`;
  const unsubscribeUrl = (token) => `${siteOrigin}/unsubscribe/${encodeURIComponent(token)}`;
  const buildUpdateMail = (item) => reportUpdateMail({ item, reportUrl: reportUrl(item.slug), unsubscribeUrl: unsubscribeUrl(item.unsubToken) });
  const max = Number(config.subscriptionDailyMax);
  const dailyMax = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 200;
  const sender = createSubscriptionSender({ subs, mailer: available ? d.mailer : null, dailyMax, buildUpdateMail, log });

  /** 发信循环一轮（server.js 每 60 秒调用）；发信条件不满足时不处理队列，待发记录保留 */
  const runSendLoop = () => (available ? sender.runOnce() : Promise.resolve({ skipped: true, sent: 0 }));

  /** 报告页是否显示订阅表单：null 不显示；{ adminOnly } 显示 */
  function boxState(req, report, isHistory) {
    if (!available || isHistory || !isSubscribable(report)) return null;
    if (subs.isOpen()) return { adminOnly: false };
    return req.admin ? { adminOnly: true } : null;
  }

  // 发布入口调用：失败只记日志，由维护任务的补查兜底
  function onReportChanged(reportId) {
    try {
      subs.onReportChanged(reportId);
    } catch (e) {
      log.error(e, `报告 #${reportId} 订阅通知入队失败，将由定时补查处理`);
    }
  }

  function registerPublic(app) {
    const page = (req) => ({ assetVer: assetVer(), isAdmin: !!req.admin });
    const noStore = (reply) => reply.header('Cache-Control', 'private, no-store');
    const result = (req, reply, title, message, status = 200, report = null) =>
      sendHtml(reply, sv.subscribeResultPage({ title, message, report, ...page(req) }), status);
    // 公开订阅未开放时只接受管理员（上线验收）；其他人按页面不存在处理
    const gateOpen = (req) => available && (subs.isOpen() || !!req.admin);

    // 同一（报告, 邮箱）正在发送验证码的请求：准备、发送、提交期间占用，结束（含发送失败）后释放。
    // 准备与占用之间没有 await，第二个同键请求在占用检查处即被拒绝，不会再发一封或覆盖有效验证码
    const sendingKeys = new Set();

    // 发送验证码：校验、占用同键与额度后发送，发送成功后才写库
    async function sendCode(req, reply, report, email) {
      let prep;
      try {
        prep = subs.prepareVerify(report, email);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        return { error: [e.message, e.status] };
      }
      const k = `${prep.reportId}:${prep.email}`;
      if (sendingKeys.has(k)) return { error: ['验证码正在发送，请稍后查收邮件。', 429] };
      sendingKeys.add(k);
      try {
        const res = await sender.send({ kind: 'verify', email: prep.email, msg: subscribeVerifyMail({ reportTitle: report.title, code: prep.code }) });
        if (!res.ok) {
          if (res.reason === 'smtp') log.error(res.error, '订阅验证邮件发送失败');
          return { error: SEND_FAIL[res.reason] };
        }
        const sub = subs.commitVerify(prep, req.ip);
        // 发送期间原记录已被退订或删除：不复活旧标识，请读者重新订阅（会生成新标识）
        return sub ? { sub } : { error: ['订阅申请已失效，请回到报告页重新订阅。', 409] };
      } finally {
        sendingKeys.delete(k);
      }
    }

    app.post('/r/:slug/subscribe', async (req, reply) => {
      const report = store.getReportBySlug(req.params.slug);
      if (!isSubscribable(report) || !gateOpen(req)) return notFound(reply, req);
      noStore(reply);
      if (!sameOrigin(req)) return result(req, reply, '订阅未完成', '来源校验失败，请刷新页面后重试。', 403, report);
      const b = req.body || {};
      // 蜜罐字段：正常用户看不到，机器人填写后静默丢弃
      if (b.website) return reply.redirect(`/r/${encodeURIComponent(report.slug)}`, 303);
      const key = clientKey(req.ip);
      if (subscribeLimiter.blocked(key)) return result(req, reply, '订阅未完成', '提交过于频繁，请一小时后再试。', 429, report);
      subscribeLimiter.fail(key);
      const r = await sendCode(req, reply, report, String(b.email || '').slice(0, 254));
      if (r.error) return result(req, reply, '订阅未完成', r.error[0], r.error[1], report);
      return reply.redirect(`/subscribe/${encodeURIComponent(r.sub.public_id)}`, 303);
    });

    // sid 只用于订阅校验，不授予读取报告当前元数据的权限：报告不再可见时页面只显示通用说明（report 为 null），
    // raw 仅供重发时校验报告状态，不进入页面
    function loadSub(req) {
      const sub = subs.getByPublicId(req.params.sid);
      const raw = sub ? store.getReport(sub.report_id) : null;
      return sub && raw ? { sub, report: isSubscribable(raw) ? raw : null, raw } : null;
    }
    const view = (x) => ({ sub: x.sub, report: x.report });

    app.get('/subscribe/:sid', async (req, reply) => {
      const x = loadSub(req);
      if (!x) return notFound(reply, req);
      noStore(reply);
      if (!x.sub.verify_code_hash) {
        return x.sub.status === 'active'
          ? result(req, reply, '订阅已生效', '报告发布新版本时会邮件通知你。', 200, x.report)
          : result(req, reply, '验证码已失效', '请回到报告页重新订阅。', 410, x.report);
      }
      return sendHtml(reply, sv.subscribeVerifyPage({ ...view(x), notice: req.query.sent ? '已重新发送验证码。' : null, ...page(req) }));
    });

    app.post('/subscribe/:sid/verify', async (req, reply) => {
      const x = loadSub(req);
      if (!x) return notFound(reply, req);
      noStore(reply);
      const again = (error, status) => sendHtml(reply, sv.subscribeVerifyPage({ ...view(x), error, ...page(req) }), status);
      if (!sameOrigin(req)) return again('来源校验失败，请刷新页面后重试。', 403);
      const key = clientKey(req.ip);
      if (verifyLimiter.blocked(key)) return again('尝试次数过多，请稍后再试。', 429);
      try {
        subs.verify(x.sub.public_id, (req.body || {}).code);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        if (e.status === 400) verifyLimiter.fail(key);
        return again(e.message, e.status);
      }
      return result(req, reply, '订阅成功', `${x.report ? `报告《${x.report.title}》` : '该报告'}发布新版本时会邮件通知你；每封通知都附退订链接。`, 200, x.report);
    });

    app.post('/subscribe/:sid/resend', async (req, reply) => {
      const x = loadSub(req);
      if (!x || !gateOpen(req)) return notFound(reply, req);
      noStore(reply);
      // 与 GET 一致：没有待校验验证码时不重发。sid 可从退订令牌前缀得到，不能凭它向已生效订阅者的邮箱发信
      if (!x.sub.verify_code_hash) {
        return x.sub.status === 'active'
          ? result(req, reply, '订阅已生效', '报告发布新版本时会邮件通知你。', 200, x.report)
          : result(req, reply, '验证码已失效', '请回到报告页重新订阅。', 410, x.report);
      }
      const again = (error, status) => sendHtml(reply, sv.subscribeVerifyPage({ ...view(x), error, ...page(req) }), status);
      if (!sameOrigin(req)) return again('来源校验失败，请刷新页面后重试。', 403);
      const key = clientKey(req.ip);
      if (subscribeLimiter.blocked(key)) return again('发送尝试过于频繁，请一小时后再试。', 429);
      subscribeLimiter.fail(key);
      const r = await sendCode(req, reply, x.raw, x.sub.email);
      if (r.error) return again(r.error[0], r.error[1]);
      return reply.redirect(`/subscribe/${encodeURIComponent(r.sub.public_id)}?sent=1`, 303);
    });

    // 退订确认页：打开链接不退订，须点一次按钮（防止邮件安全网关预访问导致误退订）
    app.get('/unsubscribe/:token', async (req, reply) => {
      noStore(reply);
      const sub = subs.findByToken(req.params.token);
      return sendHtml(reply, sv.unsubscribePage({ sub, token: req.params.token, ...page(req) }));
    });

    // 执行退订，同时是 RFC 8058 一键退订端点：只凭路径中的令牌处理，不读请求体、不依赖 Cookie、不做来源校验、不重定向；
    // 令牌无效或已退订时同样返回 200
    app.post('/unsubscribe/:token', async (req, reply) => {
      noStore(reply);
      subs.unsubscribe(req.params.token);
      return sendHtml(reply, sv.unsubscribePage({ done: true, ...page(req) }));
    });
  }

  function registerAdmin(admin) {
    const actor = (req) => req.admin.user;

    admin.post('/admin/reports/:id/subscribers/:sid/delete', async (req, reply) => {
      subs.remove(req.params.sid, req.params.id, actor(req));
      setFlash(reply, 'ok', '已移除订阅者');
      return reply.redirect(`/admin/reports/${encodeURIComponent(req.params.id)}#subscribers`, 303);
    });

    admin.post('/admin/settings/subscriptions', async (req, reply) => {
      const open = (req.body || {}).open === '1';
      subs.setOpen(open, actor(req));
      setFlash(reply, 'ok', open ? '已开放公开订阅' : '已关闭公开订阅入口（管理员仍可订阅，已有订阅照常通知）');
      return reply.redirect('/admin/settings#subscriptions', 303);
    });
  }

  /** 后台设置页使用的状态 */
  const settingsInfo = () => ({
    available, open: subs.isOpen(), dailyMax, verifyMax: verifyShare(dailyMax),
    sent24h: subs.sentSince(new Date(Date.now() - 86400000).toISOString()),
    verify24h: subs.kindSentSince('verify', new Date(Date.now() - 86400000).toISOString()),
  });

  return { registerPublic, registerAdmin, boxState, onReportChanged, runSendLoop, sender, settingsInfo, available };
}
