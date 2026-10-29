// 报告更新订阅：邮箱验证码订阅单篇公开报告，报告有新的公开版本时邮件通知；退订凭签名令牌，无需验证
// 通知规则：只以当前公开版本为通知对象；报告记录已处理到的版本序号（notified_seq），每个订阅最多一条待发通知
import { randomBytes, randomInt } from 'node:crypto';
import { now } from '../db.js';
import { UserError } from './store.js';
import { sha256, createSigner, safeEqual } from '../lib/auth.js';
import { normEmail, maskEmail } from '../lib/mailer.js';

export const SUB_VERIFY_TTL_MIN = 30;     // 验证码有效期
const VERIFY_MAX_ATTEMPTS = 5;            // 单个验证码允许的错误次数
const VERIFY_MAX_SENDS = 5;               // 单条记录 24 小时内最多发送验证邮件次数
export const SUB_RESEND_GAP_SEC = 60;     // 两次发送验证邮件的最小间隔
const MAX_PER_EMAIL = 50;                 // 同一邮箱的有效订阅上限
export const VERIFY_PER_EMAIL_HOUR = 3;   // 同一邮箱每小时验证邮件上限（首次与重发合计、跨报告）
const PENDING_TTL_HOURS = 24;             // 未完成校验的订阅保留时长
const KEEP_DAYS = 7;                      // 已处理的队列记录与发送记录保留天数
const RETRY_MIN = [1, 5, 30, 120];        // 发送失败后的退避（分钟）
const MAX_ATTEMPTS = 5;                   // 第 5 次失败后标记 failed
export const SEND_BATCH = 20;             // 发信循环每轮最多发送的通知数
const OPEN_META = 'subscriptions_open';
const KEY_META = 'subscription_unsub_key';

const VISIBLE = "r.status = 'published' AND r.visibility = 'public'";
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const newVerifyCode = () => String(randomInt(0, 1000000)).padStart(6, '0');
const codeHash = (reportId, email, code) => sha256(`sub-verify:${reportId}:${email}:${String(code || '').replace(/\D/g, '')}`);
const tooFrequent = () => new UserError('该邮箱验证邮件过于频繁，请稍后再试', 429);

/** 报告是否可订阅、可通知：已上架、公开且有当前版本 */
export const isSubscribable = (r) => !!r && r.status === 'published' && r.visibility === 'public' && !!r.current_version_id;

