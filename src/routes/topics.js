// 议题路由：前台申请与查看、后台审批与上架、讨论执行器内部接口
import { UserError } from '../services/store.js';
import { TOPIC_STATUS, TOPIC_TITLE_MAX, TOPIC_BODY_MAX, PUBLIC_STATUSES, REPORT_TYPES, rejectDeadline, canResubmit, canWithdraw } from '../services/topics.js';
import { createRateLimiter, createThrottle, clientKey, safeEqual, sha256 } from '../lib/auth.js';
import { renderMarkdown } from '../lib/markdown.js';
import * as tv from '../views/topics.js';
import * as atv from '../views/admin-topics.js';
import * as mail from '../lib/topic-mail.js';
import { pendingApprovalPush, topicResultNotice, PushPlusError } from '../lib/pushplus.js';
import { readNotifySettings, saveNotifySettings } from '../lib/admin-notify.js';
import { trustedSiteOrigin } from '../lib/site-url.js';
import { TOPIC_ITEM_ID_MAX } from '../lib/briefing-items.js';
import { readVersionState, headOf, parseVersionState, sameVersionState, reviewInputValid } from '../lib/version-state.js';
import { countReportBodyWords, validReportBodyMaxWords, REPORT_BODY_ADMIN_MAX } from '../lib/report-length.js';
import { preprocessBilingualForReview } from '../lib/bilingual-fences.js';
import { isPublicHttpsUrl } from '../lib/source-url.js';
import { getInterpretationFormatSpec, publishInterpretationReport, validateInterpretationOutput } from '../services/report-publish.js';
import { resolveInterpretationRunners } from '../services/discussion-models.js';
import { searchReports, getReportOutline, getReport } from '../services/report-read.js';
import { rejectMultipart } from '../lib/request-guards.js';
import { PRE_RESEARCH_ECHO_MAX_BYTES, buildPreResearchPreview } from '../lib/pre-research.js';

const NEW_COOKIE = 'rs_tnew';
const NEW_TTL = 30 * 60;
const GRANT_TTL = 30 * 24 * 3600;
const PUBLISHED_MSG = '报告已上架，公开发布';
const PRIVATE_MSG = '报告已上架，私密访问';

/**
 * @param {object} d 依赖：app.js 中的工具函数与状态
 */
