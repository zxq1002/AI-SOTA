// 讨论议题：申请 → 邮箱校验 → 管理员审批 → 排队 → 讨论（宿主机执行器）→ 完成 → 上架
// 同一时间只允许一个议题处于讨论中：执行器领取任务时在事务内判断
import { randomBytes, randomInt } from 'node:crypto';
import { now } from '../db.js';
import { UserError } from './store.js';
import { sha256, hashPassword, verifyPassword } from '../lib/auth.js';
import { normEmail } from '../lib/mailer.js';
import { readVersionState, headOf, reviewInputValid } from '../lib/version-state.js';
import { computeConfigDigest, RUNNER_TYPES } from './discussion-models.js';
import { readDiscussionMaintenanceGate } from '../lib/discussion-maintenance.js';
import { countReportBodyWords, validReportBodyMaxWords, REPORT_BODY_DEFAULT, REPORT_BODY_USER_MAX, REPORT_BODY_ADMIN_MAX } from '../lib/report-length.js';
import { inspectMarkdownInlineImages } from '../lib/inline-images.js';

function reportBodyLimit(value, max = REPORT_BODY_ADMIN_MAX) {
  if (!validReportBodyMaxWords(value, max)) throw new UserError(`报告正文上限须为 1000～${max} 字的整数（附录不计）`);
  return Number(value);
}

export const TOPIC_TITLE_MAX = 80;
export const TOPIC_BODY_MAX = 1000;
export const RESUME_NOTE_MAX = 800;

// 报告类型：差异化审稿口径；旧任务为 NULL，页面与执行器按默认尺度（research）处理
export const REPORT_TYPES = {
  strategy: '务虚研讨／方向研判',
  research: '技术调研／选型',
  implementation: '实施方案／技术问题',
};
export const REPORT_TYPE_DEFAULT = 'research';
export const reportTypeLabel = (t) => REPORT_TYPES[t?.report_type] || REPORT_TYPES[REPORT_TYPE_DEFAULT];
/** 显式值必须是字符串且在白名单内；未传、空值或纯空白返回 null，由各入口决定默认或保留原值。
 * 非字符串输入（数组、对象、数字等）直接拒绝，与执行器 resolve_report_type 的口径一致。 */
export function validReportType(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserError('报告类型须为务虚研讨、技术调研或实施方案');
  const v = value.trim();
  if (!v) return null;
  if (!Object.hasOwn(REPORT_TYPES, v)) throw new UserError('报告类型须为务虚研讨、技术调研或实施方案');
  return v;
}

export function lastInterruption(topic, events) {
  if (topic.status !== 'failed') return null;
  const start = events.findLastIndex((e) => e.kind === 'status' && e.message === '开始讨论');
  const recent = events.slice(start + 1);
  const reason = recent.findLast((e) => e.kind === 'error')?.message || '';
  const record = recent.findLast((e) => e.kind === 'review-blocked');
  const review = record ? JSON.parse(record.message) : null;
  // 旧执行器只有文字中断原因。提示宿主核对旧归档，不能由文字推算票数。
  const legacyR4 = reason.includes('重新排队后将从第 4 轮复审');
  const fromFinal = review?.source === 'final-review'
    || (!review && recent.some((e) => e.kind === 'error' && e.stage === 'final'));
  const previousFinalQueuedAt = fromFinal ? topic.queued_at : null;
  return { reason, review, legacyR4, previousFinalQueuedAt };
}
export const TOPIC_STATUS = {
  unverified: '待邮箱校验', pending: '待审批', rejected: '未通过', queued: '待讨论', discussing: '讨论中',
  completed: '已完成', failed: '讨论中断', cancelled: '已取消',
};
// 前台列表公开的状态：通过审批之后的议题（标题已经管理员审核）
export const PUBLIC_STATUSES = ['queued', 'discussing', 'completed', 'failed'];

const VERIFY_TTL_MIN = 30;          // 验证码与验证链接有效期
const VERIFY_MAX_ATTEMPTS = 5;      // 单个验证码允许的错误次数
const VERIFY_MAX_SENDS = 5;         // 单个议题最多发送验证邮件次数
const VERIFY_RESEND_GAP_SEC = 60;   // 两次发送的最小间隔
const PENDING_PER_EMAIL = 3;        // 同一邮箱同时处于待校验或待审批的议题上限
const UNVERIFIED_TTL_HOURS = 24;    // 未完成校验的申请保留时长
export const REJECTED_TTL_DAYS = 3; // 未通过的议题保留时长：期间未修改重新提交则物理删除
export const RESUBMIT_MAX = 2;      // 每个议题最多修改后重新提交的次数
export const TOPICS_OPEN_META = 'topics_open';
export const MAINTENANCE_MODE_KEY = 'discussion_maintenance_mode';
export const MAINTENANCE_GATE_KEY = 'discussion_maintenance_gate';

/** 未通过议题的自动删除时间（ISO）；非未通过状态返回空 */
export function rejectDeadline(t) {
  if (!t || t.status !== 'rejected' || !t.reviewed_at) return '';
  return new Date(Date.parse(t.reviewed_at) + REJECTED_TTL_DAYS * 86400000).toISOString();
}
/** 提交人当前能否修改后重新提交：管理员允许、未超次数、未过删除期限 */
export function canResubmit(t) {
  return !!t && t.kind === 'discussion' && t.status === 'rejected' && !!t.resubmit_allowed
    && t.resubmits < RESUBMIT_MAX && rejectDeadline(t) > new Date().toISOString();
}
/** 提交人可自行删除的状态：待审批与未通过 */
export const canWithdraw = (t) => !!t && ['discussion', 'interpretation'].includes(t.kind)
  && ['pending', 'rejected'].includes(t.status);

// 访问码：8 位，去掉易混淆字符，显示为 XXXX-XXXX
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newAccessCode() {
  let s = '';
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
const normAccess = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
const newVerifyCode = () => String(randomInt(0, 1000000)).padStart(6, '0');
const codeHash = (publicId, code) => sha256(`topic-verify:${publicId}:${String(code || '').replace(/\D/g, '')}`);

// 标题与正文：去掉控制字符，正文保留换行
function cleanText(v, max, { multiline = false } = {}) {
  let s = String(v ?? '').replace(/\r\n?/g, '\n');
  s = multiline ? s.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '') : s.replace(/[\u0000-\u001f\u007f]/g, ' ');
  s = s.trim();
  return { text: s, tooLong: [...s].length > max };
}