export function createSubscriptionStore(db, { audit }) {
  // 专用密钥：首次使用时生成并存入数据库，随数据库备份与恢复；不使用会话密钥，轮换会话不影响已发出的退订链接
  let signer = null;
  function sign(data) {
    if (!signer) {
      let key = db.getMeta(KEY_META);
      if (!key) { key = randomBytes(32).toString('hex'); db.setMeta(KEY_META, key); }
      signer = createSigner(key);
    }
    return signer.sign(data);
  }
  const emailKey = (email) => sign(`email:${email}`);

  const getByPublicId = (pid) => db.get('SELECT * FROM report_subscriptions WHERE public_id = :pid', { pid: String(pid || '').slice(0, 40) }) || null;
  // 暂存版本未上线，不计入；它上线时序号大于此值，新订阅者仍会收到通知
  const maxSeq = (reportId) => db.get('SELECT COALESCE(MAX(seq), 0) AS m FROM versions WHERE report_id = :id AND staged = 0', { id: reportId }).m;

  // ---------- 订阅与校验 ----------

  /**
   * 准备发送验证码：校验后返回待提交的参数，邮件发送成功后再调用 commitVerify 写库。
   * 新邮箱与已订阅邮箱走同一流程、得到同样的结果，不暴露订阅关系。
   * 返回值记下准备时的记录身份（id 与 public_id），提交时据此判断记录是否已被删除；
   * 同一（报告, 邮箱）的“准备—发送—提交”须由调用方串行化（见路由中的在途占用）
   */
  function prepareVerify(report, rawEmail) {
    if (!isSubscribable(report)) throw new UserError('该报告暂不支持订阅', 404);
    const email = normEmail(rawEmail);
    if (!email) throw new UserError('请填写有效的电子邮箱');
    const existing = db.get('SELECT * FROM report_subscriptions WHERE report_id = :rid AND email = :email', { rid: report.id, email });
    if (!existing || existing.status !== 'active') {
      const n = db.get("SELECT COUNT(*) AS n FROM report_subscriptions WHERE email = :email AND status = 'active'", { email }).n;
      if (n >= MAX_PER_EMAIL) throw new UserError(`同一邮箱最多订阅 ${MAX_PER_EMAIL} 篇报告`, 429);
    }
    if (existing && existing.verify_sent_at) {
      const gap = (Date.now() - Date.parse(existing.verify_sent_at)) / 1000;
      if (gap < SUB_RESEND_GAP_SEC) throw new UserError(`请 ${Math.ceil(SUB_RESEND_GAP_SEC - gap)} 秒后再重新发送`, 429);
      if (existing.verify_sends >= VERIFY_MAX_SENDS && existing.verify_sent_at > ago(86400000)) throw tooFrequent();
    }
    return {
      reportId: report.id, email, code: newVerifyCode(),
      existingId: existing ? existing.id : null, publicId: existing ? existing.public_id : randomBytes(9).toString('base64url'),
    };
  }

  /**
   * 验证邮件发送成功后写入：新建待校验记录，或只刷新已有记录的验证码（已生效的订阅保持生效）。
   * 已有记录按准备时的 id 与 public_id 条件更新：发送期间该记录被退订或删除时不写入、返回 null，
   * 旧请求不会以原标识复活记录（原退订令牌因此始终失效）；新记录用新标识插入，键已被占用时同样返回 null
   */
  function commitVerify(prep, ip) {
    const t = now();
    const h = codeHash(prep.reportId, prep.email, prep.code);
    const exp = new Date(Date.now() + SUB_VERIFY_TTL_MIN * 60000).toISOString();
    if (prep.existingId) {
      const changed = Number(db.run(`UPDATE report_subscriptions SET verify_code_hash = :h, verify_expires_at = :exp,
          verify_attempts = 0, verify_sent_at = :t,
          verify_sends = CASE WHEN verify_sent_at IS NULL OR verify_sent_at < :dayAgo THEN 1 ELSE verify_sends + 1 END
        WHERE id = :id AND public_id = :pid`, { h, exp, t, dayAgo: ago(86400000), id: prep.existingId, pid: prep.publicId }).changes);
      return changed ? getByPublicId(prep.publicId) : null;
    }
    const inserted = Number(db.run(`INSERT INTO report_subscriptions(public_id, report_id, email, status, verify_code_hash, verify_expires_at,
        verify_attempts, verify_sends, verify_sent_at, submit_ip, created_at)
      VALUES(:pid, :rid, :email, 'pending', :h, :exp, 0, 1, :t, :ip, :t)
      ON CONFLICT(report_id, email) DO NOTHING`, {
      pid: prep.publicId, rid: prep.reportId, email: prep.email, h, exp, t, ip: ip || null,
    }).changes);
    return inserted ? getByPublicId(prep.publicId) : null;
  }

  /**
   * 校验验证码；待校验记录通过后生效（不改报告级 notified_seq）。since_seq：报告当前公开时取最大版本序号，
   * 激活前已公开、尚待补查的版本不再通知新订阅者；报告当前不可见时取 notified_seq，
   * 读者申请后、校验前在私密或下架期间产生的版本，恢复公开时仍会通知到该订阅者。
   * 事务只返回结果、不在事务内抛错：错误次数的累加须随事务提交，否则会被回滚；
   * 激活前在同一事务内复核同一邮箱的有效订阅上限
   */
  function verify(publicId, code) {
    const res = db.tx(() => {
      const s = getByPublicId(publicId);
      if (!s) return { error: ['订阅申请不存在或已过期，请回到报告页重新订阅', 404] };
      if (!s.verify_code_hash) return { error: ['验证码已失效，请重新发送', 410] };
      if (!s.verify_expires_at || s.verify_expires_at < now()) return { error: ['验证码已过期，请重新发送', 410] };
      if (s.verify_attempts >= VERIFY_MAX_ATTEMPTS) return { error: ['验证码错误次数过多，请重新发送', 429] };
      if (!safeEqual(codeHash(s.report_id, s.email, code), s.verify_code_hash)) {
        db.run('UPDATE report_subscriptions SET verify_attempts = verify_attempts + 1 WHERE id = :id', { id: s.id });
        const left = VERIFY_MAX_ATTEMPTS - s.verify_attempts - 1;
        return { error: [left > 0 ? `验证码不正确，还可以再试 ${left} 次` : '验证码错误次数过多，请重新发送', 400] };
      }
      const t = now();
      if (s.status === 'pending') {
        const n = db.get("SELECT COUNT(*) AS n FROM report_subscriptions WHERE email = :email AND status = 'active'", { email: s.email }).n;
        if (n >= MAX_PER_EMAIL) return { error: [`同一邮箱最多订阅 ${MAX_PER_EMAIL} 篇报告`, 429] };
        const rep = db.get('SELECT * FROM reports WHERE id = :id', { id: s.report_id });
        const since = isSubscribable(rep) ? maxSeq(s.report_id) : (rep ? rep.notified_seq : 0);
        db.run(`UPDATE report_subscriptions SET status = 'active', since_seq = :seq, activated_at = :t,
          verify_code_hash = NULL, verify_expires_at = NULL, verify_attempts = 0, verify_sends = 0 WHERE id = :id`,
        { seq: since, t, id: s.id });
        const r = db.get('SELECT slug FROM reports WHERE id = :id', { id: s.report_id });
        audit('subscriber', 'subscription.create', r ? r.slug : `report#${s.report_id}`, { email: maskEmail(s.email) });
      } else {
        db.run(`UPDATE report_subscriptions SET verify_code_hash = NULL, verify_expires_at = NULL, verify_attempts = 0, verify_sends = 0
          WHERE id = :id`, { id: s.id });
      }
      return { sub: getByPublicId(s.public_id) };
    });
    if (res.error) throw new UserError(res.error[0], res.error[1]);
    return res.sub;
  }

  // ---------- 退订 ----------

  const unsubToken = (s) => `${s.public_id}.${sign(`unsub:${s.public_id}`)}`;

  /** 按令牌查订阅；签名不符、记录已删除时返回 null */
  function findByToken(token) {
    const v = String(token || '');
    const i = v.lastIndexOf('.');
    if (i <= 0 || v.length > 200) return null;
    const pid = v.slice(0, i);
    if (!safeEqual(v.slice(i + 1), sign(`unsub:${pid}`))) return null;
    const s = getByPublicId(pid);
    if (!s) return null;
    const r = db.get('SELECT slug, title, status, visibility, current_version_id FROM reports WHERE id = :id', { id: s.report_id });
    // 令牌只用于退订，不授予读取报告当前元数据的权限：报告不可见时不提供标题
    return { ...s, report_slug: r?.slug || '', report_title: isSubscribable(r) ? r.title : '' };
  }

  /** 退订：物理删除订阅记录，待发通知随外键级联删除；无效令牌返回 false */
  function unsubscribe(token) {
    const s = findByToken(token);
    if (!s) return false;
    db.run('DELETE FROM report_subscriptions WHERE id = :id', { id: s.id });
    audit('subscriber', 'subscription.delete', s.report_slug || `report#${s.report_id}`, { email: maskEmail(s.email) });
    return true;
  }

  // ---------- 入队 ----------

  /**
   * 报告状态或版本变化后调用：可见且当前版本序号超过 notified_seq 时处理。
   * 只以当前版本为通知对象：当前版本 notify = 1 时为订阅者入队（已有待发通知改为指向它）；
   * 当前版本静默时不新增通知，已有待发通知保持不变。入队与推进 notified_seq 在同一事务内完成
   */
  function onReportChanged(reportId) {
    return db.tx(() => {
      const r = db.get(`SELECT r.id, r.status, r.visibility, r.notified_seq, v.id AS vid, v.seq, v.notify
        FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id`, { id: Number(reportId) || 0 });
      if (!r || r.status !== 'published' || r.visibility !== 'public' || r.seq <= r.notified_seq) return 0;
      let queued = 0;
      if (r.notify) {
        const t = now();
        queued = Number(db.run(`INSERT INTO mail_outbox(subscription_id, report_id, version_id, status, attempts, next_at, created_at)
          SELECT s.id, s.report_id, :vid, 'pending', 0, :t, :t FROM report_subscriptions s
          WHERE s.report_id = :rid AND s.status = 'active' AND s.since_seq < :seq
          ON CONFLICT(subscription_id) WHERE status = 'pending' DO UPDATE SET version_id = excluded.version_id,
            attempts = 0, next_at = excluded.next_at, last_error = NULL`, { vid: r.vid, t, rid: r.id, seq: r.seq }).changes);
      }
      db.run('UPDATE reports SET notified_seq = :seq WHERE id = :id', { seq: r.seq, id: r.id });
      return queued;
    });
  }

  /** 补查：发布后、入队前进程退出等情况下遗漏的报告，规则与 onReportChanged 相同 */
  function reconcile() {
    const rows = db.all(`SELECT r.id FROM reports r JOIN versions v ON v.id = r.current_version_id
      WHERE ${VISIBLE} AND v.seq > r.notified_seq`);
    let queued = 0;
    for (const row of rows) queued += onReportChanged(row.id);
    return { reports: rows.length, queued };
  }

  // ---------- 发送 ----------

  /** 到期待发记录的 id：订阅已生效、报告上架且公开；不可见报告的记录留在队列中暂缓 */
  function takeDue(limit) {
    return db.all(`SELECT o.id FROM mail_outbox o
      JOIN report_subscriptions s ON s.id = o.subscription_id JOIN reports r ON r.id = o.report_id
      WHERE o.status = 'pending' AND o.next_at <= :t AND s.status = 'active' AND ${VISIBLE}
      ORDER BY o.next_at, o.id LIMIT :n`, { t: now(), n: limit }).map((x) => x.id);
  }

  /** 发送前重新读取：{ skip } 不发送；{ defer } 报告不可见，保留待发；否则返回可发送的记录（含此刻的 version_id） */
  function loadForSend(id) {
    const o = db.get(`SELECT o.*, s.email, s.public_id, s.status AS sub_status, r.slug, r.title, r.status AS report_status,
        r.visibility, v.seq, v.label, v.doc_date, v.note
      FROM mail_outbox o JOIN report_subscriptions s ON s.id = o.subscription_id JOIN reports r ON r.id = o.report_id
      JOIN versions v ON v.id = o.version_id WHERE o.id = :id`, { id });
    if (!o || o.status !== 'pending' || o.sub_status !== 'active') return { skip: true };
    if (o.report_status !== 'published' || o.visibility !== 'public') return { defer: true };
    return { item: { ...o, unsubToken: unsubToken(o) } };
  }

  // 条件更新同时匹配取出时的版本：发送期间已合并为新版本的记录不受影响，留待下一轮发送新版本
  function markSent(id, versionId) {
    return Number(db.run("UPDATE mail_outbox SET status = 'sent', sent_at = :t WHERE id = :id AND version_id = :vid AND status = 'pending'",
      { t: now(), id, vid: versionId }).changes);
  }

  function markFailed(id, versionId, error) {
    const o = db.get("SELECT attempts FROM mail_outbox WHERE id = :id AND version_id = :vid AND status = 'pending'", { id, vid: versionId });
    if (!o) return 0;
    const attempts = o.attempts + 1;
    const failed = attempts >= MAX_ATTEMPTS;
    const next = new Date(Date.now() + (RETRY_MIN[attempts - 1] || RETRY_MIN[RETRY_MIN.length - 1]) * 60000).toISOString();
    return Number(db.run(`UPDATE mail_outbox SET attempts = :a, status = :st, next_at = :next, last_error = :err
      WHERE id = :id AND version_id = :vid AND status = 'pending'`, {
      a: attempts, st: failed ? 'failed' : 'pending', next, err: String(error || '').slice(0, 300), id, vid: versionId,
    }).changes);
  }

  // ---------- 发送记录（预算与频率） ----------

  const sentSince = (iso) => db.get('SELECT COUNT(*) AS n FROM sub_mail_log WHERE sent_at >= :t', { t: iso }).n;
  const verifySentSince = (key, iso) => db.get("SELECT COUNT(*) AS n FROM sub_mail_log WHERE email_key = :k AND kind = 'verify' AND sent_at >= :t", { k: key, t: iso }).n;
  const kindSentSince = (kind, iso) => db.get('SELECT COUNT(*) AS n FROM sub_mail_log WHERE kind = :kind AND sent_at >= :t', { kind, t: iso }).n;
  function logSent(kind, email) {
    db.run('INSERT INTO sub_mail_log(kind, email_key, sent_at) VALUES(:kind, :k, :t)', { kind, k: emailKey(email), t: now() });
  }

  // ---------- 维护与后台 ----------

  function purge() {
    const pending = Number(db.run("DELETE FROM report_subscriptions WHERE status = 'pending' AND COALESCE(verify_sent_at, created_at) < :t",
      { t: ago(PENDING_TTL_HOURS * 3600000) }).changes);
    const cutoff = ago(KEEP_DAYS * 86400000);
    const outbox = Number(db.run("DELETE FROM mail_outbox WHERE status <> 'pending' AND COALESCE(sent_at, created_at) < :t", { t: cutoff }).changes);
    db.run('DELETE FROM sub_mail_log WHERE sent_at < :t', { t: cutoff });
    return { pending, outbox };
  }

  function listForReport(reportId) {
    return db.all(`SELECT id, email, status, created_at, activated_at FROM report_subscriptions WHERE report_id = :rid
      ORDER BY status, COALESCE(activated_at, created_at) DESC`, { rid: Number(reportId) || 0 })
      .map((s) => ({ ...s, email: maskEmail(s.email) }));
  }

  function reportStats(reportId) {
    const rid = Number(reportId) || 0;
    const r = db.get('SELECT status, visibility FROM reports WHERE id = :id', { id: rid });
    const subs = db.get(`SELECT SUM(status = 'active') AS active, SUM(status = 'pending') AS pending
      FROM report_subscriptions WHERE report_id = :rid`, { rid });
    const q = db.get(`SELECT SUM(status = 'pending') AS pending, SUM(status = 'failed') AS failed FROM mail_outbox WHERE report_id = :rid`, { rid });
    const visible = !!r && r.status === 'published' && r.visibility === 'public';
    return {
      active: subs.active || 0, pending: subs.pending || 0,
      queued: visible ? q.pending || 0 : 0, deferred: visible ? 0 : q.pending || 0, failed: q.failed || 0,
    };
  }

  function remove(id, reportId, actor) {
    const s = db.get('SELECT s.*, r.slug FROM report_subscriptions s JOIN reports r ON r.id = s.report_id WHERE s.id = :id AND s.report_id = :rid',
      { id: Number(id) || 0, rid: Number(reportId) || 0 });
    if (!s) throw new UserError('订阅记录不存在', 404);
    db.run('DELETE FROM report_subscriptions WHERE id = :id', { id: s.id });
    audit(actor, 'subscription.remove', s.slug, { email: maskEmail(s.email) });
  }

  const isOpen = () => db.getMeta(OPEN_META) === '1';
  function setOpen(open, actor) {
    db.setMeta(OPEN_META, open ? '1' : '0');
    audit(actor, 'settings.subscriptions', '', { open: !!open });
  }

  return {
    emailKey, getByPublicId, prepareVerify, commitVerify, verify, unsubToken, findByToken, unsubscribe,
    onReportChanged, reconcile, takeDue, loadForSend, markSent, markFailed, sentSince, verifySentSince, kindSentSince, logSent,
    purge, listForReport, reportStats, remove, isOpen, setOpen,
  };
}