export function createTopicRoutes(d) {
  const { config, store, topics, discussionModels, workerPreflight, signer, mailer, pusher, sendHtml, sameOrigin, setFlash, baseUrl, cookieOpts, assetVer, ctx, notFound, log } = d;

  const submitLimiter = createRateLimiter({ max: 5, windowMs: 60 * 60 * 1000 });
  const preflightRefreshThrottle = createThrottle({ max: 10, windowMs: 5 * 60 * 1000 });
  const verifyLimiter = createRateLimiter({ max: 20 });
  const accessLimiter = createRateLimiter({ max: 10 });
  // 单个议题跨所有来源的访问码失败上限：防止分布式猜测
  const accessTopicLimiter = createRateLimiter({ max: 50, windowMs: 60 * 60 * 1000 });
  const recoverLimiter = createRateLimiter({ max: 3, windowMs: 60 * 60 * 1000 });
  const recovering = new Set();
  const resending = new Set();
  const resendLimiter = createRateLimiter({ max: 5, windowMs: 60 * 60 * 1000 });
  const resendIpLimiter = createRateLimiter({ max: 20, windowMs: 60 * 60 * 1000 });
  const workerAuthLimiter = createRateLimiter({ max: 20 });

  const siteOrigin = trustedSiteOrigin(config.publicUrl);
  const mailUnavailable = !mailer ? '站点尚未配置发信服务，暂时无法发送议题邮件。'
    : !siteOrigin ? '站点尚未配置有效的 PUBLIC_URL，请管理员设置完整的 HTTP/HTTPS 站点源地址后再试。' : '';
  const submitUnavailable = () => {
    const mErr = topics.isMaintenanceBlocked('submit');
    if (mErr) return mErr;
    if (mailUnavailable) return mailUnavailable;
    if (!topics.isOpen()) return '管理员已暂停接收新议题，议题申请暂未开放。';
    return '';
  };
  const mailUrl = (path) => siteOrigin ? `${siteOrigin}${path}` : '';
  const detailUrl = (t) => mailUrl(`/topics/${encodeURIComponent(t.public_id)}`);
  const pidPath = (t) => `/topics/${encodeURIComponent(t.public_id)}`;

  // 重复提交的统一提示；公开已发布报告给跳转，私密/待审只给通用说明，不泄露标题或 slug。
  function duplicateNotice(dup) {
    if (!dup) return '';
    if (dup.kind === 'published') return { message: `该原文已有翻译解读报告：${dup.title || ''}`, href: `/r/${encodeURIComponent(dup.slug)}`, label: '阅读已发布解读' };
    if (dup.kind === 'published_private') return { message: '该原文已有翻译解读报告（私密访问），不能重复提交。' };
    if (dup.kind === 'draft_report') return { message: '该原文的翻译解读报告已生成，等待管理员审核上架。' };
    if (dup.kind === 'draft_pending') return { message: '该原文的翻译解读已完成，等待管理员审核上架。' };
    if (dup.kind === 'active') return { message: '该原文已有翻译解读任务正在处理。', href: pidPath({ public_id: dup.publicId }), label: '查看任务进度' };
    if (dup.kind === 'active_hidden') return { message: '该原文已有翻译解读任务正在处理，暂不公开。' };
    if (dup.kind === 'unverified_same_email') return { message: '该邮箱已提交过同一原文的翻译解读，请查收验证邮件完成校验。' };
    return { message: '该原文已有翻译解读任务或报告，不能重复提交。' };
  }

  // 授权 Cookie 绑定访问码哈希：访问码更换后旧授权自动失效
  const grantValue = (t) => sha256(`${t.id}:${t.access_hash}`).slice(0, 24);
  const grantName = (t) => `rs_t${t.id}`;
  function hasGrant(req, t) {
    const s = signer.unseal('topic', req.cookies[grantName(t)]);
    return !!s && s.i === t.id && s.h === grantValue(t);
  }
  function grant(reply, t) {
    reply.setCookie(grantName(t), signer.seal('topic', { i: t.id, h: grantValue(t) }, GRANT_TTL), cookieOpts(GRANT_TTL));
  }

  // 发信失败不影响主流程：记入议题动态（仅后台可见）与日志
  function notify(t, msg) {
    if (!mailer || t.kind === 'report_review') return;
    if (topics.isValidationTopic(t.id, t.public_id)) return Promise.resolve();
    if (!siteOrigin) {
      log.warn(`议题 ${t.public_id} 未发送通知：${mailUnavailable}`);
      topics.event(t.id, { kind: 'mail', message: `未发送通知（${msg.subject}）：${mailUnavailable}`, internal: true });
      return;
    }
    // 捕获失败记录自身的异常：议题可能在 SMTP 返回前被删除或被新行复用 ID
    return Promise.resolve().then(() => mailer.send({ to: t.email, ...msg })).catch((e) => {
      log.error(e, `议题 ${t.public_id} 邮件发送失败`);
      try {
        if (topics.get(t.id)?.public_id === t.public_id) {
          topics.event(t.id, { kind: 'mail', message: `邮件发送失败（${msg.subject}）：${e.message}`, internal: true });
        }
      } catch (recordError) {
        log.error(recordError, `议题 ${t.public_id} 邮件失败记录写入失败`);
      }
    });
  }

  const notifySettings = () => readNotifySettings(store.db, config);

  // 待审批、讨论完成或中断时通知管理员，复用“设置”页的 PushPlus 与邮件渠道；
  // 失败只记日志与议题内部动态，不影响状态处理。
  // PushPlus 显式启用三次请求策略：首次立即发出，失败后按 3 秒、9 秒退避重试，受理即停；
  // 每次通知触发记录一条最终结果（渠道、尝试次数与流水号）。邮件沿用失败记录，成功不新增动态。

  function recordNotifyEvent(t, message) {
    try {
      if (topics.get(t.id)?.public_id === t.public_id) topics.event(t.id, { kind: 'notify', message, internal: true });
    } catch (recordError) {
      log.error(recordError, `议题 ${t.public_id} 通知结果记录写入失败`);
    }
  }

  // 共享客户端回执为对象；注入的桩推送可能返回任意值（如数组 push 的返回长度甚至 undefined），
  // 非对象回执一律按「已受理（缺少流水号，1 次）」记录；serial 只接受字符串或数字，避免对象被 stringify。
  function recordPushResult(t, title, receipt) {
    const rawSerial = receipt && typeof receipt === 'object' ? receipt.serial : null;
    const serial = (typeof rawSerial === 'string' || typeof rawSerial === 'number') && String(rawSerial).trim() ? String(rawSerial).trim() : null;
    const attempts = receipt && typeof receipt === 'object' && Number.isInteger(receipt.attempts) ? receipt.attempts : 1;
    recordNotifyEvent(t, `管理员 PushPlus 通知已受理（${title}，${serial ? `流水号 ${serial}` : '缺少流水号'}，尝试 ${attempts} 次）`);
  }

  function recordPushFailure(t, title, e) {
    if (!(e instanceof PushPlusError)) {
      recordNotifyEvent(t, `管理员 PushPlus 通知发送失败（${title}）：${e?.message || e}`);
      return;
    }
    const bits = [e.message];
    // 错误信息已包含业务码或 HTTP 状态时不重复拼接
    if (e.code !== null && e.code !== undefined && !e.message.includes(`业务码 ${e.code}`)) bits.push(`业务码 ${e.code}`);
    else if (e.httpStatus && !e.message.includes(`HTTP ${e.httpStatus}`)) bits.push(`HTTP ${e.httpStatus}`);
    if (e.attempts) bits.push(`尝试 ${e.attempts} 次`);
    // 整条动态以已判定的最终状态开头，标题与详情口径一致：
    // 有超时请求且未确认受理（含后续明确拒绝）→「请求超时，送达未知」（首次请求可能已被上游受理）；
    // 缺少可判读回执等送达未知场景 →「送达未知」；其余 →「发送失败」。业务码与尝试次数随后保留。
    if (e.timedOut) {
      recordNotifyEvent(t, `管理员 PushPlus 通知：请求超时，送达未知（${title}）——${bits.join('，')}`);
    } else if (e.outcome === 'unknown') {
      recordNotifyEvent(t, `管理员 PushPlus 通知：送达未知（${title}）——${bits.join('，')}`);
    } else {
      recordNotifyEvent(t, `管理员 PushPlus 通知发送失败（${title}）：${bits.join('，')}`);
    }
  }

  function notifyAdmin(t, notice = pendingApprovalPush) {
    // 验收仍静默普通通知，但真实失败必须让管理员获知。
    if (t.status !== 'failed' && topics.isValidationTopic(t.id, t.public_id)) return Promise.resolve();
    const s = notifySettings();
    const msg = notice({ topic: t, adminUrl: mailUrl(`/admin/topics/${t.id}`) });
    const jobs = [];
    if (pusher && s.push.enabled) jobs.push(['PushPlus', () => Promise.resolve()
      .then(() => pusher.send({ ...msg, channel: s.push.channel }, { maxAttempts: 3, backoffMs: [3000, 9000] }))
      .then((receipt) => recordPushResult(t, msg.title, receipt))
      .catch((e) => {
        log.error(e, `议题 ${t.public_id} 管理员PushPlus通知发送失败`);
        recordPushFailure(t, msg.title, e);
      })]);
    if (mailer && s.mail.enabled && s.mail.to) {
      jobs.push(['邮件', () => mailer.send({ to: s.mail.to, subject: `【${config.brandName}】${msg.title}`.slice(0, 160), text: `${msg.content}${mail.sign()}` })]);
    }
    return Promise.all(jobs.map(([name, run]) => Promise.resolve().then(run).catch((e) => {
      if (name !== 'PushPlus') {
        log.error(e, `议题 ${t.public_id} 管理员${name}通知发送失败`);
        try {
          if (topics.get(t.id)?.public_id === t.public_id) topics.event(t.id, { kind: 'mail', message: `管理员${name}通知发送失败（${msg.title}）：${e.message}`, internal: true });
        } catch (recordError) {
          log.error(recordError, `议题 ${t.public_id} 通知失败记录写入失败`);
        }
      }
    })));
  }

  function withReport(t) {
    if (!t || !t.report_id) return t;
    const r = store.getReport(t.report_id);
    return r ? { ...t, report_slug: r.slug, report_status: r.status, report_title: r.title, report_visibility: r.visibility } : t;
  }

  /**
   * 报告上架后通知议题提交人（后台上架、审核提交并上架、修改已上架报告的可见范围时调用）。
   * 按可见范围区分：私密上架只通知一次；之后改为公开再通知一次；公开通知过后不再发信（含新版本、下架再上架）
   */
  function afterPublish(reportId, req) {
    const t = topics.byReport(reportId);
    if (!t) return;
    if (topics.isValidationTopic(t.id, t.public_id)) return;
    const r = store.getReport(reportId);
    if (!r || r.status !== 'published') return;
    const announced = new Set(topics.events(t.id).filter((e) => e.kind === 'status').map((e) => e.message));
    if (announced.has(PUBLISHED_MSG)) return;
    const reportUrl = mailUrl(`/r/${encodeURIComponent(r.slug)}`);
    if (r.visibility === 'private') {
      if (announced.has(PRIVATE_MSG)) return;
      topics.event(t.id, { kind: 'status', message: PRIVATE_MSG });
      notify(t, mail.privatePublishedMail({ topic: t, reportUrl }));
      return;
    }
    topics.event(t.id, { kind: 'status', message: PUBLISHED_MSG });
    notify(t, mail.publishedMail({ topic: t, reportUrl, wasPrivate: announced.has(PRIVATE_MSG) }));
  }

  // ============================================================
  // 前台
  // ============================================================
  function registerPublic(app) {
    const page = (req) => ({ assetVer: assetVer(), isAdmin: !!req.admin });
    const noStore = (reply) => reply.header('Cache-Control', 'private, no-store');
    const OK_NOTICE = { verified: '邮箱已校验，议题进入管理员审批。', resubmitted: '已重新提交，议题回到管理员审批。' };

    // 授权后的详情页；提交人（凭访问码授权）可修改重提或删除，管理员只读
    function detailPage(req, reply, t, extra = {}, status = 200) {
      // 翻译解读详情统一授权守卫：未授权（非管理员且无有效访问授权）只返回通用提示，
      // 不渲染任务来源、进度或私密报告 slug；同时覆盖 resubmit 等错误分支。
      if (t.kind === 'interpretation' && !req.admin && !hasGrant(req, t)) {
        return sendHtml(reply, d.messagePage({
          title: '翻译解读详情仅对提交人开放',
          message: '请使用提交后邮件中的访问链接与访问码查看进度。',
          ...page(req),
        }), status);
      }
      // 前台与报告页一致，不展示版本与更新历史；后台议题页显示全文。
      // 翻译解读原始成稿属于未脱敏后台材料，前台始终置空，只保留后台审核页。
      const resultHtml = t.kind === 'interpretation' ? ''
        : t.result_md ? renderMarkdown(t.result_md, { title: t.result_title || t.title, hideHistory: true, history: store.historyOptions(null), allowDataImages: false }).html : '';
      const owner = hasGrant(req, t);
      return sendHtml(reply, tv.topicDetailPage({
        topic: t, events: topics.events(t.id), position: topics.queuePosition(t), resultHtml,
        deadline: rejectDeadline(t), canResubmit: owner && canResubmit(t), canWithdraw: owner && canWithdraw(t), ...extra, ...page(req),
      }), status);
    }
    // 报告再审议仅后台可见，包括私密报告的标题、进度与终稿。
    app.addHook('preHandler', async (req, reply) => {
      if (!req.routeOptions.url?.startsWith('/topics/:pid')) return;
      const t = topics.getByPublicId(req.params.pid);
      if (t?.kind === 'report_review') return notFound(reply, req);
      // 未通过且已过删除期限、尚待定时清理的议题按已删除处理
      const deadline = rejectDeadline(t);
      if (deadline && deadline <= new Date().toISOString()) return notFound(reply, req);
    });

    app.get('/topics', async (req, reply) => {
      const list = topics.listPublic().map((t) => ({ ...t, position: topics.queuePosition(t) }));
      return sendHtml(reply, tv.topicsPage({ topics: list, pending: topics.pendingCount(), queueBusy: topics.queueBusy(), canSubmit: !submitUnavailable(), ...page(req) }));
    });

    app.get('/topics/new', async (req, reply) => {
      const unavail = submitUnavailable();
      if (unavail) return sendHtml(reply, d.messagePage({ title: '议题申请暂未开放', message: unavail, ...page(req) }), 503);
      noStore(reply);
      // 从科技资讯条目发起：服务端按简报与锚点重新解析条目，只预填已公开的标题、简报链接与原文链接
      const { briefing, item } = req.query || {};
      const valid = typeof briefing === 'string' && typeof item === 'string' && briefing.length <= 128 && item.length <= TOPIC_ITEM_ID_MAX;
      if (req.query?.kind === 'interpretation') {
        const draft = valid ? d.briefingInterpretationDraft?.(briefing, item, { origin: siteOrigin, titleMax: TOPIC_TITLE_MAX }) : null;
        if (!draft) return sendHtml(reply, d.messagePage({ title: '无法发起翻译解读', message: '该资讯条目不存在，或没有可用的公开 HTTPS 原文链接。', ...page(req) }), 404);
        const duplicate = topics.findInterpretationDuplicate({ sourceUrlNorm: draft.sourceUrlNorm, sourceItemKey: draft.sourceItemKey });
        return sendHtml(reply, tv.topicNewPage({
          interpretation: true, values: draft, fromBriefing: true,
          duplicate: duplicateNotice(duplicate) || null, ...page(req),
        }));
      }
      const draft = valid
        ? d.briefingTopicDraft?.(briefing, item, { origin: siteOrigin, titleMax: TOPIC_TITLE_MAX, bodyMax: TOPIC_BODY_MAX }) : null;
      return sendHtml(reply, tv.topicNewPage({ ...(draft ? { values: draft, fromBriefing: true } : {}), ...page(req) }));
    });

    app.post('/topics', async (req, reply) => {
      const unavail = submitUnavailable();
      if (unavail) return sendHtml(reply, d.messagePage({ title: '议题申请暂未开放', message: unavail, ...page(req) }), 503);
      noStore(reply);
      const b = req.body || {};
      const kind = b.kind === 'interpretation' ? 'interpretation' : 'discussion';
      const values = { title: String(b.title || '').slice(0, 200), body: String(b.body || '').slice(0, 4000), email: String(b.email || '').slice(0, 254), reportBodyMaxWords: b.reportBodyMaxWords, reportType: b.reportType, kind, briefing: b.briefing, item: b.item };
      const fail = (error, status = 400, extra = {}) => sendHtml(reply, tv.topicNewPage({ values, interpretation: kind === 'interpretation', error, ...extra, ...page(req) }), status);
      if (!sameOrigin(req)) return fail('来源校验失败，请刷新页面后重试。', 403);
      // 蜜罐字段：正常用户看不到，机器人填写后静默丢弃
      if (b.website) return reply.redirect('/topics', 303);
      const key = clientKey(req.ip);
      if (submitLimiter.blocked(key)) return fail('提交过于频繁，请一小时后再试。', 429);
      // 翻译解读：服务端按简报与锚点权威解析原文，忽略任何表单篡改；重复提交在写入前拦截
      let sourceDraft = null;
      if (kind === 'interpretation') {
        sourceDraft = typeof b.briefing === 'string' && typeof b.item === 'string'
          && b.briefing.length <= 128 && b.item.length <= TOPIC_ITEM_ID_MAX
          ? d.briefingInterpretationDraft?.(b.briefing, b.item, { origin: siteOrigin, titleMax: TOPIC_TITLE_MAX }) : null;
        if (!sourceDraft || !isPublicHttpsUrl(sourceDraft.sourceUrl)) return fail('该资讯条目不存在，或没有可用的公开 HTTPS 原文链接。', 400);
        const duplicate = topics.findInterpretationDuplicate({
          sourceUrlNorm: sourceDraft.sourceUrlNorm, sourceItemKey: sourceDraft.sourceItemKey, email: values.email,
        });
        if (duplicate) {
          const notice = duplicateNotice(duplicate);
          return fail(notice.message, 409, { duplicate: notice });
        }
        values.title = values.title || sourceDraft.title;
      }
      let created;
      try {
        created = kind === 'interpretation'
          ? topics.createInterpretation({
            title: values.title || sourceDraft.title, body: values.body, email: values.email, ip: req.ip, publicBaseUrl: siteOrigin,
            sourceUrl: sourceDraft.sourceUrl, sourceUrlNorm: sourceDraft.sourceUrlNorm,
            sourceItemKey: sourceDraft.sourceItemKey, sourceSnapshot: sourceDraft,
          })
          : topics.create({ ...values, ip: req.ip, publicBaseUrl: siteOrigin });
      } catch (e) {
        if (e instanceof UserError) return fail(e.message, e.status);
        throw e;
      }
      submitLimiter.fail(key);
      const t = created.topic;
      try {
        await mailer.send({
          to: t.email,
          ...mail.verifyMail({
            topic: t, verifyUrl: mailUrl(`/topics/confirm/${created.verifyToken}`), verifyCode: created.verifyCode,
            detailUrl: detailUrl(t), accessCode: created.accessCode,
          }),
        });
      } catch (e) {
        log.error(e, '议题验证邮件发送失败');
        topics.remove(t.id, 'system');
        return fail('验证邮件发送失败，请确认邮箱地址无误后重试。', 502);
      }
      reply.setCookie(NEW_COOKIE, signer.seal('topic-new', { p: t.public_id, c: created.accessCode }, NEW_TTL), cookieOpts(NEW_TTL));
      return reply.redirect(`${pidPath(t)}/verify`, 303);
    });

    // 提交后页面：显示访问码（来自短期 Cookie）与验证码输入框
    function newCode(req, t) {
      const s = signer.unseal('topic-new', req.cookies[NEW_COOKIE]);
      return s && s.p === t.public_id ? s.c : null;
    }

    app.get('/topics/:pid/verify', async (req, reply) => {
      const t = topics.getByPublicId(req.params.pid);
      if (!t) return notFound(reply, req);
      if (t.status !== 'unverified') return reply.redirect(pidPath(t));
      noStore(reply);
      return sendHtml(reply, tv.topicVerifyPage({ topic: t, accessCode: newCode(req, t), baseUrl: baseUrl(req), notice: req.query.sent ? '已重新发送验证邮件。' : null, ...page(req) }));
    });

    app.post('/topics/:pid/verify', async (req, reply) => {
      const t = topics.getByPublicId(req.params.pid);
      if (!t) return notFound(reply, req);
      noStore(reply);
      const again = (error, status) => sendHtml(reply, tv.topicVerifyPage({ topic: t, accessCode: newCode(req, t), baseUrl: baseUrl(req), error, ...page(req) }), status);
      const mErr = topics.isMaintenanceBlocked('verify', { publicId: t.public_id, topicId: t.id });
      if (mErr) return again(mErr, 503);
      if (!sameOrigin(req)) return again('来源校验失败，请刷新页面后重试。', 403);
      const key = clientKey(req.ip);
      if (verifyLimiter.blocked(key)) return again('尝试次数过多，请稍后再试。', 429);
      let res;
      try {
        res = topics.verifyByCode(t.public_id, (req.body || {}).code);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        if (e.status === 400) verifyLimiter.fail(key);
        return again(e.message, e.status);
      }
      grant(reply, res.topic);
      notifyAdmin(res.topic);
      reply.clearCookie(NEW_COOKIE, { path: '/' });
      return reply.redirect(`${pidPath(t)}?ok=verified`, 303);
    });

    app.get('/topics/confirm/:token', async (req, reply) => {
      noStore(reply);
      const mErr = topics.isMaintenanceBlocked('verify');
      if (mErr) return sendHtml(reply, d.messagePage({ title: '系统维护中', message: mErr, ...page(req) }), 503);
      let t;
      try {
        t = topics.verifyByToken(req.params.token);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        return sendHtml(reply, d.messagePage({ title: '验证链接已过期', message: e.message, ...page(req) }), e.status);
      }
      if (!t) return sendHtml(reply, d.messagePage({ title: '验证链接无效', message: '链接可能已使用过或已失效。已完成校验的议题可凭访问码查看。', ...page(req) }), 404);
      grant(reply, t);
      notifyAdmin(t);
      return reply.redirect(`${pidPath(t)}?ok=verified`, 303);
    });

    app.post('/topics/:pid/resend', async (req, reply) => {
      const t = topics.getByPublicId(req.params.pid);
      if (!t) return notFound(reply, req);
      noStore(reply);
      const again = (error, status) => sendHtml(reply, tv.topicVerifyPage({ topic: t, accessCode: newCode(req, t), baseUrl: baseUrl(req), error, ...page(req) }), status);
      if (mailUnavailable) return again(mailUnavailable, 503);
      if (!sameOrigin(req)) return again('来源校验失败，请刷新页面后重试。', 403);
      if (resending.has(t.public_id)) return again('验证邮件正在发送，请稍后再试。', 429);
      const key = `resend#${t.public_id}`, ipKey = clientKey(req.ip);
      if (resendLimiter.blocked(key) || resendIpLimiter.blocked(ipKey)) return again('发送尝试过于频繁，请一小时后再试。', 429);
      resending.add(t.public_id);
      try {
        let res;
        try {
          res = topics.prepareVerifyResend(t.public_id);
        } catch (e) {
          if (!(e instanceof UserError)) throw e;
          return again(e.message, e.status);
        }
        resendLimiter.fail(key);
        resendIpLimiter.fail(ipKey);
        try {
          await mailer.send({
            to: t.email,
            ...mail.verifyMail({ topic: res.topic, verifyUrl: mailUrl(`/topics/confirm/${res.verifyToken}`),
              verifyCode: res.verifyCode, detailUrl: detailUrl(t), accessCode: res.accessCode }),
          });
        } catch (e) {
          log.error(e, '议题验证邮件重发失败');
          return again('验证邮件发送失败，请稍后再试；原验证码和验证链接有效期不变，原访问码保留。', 502);
        }
        try {
          topics.commitVerifyResend(res);
        } catch (e) {
          if (!(e instanceof UserError)) throw e;
          return again(e.message, e.status);
        }
        reply.setCookie(NEW_COOKIE, signer.seal('topic-new', { p: t.public_id, c: res.accessCode }, NEW_TTL), cookieOpts(NEW_TTL));
        return reply.redirect(`${pidPath(t)}/verify?sent=1`, 303);
      } finally {
        resending.delete(t.public_id);
      }
    });

    // 匿名访问页统一口径：翻译解读仅审批通过（PUBLIC_STATUSES）且未隐藏时展示概要；
    // 未审批或已隐藏时走通用隐藏入口，并防御性清空标题与邮箱。
    function accessPage(req, t, extra = {}) {
      const hidden = t.public_visible === 0
        || (t.kind === 'interpretation' && !PUBLIC_STATUSES.includes(t.status));
      const position = hidden ? 0 : topics.queuePosition(t);
      const topic = hidden && t.kind === 'interpretation' ? { ...t, title: '', email: '' } : t;
      return tv.topicAccessPage({ topic, position, hidden, ...extra, ...page(req) });
    }

    app.get('/topics/:pid', async (req, reply) => {
      const t = withReport(topics.getByPublicId(req.params.pid));
      if (!t) return notFound(reply, req);
      if (t.status === 'unverified') return reply.redirect(`${pidPath(t)}/verify`);
      noStore(reply);
      if (!req.admin && !hasGrant(req, t)) {
        // 未授权时只显示不含私密报告信息的访问码入口，保障邮件中的访问码仍可使用
        return sendHtml(reply, accessPage(req, t));
      }
      return detailPage(req, reply, t, { notice: OK_NOTICE[req.query.ok] || null });
    });

    // 提交人修改后重新提交：须凭访问码授权；回到待审批并通知管理员
    app.post('/topics/:pid/resubmit', async (req, reply) => {
      const t = withReport(topics.getByPublicId(req.params.pid));
      if (!t || t.status === 'unverified') return notFound(reply, req);
      noStore(reply);
      const b = req.body || {};
      const values = { title: String(b.title || '').slice(0, 200), body: String(b.body || '').slice(0, 4000), reportBodyMaxWords: b.reportBodyMaxWords, reportType: b.reportType };
      const mErr = topics.isMaintenanceBlocked('resubmit', { publicId: t.public_id, topicId: t.id });
      if (mErr) return detailPage(req, reply, t, { error: mErr, values }, 503);
      if (!hasGrant(req, t)) return reply.redirect(pidPath(t), 303);
      if (!sameOrigin(req)) return detailPage(req, reply, t, { error: '来源校验失败，请刷新页面后重试。', values }, 403);
      let next;
      try {
        next = topics.resubmit(t.public_id, values);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        return detailPage(req, reply, withReport(topics.getByPublicId(t.public_id)) || t, { error: e.message, values }, e.status);
      }
      notifyAdmin(next);
      return reply.redirect(`${pidPath(t)}?ok=resubmitted`, 303);
    });

    // 提交人删除议题（待审批或未通过）：物理删除，撤销本浏览器的访问授权
    app.post('/topics/:pid/withdraw', async (req, reply) => {
      const t = withReport(topics.getByPublicId(req.params.pid));
      if (!t || t.status === 'unverified') return notFound(reply, req);
      noStore(reply);
      if (!hasGrant(req, t)) return reply.redirect(pidPath(t), 303);
      if (!sameOrigin(req)) return detailPage(req, reply, t, { error: '来源校验失败，请刷新页面后重试。' }, 403);
      try {
        topics.withdraw(t.public_id);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        return detailPage(req, reply, withReport(topics.getByPublicId(t.public_id)) || t, { error: e.message }, e.status);
      }
      reply.clearCookie(grantName(t), { path: '/' });
      return sendHtml(reply, d.messagePage({ title: '议题已删除', message: '议题及其动态记录已删除，无法恢复。如需讨论，可重新提交议题。', ...page(req) }));
    });

    app.post('/topics/:pid/access', async (req, reply) => {
      const t = topics.getByPublicId(req.params.pid);
      if (!t || t.status === 'unverified') return notFound(reply, req);
      noStore(reply);
      const again = (error, status) => sendHtml(reply, accessPage(req, withReport(t), { error }), status);
      if (!sameOrigin(req)) return again('来源校验失败，请刷新页面后重试。', 403);
      const key = `${clientKey(req.ip)}#${t.id}`;
      const tkey = `topic#${t.id}`;
      if (accessLimiter.blocked(key) || accessTopicLimiter.blocked(tkey)) return again('尝试次数过多，请稍后再试。', 429);
      if (!topics.checkAccess(t, (req.body || {}).code)) {
        accessLimiter.fail(key);
        accessTopicLimiter.fail(tkey);
        return again('访问码不正确。', 401);
      }
      accessLimiter.reset(key);
      grant(reply, t);
      return reply.redirect(pidPath(t), 303);
    });

    app.post('/topics/:pid/recover', async (req, reply) => {
      const t = topics.getByPublicId(req.params.pid);
      if (!t || t.status === 'unverified') return notFound(reply, req);
      noStore(reply);
      const again = (o, status = 200) => sendHtml(reply, accessPage(req, withReport(t), o), status);
      if (mailUnavailable) return again({ error: mailUnavailable }, 503);
      if (!sameOrigin(req)) return again({ error: '来源校验失败，请刷新页面后重试。' }, 403);
      if (recovering.has(t.public_id)) return again({ error: '访问码邮件正在发送，请稍后再试。' }, 429);
      const key = `recover#${t.id}`;
      if (recoverLimiter.blocked(key) || recoverLimiter.blocked(clientKey(req.ip))) return again({ error: '申请过于频繁，请一小时后再试。' }, 429);
      recoverLimiter.fail(key);
      recoverLimiter.fail(clientKey(req.ip));
      recovering.add(t.public_id);
      try {
        const res = topics.prepareAccess(t.public_id);
        try {
          await mailer.send({ to: t.email, ...mail.accessMail({ topic: t, detailUrl: detailUrl(t), accessCode: res.accessCode }) });
        } catch (e) {
          log.error(e, '议题访问码邮件发送失败');
          return again({ error: '邮件发送失败，请稍后再试。' }, 502);
        }
        try {
          topics.commitAccess(res);
        } catch (e) {
          if (!(e instanceof UserError)) throw e;
          return again({ error: e.message }, e.status);
        }
        return again({ notice: '新访问码已发送到提交邮箱，旧访问码已失效。' });
      } finally {
        recovering.delete(t.public_id);
      }
    });
  }

  // ============================================================
  // 后台
  // ============================================================
  function registerAdmin(admin) {
    const actor = (req) => req.admin.user;
    const back = (reply, url) => reply.redirect(url, 303);
    const workerStatus = () => {
      try { return JSON.parse(store.db.getMeta('worker_status') || 'null'); } catch { return null; }
    };
    const runnerOptions = () => resolveInterpretationRunners({ discussionModels, worker: workerStatus() });
    const safeReturnTo = (value, fallback) => {
      const path = typeof value === 'string' ? value : '';
      if (!path.startsWith('/admin/') || path.startsWith('//') || path.includes('\\') || path.includes('\n') || path.includes('\r')) return fallback;
      return path;
    };

    // 手工额度刷新：只读查询在维护/验收模式下仍可用；写入口在限流、门禁与入队前先校验内容类型。
    admin.get('/admin/worker/preflight', async (req) => workerPreflight.getState({ requestId: req.query?.requestId }));

    admin.post('/admin/worker/preflight/refresh', async (req, reply) => {
      const wantsJson = String(req.headers.accept || '').includes('application/json');
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const returnTo = safeReturnTo(req.body?.returnTo, '/admin/topics');
      const fail = (status, message) => {
        if (wantsJson) {
          return reply.code(status).send({ ok: false, error: message, preflight: workerPreflight.getPreflightSnapshot() });
        }
        setFlash(reply, 'error', message);
        return reply.redirect(returnTo, 303);
      };
      if (req.isMultipart() || !['application/json', 'application/x-www-form-urlencoded'].includes(contentType)) {
        // 无论响应协商如何，内容类型不受支持都必须返回 415，且不入队、不写审计。
        if (wantsJson) return reply.code(415).send({ ok: false, error: '不支持的请求格式，请使用 JSON 或普通表单提交' });
        return reply.code(415).type('text/plain; charset=utf-8').send('不支持的请求格式，请使用 JSON 或普通表单提交');
      }
      if (!preflightRefreshThrottle(clientKey(req.ip))) return fail(429, '刷新过于频繁，请稍后再试');
      try {
        const body = req.body || {};
        const result = workerPreflight.requestRefresh({
          mode: body.mode || 'discussion',
          runner: body.runner,
          stage: body.stage || 'council',
          bindingKey: body.bindingKey,
          requestedBy: actor(req),
          worker: workerStatus(),
        });
        store.audit(actor(req), 'worker.preflight.refresh', result.request.id, {
          mode: result.request.mode,
          runner: result.request.runner || null,
          stage: result.request.stage || null,
          bindingKey: result.request.bindingKey || null,
          discussionConfigKey: result.request.discussionConfigKey || null,
          requestId: result.request.id,
        });
        if (wantsJson) return reply.code(202).send({ ok: true, request: result.request, preflight: result.preflight });
        setFlash(reply, 'ok', '已受理额度刷新，执行器空闲时将尽快检查。');
        return reply.redirect(returnTo, 303);
      } catch (error) {
        if (error instanceof UserError) return fail(error.status || 400, error.message);
        throw error;
      }
    });

    const hasField = (body, key) => !!body && Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;

    // 预研校验失败回显：只保留限长且合法的表单状态，超大/非字符串正文不回显。
    const echoReportReviewForm = (body) => {
      const rawBody = typeof body.body === 'string' ? body.body : '';
      const bodyText = Array.from(rawBody.slice(0, TOPIC_BODY_MAX * 2)).slice(0, TOPIC_BODY_MAX).join('');
      const rawType = typeof body.reportType === 'string' ? body.reportType.trim() : '';
      const reportTypeValue = rawType && Object.hasOwn(REPORT_TYPES, rawType) ? rawType : undefined;
      const rawLength = body.reportBodyMaxWords;
      const reportLengthValue = validReportBodyMaxWords(rawLength, REPORT_BODY_ADMIN_MAX) ? String(rawLength).trim() : undefined;
      const rawMode = typeof body.preResearchMode === 'string' ? body.preResearchMode : undefined;
      const preResearchMode = rawMode === undefined || rawMode === 'none' ? 'none' : 'manual';
      const rawContent = body.preResearchContent;
      const contentEchoable = typeof rawContent === 'string' && Buffer.byteLength(rawContent, 'utf8') <= PRE_RESEARCH_ECHO_MAX_BYTES;
      const rawDeepReview = typeof body.deepReviewId === 'string' ? body.deepReviewId.slice(0, 32) : '';
      const deepReviewId = /^[1-9]\d{0,15}$/.test(rawDeepReview) && Number.isSafeInteger(Number(rawDeepReview))
        ? rawDeepReview : '';
      return {
        body: bodyText, reportType: reportTypeValue, reportBodyMaxWords: reportLengthValue,
        preResearchMode, preResearchContent: contentEchoable ? rawContent : '',
        preResearchContentOmitted: rawContent !== undefined && !contentEchoable,
        deepReviewId,
      };
    };

    admin.get('/admin/reports/:id/review', async (req, reply) => {
      const report = store.getReport(req.params.id);
      if (!report) return notFound(reply, req);
      const state = readVersionState(store.db, report.id);
      const head = headOf(state);
      const version = head ? store.getVersionById(head) : null;
      return sendHtml(reply, atv.reportReviewPage({ report,
        externalReviews: d.deepReviews.choices(report.id, version?.id ?? null), review: topics.latestReviews([report.id]).get(report.id),
        originalBodyWords: countReportBodyWords(version?.content), reportType: topics.inheritedReportType(report.id), worker: workerStatus(),
        maintenanceMode: topics.getMaintenanceGate().mode,
        targetVersion: version ? { id: version.id, seq: version.seq, label: version.label, staged: Boolean(version.staged) } : null,
        versionState: state ? JSON.stringify(state) : null,
        ...ctx(req, reply) }));
    });

    admin.post('/admin/reports/:id/review', { preHandler: rejectMultipart }, async (req, reply) => {
      const mErr = topics.isMaintenanceBlocked('review');
      if (mErr) throw new UserError(mErr, 503);
      if (!config.workerToken) throw new UserError('讨论执行器尚未配置，请启用后再提交审议', 409);
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      if (hasField(b, 'deepReviewId') && b.deepReviewId !== '' && !d.deepReviews.enabled) throw new UserError('Deep Review 未启用', 409);
      const args = { reportId: req.params.id, versionId: b.version, body: b.body, reportBodyMaxWords: b.reportBodyMaxWords, reportType: b.reportType };
      if (hasField(b, 'deepReviewId')) args.deepReviewId = b.deepReviewId;
      if (hasField(b, 'versionState')) args.versionState = b.versionState;
      if (hasField(b, 'preResearchMode')) args.preResearchMode = b.preResearchMode;
      if (hasField(b, 'preResearchContent')) args.preResearchContent = b.preResearchContent;
      try {
        const t = topics.createReportReview(args, actor(req));
        setFlash(reply, 'ok', '已提交再次审议；通过后可审核终稿并更新原报告版本');
        return back(reply, `/admin/topics/${t.id}`);
      } catch (error) {
        if (!(error instanceof UserError) || typeof error.code !== 'string' || !error.code.startsWith('PRE_RESEARCH_')) throw error;
        // 预研校验错误直接 400/413 重渲染；不写 Flash Cookie、不记录错误正文、不重定向。
        const status = [400, 413].includes(error.status) ? error.status : 400;
        const report = store.getReport(req.params.id);
        if (!report) return notFound(reply, req);
        const currentState = readVersionState(store.db, report.id);
        const submittedVersionState = hasField(b, 'versionState') ? b.versionState : undefined;
        const submittedVersionId = Number.isSafeInteger(Number(b.version)) ? Number(b.version) : null;
        const submittedStateMatches = typeof submittedVersionState === 'string' && submittedVersionState.length > 0
          && sameVersionState(parseVersionState(submittedVersionState), currentState);
        const versionExpired = submittedVersionState !== undefined
          ? !(submittedStateMatches && headOf(currentState) === submittedVersionId)
          : headOf(currentState) !== Number(b.version);
        const targetVersion = submittedVersionId ? store.getVersionById(submittedVersionId) : null;
        const reportedVersionId = targetVersion?.id ?? (typeof b.version === 'string' ? b.version : '');
        return sendHtml(reply, atv.reportReviewPage({
          report, review: topics.latestReviews([report.id]).get(report.id),
          externalReviews: d.deepReviews.choices(report.id, targetVersion?.id ?? null),
          originalBodyWords: countReportBodyWords(targetVersion?.content),
          reportType: topics.inheritedReportType(report.id), worker: workerStatus(),
          maintenanceMode: topics.getMaintenanceGate().mode,
          targetVersion: targetVersion ? {
            id: targetVersion.id, seq: targetVersion.seq, label: targetVersion.label, staged: Boolean(targetVersion.staged),
          } : null,
          versionId: reportedVersionId,
          versionState: submittedVersionState,
          preResearchError: error.message,
          versionExpired,
          formValues: echoReportReviewForm(b),
          ...ctx(req, reply, { consumeFlash: false }),
        }), status);
      }
    });

    admin.get('/admin/topics', async (req, reply) => {
      const status = Object.keys(TOPIC_STATUS).includes(req.query.status) ? req.query.status : '';
      return sendHtml(reply, atv.topicsAdminPage({
        rows: topics.listAdmin({ status }), counts: topics.counts(), filter: status, worker: workerStatus(), smtp: !mailUnavailable,
        mailError: mailUnavailable, topicsOpen: topics.isOpen(), maintenanceMode: topics.getMaintenanceGate().mode, ...ctx(req, reply),
      }));
    });

    admin.post('/admin/settings/topics', async (req, reply) => {
      const open = (req.body || {}).open === '1';
      topics.setOpen(open, actor(req));
      setFlash(reply, 'ok', open ? '已开放前台议题申请' : '已关闭前台议题申请入口（已有议题处理与查询不受影响）');
      return back(reply, '/admin/settings#topics');
    });

    admin.post('/admin/settings/maintenance', async (req, reply) => {
      const b = req.body || {};
      const mode = b.mode;
      if (!mode || !['normal', 'maintenance', 'validation'].includes(mode)) {
        throw new UserError('无效的维护模式，仅支持 normal / maintenance / validation', 400);
      }
      let allowlist = [];
      if (typeof b.allowlist === 'string') {
        try { allowlist = JSON.parse(b.allowlist); } catch { /* ignore */ }
      } else if (Array.isArray(b.allowlist)) {
        allowlist = b.allowlist;
      }
      topics.setMaintenanceGate({ mode, allowlist, validationRunId: b.validationRunId }, actor(req));
      setFlash(reply, 'ok', `维护模式已更新为：${mode}`);
      return back(reply, '/admin/settings#topics');
    });

    admin.post('/admin/settings/notify', async (req, reply) => {
      const next = saveNotifySettings(store.db, req.body, { pushAvailable: !!pusher, mailAvailable: !!mailer }, config);
      store.audit(actor(req), 'settings.notify', '', { push: next.push, mail: { enabled: next.mail.enabled } });
      setFlash(reply, 'ok', '通知设置已保存');
      return back(reply, '/admin/settings#notify');
    });

    const topicDetailPage = (req, reply, t, overrides = {}, status = 200) => {
      const detail = withReport(t);
      const draft = store.listDrafts().find((x) => Number(x.meta.topicId) === detail.id && x.meta.topicPublicId === detail.public_id) || null;
      const resultHtml = detail.result_md ? renderMarkdown(detail.result_md, { title: detail.result_title || detail.title, allowDataImages: false }).html : '';
      const preResearchRow = ['discussion', 'report_review'].includes(detail.kind) ? topics.getPreResearch(detail.id) : null;
      const preResearch = preResearchRow ? {
        ...preResearchRow,
        preview: buildPreResearchPreview(preResearchRow.content, (text) => store.scanText(text)),
      } : null;
      return sendHtml(reply, atv.topicAdminPage({
        topic: detail, events: topics.events(detail.id, { includeInternal: true }), revisions: topics.revisions(detail.id),
        deadline: rejectDeadline(detail), position: topics.queuePosition(detail), draft, resultHtml,
        autoR4Attempts: topics.r4Attempts(detail.id), worker: workerStatus(),
        runnerOptions: detail.kind === 'interpretation' ? runnerOptions() : null,
        maintenanceMode: topics.getMaintenanceGate().mode, preResearch,
        ...ctx(req, reply, { consumeFlash: status < 400 }), ...overrides,
      }), status);
    };

    admin.get('/admin/topics/:id', async (req, reply) => {
      const t = topics.get(req.params.id);
      if (!t) return notFound(reply, req);
      return topicDetailPage(req, reply, t);
    });

    admin.post('/admin/topics/:id/approve', { preHandler: rejectMultipart }, async (req, reply) => {
      const mErr = topics.isMaintenanceBlocked('approve', { topicId: Number(req.params.id) });
      if (mErr) throw new UserError(mErr, 503);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const args = {
        reportBodyMaxWords: body.reportBodyMaxWords, reportType: body.reportType,
        runner: body.runner, runnerOptions: runnerOptions(),
      };
      // 仅在表单显式存在预研字段时透传，避免旧请求/列表快捷审批被误判为非讨论议题携参。
      if (hasField(body, 'preResearchMode')) args.preResearchMode = body.preResearchMode;
      if (hasField(body, 'preResearchContent')) args.preResearchContent = body.preResearchContent;
      try {
        const t = topics.approve(req.params.id, actor(req), args);
        notify(t, mail.approvedMail({ topic: t, detailUrl: detailUrl(t), position: topics.queuePosition(t) }));
        setFlash(reply, 'ok', `已通过：${t.title}${mailUnavailable ? `；通知未发送：${mailUnavailable}` : ''}`);
        return back(reply, `/admin/topics/${t.id}`);
      } catch (error) {
        if (!(error instanceof UserError) || typeof error.code !== 'string' || !error.code.startsWith('PRE_RESEARCH_')) throw error;
        // 预研校验错误直接以 400/413 重渲染详情页，不走后台全局 303 + Flash，也不记录错误日志或回传正文到 Cookie。
        const status = [400, 413].includes(error.status) ? error.status : 400;
        const current = topics.get(req.params.id);
        if (!current) return notFound(reply, req);
        const overrides = { approveError: error.message };
        if (current.kind === 'discussion') {
          const rawMode = typeof body.preResearchMode === 'string' ? body.preResearchMode : undefined;
          const echoMode = rawMode === undefined || rawMode === 'none' ? 'none' : 'manual';
          const rawContent = typeof body.preResearchContent === 'string' ? body.preResearchContent : '';
          const echoContent = Buffer.byteLength(rawContent, 'utf8') <= PRE_RESEARCH_ECHO_MAX_BYTES ? rawContent : '';
          overrides.preResearchForm = { mode: echoMode, content: echoContent };
          if (typeof body.reportType === 'string') overrides.reportTypeValue = body.reportType;
          if (typeof body.reportBodyMaxWords === 'string') overrides.reportLengthValue = body.reportBodyMaxWords;
        }
        return topicDetailPage(req, reply, current, overrides, status);
      }
    });

    admin.post('/admin/topics/:id/reject', async (req, reply) => {
      const b = req.body || {};
      const t = topics.reject(req.params.id, b.reason, actor(req), { allowResubmit: b.allow_resubmit === '1' });
      notify(t, mail.rejectedMail({ topic: t, reason: t.reject_reason, detailUrl: detailUrl(t), deadline: rejectDeadline(t), canResubmit: canResubmit(t) }));
      setFlash(reply, 'ok', mailUnavailable ? `已拒绝：${t.title}；通知未发送：${mailUnavailable}` : `已拒绝并通知提交人：${t.title}`);
      return back(reply, `/admin/topics/${t.id}`);
    });

    admin.post('/admin/topics/:id/cancel', async (req, reply) => {
      const t = topics.cancel(req.params.id, actor(req));
      setFlash(reply, 'ok', '已取消。讨论中的议题会在执行器下次上报进度时停止');
      return back(reply, `/admin/topics/${t.id}`);
    });

    admin.post('/admin/topics/:id/visibility', async (req, reply) => {
      const visible = (req.body || {}).visible === '1';
      const t = topics.setPublicVisible(req.params.id, visible, actor(req));
      setFlash(reply, 'ok', visible ? '已恢复前台显示' : '已隐藏：前台列表不再展示，详情仅提交人与管理员可见');
      return back(reply, `/admin/topics/${t.id}`);
    });

    admin.post('/admin/topics/:id/requeue', { preHandler: rejectMultipart }, async (req, reply) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (hasField(body, 'preResearchMode') || hasField(body, 'preResearchContent')) {
        return reply.code(400).type('text/plain; charset=utf-8').send('预研材料在审批时已冻结，重新排队不能修改');
      }
      const mErr = topics.isMaintenanceBlocked('requeue', { topicId: Number(req.params.id) });
      if (mErr) throw new UserError(mErr, 503);
      const t = topics.requeue(req.params.id, actor(req), body.resumeNote, {
        reportType: body.resumeReportType, runner: body.runner, runnerOptions: runnerOptions(),
      });
      setFlash(reply, 'ok', '已重新排队，执行器会从中断的阶段继续');
      return back(reply, `/admin/topics/${t.id}`);
    });

    admin.post('/admin/topics/:id/delete', async (req, reply) => {
      const t = topics.get(req.params.id);
      topics.remove(req.params.id, actor(req));
      setFlash(reply, 'ok', `已删除：${t ? t.title : ''}`);
      return back(reply, '/admin/topics');
    });

    // 上架：已有关联报告则直接上架；否则把讨论终稿送入待审稿，按脱敏规则审核后提交
    admin.post('/admin/topics/:id/publish', async (req, reply) => {
      const t = topics.get(req.params.id);
      if (!t) throw new UserError('议题不存在', 404);
      if (t.status !== 'completed') throw new UserError('议题讨论完成后才能上架');
      const isReview = t.kind === 'report_review';
      if (t.report_id && store.getReport(t.report_id)) {
        if (isReview) {
          setFlash(reply, 'ok', '本次审议终稿已提交，可在原报告查看版本');
          return back(reply, `/admin/reports/${t.report_id}`);
        }
        const r = store.setStatus(t.report_id, 'published', actor(req));
        store.audit(actor(req), 'topic.publish', t.public_id, { report: r.slug });
        afterPublish(r.id, req);
        d.onReportChanged?.(r.id);
        setFlash(reply, 'ok', `已上架：${r.title}`);
        return back(reply, `/admin/topics/${t.id}`);
      }
      if (t.kind === 'interpretation') {
        // 重新送入待审：去重复核、建稿与审计必须原子完成，避免并发点击重复建稿或留下无草稿的完成态。
        let draftId = null;
        let existingDraftId = null;
        store.db.tx(() => {
          const existing = store.listDrafts().find((x) => Number(x.meta.topicId) === t.id && x.meta.topicPublicId === t.public_id);
          if (existing) { existingDraftId = existing.id; return; }
          const dup = topics.findInterpretationDuplicate({
            sourceUrlNorm: t.source_url_norm, sourceItemKey: t.source_item_key,
            excludeTopicId: t.id, excludeTopicPublicId: t.public_id,
          });
          if (dup) throw new UserError('该原文已有其他翻译解读任务或报告，不能重新生成待审草稿', 409);
          const receipt = publishInterpretationReport(
            {
              store, config, onPendingReview: d.reportPendingNotifier,
              fail: (status, code, message) => { const e = new UserError(message, status); e.code = code; throw e; },
            },
            {
              content: t.result_md, filename: `${(t.result_title || t.title).replace(/[\\/:*?"<>|]/g, ' ').slice(0, 80)}.md`,
              title: t.result_title || t.title, summary: t.result_summary || undefined,
              origin: 'topic', actor: actor(req), forceDraft: true,
              topicMeta: {
                topicId: t.id, topicPublicId: t.public_id, topicKind: 'interpretation',
                interpretationSourceUrlNorm: t.source_url_norm,
              },
            },
          );
          store.audit(actor(req), 'topic.publish', t.public_id, { draft: receipt.draft_id, kind: 'interpretation' });
          draftId = receipt.draft_id;
        });
        if (existingDraftId) return back(reply, `/admin/drafts/${existingDraftId}`);
        setFlash(reply, 'ok', '翻译解读成稿已重新送入待审核，请确认脱敏处置后提交');
        return back(reply, `/admin/drafts/${draftId}`);
      }
      if (isReview) {
        const source = store.getReport(t.source_report_id || 0);
        if (!source) throw new UserError('原报告已删除，不能更新版本', 409);
        if (!reviewInputValid(store.db, t)) throw new UserError('原报告版本已变更，请从报告重新提交审议', 409);
      }
      // 以暂存版本为输入的再审议：终稿默认沿用该暂存版本的报告信息（终稿显式给出的标题、摘要优先）
      const stagedSource = isReview ? store.getVersionById(t.source_version_id) : null;
      const inherit = stagedSource?.staged ? store.stagedMeta(stagedSource) : {};
      // 查重、建稿、清标与审计原子提交，避免并发点击重复建稿或只留下一个状态变化。
      let draftId = null;
      let existingDraftId = null;
      store.db.tx(() => {
        const existing = store.listDrafts().find((x) => Number(x.meta.topicId) === t.id && x.meta.topicPublicId === t.public_id);
        if (existing) { existingDraftId = existing.id; return; }
        const name = `${(t.result_title || t.title).replace(/[\\/:*?"<>|]/g, ' ').slice(0, 80)}.md`;
        const draft = store.createDraft({
          sourceName: name, raw: t.result_md, origin: 'topic', actor: actor(req),
          overrides: { target: isReview ? t.source_report_id : 'new', ...(isReview ? {} : { category: 'discussion' }),
            ...(inherit.category ? { category: inherit.category } : {}), ...(inherit.tags !== undefined ? { tags: inherit.tags } : {}),
            topicId: t.id, reportReview: isReview, topicPublicId: t.public_id,
            title: t.result_title || inherit.title || undefined, summary: t.result_summary || inherit.summary || undefined },
        });
        store.audit(actor(req), 'topic.publish', t.public_id, { draft: draft.id });
        draftId = draft.id;
      });
      if (existingDraftId) return back(reply, `/admin/drafts/${existingDraftId}`);
      setFlash(reply, 'ok', isReview ? '审议终稿已进入待审核，可暂存为新版本继续修改，或立即替换当前版本' : '讨论终稿已进入待审核，请确认脱敏处置后勾选“提交后上架”');
      return back(reply, `/admin/drafts/${draftId}`);
    });
  }

  // ============================================================
  // 讨论执行器内部接口：宿主机经本机回环端口访问，Caddy 对外屏蔽 /internal/
  // ============================================================
  function registerWorker(app) {
    const REPORT_SEARCH_DEFAULT_LIMIT = 8;
    const REPORT_SEARCH_MAX_LIMIT = 10;
    const REPORT_MAX_CHARS = 12000;
    const reportQueryFail = (message) => {
      const error = new Error(message);
      Object.assign(error, { status: 400, code: 'invalid_arguments' });
      throw error;
    };
    const parseReportQuery = (query, allowed) => {
      if (query === undefined || query === null) return {};
      if (typeof query !== 'object' || Array.isArray(query)) reportQueryFail('Invalid query string');
      const out = {};
      for (const [key, value] of Object.entries(query)) {
        if (!allowed.includes(key)) reportQueryFail(`Unknown query parameter: ${key}`);
        if (typeof value !== 'string') reportQueryFail(`Invalid ${key}`);
        out[key] = value;
      }
      return out;
    };
    const parseReportInt = (raw, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
      if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/.test(raw)) reportQueryFail(`Invalid ${name}`);
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < min || value > max) reportQueryFail(`Invalid ${name}`);
      return value;
    };
    const parseReportSlug = (raw) => {
      if (typeof raw !== 'string' || raw.length < 1 || raw.length > 200 || /[\x00-\x1f\x7f-\x9f]/.test(raw)) {
        reportQueryFail('Invalid slug');
      }
      return raw;
    };
    const reportDeps = (excludeReportId, extra = {}) => ({
      store, origin: siteOrigin || '',
      ...(excludeReportId !== null ? { excludeReportId } : {}),
      ...extra,
    });
    const sendReportError = (reply, error) => {
      if (!error || typeof error.status !== 'number') throw error;
      const payload = { error: error.message || '报告读取失败', code: error.code || 'error' };
      if (error.code === 'ambiguous_section' && Array.isArray(error.data?.candidates)) payload.candidates = error.data.candidates;
      if (error.code === 'version_changed' && error.data && error.data.current_version !== undefined) {
        payload.current_version = error.data.current_version;
      }
      return reply.code(error.status).send(payload);
    };

    app.register(async (w) => {
      w.addHook('preHandler', async (req, reply) => {
        if (!config.workerToken) return reply.code(404).send({ error: '接口不存在' });
        const key = clientKey(req.ip);
        if (workerAuthLimiter.blocked(key)) return reply.code(429).send({ error: '认证失败次数过多' });
        const h = String(req.headers.authorization || '');
        const token = h.startsWith('Bearer ') ? h.slice(7).trim().slice(0, 200) : '';
        if (!token || !safeEqual(token, config.workerToken)) {
          workerAuthLimiter.fail(key);
          return reply.code(401).send({ error: '令牌无效' });
        }
      });

      const brief = (t) => t && ({ id: t.id, publicId: t.public_id, title: t.title, body: t.body, status: t.status, workdir: t.workdir, createdAt: t.created_at, queuedAt: t.queued_at,
        reportBodyMaxWords: t.report_body_max_words, reportType: t.report_type,
        kind: t.kind || 'discussion',
        preResearchMode: t.pre_research_mode || 'none',
        resubmits: Number(t.resubmits || 0),
        ...(t.kind === 'report_review' ? { review: JSON.parse(t.source_snapshot), sourceReportId: t.source_report_id } : {}),
      });

      w.post('/internal/worker/heartbeat', async (req) => {
        const b = req.body || {};
        const status = {
          at: new Date().toISOString(), version: String(b.version || '').slice(0, 40), host: String(b.host || '').slice(0, 80),
          state: String(b.state || '').slice(0, 40), message: String(b.message || '').slice(0, 500),
          modelConfig: [1, 2].includes(b.modelConfig?.protocol) ? {
            protocol: b.modelConfig.protocol,
            hostModel: String(b.modelConfig.hostModel || '').slice(0, 80),
            hostEffort: String(b.modelConfig.hostEffort || '').slice(0, 20),
            actualHostModel: String(b.modelConfig.actualHostModel || '').slice(0, 80),
            active: String(b.modelConfig.active || '').slice(0, 80),
            defaultHostModel: String(b.modelConfig.defaultHostModel || '').slice(0, 80),
            hostScope: ['topic', 'idle'].includes(b.modelConfig.hostScope) ? b.modelConfig.hostScope : '',
            hostModelSource: ['topic_frozen', 'deployment_default', 'cli_default'].includes(b.modelConfig.hostModelSource)
              ? b.modelConfig.hostModelSource : '',
            actualHostTopic: String(b.modelConfig.actualHostTopic || '').slice(0, 40),
            actualHostStage: String(b.modelConfig.actualHostStage || '').slice(0, 40),
          } : null,
          preflight: b.preflight && typeof b.preflight === 'object' ? b.preflight : null,
          preflightProtocol: Number.isInteger(b.preflightProtocol) && b.preflightProtocol >= 0 ? b.preflightProtocol : 0,
          preflightSeq: Number.isInteger(b.preflightSeq) && b.preflightSeq >= 0 ? b.preflightSeq : 0,
          agents: b.agents && typeof b.agents === 'object' ? b.agents : null,
          activity: b.activity && typeof b.activity === 'object' ? {
            topic: String(b.activity.topic || '').slice(0, 40), stage: String(b.activity.stage || '').slice(0, 40),
            started_at: String(b.activity.started_at || '').slice(0, 40), last_activity_at: String(b.activity.last_activity_at || '').slice(0, 40),
            elapsed_sec: Number(b.activity.elapsed_sec) || 0,
            tools: Array.isArray(b.activity.tools) ? b.activity.tools.slice(0, 12).map((t) => ({
              name: String(t?.name || '').slice(0, 40), started_at: String(t?.started_at || '').slice(0, 40), elapsed_sec: Number(t?.elapsed_sec) || 0,
            })) : [],
          } : null,
          // 部署记录的讨论组项目版本（commit 为 40 位十六进制，verified 表示与 AI-SOTA 固定的已验证版本一致）
          discussion: b.discussion && typeof b.discussion === 'object' ? {
            commit: /^[0-9a-f]{40}$/.test(String(b.discussion.commit || '')) ? b.discussion.commit : '',
            pinned: /^[0-9a-f]{40}$/.test(String(b.discussion.pinned || '')) ? b.discussion.pinned : '',
            verified: b.discussion.verified === true,
            ref: String(b.discussion.ref || '').slice(0, 80), deployed_at: String(b.discussion.deployed_at || '').slice(0, 40),
          } : null,
        };
        if (status.modelConfig) {
          const mc = status.modelConfig;
          if (mc.hostScope) {
            if (mc.hostScope !== 'topic' || status.state === 'idle' || !status.activity?.topic) {
              mc.actualHostModel = '';
              mc.actualHostTopic = '';
              mc.actualHostStage = '';
            }
            // 预检期间已绑定议题作用域但 state 仍可能为 idle：仅按作用域清空思考强度，避免擦除本议题配置。
            if (mc.hostScope !== 'topic') mc.hostEffort = '';
            if (mc.hostScope === 'topic' && status.activity?.topic && mc.actualHostTopic
                && status.activity.topic !== mc.actualHostTopic) {
              mc.actualHostModel = '';
            }
          } else {
            // 旧版执行器不重置切题/空闲后的 init_model：丢弃未绑定作用域的会话报告，避免重复携带串题。
            mc.actualHostModel = '';
            mc.actualHostTopic = '';
            mc.actualHostStage = '';
          }
        }
        // 手工预检结果以 checkedAt 为主序合并，空/旧心跳不得抹掉已提交快照；preflightSeq 只拦截同刻旧版本。
        Object.assign(status, workerPreflight.mergeHeartbeatStatus(status, { incomingSeq: status.preflightSeq }));
        // 仅在总预算仍超限时丢弃次要诊断字段；已提交的目标额度结果不再整块置空。
        if (JSON.stringify(status).length > 8000) status.agents = null;
        while (JSON.stringify(status).length > 8000 && status.activity?.tools.length) status.activity.tools.pop();
        store.db.setMeta('worker_status', JSON.stringify(status));
        return { ok: true };
      });

      const handleReportOutline = async (req, reply, rawSlug) => {
        reply.header('Cache-Control', 'private, no-store');
        try {
          const slug = parseReportSlug(rawSlug);
          const q = parseReportQuery(req.query, ['exclude_report_id']);
          const exclude = q.exclude_report_id !== undefined
            ? parseReportInt(q.exclude_report_id, 'exclude_report_id', { min: 1 }) : null;
          return getReportOutline(reportDeps(exclude), { slug });
        } catch (error) {
          return sendReportError(reply, error);
        }
      };

      const handleReportRead = async (req, reply, rawSlug) => {
        reply.header('Cache-Control', 'private, no-store');
        try {
          const slug = parseReportSlug(rawSlug);
          const q = parseReportQuery(req.query, ['section', 'expected_version', 'offset', 'max_chars', 'exclude_report_id']);
          const args = { slug };
          if (q.section !== undefined) args.section = q.section;
          if (q.expected_version !== undefined) args.expected_version = parseReportInt(q.expected_version, 'expected_version', { min: 1 });
          if (q.offset !== undefined) args.offset = parseReportInt(q.offset, 'offset', { min: 0 });
          args.max_chars = q.max_chars !== undefined
            ? Math.min(parseReportInt(q.max_chars, 'max_chars', { min: 1 }), REPORT_MAX_CHARS)
            : REPORT_MAX_CHARS;
          const exclude = q.exclude_report_id !== undefined
            ? parseReportInt(q.exclude_report_id, 'exclude_report_id', { min: 1 }) : null;
          return getReport(reportDeps(exclude), args);
        } catch (error) {
          return sendReportError(reply, error);
        }
      };

      w.get('/internal/worker/reports/search', async (req, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        // 静态 /reports/search 优先于 /reports/:slug；当公开报告 slug 恰为 search 且未带 query 参数时按正文读取处理。
        const rawQuery = req.query;
        const hasQueryKey = rawQuery && typeof rawQuery === 'object' && !Array.isArray(rawQuery)
          && Object.prototype.hasOwnProperty.call(rawQuery, 'query');
        if (!hasQueryKey) {
          const row = store.getReportBySlug('search');
          if (row && row.status === 'published' && row.visibility === 'public' && row.current_version_id) {
            return handleReportRead(req, reply, 'search');
          }
        }
        try {
          const q = parseReportQuery(rawQuery, ['query', 'category', 'tag', 'page', 'limit', 'exclude_report_id']);
          const args = {
            query: q.query,
            page: q.page !== undefined ? parseReportInt(q.page, 'page', { min: 1 }) : 1,
            limit: q.limit !== undefined
              ? parseReportInt(q.limit, 'limit', { min: 1, max: REPORT_SEARCH_MAX_LIMIT }) : REPORT_SEARCH_DEFAULT_LIMIT,
          };
          if (q.category !== undefined) args.category = q.category;
          if (q.tag !== undefined) args.tag = q.tag;
          const exclude = q.exclude_report_id !== undefined
            ? parseReportInt(q.exclude_report_id, 'exclude_report_id', { min: 1 }) : null;
          return searchReports(reportDeps(exclude, { visibleContentOnly: true }), args);
        } catch (error) {
          return sendReportError(reply, error);
        }
      });

      w.get('/internal/worker/reports/:slug/outline', async (req, reply) => handleReportOutline(req, reply, req.params.slug));
      w.get('/internal/worker/reports/:slug', async (req, reply) => handleReportRead(req, reply, req.params.slug));

      w.post('/internal/worker/preflight/claim', async (req, reply) => {
        const b = req.body || {};
        if (!Number.isInteger(b.protocol) || b.protocol < 1) {
          return reply.code(409).send({ error: '执行器预检协议版本过旧，请升级后重试' });
        }
        try {
          return workerPreflight.claim({ bootId: b.bootId, workerState: b.workerState, skipTopicPriority: b.skipTopicPriority === true });
        } catch (error) {
          if (error instanceof UserError) return reply.code(error.status || 400).send({ error: error.message });
          throw error;
        }
      });
      w.post('/internal/worker/preflight/lease', async (req, reply) => {
        try {
          return workerPreflight.checkLease(req.body || {});
        } catch (error) {
          if (error instanceof UserError) return reply.code(error.status || 400).send({ error: error.message });
          throw error;
        }
      });
      w.post('/internal/worker/preflight/result', async (req, reply) => {
        try {
          return workerPreflight.finish(req.body || {});
        } catch (error) {
          if (error instanceof UserError) return reply.code(error.status || 400).send({ error: error.message });
          throw error;
        }
      });

      w.post('/internal/worker/model-config/claim', async (req) => ({ job: discussionModels.claim(req.body || {}) }));
      w.post('/internal/worker/model-config/result', async (req) => discussionModels.finish(req.body || {}));
      // 冷启动/重启时执行器需要在领取议题前判断当前或待验配置是否仍需要官方 Claude 登录。
      // 只返回脱敏后的执行配置；模型设置保存不再写入路由登记或长期凭据。
      w.post('/internal/worker/model-config/state', async () => {
        const info = discussionModels.info();
        const pending = info.pending && ['pending', 'validating'].includes(info.pending.status) ? info.pending.config : null;
        return { active: info.active || null, pending: pending || null };
      });
      w.post('/internal/worker/topics/:id/model-config', async (req) => {
        const t = topics.get(req.params.id);
        if (!t) throw new UserError('议题不存在', 404);
        return { config: discussionModels.recover(t, req.body?.config) };
      });
      w.post('/internal/worker/claim', async (req) => {
        const info = discussionModels.info();
        const activeCfg = discussionModels.active();
        const activeProto = activeCfg.protocol || 1;
        const workerProto = req.body?.modelConfigProtocol || 0;
        // 协议不兼容与账号环境需重验是两种不同原因，分别返回各自的 409 文案；
        // 仅「模型环境未就绪」返回空任务，让执行器继续轮询。
        const needsRevalidation = !!info.needsRevalidation;
        let protocolIncompatible = false;
        if (!(activeProto === 1 && activeCfg.id === 'default')) {
          if (activeProto === 2 && workerProto < 2) protocolIncompatible = true;
          if (activeProto === 1 && workerProto < 1) protocolIncompatible = true;
        }
        const councilReady = req.body?.readiness?.council?.ok !== false;
        const res = topics.claim({
          interpretationProtocol: req.body?.interpretationProtocol || 0,
          autoR4Protocol: req.body?.autoR4Protocol,
          r4TrackingProtocol: req.body?.r4TrackingProtocol,
          readiness: req.body?.readiness && typeof req.body.readiness === 'object' ? req.body.readiness : null,
          protocolIncompatible,
          needsRevalidation,
          councilReady,
          requiredProtocol: activeProto,
        });
        if (!res) return { topic: null };
        const guidance = topics.resumeGuidance(res.topic);
        if (res.fresh && !res.validation && !topics.isValidationTopic(res.topic.id, res.topic.public_id)) {
          // 首次开始发开始通知；重新排队续做发恢复通知，避免把断点续做误报为“已开始讨论”
          notify(res.topic, res.resumed
            ? mail.resumedMail({ topic: res.topic, detailUrl: detailUrl(res.topic), auto: guidance?.mode === 'auto' || Boolean(guidance?.autoResumeId) })
            : mail.startedMail({ topic: res.topic, detailUrl: detailUrl(res.topic) }));
        }
        const claimed = brief(res.topic);
        // 仅 claim 响应携带 manual 正文与摘要；轮询详情接口复用 brief()，永不返回正文或预览。
        if (res.preResearch) claimed.preResearch = res.preResearch;
        if (claimed.kind === 'report_review' && claimed.review && typeof claimed.review.markdown === 'string') {
          let bilingual;
          try {
            bilingual = preprocessBilingualForReview(claimed.review.markdown);
          } catch {
            bilingual = { markdown: claimed.review.markdown, detected: false, stripped: false, pairs: 0, strippedPairs: 0, preservedPairs: 0 };
          }
          claimed.review = { ...claimed.review, bilingual };
        }
        if (claimed.kind === 'interpretation') {
          let source = {};
          try { source = JSON.parse(res.topic.source_snapshot || '{}') || {}; } catch { source = {}; }
          let runner = null;
          try { runner = JSON.parse(res.topic.runner_snapshot || 'null'); } catch { runner = null; }
          claimed.interpretation = {
            briefingSlug: source.briefingSlug || '',
            briefingTitle: source.briefingTitle || '',
            briefingSeries: source.briefingSeries || '',
            briefingUrl: source.briefingUrl || '',
            itemId: source.itemId || '',
            itemTitle: source.itemTitle || '',
            itemMeta: source.itemMeta || '',
            sourceUrl: source.sourceUrl || '',
            sourceUrlNorm: res.topic.source_url_norm || source.sourceUrlNorm || '',
            focusNote: res.topic.body || '',
            runner,
            formatSpec: getInterpretationFormatSpec(),
          };
        }
        return {
          topic: {
            ...claimed, modelConfig: res.modelConfig || null, resumeGuidance: guidance,
            ...(res.autoR4 ? { autoR4: res.autoR4 } : {}),
          },
          fresh: res.fresh,
          resumed: !!res.resumed,
          validation: !!res.validation,
          maintenanceGeneration: res.maintenanceGeneration,
          leaseToken: res.leaseToken,
        };
      });

      w.get('/internal/worker/topics/:id', async (req) => {
        const t = topics.get(req.params.id);
        if (!t) throw new UserError('议题不存在', 404);
        const topic = brief(t);
        if (topic?.review) delete topic.review.externalReview;
        return { topic };
      });

      // 与页面和完成接口共用计数器；只读检查，不改变状态或放行终审。
      w.post('/internal/worker/topics/:id/report-length', async (req) => {
        const t = topics.get(req.params.id);
        if (!t) throw new UserError('议题不存在', 404);
        const markdown = req.body?.markdown;
        if (typeof markdown !== 'string' || markdown.length > 2 * 1024 * 1024) throw new UserError('缺少报告正文或报告过大');
        const bodyWords = countReportBodyWords(markdown);
        return { bodyWords, maxWords: t.report_body_max_words, withinLimit: t.report_body_max_words === null || bodyWords <= t.report_body_max_words };
      });

      w.post('/internal/worker/topics/:id/report', async (req) => {
        const b = req.body || {};
        return topics.report(req.params.id, {
          kind: b.kind, stage: b.stage, message: b.message, internal: !!b.internal, progress: b.progress, workdir: b.workdir,
          generation: b.generation, leaseToken: b.leaseToken,
        });
      });

      w.post('/internal/worker/topics/:id/complete', async (req, reply) => {
        const b = req.body || {};
        const existing = topics.get(req.params.id);
        if (existing?.kind === 'interpretation') {
          let receipt = null;
          let completed = null;
          try {
            // 租约/维护门禁、任务转换、建稿与动态记录必须在同一事务内：
            // 先校验载荷与格式，任一步失败都回滚，任务保持 discussing 且原租约可重交。
            store.db.tx(() => {
              completed = topics.complete(req.params.id, {
                markdown: b.markdown, title: b.title, summary: b.summary,
                generation: b.generation, leaseToken: b.leaseToken,
                beforeCommit: () => {
                  // 站点权威最终校验：英文严格配对 en/zh 围栏；中文拒绝双语围栏与无实质中文正文。
                  const check = validateInterpretationOutput(b.markdown, b.sourceLang);
                  if (!check.ok) {
                    const e = new UserError(check.error || '翻译解读格式不符合规约', 422);
                    e.code = 'INTERPRETATION_FORMAT_INVALID';
                    e.diagnostics = check.diagnostics;
                    e.formatCheck = check.formatCheck;
                    throw e;
                  }
                },
              });
              receipt = publishInterpretationReport(
                {
                  store, config, onPendingReview: d.reportPendingNotifier,
                  fail: (status, code, message) => { const e = new UserError(message, status); e.code = code; throw e; },
                },
                {
                  content: b.markdown, title: b.title || completed.result_title || completed.title, summary: b.summary,
                  filename: `${(b.title || completed.title || 'interpretation').replace(/[\\/:*?"<>|]/g, ' ').slice(0, 80)}.md`,
                  origin: 'topic', actor: 'worker:interpretation', forceDraft: true, deferNotify: true,
                  topicMeta: {
                    topicId: completed.id, topicPublicId: completed.public_id, topicKind: 'interpretation',
                    interpretationSourceUrlNorm: completed.source_url_norm,
                  },
                },
              );
              topics.event(completed.id, {
                kind: 'info', internal: true,
                message: `翻译解读成稿已进入待审核（草稿 ${receipt.draft_id}，围栏配对：${receipt.format_check?.pairs || 0} 对，未配对 ${receipt.format_check?.unpaired || 0}）`,
              });
            });
          } catch (e) {
            if (e && e.code === 'INTERPRETATION_FORMAT_INVALID') {
              return reply.code(422).send({
                error: e.message, code: 'INTERPRETATION_FORMAT_INVALID',
                diagnostics: e.diagnostics, formatCheck: e.formatCheck,
              });
            }
            throw e;
          }
          const t = completed;
          if (!t.validation && !topics.isValidationTopic(t.id, t.public_id) && topics.getMaintenanceGate().mode !== 'validation') {
            Promise.resolve().then(() => receipt.emitNotice?.()).catch(() => {});
            notify(t, mail.completedMail({ topic: t, detailUrl: detailUrl(t) }));
          }
          return {
            ok: true, status: 'completed', draftId: receipt.draft_id,
            formatCheck: receipt.format_check, scanSummary: receipt.scan_summary,
          };
        }
        const t = topics.complete(req.params.id, {
          markdown: b.markdown, title: b.title, summary: b.summary,
          generation: b.generation, leaseToken: b.leaseToken,
        });
        if (!t.validation && !topics.isValidationTopic(t.id, t.public_id) && topics.getMaintenanceGate().mode !== 'validation') {
          notify(t, mail.completedMail({ topic: t, detailUrl: detailUrl(t) }));
          notifyAdmin(t, topicResultNotice);
        }
        return { ok: true, status: t.status };
      });

      w.post('/internal/worker/topics/:id/fail', async (req) => {
        const b = req.body || {};
        const businessPayload = {};
        for (const key of ['message', 'reviewFailure', 'r4Attempt']) {
          if (Object.prototype.hasOwnProperty.call(b, key)) businessPayload[key] = b[key];
        }
        const t = topics.fail(req.params.id, typeof b.message === 'string' ? b.message.slice(0, 8000) : String(b.message || '').slice(0, 8000), {
          generation: b.generation, leaseToken: b.leaseToken, reviewFailure: b.reviewFailure,
          r4Attempt: b.r4Attempt, businessPayload,
        });
        const payload = { ok: true, status: t.status };
        if (Object.prototype.hasOwnProperty.call(t, 'attemptId')) {
          payload.attemptId = t.attemptId;
          payload.replayed = t.replayed === true;
          payload.reason = t.reason || null;
          if (t.outcome === 'queued' && Number.isInteger(t.autoNo)) {
            payload.autoNo = t.autoNo;
            payload.resumeId = t.resumeId;
          }
        }
        // 只有本次首次转入 failed 才通知；自动入队与任何重放均无中断通知。
        if (t.firstFailed !== false) {
          // 与完成回调同构的守卫：验收任务与封闭验收模式不发提交人邮件；中断详情面向管理员，用户邮件用通用文案
          if (!t.validation && !topics.isValidationTopic(t.id, t.public_id) && topics.getMaintenanceGate().mode !== 'validation') {
            notify(t, mail.interruptedMail({ topic: t, detailUrl: detailUrl(t) }));
          }
          notifyAdmin(t, topicResultNotice);
        }
        return payload;
      });
    });
  }

  return {
    registerPublic, registerAdmin, registerWorker, afterPublish, notifySettings,
    pushAvailable: !!pusher, mailAvailable: !!mailer,
    get submitOpen() { return !submitUnavailable(); },
    settingsInfo: () => ({
      open: topics.isOpen(),
      available: !mailUnavailable,
    }),
  };
}