export function createTopicStore(db, { audit, discussionModels }) {
  db.run(`
    CREATE TABLE IF NOT EXISTS topic_execution_leases (
      topic_id INTEGER PRIMARY KEY,
      public_id TEXT,
      generation INTEGER NOT NULL,
      lease_token TEXT NOT NULL,
      config_digest TEXT,
      is_validation INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS topic_validation_records (
      topic_id INTEGER PRIMARY KEY,
      public_id TEXT,
      run_id TEXT,
      created_at TEXT NOT NULL
    )
  `);

  function isValidationTopic(topicId, publicId = null) {
    if (!topicId) return false;
    let pid = publicId;
    if (!pid) {
      const t = db.get('SELECT public_id FROM topics WHERE id = :id', { id: Number(topicId) });
      if (!t) return false;
      pid = t.public_id;
    }
    const row = db.get('SELECT 1 FROM topic_validation_records WHERE topic_id = :id AND public_id = :pid', {
      id: Number(topicId),
      pid: String(pid),
    });
    return !!row;
  }

  function recordValidationTopic(topicId, publicId, runId = null) {
    if (!topicId || !publicId) return;
    db.run(
      'INSERT OR REPLACE INTO topic_validation_records (topic_id, public_id, run_id, created_at) VALUES (:topic_id, :public_id, :run_id, :created_at)',
      { topic_id: Number(topicId), public_id: String(publicId), run_id: String(runId || ''), created_at: now() }
    );
  }

  const get = (id) => db.get('SELECT * FROM topics WHERE id = :id', { id: Number(id) || 0 }) || null;
  const getByPublicId = (pid) => db.get('SELECT * FROM topics WHERE public_id = :pid', { pid: String(pid || '').slice(0, 40) }) || null;

  function event(topicId, { kind, stage = null, message, internal = false }) {
    db.run('INSERT INTO topic_events(topic_id, at, kind, stage, message, internal) VALUES(:id, :at, :kind, :stage, :message, :internal)', {
      id: topicId, at: now(), kind, stage: stage ? String(stage).slice(0, 40) : null, message: ['resume', 'review-blocked'].includes(kind) ? message : String(message || '').slice(0, 8000), internal: internal ? 1 : 0,
    });
  }

  function events(topicId, { includeInternal = false } = {}) {
    return db.all(`SELECT * FROM topic_events WHERE topic_id = :id ${includeInternal ? '' : 'AND internal = 0'} ORDER BY id`, { id: topicId });
  }

  // 状态迁移：from 为允许的当前状态；不满足时报错，避免并发操作把议题推到错误状态
  function transition(id, from, to, patch = {}, message = null) {
    const t = get(id);
    if (!t) throw new UserError('议题不存在', 404);
    if (!from.includes(t.status)) throw new UserError(`议题当前状态为“${TOPIC_STATUS[t.status]}”，不能执行该操作`, 409);
    const sets = ['status = :to', 'updated_at = :t', ...Object.keys(patch).map((k) => `${k} = :${k}`)];
    db.run(`UPDATE topics SET ${sets.join(', ')} WHERE id = :id AND status = :from`, { ...patch, to, t: now(), id: t.id, from: t.status });
    event(t.id, { kind: 'status', message: message || `状态：${TOPIC_STATUS[t.status]} → ${TOPIC_STATUS[to]}` });
    return get(t.id);
  }

  function freshVerify(publicId) {
    const code = newVerifyCode();
    const token = randomBytes(24).toString('base64url');
    return {
      code, token,
      patch: {
        verify_code_hash: codeHash(publicId, code), verify_token_hash: sha256(token), verify_attempts: 0,
        verify_expires_at: new Date(Date.now() + VERIFY_TTL_MIN * 60000).toISOString(), verify_sent_at: now(),
      },
    };
  }

  /** 新建申请；返回明文访问码、验证码与验证链接令牌（只用于本次页面与邮件）。报告类型留空默认 research。 */
  function create({ title, body, email, ip, publicBaseUrl = '', reportBodyMaxWords = REPORT_BODY_DEFAULT, reportType = '' }) {
    const tt = cleanText(title, TOPIC_TITLE_MAX);
    const bb = cleanText(body, TOPIC_BODY_MAX, { multiline: true });
    const mail = normEmail(email);
    if (!tt.text) throw new UserError('请填写议题标题');
    if (tt.tooLong) throw new UserError(`议题标题不能超过 ${TOPIC_TITLE_MAX} 个字符`);
    if (!bb.text) throw new UserError('请填写议题说明');
    if (bb.tooLong) throw new UserError(`议题说明不能超过 ${TOPIC_BODY_MAX} 个字符`);
    if (!mail) throw new UserError('请填写有效的电子邮箱');
    const maxWords = reportBodyLimit(reportBodyMaxWords, REPORT_BODY_USER_MAX);
    const rtype = validReportType(reportType) ?? REPORT_TYPE_DEFAULT;
    const waiting = db.get("SELECT COUNT(*) AS n FROM topics WHERE email = :mail AND status IN ('unverified', 'pending')", { mail }).n;
    if (waiting >= PENDING_PER_EMAIL) throw new UserError(`该邮箱已有 ${PENDING_PER_EMAIL} 个议题在等待校验或审批，请处理后再提交`, 429);
    const publicId = randomBytes(9).toString('base64url');
    const accessCode = newAccessCode();
    const v = freshVerify(publicId);
    const t = now();
    const id = Number(db.run(`INSERT INTO topics(public_id, title, body, email, public_base_url, status, access_hash, verify_code_hash, verify_token_hash,
        verify_expires_at, verify_sends, verify_sent_at, verify_send_attempted_at, submit_ip, created_at, updated_at, report_body_max_words, report_type)
      VALUES(:pid, :title, :body, :mail, :base, 'unverified', :ah, :vch, :vth, :vexp, 1, :t, :t, :ip, :t, :t, :maxWords, :rtype)`, {
      pid: publicId, title: tt.text, body: bb.text, mail, base: publicBaseUrl, ah: hashPassword(normAccess(accessCode)),
      vch: v.patch.verify_code_hash, vth: v.patch.verify_token_hash, vexp: v.patch.verify_expires_at, ip: ip || null, t, maxWords, rtype,
    }).lastInsertRowid);
    event(id, { kind: 'status', message: '已提交申请，等待邮箱校验' });
    return { topic: get(id), accessCode, verifyCode: v.code, verifyToken: v.token };
  }

  /**
   * 科技资讯翻译解读：从已上架简报条目权威派生来源，写入 unverified，沿用邮箱校验与防刷链路。
   * 关注点（body）可选；原文 URL 与条目键由调用方在服务端解析后传入，绝不信任表单。
   */
  function createInterpretation({ title, body = '', email, ip, publicBaseUrl = '', sourceUrl, sourceUrlNorm, sourceItemKey, sourceSnapshot }) {
    const tt = cleanText(title, TOPIC_TITLE_MAX);
    const bb = cleanText(body, TOPIC_BODY_MAX, { multiline: true });
    const mail = normEmail(email);
    if (!tt.text) throw new UserError('请填写翻译解读标题');
    if (tt.tooLong) throw new UserError(`翻译解读标题不能超过 ${TOPIC_TITLE_MAX} 个字符`);
    if (bb.tooLong) throw new UserError(`关注点不能超过 ${TOPIC_BODY_MAX} 个字符`);
    if (!mail) throw new UserError('请填写有效的电子邮箱');
    if (!sourceUrl || !sourceUrlNorm) throw new UserError('该资讯条目没有可用的公开原文链接', 400);
    if (!sourceItemKey) throw new UserError('该资讯条目无法识别', 400);
    const waiting = db.get("SELECT COUNT(*) AS n FROM topics WHERE email = :mail AND status IN ('unverified', 'pending')", { mail }).n;
    if (waiting >= PENDING_PER_EMAIL) throw new UserError(`该邮箱已有 ${PENDING_PER_EMAIL} 个议题在等待校验或审批，请处理后再提交`, 429);
    const publicId = randomBytes(9).toString('base64url');
    const accessCode = newAccessCode();
    const v = freshVerify(publicId);
    const t = now();
    const id = Number(db.run(`INSERT INTO topics(public_id, title, body, email, public_base_url, status, access_hash, verify_code_hash, verify_token_hash,
        verify_expires_at, verify_sends, verify_sent_at, verify_send_attempted_at, submit_ip, created_at, updated_at, kind,
        source_url_norm, source_item_key, source_snapshot, report_type, report_body_max_words)
      VALUES(:pid, :title, :body, :mail, :base, 'unverified', :ah, :vch, :vth, :vexp, 1, :t, :t, :ip, :t, :t, 'interpretation',
        :norm, :key, :snapshot, NULL, NULL)`, {
      pid: publicId, title: tt.text, body: bb.text, mail, base: publicBaseUrl, ah: hashPassword(normAccess(accessCode)),
      vch: v.patch.verify_code_hash, vth: v.patch.verify_token_hash, vexp: v.patch.verify_expires_at, ip: ip || null, t,
      norm: String(sourceUrlNorm).slice(0, 2048), key: String(sourceItemKey).slice(0, 2048),
      snapshot: JSON.stringify(sourceSnapshot || {}).slice(0, 20000),
    }).lastInsertRowid);
    event(id, { kind: 'status', message: '已提交翻译解读申请，等待邮箱校验' });
    return { topic: get(id), accessCode, verifyCode: v.code, verifyToken: v.token };
  }

  /**
   * 同一原文 URL / 简报条目的重复提交检查。reports.source_url_norm 为已发布/待上架报告的独立真源，
   * 即使原 topics 行被删除仍可拦截。
   */
  function findInterpretationDuplicate({ sourceUrlNorm, sourceItemKey, email = '', excludeTopicId = 0, excludeTopicPublicId = null } = {}) {
    if (!sourceUrlNorm && !sourceItemKey) return null;
    const norm = String(sourceUrlNorm || '').slice(0, 2048);
    const key = String(sourceItemKey || '').slice(0, 2048);
    // topics 与 reports 在 v28 后都有 source_url_norm 列。JOIN 查询必须限定议题侧别名，
    // 否则 SQLite 在准备语句时抛 ambiguous column name，导致首次提交/复核整体 500。
    const matchFor = (prefix = '') => {
      const conds = [];
      const params = {};
      if (norm) { conds.push(`${prefix}source_url_norm = :norm`); params.norm = norm; }
      if (key) { conds.push(`${prefix}source_item_key = :key`); params.key = key; }
      return { sql: conds.length ? `(${conds.join(' OR ')})` : '', params };
    };
    const plain = matchFor('');
    const aliased = matchFor('t.');
    const exclude = Number(excludeTopicId) || 0;
    const mail = normEmail(email);

    // 1. 已发布 / 待上架解读报告
    if (norm) {
      // 已落库的来源键与报告状态独立去重：即使审核时改过分类或原 topics 行已删除，
      // 只要报告仍持有该来源键（含待上架），就不能再次提交同一原文。
      const report = db.get(`SELECT id, slug, title, status, visibility FROM reports
        WHERE source_url_norm = :norm
          AND status IN ('published', 'draft') ORDER BY id DESC LIMIT 1`, { norm });
      if (report) {
        if (report.status === 'published') {
          return report.visibility === 'private'
            ? { kind: 'published_private' }
            : { kind: 'published', slug: report.slug, title: report.title };
        }
        return { kind: 'draft_report' };
      }
    }
    if (aliased.sql) {
      const linked = db.get(`SELECT r.id, r.slug, r.title, r.status, r.visibility FROM topics t JOIN reports r ON r.id = t.report_id
        WHERE t.kind = 'interpretation' AND t.id <> :exclude AND ${aliased.sql} AND t.report_id IS NOT NULL
        ORDER BY t.id DESC LIMIT 1`, { ...aliased.params, exclude });
      if (linked) {
        if (linked.status === 'published') {
          return linked.visibility === 'private'
            ? { kind: 'published_private' }
            : { kind: 'published', slug: linked.slug, title: linked.title };
        }
        return { kind: 'draft_report' };
      }
    }

    // 2. 进行中 / 待审批任务
    if (plain.sql) {
      const active = db.get(`SELECT public_id, status, public_visible FROM topics
        WHERE kind = 'interpretation' AND id <> :exclude AND ${plain.sql}
          AND status IN ('pending', 'queued', 'discussing') ORDER BY id DESC LIMIT 1`, { ...plain.params, exclude });
      if (active) {
        if (active.status === 'pending' || active.public_visible === 0) return { kind: 'active_hidden' };
        return { kind: 'active', publicId: active.public_id, phase: active.status };
      }
    }

    // 3. 已完成但仍有待审草稿 / 按来源键命中的草稿
    const ownKey = !!(exclude > 0 && excludeTopicPublicId);
    for (const row of db.all("SELECT id, meta FROM drafts")) {
      let meta;
      try { meta = JSON.parse(row.meta); } catch { continue; }
      // 排除自身必须同时核对 topicId 与 topicPublicId：整数 ID 可能被复用，单一 ID 相等不能证明是同一任务。
      const sameTopic = ownKey && Number(meta.topicId) === exclude && meta.topicPublicId === excludeTopicPublicId;
      if (sameTopic) continue;
      if (norm && meta.interpretationSourceUrlNorm === norm) return { kind: 'draft_pending' };
    }
    if (aliased.sql) {
      const completed = db.get(`SELECT t.id, t.public_id FROM topics t JOIN drafts d
        ON CAST(json_extract(d.meta, '$.topicId') AS INTEGER) = t.id
        AND json_extract(d.meta, '$.topicPublicId') = t.public_id
        WHERE t.kind = 'interpretation' AND t.id <> :exclude AND ${aliased.sql} AND t.status = 'completed'
        ORDER BY t.id DESC LIMIT 1`, { ...aliased.params, exclude });
      if (completed) return { kind: 'draft_pending' };
    }

    // 4. 同邮箱未校验防重（不跨邮箱锁死文章）
    if (mail) {
      const sameMail = db.get(`SELECT 1 AS x FROM topics WHERE kind = 'interpretation' AND status = 'unverified'
        AND email = :email AND id <> :exclude AND ${plain.sql || '1=1'} LIMIT 1`, { ...plain.params, email: mail, exclude });
      if (sameMail) return { kind: 'unverified_same_email' };
    }
    return null;
  }

  /** 校验窗口内的重复复核：命中时删除冗余 unverified 记录并返回业务错误，由调用方在事务提交后再抛出。
   * 不在事务内直接抛出，否则 DELETE 会随 ROLLBACK 一起撤销，长期占用同邮箱待处理额度。 */
  function verifyInterpretationGuard(t) {
    if (!t || t.kind !== 'interpretation') return null;
    const dup = findInterpretationDuplicate({
      sourceUrlNorm: t.source_url_norm, sourceItemKey: t.source_item_key,
      excludeTopicId: t.id, excludeTopicPublicId: t.public_id,
    });
    if (!dup) return null;
    db.run('DELETE FROM topics WHERE id = :id AND status = :status', { id: t.id, status: t.status });
    const message = dup.kind === 'published'
      ? `该原文的翻译解读报告已上架：${dup.slug}`
      : dup.kind === 'published_private'
        ? '该原文的翻译解读报告已上架（私密访问），不能重复提交'
        : '该原文的翻译解读已有人抢先提交或正在处理，请稍后再试';
    return new UserError(message, 409);
  }

  const openReview = (reportId, exceptId = 0) => db.get(`SELECT * FROM topics WHERE kind = 'report_review'
    AND source_report_id = :rid AND id <> :id
    AND (status IN ('queued', 'discussing') OR (status = 'completed' AND report_id IS NULL)) ORDER BY id DESC LIMIT 1`,
  { rid: Number(reportId), id: exceptId }) || null;

  // 再审议的输入是报告的最新版本：有暂存版本时为暂存版本（标题等报告信息取随它保存的值），否则为当前版本。
  // source_state 记录开始时的完整版本状态，应用结果前核对未变。
  // 报告类型通过站内报告关联取得原议题类型并预选；无关联或原值缺失时默认 research，管理员可显式覆盖。
  function createReportReview({ reportId, versionId, body, reportBodyMaxWords, reportType }, actor) {
    return db.tx(() => {
      const r = db.get('SELECT * FROM reports WHERE id = :id', { id: Number(reportId) || 0 });
      if (!r) throw new UserError('报告不存在', 404);
      const state = readVersionState(db, r.id);
      const head = headOf(state);
      if (!head || head !== Number(versionId)) throw new UserError('报告版本已变更，请刷新后重新提交审议', 409);
      const v = db.get('SELECT * FROM versions WHERE id = :id', { id: head });
      if (!v) throw new UserError('报告没有可审议的当前版本', 409);
      const staged = (() => { try { return v.staged ? JSON.parse(v.staged_meta || '{}') || {} : {}; } catch { return {}; } })();
      const title = staged.title || r.title;
      if (openReview(r.id)) throw new UserError('该报告已有审议在排队、讨论或等待更新，请先处理已有审议', 409);
      const b = cleanText(body, TOPIC_BODY_MAX, { multiline: true });
      if (b.tooLong) throw new UserError(`审议要求不能超过 ${TOPIC_BODY_MAX} 个字符`);
      const originalWords = countReportBodyWords(v.content);
      if (reportBodyMaxWords === undefined && !validReportBodyMaxWords(originalWords)) {
        throw new UserError(`原报告正文为 ${originalWords} 字，超出可选范围，请明确选择 1000～20000 字的合法上限`);
      }
      const maxWords = reportBodyLimit(reportBodyMaxWords === undefined ? originalWords : reportBodyMaxWords);
      // 报告类型按最新关联记录回溯预选（含前次再审议修正过的类型）；无关联或原值缺失时默认 research，管理员可显式覆盖
      const rtype = validReportType(reportType) ?? inheritedReportType(r.id) ?? REPORT_TYPE_DEFAULT;
      const t = now();
      const pid = randomBytes(9).toString('base64url');
      const snapshot = { title, seq: v.seq, label: v.label, docDate: v.doc_date, markdown: v.content };
      const id = Number(db.run(`INSERT INTO topics(public_id, title, body, email, status, access_hash, kind,
        source_report_id, source_version_id, source_snapshot, source_state, created_at, updated_at, reviewed_at, queued_at, report_body_max_words, report_type)
        VALUES(:pid, :title, :body, '', 'queued', :ah, 'report_review', :rid, :vid, :snapshot, :state, :t, :t, :t, :t, :maxWords, :rtype)`, {
        pid, title: `再次审议：${title}`.slice(0, 200), body: b.text || '重新核实报告的事实、来源与结论，按讨论组规约修订并复审。',
        ah: sha256(randomBytes(32)), rid: r.id, vid: v.id, snapshot: JSON.stringify(snapshot), state: JSON.stringify(state), t, maxWords, rtype,
      }).lastInsertRowid);
      event(id, { kind: 'status', message: `管理员已提交报告${v.staged ? '暂存版本' : ''} r${v.seq}${v.label ? `（${v.label}）` : ''} 再次审议，进入待讨论队列` });
      audit(actor, 'report.review', r.slug, { topic: pid, version: v.seq, reportBodyMaxWords: maxWords, originalBodyWords: originalWords, reportType: rtype });
      return get(id);
    });
  }

  function latestReviews(reportIds) {
    if (!reportIds.length) return new Map();
    const ids = reportIds.map(Number).filter(Number.isSafeInteger);
    if (!ids.length) return new Map();
    const params = Object.fromEntries(ids.map((id, i) => [`r${i}`, id]));
    const rows = db.all(`SELECT id, source_report_id, status, report_id, report_version_id FROM topics WHERE id IN (SELECT COALESCE(MAX(CASE WHEN status IN ('queued', 'discussing')
      OR (status = 'completed' AND report_id IS NULL) THEN id END), MAX(id)) FROM topics
      WHERE kind = 'report_review' AND source_report_id IN (${ids.map((_, i) => `:r${i}`).join(',')}) GROUP BY source_report_id)`, params);
    return new Map(rows.map((t) => [t.source_report_id, t]));
  }

  function markVerified(t, via) {
    return transition(t.id, ['unverified'], 'pending', {
      verified_at: now(), verify_code_hash: null, verify_token_hash: null, verify_expires_at: null,
    }, `邮箱已校验（${via}），等待管理员审批`);
  }

  function verifyByCode(publicId, code) {
    let failure = null;
    let verified = null;
    db.tx(() => {
      const t = getByPublicId(publicId);
      if (!t) throw new UserError('议题不存在', 404);
      if (t.status !== 'unverified') throw new UserError('邮箱已校验，请凭访问码查看详情', 409);
      if (!t.verify_expires_at || t.verify_expires_at < now()) throw new UserError('验证码已过期，请重新发送验证邮件', 410);
      if (t.verify_attempts >= VERIFY_MAX_ATTEMPTS) throw new UserError('验证码错误次数过多，请重新发送验证邮件', 429);
      if (codeHash(t.public_id, code) !== t.verify_code_hash) {
        // 计数必须在事务内提交：在事务内抛出会触发 ROLLBACK，使每条议题的五次试错限制整体失效。
        db.run('UPDATE topics SET verify_attempts = verify_attempts + 1 WHERE id = :id', { id: t.id });
        const left = VERIFY_MAX_ATTEMPTS - t.verify_attempts - 1;
        failure = new UserError(left > 0 ? `验证码不正确，还可以再试 ${left} 次` : '验证码错误次数过多，请重新发送验证邮件', 400);
        return;
      }
      const dupError = verifyInterpretationGuard(t);
      if (dupError) { failure = dupError; return; }
      verified = { topic: markVerified(t, '验证码') };
    });
    if (failure) throw failure;
    return verified;
  }

  function verifyByToken(token) {
    let failure = null;
    let verified = null;
    db.tx(() => {
      const h = sha256(String(token || '').slice(0, 100));
      const t = db.get('SELECT * FROM topics WHERE verify_token_hash = :h', { h });
      if (!t) return;
      if (!t.verify_expires_at || t.verify_expires_at < now()) throw new UserError('验证链接已过期，请回到提交页面重新发送验证邮件', 410);
      const dupError = verifyInterpretationGuard(t);
      if (dupError) { failure = dupError; return; }
      verified = markVerified(t, '验证链接');
    });
    if (failure) throw failure;
    return verified;
  }

  /** 准备重发：只记录发送尝试时间，原凭据与成功发送额度保留至 SMTP 成功 */
  function prepareVerifyResend(publicId) {
    return db.tx(() => {
      const t = getByPublicId(publicId);
      if (!t || t.status !== 'unverified') throw new UserError('该议题不需要邮箱校验', 409);
      if (t.verify_sends >= VERIFY_MAX_SENDS) throw new UserError('验证邮件发送次数已达上限，请重新提交议题', 429);
      const gap = (Date.now() - Date.parse(t.verify_send_attempted_at || t.verify_sent_at || 0)) / 1000;
      if (gap < VERIFY_RESEND_GAP_SEC) throw new UserError(`请 ${Math.ceil(VERIFY_RESEND_GAP_SEC - gap)} 秒后再重新发送`, 429);
      const v = freshVerify(t.public_id);
      const accessCode = newAccessCode();
      db.run('UPDATE topics SET verify_send_attempted_at = :at WHERE public_id = :pid', { at: now(), pid: t.public_id });
      return { topic: t, accessCode, accessHash: hashPassword(normAccess(accessCode)),
        verifyCode: v.code, verifyToken: v.token, verifyPatch: v.patch };
    });
  }

  /** 发送成功后比较旧凭据与状态再提交，避免覆盖发送期间已校验、删除或重发的议题 */
  function commitVerifyResend({ topic, accessHash, verifyPatch }) {
    return db.tx(() => {
      const result = db.run(`UPDATE topics SET verify_code_hash = :vch, verify_token_hash = :vth, verify_attempts = 0,
        verify_expires_at = :vexp, verify_sent_at = :at, verify_sends = verify_sends + 1, access_hash = :ah, updated_at = :at
        WHERE public_id = :pid AND status = 'unverified' AND access_hash = :oldah AND verify_token_hash = :oldvth`, {
        vch: verifyPatch.verify_code_hash, vth: verifyPatch.verify_token_hash,
        vexp: new Date(Date.now() + VERIFY_TTL_MIN * 60000).toISOString(), at: now(), ah: accessHash,
        pid: topic.public_id, oldah: topic.access_hash, oldvth: topic.verify_token_hash,
      });
      if (!Number(result.changes)) throw new UserError('议题已校验、删除或凭据已变更，请刷新页面后使用当前有效凭据', 409);
      return getByPublicId(topic.public_id);
    });
  }

  /** 先生成待发送的访问码；SMTP 失败时不改变有效凭据 */
  function prepareAccess(publicId) {
    const t = getByPublicId(publicId);
    if (!t || t.status === 'unverified') throw new UserError('议题不存在或尚未完成邮箱校验', 404);
    const accessCode = newAccessCode();
    return { topic: t, accessCode, accessHash: hashPassword(normAccess(accessCode)) };
  }

  /** 邮件发送成功后按旧哈希比较并更新，防止异步发送覆盖另一轮找回结果 */
  function commitAccess({ topic, accessHash }) {
    return db.tx(() => {
      const result = db.run(`UPDATE topics SET access_hash = :ah, updated_at = :t
        WHERE public_id = :pid AND access_hash = :old`, {
        ah: accessHash, t: now(), pid: topic.public_id, old: topic.access_hash,
      });
      if (!Number(result.changes)) throw new UserError('访问码已变更或议题已删除，请使用最新邮件中的访问码；若收到的邮件中访问码无效，请再次找回。', 409);
      event(topic.id, { kind: 'mail', message: '新访问码已发送到提交邮箱，旧访问码已失效', internal: true });
      return getByPublicId(topic.public_id);
    });
  }

  const checkAccess = (t, code) => !!t && verifyPassword(normAccess(code), t.access_hash);

  // ---------- 前台列表 ----------
  function listPublic() {
    return db.all(`SELECT t.id, t.public_id, t.title, t.email, t.status, t.kind, t.created_at, t.queued_at, t.started_at, t.finished_at,
        t.progress, t.report_id, t.draft_discarded_at,
        r.slug AS report_slug, r.status AS report_status, r.visibility AS report_visibility
      FROM topics t LEFT JOIN reports r ON r.id = t.report_id
      WHERE t.kind IN ('discussion', 'interpretation') AND t.status IN ('queued', 'discussing', 'completed', 'failed')
        AND t.public_visible = 1
      ORDER BY CASE t.status WHEN 'discussing' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
        CASE WHEN t.status = 'queued' THEN t.queued_at END ASC, COALESCE(t.finished_at, t.updated_at) DESC
      LIMIT 200`);
  }

  const pendingCount = () => db.get("SELECT COUNT(*) AS n FROM topics WHERE status = 'pending'").n;

  // 共用执行队列的位置，含后台再审议；同一时间戳按编号排序，与 claim 一致。
  function queuePosition(t) {
    if (!t || t.status !== 'queued') return 0;
    return db.get(`SELECT COUNT(*) AS n FROM topics WHERE status = 'queued'
      AND (queued_at < :q OR (queued_at = :q AND id <= :id))`, { q: t.queued_at, id: t.id }).n;
  }

  // 前台只公开执行队列是否忙，不返回后台任务的标题、编号或内容。
  const queueBusy = () => !!db.get("SELECT 1 FROM topics WHERE status = 'discussing' LIMIT 1");

  // ---------- 后台 ----------
  function listAdmin({ status = '' } = {}) {
    const where = status ? 'WHERE t.status = :status' : "WHERE t.status <> 'unverified'";
    return db.all(`SELECT t.*, r.slug AS report_slug, r.status AS report_status, r.title AS report_title
      FROM topics t LEFT JOIN reports r ON r.id = t.report_id ${where}
      ORDER BY CASE t.status WHEN 'pending' THEN 0 WHEN 'discussing' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END, t.created_at DESC LIMIT 500`, status ? { status } : {});
  }

  function counts() {
    const out = {};
    for (const r of db.all('SELECT status, COUNT(*) AS n FROM topics GROUP BY status')) out[r.status] = r.n;
    return out;
  }

  function interpretationRunnerSnapshot(runner, runnerOptions) {
    if (typeof runner !== 'string' || !RUNNER_TYPES.includes(runner)) {
      throw new UserError('请选择合法的执行器（claude / codex / agy / opencode）', 400);
    }
    let option = null;
    if (Array.isArray(runnerOptions)) {
      option = runnerOptions.find((item) => item?.runnerType === runner) || null;
      if (!option || option.enabled !== true || !option.binding) {
        throw new UserError(option?.reason || '所选执行器当前未启用，请选择其他可用执行器', 409);
      }
    }
    const binding = option?.binding || { runnerType: runner };
    return {
      runnerType: runner,
      modelId: binding.modelId || null,
      effort: binding.effort || null,
      upstreamProviderId: binding.upstreamProviderId || null,
      routeId: binding.routeId || 'native',
      routeRevision: binding.routeRevision || '1',
      originVendor: binding.originVendor || 'unknown',
      modelFamily: binding.modelFamily || 'unknown',
      canonicalOriginKey: binding.canonicalOriginKey || '',
      originAssurance: binding.originAssurance || 'unknown',
      route: binding.route || null,
      frozenAt: now(),
      source: option ? 'admin' : 'fallback',
    };
  }

  function approve(id, actor, { reportBodyMaxWords, reportType, runner, runnerOptions } = {}) {
    return db.tx(() => {
      const cur = get(id);
      if (!cur) throw new UserError('议题不存在', 404);
      if (cur.kind === 'interpretation') {
        const snapshot = interpretationRunnerSnapshot(runner, runnerOptions);
        const t = transition(id, ['pending'], 'queued', {
          reviewed_at: now(), queued_at: now(), reject_reason: null,
          runner_type: snapshot.runnerType, runner_snapshot: JSON.stringify(snapshot),
          report_body_max_words: null, report_type: null,
        }, '管理员已通过审批，指定执行器并进入待解读队列');
        audit(actor, 'topic.approve', t.public_id, { title: t.title, kind: 'interpretation', runner: snapshot.runnerType, modelId: snapshot.modelId });
        return t;
      }
      const keep = reportBodyMaxWords === undefined || (reportBodyMaxWords === '' && cur.report_body_max_words === null);
      const maxWords = keep ? cur.report_body_max_words : reportBodyLimit(reportBodyMaxWords);
      // 报告类型未传、留空或纯空白时保留提交人选择；显式值须在白名单内。审批入队后冻结。
      const nextType = validReportType(reportType);
      const rtype = nextType === null ? cur.report_type : nextType;
      const t = transition(id, ['pending'], 'queued', { reviewed_at: now(), queued_at: now(), reject_reason: null, report_body_max_words: maxWords, report_type: rtype }, '管理员已通过审批，进入待讨论队列');
      audit(actor, 'topic.approve', t.public_id, { title: t.title, reportBodyMaxWords: maxWords, reportType: rtype });
      return t;
    });
  }

  /** 拒绝；allowResubmit 为真且未用完重提次数时，提交人可在删除期限前修改后重新提交 */
  function reject(id, reason, actor, { allowResubmit = false } = {}) {
    const why = String(reason || '').trim().slice(0, 500);
    if (!why) throw new UserError('请填写拒绝原因，会通过邮件告知提交人');
    const cur = get(id);
    const allow = !!allowResubmit && cur?.kind === 'discussion' && cur.resubmits < RESUBMIT_MAX;
    const t = transition(id, ['pending', 'queued'], 'rejected', { reviewed_at: now(), reject_reason: why, resubmit_allowed: allow ? 1 : 0 },
      `管理员未通过审批；${allow ? '可修改后重新提交，' : ''}${REJECTED_TTL_DAYS} 天内未${allow ? '重新提交' : '处理'}将自动删除`);
    audit(actor, 'topic.reject', t.public_id, { title: t.title, reason: why, allowResubmit: allow });
    return t;
  }

  /** 提交人修改后重新提交：保存被拒版本，议题回到待审批。报告类型表单未传或留空时保留原选择，仅修改报告类型也计为有效改动 */
  function resubmit(publicId, { title, body, reportBodyMaxWords, reportType }) {
    return db.tx(() => {
      const t = getByPublicId(publicId);
      if (!t || t.kind !== 'discussion') throw new UserError('议题不存在', 404);
      if (t.status !== 'rejected') throw new UserError(`议题当前状态为“${TOPIC_STATUS[t.status]}”，不能重新提交`, 409);
      if (!t.resubmit_allowed) throw new UserError('管理员未允许此议题修改后重新提交', 409);
      if (t.resubmits >= RESUBMIT_MAX) throw new UserError(`每个议题最多重新提交 ${RESUBMIT_MAX} 次`, 409);
      if (!rejectDeadline(t) || rejectDeadline(t) <= now()) throw new UserError('议题已超过保留期限，不能重新提交', 410);
      const tt = cleanText(title, TOPIC_TITLE_MAX);
      const bb = cleanText(body, TOPIC_BODY_MAX, { multiline: true });
      if (!tt.text) throw new UserError('请填写议题标题');
      if (tt.tooLong) throw new UserError(`议题标题不能超过 ${TOPIC_TITLE_MAX} 个字符`);
      if (!bb.text) throw new UserError('请填写议题说明');
      if (bb.tooLong) throw new UserError(`议题说明不能超过 ${TOPIC_BODY_MAX} 个字符`);
      const maxWords = reportBodyMaxWords === undefined || (reportBodyMaxWords === '' && t.report_body_max_words === null)
        ? t.report_body_max_words : reportBodyLimit(reportBodyMaxWords, REPORT_BODY_USER_MAX);
      const rtype = validReportType(reportType) ?? t.report_type;
      // 严格比较：旧议题（NULL）显式选择类型即视为采用新审稿尺度，属有效改动
      if (tt.text === t.title && bb.text === t.body && maxWords === t.report_body_max_words && rtype === t.report_type) throw new UserError('标题和说明均未修改，请按未通过原因调整后再提交');
      const waiting = db.get("SELECT COUNT(*) AS n FROM topics WHERE email = :mail AND status IN ('unverified', 'pending')", { mail: t.email }).n;
      if (waiting >= PENDING_PER_EMAIL) throw new UserError(`该邮箱已有 ${PENDING_PER_EMAIL} 个议题在等待校验或审批，请处理后再提交`, 429);
      const round = t.resubmits + 1;
      db.run(`INSERT INTO topic_revisions(topic_id, round, title, body, reject_reason, rejected_at)
        VALUES(:id, :round, :title, :body, :reason, :at)`, { id: t.id, round, title: t.title, body: t.body, reason: t.reject_reason, at: t.reviewed_at });
      const res = db.run(`UPDATE topics SET status = 'pending', title = :title, body = :body, resubmits = :round, resubmit_allowed = 0,
          reject_reason = NULL, reviewed_at = NULL, queued_at = NULL, updated_at = :t, report_body_max_words = :maxWords, report_type = :rtype
        WHERE id = :id AND status = 'rejected' AND resubmits = :old`, { title: tt.text, body: bb.text, round, t: now(), id: t.id, old: t.resubmits, maxWords, rtype });
      if (!Number(res.changes)) throw new UserError('议题状态已变化，请刷新页面后重试', 409);
      event(t.id, { kind: 'status', message: `提交人已修改议题并重新提交（第 ${round} 次），等待管理员审批` });
      audit('submitter', 'topic.resubmit', t.public_id, { title: tt.text, round, reportBodyMaxWords: maxWords, reportType: rtype });
      return get(t.id);
    });
  }

  /** 提交人删除自己的议题（待审批或未通过）：物理删除，动态与历次版本随之删除 */
  function withdraw(publicId) {
    const t = getByPublicId(publicId);
    if (!t || !['discussion', 'interpretation'].includes(t.kind)) throw new UserError('议题不存在', 404);
    if (!canWithdraw(t)) throw new UserError(`议题当前状态为“${TOPIC_STATUS[t.status]}”，不能删除`, 409);
    const res = db.run("DELETE FROM topics WHERE id = :id AND status IN ('pending', 'rejected')", { id: t.id });
    if (!Number(res.changes)) throw new UserError('议题状态已变化，请刷新页面后重试', 409);
    audit('submitter', 'topic.withdraw', t.public_id, { title: t.title, status: t.status });
    return t;
  }

  const revisions = (topicId) => db.all('SELECT * FROM topic_revisions WHERE topic_id = :id ORDER BY round', { id: Number(topicId) || 0 });

  function cancel(id, actor) {
    return db.tx(() => {
      const current = get(id);
      const from = current?.kind === 'report_review' && !current.report_id ? ['queued', 'discussing', 'completed', 'failed'] : ['queued', 'discussing'];
      const t = transition(id, from, 'cancelled', { finished_at: now() }, '管理员已取消讨论');
      if (t.kind === 'report_review') db.run(`DELETE FROM drafts WHERE json_extract(meta, '$.topicId') = :id
        AND json_extract(meta, '$.topicPublicId') = :pid AND json_extract(meta, '$.reportReview') = 1`, { id: t.id, pid: t.public_id });
      audit(actor, 'topic.cancel', t.public_id, { title: t.title });
      return t;
    });
  }

  // 讨论中断或已取消的议题重新排队；执行器按讨论目录中的进度续做
  function requeue(id, actor, note = '', { reportType, runner, runnerOptions } = {}) {
    return db.tx(() => {
      const current = get(id);
      if (!current) throw new UserError('议题不存在', 404);
      if (current.kind === 'interpretation') {
        if (typeof note !== 'string') throw new UserError('续做说明须为文本');
        const clean = cleanText(note, RESUME_NOTE_MAX, { multiline: true });
        if (clean.tooLong) throw new UserError(`续做说明最多 ${RESUME_NOTE_MAX} 字`);
        if (reportType !== undefined && reportType !== '') throw new UserError('翻译解读任务不支持报告类型设置', 400);
        const dup = findInterpretationDuplicate({
          sourceUrlNorm: current.source_url_norm, sourceItemKey: current.source_item_key,
          excludeTopicId: current.id, excludeTopicPublicId: current.public_id,
        });
        if (dup) throw new UserError('该原文已有其他翻译解读任务或已发布报告，不能重新排队', 409);
        let snapshot = null;
        if (runner !== undefined && runner !== null && runner !== '') {
          snapshot = interpretationRunnerSnapshot(runner, runnerOptions);
        } else {
          const options = Array.isArray(runnerOptions) ? runnerOptions : [];
          const old = options.find((item) => item?.runnerType === current.runner_type);
          if (!old || old.enabled !== true || !old.binding) {
            throw new UserError('原执行器当前不可用，请重新选择可用执行器', 409);
          }
        }
        const t = transition(id, ['failed', 'cancelled'], 'queued', {
          queued_at: now(), finished_at: null,
          ...(snapshot ? { runner_type: snapshot.runnerType, runner_snapshot: JSON.stringify(snapshot) } : {}),
        }, '管理员已重新排队');
        event(t.id, { kind: 'resume', internal: true, message: JSON.stringify({ queuedAt: t.queued_at, note: clean.text }) });
        audit(actor, 'topic.requeue', t.public_id, {
          title: t.title, kind: 'interpretation', hasResumeNote: Boolean(clean.text),
          ...(snapshot && snapshot.runnerType !== current.runner_type ? { runner: { from: current.runner_type, to: snapshot.runnerType } } : {}),
        });
        return t;
      }
      if (current.kind === 'report_review') {
        if (!reviewInputValid(db, current)) throw new UserError('原报告已删除或版本已变更，请从报告重新提交审议', 409);
        if (openReview(current.source_report_id, current.id)) throw new UserError('该报告已有其他审议待处理', 409);
      }
      if (typeof note !== 'string') throw new UserError('续做说明须为文本');
      const clean = cleanText(note, RESUME_NOTE_MAX, { multiline: true });
      if (clean.tooLong) throw new UserError(`续做说明最多 ${RESUME_NOTE_MAX} 字`);
      const strategySwitch = reportType === 'strategy' && current?.report_type === null;
      if (reportType !== undefined && reportType !== '' && !strategySwitch) {
        throw new UserError('仅可在重新排队时将未设置报告类型的议题设为务虚研讨');
      }
      const last = current ? lastInterruption(current, events(current.id, { includeInternal: true })) : null;
      const t = transition(id, ['failed', 'cancelled'], 'queued', {
        queued_at: now(), finished_at: null, ...(strategySwitch ? { report_type: 'strategy' } : {}),
      }, '管理员已重新排队');
      event(t.id, { kind: 'resume', internal: true, message: JSON.stringify({
        queuedAt: t.queued_at, note: clean.text,
        stage: last?.review?.stage ?? (last?.legacyR4 ? 'r4' : null),
        review: last?.review ?? null,
        ...(strategySwitch ? { strategySwitch: true } : {}),
        ...(last?.previousFinalQueuedAt ? { previousFinalQueuedAt: last.previousFinalQueuedAt } : {}),
        revise: last?.review?.substantive === true, legacy: last?.legacyR4 === true && !last?.review,
      }) });
      audit(actor, 'topic.requeue', t.public_id, { title: t.title, hasResumeNote: Boolean(clean.text),
        ...(strategySwitch ? { reportType: { from: null, to: 'strategy' } } : {}) });
      return t;
    });
  }

  function resumeGuidance(t) {
    if (t.status !== 'discussing') return null;
    const row = db.get("SELECT id, message FROM topic_events WHERE topic_id = :id AND kind = 'resume' ORDER BY id DESC LIMIT 1", { id: t.id });
    if (!row) return null;
    const guidance = JSON.parse(row.message);
    return guidance.queuedAt === t.queued_at && (guidance.note || guidance.revise || guidance.legacy || guidance.previousFinalQueuedAt || guidance.strategySwitch) ? { ...guidance, id: row.id } : null;
  }

  function remove(id, actor) {
    const t = get(id);
    if (!t) throw new UserError('议题不存在', 404);
    if (t.status === 'discussing') throw new UserError('讨论中的议题不能删除，请先取消', 409);
    db.tx(() => {
      if (t.kind === 'interpretation') {
        const pendingDraft = db.get(`SELECT id FROM drafts
          WHERE CAST(json_extract(meta, '$.topicId') AS INTEGER) = :id
            AND json_extract(meta, '$.topicPublicId') = :pid LIMIT 1`, { id: t.id, pid: t.public_id });
        if (pendingDraft) {
          throw new UserError('该翻译解读任务仍有关联待审草稿，请先在待审核页提交上架或丢弃草稿后再删除任务', 409);
        }
      }
      db.run('DELETE FROM topic_execution_leases WHERE topic_id = :id', { id: t.id });
      db.run('DELETE FROM topic_validation_records WHERE topic_id = :id', { id: t.id });
      db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
      db.run('DELETE FROM topics WHERE id = :id', { id: t.id });
    });
    audit(actor, 'topic.delete', t.public_id, { title: t.title });
  }

  function getMaintenanceGate() {
    return readDiscussionMaintenanceGate(db);
  }

  function setMaintenanceGate(gateInput, actor) {
    return db.tx(() => {
      if (!gateInput || typeof gateInput.mode !== 'string' || !['normal', 'maintenance', 'validation'].includes(gateInput.mode)) {
        throw new UserError('无效的维护模式，仅支持 normal / maintenance / validation', 400);
      }
      const mode = gateInput.mode;
      const prev = getMaintenanceGate();
      const nextGen = (prev.maintenanceGeneration || 1) + 1;

      if (mode === 'validation') {
        if (!gateInput.validationRunId || typeof gateInput.validationRunId !== 'string' || !gateInput.validationRunId.trim()) {
          throw new UserError('封闭验收模式必须提供有效的 validationRunId', 400);
        }
        if (!Array.isArray(gateInput.allowlist) || gateInput.allowlist.length === 0) {
          throw new UserError('封闭验收模式必须提供非空的 allowlist 白名单', 400);
        }
        const nowMs = Date.now();
        for (const item of gateInput.allowlist) {
          if (!item || typeof item !== 'object') {
            throw new UserError('验收白名单项格式错误', 400);
          }
          if (!item.configDigest || !/^[0-9a-f]{64}$/i.test(item.configDigest)) {
            throw new UserError('验收白名单项必须提供有效的 64 位 SHA-256 配置摘要（禁止使用配置 ID 替代）', 400);
          }
          if (!item.expiresAt) {
            throw new UserError('验收白名单项必须提供有效的 expiresAt 截止时间', 400);
          }
          const exp = Date.parse(item.expiresAt);
          if (!Number.isFinite(exp) || exp <= nowMs) {
            throw new UserError('验收白名单项的 expiresAt 必须是有效的未来时间戳', 400);
          }
          if (item.topicId !== undefined || item.publicId !== undefined) {
            if (!item.topicId || !item.publicId) {
              throw new UserError('验收白名单议题项必须同时绑定完整的 topicId 与 publicId', 400);
            }
          }
        }
      }

      const next = {
        mode,
        gateRevision: String(gateInput.gateRevision || randomBytes(8).toString('hex')),
        maintenanceGeneration: nextGen,
        validationRunId: gateInput.validationRunId ? String(gateInput.validationRunId).trim() : null,
        allowlist: Array.isArray(gateInput.allowlist) ? gateInput.allowlist.map((item) => ({
          topicId: item.topicId ? Number(item.topicId) : null,
          publicId: String(item.publicId || ''),
          configDigest: item.configDigest ? String(item.configDigest).toLowerCase() : undefined,
          expiresAt: item.expiresAt ? String(item.expiresAt) : undefined,
        })) : [],
      };
      db.setMeta(MAINTENANCE_MODE_KEY, mode);
      db.setMeta('discussion_maintenance_generation', String(nextGen));
      db.setMeta(MAINTENANCE_GATE_KEY, JSON.stringify(next));
      audit(actor, 'settings.maintenance', mode, {
        prevMode: prev.mode, nextMode: mode, generation: next.maintenanceGeneration,
        ...(prev.deployment && { previousDeployment: prev.deployment, previousGeneration: prev.maintenanceGeneration }),
      });
      return next;
    });
  }

  function isMaintenanceBlocked(action, { topicId, publicId } = {}) {
    const gate = getMaintenanceGate();
    if (gate.mode === 'normal') return '';
    if (gate.mode === 'maintenance') {
      return '系统维护中，议题服务暂不可用';
    }
    if (gate.mode === 'validation') {
      if (action === 'claim') {
        const match = gate.allowlist.some((item) => (topicId && item.topicId === topicId) || (publicId && item.publicId === publicId));
        return match ? '' : '系统处于封闭验收状态，该议题未在验收白名单中';
      }
      return '系统处于封闭验收状态，暂不接受公开写操作';
    }
    return '';
  }

  function matchValidationItem(item, topic, configDigest) {
    if (!item || !topic) return false;
    // 严格校验议题身份（必须同时具备 topicId 与 publicId 且完全一致）
    if (!item.topicId || !item.publicId) return false;
    if (Number(item.topicId) !== topic.id) return false;
    if (String(item.publicId) !== topic.public_id) return false;

    // 严格校验有效截止期（必须是未来有效时间，NaN 或已过期立即拒绝）
    if (!item.expiresAt) return false;
    const exp = Date.parse(item.expiresAt);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;

    // 严格校验配置摘要（必须是 64 位 SHA-256 hex，且与快照 digest 严格一致，禁止配置 ID）
    if (!item.configDigest || !/^[0-9a-f]{64}$/i.test(item.configDigest)) return false;
    if (!configDigest || item.configDigest.toLowerCase() !== String(configDigest).toLowerCase()) return false;

    return true;
  }

  // ---------- 执行器 ----------
  /** 领取任务：已有讨论中的议题则继续它（执行器重启续做）；否则把最早通过审批的议题转为讨论中。fresh 表示本次新开始 */
  function interpretationRunnerSnapshotOf(t) {
    try { return JSON.parse(t?.runner_snapshot || 'null'); } catch { return null; }
  }

  // 解读任务不写 Council 模型快照，封闭验收以冻结 Runner 快照摘要作为配置指纹。
  function interpretationConfigDigest(t) {
    const snap = interpretationRunnerSnapshotOf(t);
    return snap ? sha256(JSON.stringify(snap)) : null;
  }

  function interpretationValidationAllowed(t, allowlist) {
    const digest = interpretationConfigDigest(t);
    if (!digest) return false;
    return Array.isArray(allowlist) && allowlist.some((item) => matchValidationItem(item, t, digest));
  }

  function claim({ interpretationProtocol = 0, readiness = null, protocolIncompatible = false, needsRevalidation = false, councilReady = true, requiredProtocol = 2 } = {}) {
    return db.tx(() => {
      const gate = getMaintenanceGate();
      if (gate.mode === 'maintenance') return null;
      const newInterpreter = Number(interpretationProtocol) >= 1;
      const protocolError = () => new UserError(`执行器模型配置协议版本不兼容（需要 protocol ${requiredProtocol}），请升级执行器后重试`, 409);
      const revalidationError = () => new UserError('账号或认证环境已变化，请在后台重新保存并校验模型配置', 409);
      // 未领取到任何就绪任务时，按各自原因返回 409；执行器未就绪（councilReady=false）保持空任务轮询。
      const blockedCouncilError = () => {
        if (!councilReady) return null;
        if (protocolIncompatible) return protocolError();
        if (needsRevalidation) return revalidationError();
        return null;
      };

      // 所选 Runner 就绪检查：未选中的 Runner、Council 全局状态均不阻断解读任务
      const runnerReady = (t) => {
        if (!t || t.kind !== 'interpretation') return true;
        const runner = t.runner_type;
        if (!runner || !RUNNER_TYPES.includes(runner)) return false;
        if (readiness && readiness.runners && readiness.runners[runner] === false) return false;
        if (runner === 'claude') {
          const snap = interpretationRunnerSnapshotOf(t) || {};
          const native = !snap.routeId || snap.routeId === 'native' || snap.routeId === 'route-anthropic-native';
          if (native && readiness && readiness.claudeNativeLoggedIn === false) return false;
        }
        return true;
      };

      let chosen = null;
      let isFresh = false;
      let isResumed = false;
      let chosenConfig = null;
      let chosenDigest = null;
      let isValidation = false;

      if (gate.mode === 'validation') {
        if (!gate.allowlist || gate.allowlist.length === 0) return null;
        const active = db.get("SELECT * FROM topics WHERE status = 'discussing' ORDER BY started_at LIMIT 1");
        if (active) {
          if (active.kind === 'interpretation') {
            if (!newInterpreter || !runnerReady(active)) return null;
            if (!interpretationValidationAllowed(active, gate.allowlist)) return null;
            chosen = active;
            isFresh = false;
            chosenConfig = null;
            chosenDigest = null;
            isValidation = true;
          } else {
            // 与普通模式一致：封闭验收不得绕过 Council 的协议/再验证/就绪门禁。
            if (!councilReady) return null;
            if (protocolIncompatible) throw protocolError();
            if (needsRevalidation) throw revalidationError();
            const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: active.id });
            let cfg = saved ? JSON.parse(saved.snapshot) : null;
            if (!cfg) cfg = discussionModels?.snapshot(active);
            const digest = computeConfigDigest(cfg);
            if (cfg) cfg.configDigest = digest;
            const allowed = gate.allowlist.some((item) => matchValidationItem(item, active, digest));
            if (allowed) {
              chosen = active;
              isFresh = false;
              chosenConfig = cfg;
              chosenDigest = digest;
              isValidation = true;
            } else {
              return null;
            }
          }
        } else {
          // 只读扫描 queued 队列：先计算候选摘要并比对白名单，禁止提前写入快照！
          const queuedList = db.all("SELECT * FROM topics WHERE status = 'queued' ORDER BY queued_at, id");
          const activeCfg = discussionModels?.active();
          const activeDigest = computeConfigDigest(activeCfg);

          for (const q of queuedList) {
            if (q.kind === 'interpretation') {
              // 解读任务不套用 Council 配置摘要，按冻结 Runner 快照摘要与有效期放行
              if (!newInterpreter || !runnerReady(q)) continue;
              if (interpretationValidationAllowed(q, gate.allowlist)) {
                isResumed = Boolean(q.started_at || q.workdir);
                chosenConfig = null;
                chosenDigest = null;
                chosen = transition(q.id, ['queued'], 'discussing', { started_at: now(), finished_at: null }, '开始翻译解读');
                isFresh = true;
                isValidation = true;
                break;
              }
              continue;
            }
            if (!councilReady) continue;
            if (protocolIncompatible || needsRevalidation) continue;
            const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: q.id });
            const candidateDigest = saved
              ? computeConfigDigest(JSON.parse(saved.snapshot))
              : activeDigest;

            if (gate.allowlist.some((item) => matchValidationItem(item, q, candidateDigest))) {
              // 匹配成功时，仅对最终选中的任务原子创建快照并转入 discussing
              isResumed = Boolean(q.started_at || q.workdir);
              chosenConfig = discussionModels?.snapshot(q, { fresh: true });
              chosenDigest = computeConfigDigest(chosenConfig);
              if (chosenConfig) chosenConfig.configDigest = chosenDigest;
              chosen = transition(q.id, ['queued'], 'discussing', { started_at: now(), finished_at: null }, '开始讨论');
              isFresh = true;
              isValidation = true;
              break;
            }
          }
          if (!chosen) {
            const err = blockedCouncilError();
            if (err) throw err;
            return null;
          }
        }
      } else {
        const active = db.get("SELECT * FROM topics WHERE status = 'discussing' ORDER BY started_at LIMIT 1");
        if (active) {
          if (active.kind === 'interpretation') {
            if (!newInterpreter) throw new UserError('有翻译解读任务正在执行，旧版执行器无法续做；请升级执行器或先在后台取消该任务', 409);
            if (!runnerReady(active)) return null;
            chosen = active;
            isFresh = false;
            chosenConfig = null;
            chosenDigest = null;
            isValidation = isValidationTopic(active.id, active.public_id);
          } else {
            if (!councilReady) return null;
            if (protocolIncompatible) throw protocolError();
            if (needsRevalidation) throw revalidationError();
            chosen = active;
            isFresh = false;
            chosenConfig = discussionModels?.snapshot(active);
            chosenDigest = computeConfigDigest(chosenConfig);
            if (chosenConfig) chosenConfig.configDigest = chosenDigest;
            isValidation = isValidationTopic(active.id, active.public_id);
          }
        } else {
          const queuedList = db.all("SELECT * FROM topics WHERE status = 'queued' ORDER BY queued_at, id");
          for (const next of queuedList) {
            // 与模型快照同口径：已有 started_at/workdir 的是重新排队续做，不是首次开始
            const resumed = Boolean(next.started_at || next.workdir);
            if (next.kind === 'interpretation') {
              // 旧执行器跳过解读任务并保持其 queued，继续领取后续兼容的 Council 任务
              if (!newInterpreter || !runnerReady(next)) continue;
              isResumed = resumed;
              chosenConfig = null;
              chosenDigest = null;
              chosen = transition(next.id, ['queued'], 'discussing', { started_at: now(), finished_at: null }, '开始翻译解读');
              isFresh = true;
              isValidation = isValidationTopic(chosen.id, chosen.public_id);
              break;
            }
            if (!councilReady) continue;
            if (protocolIncompatible || needsRevalidation) continue;
            isResumed = resumed;
            chosenConfig = discussionModels?.snapshot(next, { fresh: !resumed });
            chosenDigest = computeConfigDigest(chosenConfig);
            if (chosenConfig) chosenConfig.configDigest = chosenDigest;
            chosen = transition(next.id, ['queued'], 'discussing', { started_at: now(), finished_at: null }, '开始讨论');
            isFresh = true;
            isValidation = isValidationTopic(chosen.id, chosen.public_id);
            break;
          }
          if (!chosen) {
            const err = blockedCouncilError();
            if (err) throw err;
            return null;
          }
        }
      }

      if (!chosen) return null;

      if (isValidation) {
        recordValidationTopic(chosen.id, chosen.public_id, gate.validationRunId);
      }

      const leaseToken = randomBytes(16).toString('hex');
      db.run(
        `INSERT OR REPLACE INTO topic_execution_leases 
         (topic_id, public_id, generation, lease_token, config_digest, is_validation, created_at, updated_at) 
         VALUES (:topic_id, :public_id, :generation, :lease_token, :config_digest, :is_validation, :created_at, :updated_at)`,
        {
          topic_id: chosen.id,
          public_id: chosen.public_id,
          generation: gate.maintenanceGeneration,
          lease_token: leaseToken,
          config_digest: chosenDigest,
          is_validation: isValidation ? 1 : 0,
          created_at: now(),
          updated_at: now(),
        }
      );

      return {
        topic: chosen,
        fresh: isFresh,
        resumed: isResumed,
        validation: isValidation,
        validationRunId: gate.validationRunId,
        maintenanceGeneration: gate.maintenanceGeneration,
        leaseToken,
        modelConfig: chosenConfig,
      };
    });
  }

  // 执行器上报进度：只接受讨论中的议题，返回是否应继续（管理员取消或维护中返回 false）
  function report(id, { kind = 'stage', stage, message, internal = false, progress, workdir, generation, leaseToken } = {}) {
    const t = get(id);
    if (!t) throw new UserError('议题不存在', 404);
    if (t.status !== 'discussing') return { active: false, status: t.status };
    const gate = getMaintenanceGate();

    // 强制要求并严格验证维护代际、非空租约 token、topic/publicId 和有效租约
    if (generation === undefined || generation === null || !leaseToken || typeof leaseToken !== 'string') {
      throw new UserError('缺少任务维护代际或租约凭证', 409);
    }

    const lease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id = :id AND public_id = :pid', {
      id: t.id,
      pid: t.public_id,
    });
    if (!lease) {
      throw new UserError('未找到有效的任务执行租约', 409);
    }
    if (lease.lease_token !== leaseToken) {
      throw new UserError('任务租约不匹配', 409);
    }

    if (gate.mode === 'maintenance') {
      return { active: false, status: t.status, maintenance: true };
    }
    if (gate.mode === 'validation') {
      const cfg = db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
      const targetDigest = cfg ? computeConfigDigest(JSON.parse(cfg.snapshot)) : lease.config_digest;
      // 翻译解读不写 Council 模型快照，验收模式按议题身份白名单核对
      const isAllowed = t.kind === 'interpretation'
        ? interpretationValidationAllowed(t, gate.allowlist)
        : gate.allowlist?.some((item) => matchValidationItem(item, t, targetDigest));
      if (!isAllowed) {
        return { active: false, status: t.status, validationBlocked: true };
      }
    }

    if (lease.generation !== gate.maintenanceGeneration || Number(generation) !== gate.maintenanceGeneration) {
      throw new UserError('任务所属维护代际已过期', 409);
    }
    if (!['stage', 'wait', 'error', 'info'].includes(kind)) throw new UserError('未知的进度类型');
    if (message) event(t.id, { kind, stage, message, internal });
    const sets = ['updated_at = :t'];
    const params = { t: now(), id: t.id };
    if (progress && typeof progress === 'object') { sets.push('progress = :progress'); params.progress = JSON.stringify(progress).slice(0, 20000); }
    if (workdir) { sets.push('workdir = :workdir'); params.workdir = String(workdir).slice(0, 200); }
    db.run(`UPDATE topics SET ${sets.join(', ')} WHERE id = :id`, params);
    return { active: true, status: t.status };
  }

  function complete(id, { markdown, title, summary, generation, leaseToken, beforeCommit } = {}) {
    const gate = getMaintenanceGate();
    if (gate.mode === 'maintenance') {
      throw new UserError('系统维护中，禁止提交讨论结果', 503);
    }

    const t = get(id);
    if (!t) throw new UserError('议题不存在', 404);

    // 强制要求并严格验证维护代际、非空租约 token、topic/publicId 和有效租约
    if (generation === undefined || generation === null || !leaseToken || typeof leaseToken !== 'string') {
      throw new UserError('缺少任务维护代际或租约凭证', 409);
    }

    const lease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id = :id AND public_id = :pid', {
      id: t.id,
      pid: t.public_id,
    });
    if (!lease) {
      throw new UserError('未找到有效的任务执行租约', 409);
    }
    if (lease.lease_token !== leaseToken) {
      throw new UserError('任务租约不匹配', 409);
    }

    if (gate.mode === 'validation') {
      const cfg = db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
      const targetDigest = cfg ? computeConfigDigest(JSON.parse(cfg.snapshot)) : lease.config_digest;
      // 翻译解读不写 Council 模型快照，验收模式按议题身份白名单核对
      const isAllowed = t.kind === 'interpretation'
        ? interpretationValidationAllowed(t, gate.allowlist)
        : gate.allowlist?.some((item) => matchValidationItem(item, t, targetDigest));
      if (!isAllowed) {
        throw new UserError('系统处于封闭验收状态，非白名单议题禁止提交讨论结果', 503);
      }
    }

    if (lease.generation !== gate.maintenanceGeneration || Number(generation) !== gate.maintenanceGeneration) {
      throw new UserError('任务所属维护代际已过期', 409);
    }
    if (t.status !== 'discussing') {
      throw new UserError(`议题当前状态为“${TOPIC_STATUS[t.status]}”，不能提交讨论结果`, 409);
    }
    const md = String(markdown || '');
    if (!md.trim()) throw new UserError('缺少讨论终稿');
    if (md.length > 2 * 1024 * 1024) throw new UserError('讨论终稿过大');
    // 执行器回传入口一律不接受内联 data 图片（后台人工审核载入亦然）。
    if (inspectMarkdownInlineImages(md, { firstOnly: true }).hasImages) {
      const error = new UserError('讨论终稿包含内联 data 图片，当前入口不支持；请移除图片后重新提交', 400);
      error.code = 'INLINE_IMAGE_NOT_ALLOWED';
      throw error;
    }
    if (t.report_body_max_words !== null) {
      const words = countReportBodyWords(md);
      if (words > t.report_body_max_words) throw new UserError(`报告正文 ${words} 字，超过上限 ${t.report_body_max_words} 字（附录不计），请压缩正文后重新定稿并终审`);
    }
    // 调用方在维护门禁、租约与状态校验之后、写入终稿之前插入站点权威格式校验；
    // 抛出异常时整个事务回滚，任务保持 discussing 与原租约有效。
    if (typeof beforeCommit === 'function') beforeCommit(t);
    const isValidation = isValidationTopic(t.id, t.public_id) || (lease && lease.is_validation === 1) || gate.mode === 'validation';
    const res = transition(id, ['discussing'], 'completed', {
      finished_at: now(), result_md: md, result_title: String(title || '').slice(0, 200) || null, result_summary: String(summary || '').slice(0, 1000) || null,
    }, t.kind === 'report_review' ? '审议通过，等待管理员审核终稿并更新原报告'
      : t.kind === 'interpretation' ? '翻译解读完成，等待管理员审核上架' : '讨论完成，等待管理员上架');
    res.validation = isValidation;
    return res;
  }

  function fail(id, message, { generation, leaseToken, reviewFailure } = {}) {
    const gate = getMaintenanceGate();
    if (gate.mode === 'maintenance') {
      throw new UserError('系统维护中，禁止提交任务失败状态', 503);
    }

    const t = get(id);
    if (!t) throw new UserError('议题不存在', 404);

    // 强制要求并严格验证维护代际、非空租约 token、topic/publicId 和有效租约
    if (generation === undefined || generation === null || !leaseToken || typeof leaseToken !== 'string') {
      throw new UserError('缺少任务维护代际或租约凭证', 409);
    }

    const lease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id = :id AND public_id = :pid', {
      id: t.id,
      pid: t.public_id,
    });
    if (!lease) {
      throw new UserError('未找到有效的任务执行租约', 409);
    }
    if (lease.lease_token !== leaseToken) {
      throw new UserError('任务租约不匹配', 409);
    }

    if (gate.mode === 'validation') {
      const cfg = db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
      const targetDigest = cfg ? computeConfigDigest(JSON.parse(cfg.snapshot)) : lease.config_digest;
      // 翻译解读不写 Council 模型快照，验收模式按议题身份白名单核对
      const isAllowed = t.kind === 'interpretation'
        ? interpretationValidationAllowed(t, gate.allowlist)
        : gate.allowlist?.some((item) => matchValidationItem(item, t, targetDigest));
      if (!isAllowed) {
        throw new UserError('系统处于封闭验收状态，非白名单议题禁止提交任务状态', 503);
      }
    }

    if (lease.generation !== gate.maintenanceGeneration || Number(generation) !== gate.maintenanceGeneration) {
      throw new UserError('任务所属维护代际已过期', 409);
    }
    const isValidation = isValidationTopic(t.id, t.public_id) || (lease && lease.is_validation === 1) || gate.mode === 'validation';
    const res = transition(id, ['discussing'], 'failed', { finished_at: now() }, '讨论中断，等待管理员处理');
    if (message) event(t.id, { kind: 'error', message, internal: true });
    if (reviewFailure?.stage === 'r4' || reviewFailure?.stage === 'r3') {
      const strong = Array.isArray(reviewFailure.strongObjections) ? reviewFailure.strongObjections.filter(
        (o) => ['verifier', 'skeptic'].includes(o?.seat) && ['REVISE', 'REJECT', 'BLOCK'].includes(o?.verdict)
      ).slice(0, 5).map(({ seat, verdict }) => ({ seat, verdict })) : [];
      const issues = Array.isArray(reviewFailure.issues)
        ? reviewFailure.issues.filter((x) => typeof x === 'string').slice(0, 5).map((x) => x.slice(0, 240))
        : [];
      const count = reviewFailure.approvingOrigins;
      event(t.id, { kind: 'review-blocked', stage: reviewFailure.stage, internal: true, message: JSON.stringify({
        stage: reviewFailure.stage,
        ...(reviewFailure.stage === 'r4' && reviewFailure.source === 'final-review' ? { source: 'final-review' } : {}),
        approvingOrigins: Number.isInteger(count) && count >= 0 && count <= 5 ? count : null,
        strongObjections: strong, issues, substantive: reviewFailure.substantive === true,
      }) });
    }
    res.validation = isValidation;
    return res;
  }

  function linkReport(id, reportId) {
    db.run('UPDATE topics SET report_id = :rid, updated_at = :t WHERE id = :id', { rid: reportId, t: now(), id: Number(id) });
  }

  const byReport = (reportId) => db.get("SELECT * FROM topics WHERE report_id = :rid AND kind IN ('discussion', 'interpretation') ORDER BY id DESC LIMIT 1", { rid: Number(reportId) || 0 }) || null;

  /** 再审议的报告类型预选：按已应用记录回溯——产出该报告的读者议题，或终稿已写回报告且写回版本仍存在的
   * 再审议任务（report_id/report_version_id 在版本写回时设置；丢弃写回版本会把 report_version_id 置空，
   * 因此中断、已取消、未写回与写回被丢弃的审议都不参与，未生效或被撤销的修正不改变下次预选）。
   * 无则返回 null（调用方默认 research）。中断的原任务重新排队继续使用自身冻结值，不走本回溯。 */
  function inheritedReportType(reportId) {
    const row = db.get(`SELECT report_type FROM topics
      WHERE report_id = :rid AND report_type IS NOT NULL
        AND (kind = 'discussion' OR report_version_id IS NOT NULL)
      ORDER BY id DESC LIMIT 1`, { rid: Number(reportId) || 0 });
    return row?.report_type || null;
  }

  function purgeUnverified() {
    const cutoff = new Date(Date.now() - UNVERIFIED_TTL_HOURS * 3600000).toISOString();
    return db.tx(() => {
      const items = db.all("SELECT id FROM topics WHERE status = 'unverified' AND created_at < :cutoff", { cutoff });
      for (const item of items) {
        db.run('DELETE FROM topic_execution_leases WHERE topic_id = :id', { id: item.id });
        db.run('DELETE FROM topic_validation_records WHERE topic_id = :id', { id: item.id });
        db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: item.id });
      }
      return Number(db.run("DELETE FROM topics WHERE status = 'unverified' AND created_at < :cutoff", { cutoff }).changes);
    });
  }

  /** 未通过且超过保留期限的议题物理删除；每条记一条操作记录 */
  function purgeRejected() {
    const cutoff = new Date(Date.now() - REJECTED_TTL_DAYS * 86400000).toISOString();
    return db.tx(() => {
      let n = 0;
      for (const t of db.all("SELECT id, public_id, title FROM topics WHERE status = 'rejected' AND kind IN ('discussion', 'interpretation') AND reviewed_at < :cutoff", { cutoff })) {
        db.run('DELETE FROM topic_execution_leases WHERE topic_id = :id', { id: t.id });
        db.run('DELETE FROM topic_validation_records WHERE topic_id = :id', { id: t.id });
        db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
        if (!Number(db.run("DELETE FROM topics WHERE id = :id AND status = 'rejected' AND reviewed_at < :cutoff", { id: t.id, cutoff }).changes)) continue;
        audit('system', 'topic.expire', t.public_id, { title: t.title });
        n++;
      }
      return n;
    });
  }

  const isOpen = () => db.getMeta(TOPICS_OPEN_META) !== '0';
  function setOpen(open, actor) {
    db.setMeta(TOPICS_OPEN_META, open ? '1' : '0');
    audit(actor, 'settings.topics', '', { open: !!open });
  }

  /** 读者议题是否在前台列表与详情中公开展示；报告再审议只在后台，不能设置。 */
  function setPublicVisible(id, visible, actor) {
    return db.tx(() => {
      const t = get(id);
      if (!t) throw new UserError('议题不存在', 404);
      if (!['discussion', 'interpretation'].includes(t.kind)) throw new UserError('只能设置前台议题的显示状态', 400);
      const next = visible ? 1 : 0;
      if (t.public_visible === next) return t;
      db.run('UPDATE topics SET public_visible=:visible, updated_at=:time WHERE id=:id', { visible: next, time: now(), id: t.id });
      audit(actor, 'topic.visibility', t.public_id, { visible: !!visible });
      return get(id);
    });
  }

  return {
    get, getByPublicId, events, event, create, createInterpretation, findInterpretationDuplicate, verifyByCode, verifyByToken, prepareVerifyResend, commitVerifyResend, prepareAccess, commitAccess, checkAccess,
    listPublic, pendingCount, queuePosition, queueBusy, listAdmin, counts, approve, reject, resubmit, withdraw, revisions, cancel, requeue, resumeGuidance, remove,
    claim, report, complete, fail, linkReport, byReport, purgeUnverified, purgeRejected, createReportReview, latestReviews,
    inheritedReportType,
    isOpen, setOpen,
    setPublicVisible,
    getMaintenanceGate, setMaintenanceGate, isMaintenanceBlocked,
    isValidationTopic, recordValidationTopic,
  };
}