/** 验证邮件在每日预算中最多可用的份额：另一半始终留给更新通知，防止大量订阅申请耗尽预算 */
export const verifyShare = (dailyMax) => Math.floor(dailyMax / 2);

/**
 * 统一发送入口与发信循环。所有订阅邮件（验证邮件、更新通知）都经 send 发送：
 * 发送前同步占用额度（每日预算；验证邮件另受预算一半的份额与每邮箱每小时上限限制），成功记账，失败释放。
 * 站点为单进程，“检查并占用”之间没有 await，不会被其他请求打断；在途计数放在内存中，重启后归零
 */
export function createSubscriptionSender({ subs, mailer, dailyMax, buildUpdateMail, log }) {
  let inflight = 0;
  let inflightVerify = 0;
  const inflightByEmail = new Map();
  let running = false;
  const verifyMax = verifyShare(dailyMax);

  function reserve(kind, email) {
    const dayAgo = new Date(Date.now() - 86400000).toISOString();
    if (subs.sentSince(dayAgo) + inflight >= dailyMax) return { error: 'budget' };
    let key = null;
    if (kind === 'verify') {
      if (subs.kindSentSince('verify', dayAgo) + inflightVerify >= verifyMax) return { error: 'verify_budget' };
      key = subs.emailKey(email);
      const used = subs.verifySentSince(key, new Date(Date.now() - 3600000).toISOString()) + (inflightByEmail.get(key) || 0);
      if (used >= VERIFY_PER_EMAIL_HOUR) return { error: 'email' };
      inflightByEmail.set(key, (inflightByEmail.get(key) || 0) + 1);
      inflightVerify++;
    }
    inflight++;
    return { key, verify: kind === 'verify' };
  }

  function release({ key, verify }) {
    inflight--;
    if (verify) inflightVerify--;
    if (key) {
      const n = (inflightByEmail.get(key) || 1) - 1;
      if (n > 0) inflightByEmail.set(key, n); else inflightByEmail.delete(key);
    }
  }

  /** @returns {Promise<{ ok: true } | { ok: false, reason: 'budget' | 'verify_budget' | 'email' | 'smtp', error?: Error }>} */
  async function send({ kind, email, msg }) {
    if (!mailer) return { ok: false, reason: 'smtp', error: new Error('未配置发信服务') };
    const slot = reserve(kind, email);
    if (slot.error) return { ok: false, reason: slot.error };
    try {
      await mailer.send({ to: email, ...msg });
    } catch (e) {
      release(slot);
      return { ok: false, reason: 'smtp', error: e };
    }
    try {
      subs.logSent(kind, email);
    } finally {
      release(slot);
    }
    return { ok: true };
  }

  /** 发信循环一轮：防重入；每封发送前重新读取状态；额度不足时结束本轮 */
  async function runOnce() {
    if (running) return { skipped: true, sent: 0 };
    running = true;
    let sent = 0;
    try {
      for (const id of subs.takeDue(SEND_BATCH)) {
        const { item } = subs.loadForSend(id);
        if (!item) continue;
        const res = await send({ kind: 'update', email: item.email, msg: buildUpdateMail(item) });
        if (res.ok) {
          subs.markSent(item.id, item.version_id);
          sent++;
        } else if (res.reason === 'smtp') {
          log?.warn?.({ outbox: item.id, err: res.error?.message }, '订阅通知发送失败');
          subs.markFailed(item.id, item.version_id, res.error?.message);
        } else {
          break;
        }
      }
    } finally {
      running = false;
    }
    return { skipped: false, sent };
  }

  return { send, runOnce, get inflight() { return inflight; } };
}
