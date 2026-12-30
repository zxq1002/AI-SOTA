import { randomUUID } from 'node:crypto';
import { UserError } from './store.js';
import { deepReviewClient, topologies } from './deep-review-client.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ACTIONS = ['quota', 'estimate', 'submit', 'refresh', 'clean', 'discard', 'recover'];
function requireId(id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0 || Array.isArray(id)) throw new UserError('记录编号无效');
  return Number(id);
}
function canDiscard(row) {
  return row.status === 'estimated' || (row.status === 'failed' && !row.operation_name);
}

export function createDeepReviews(db, config, fetcher, audit) {
  const client = config && deepReviewClient(config, fetcher);
  const busy = new Set();
  function writeAudit(actor, action, report, versionId, detail) {
    if (typeof audit !== 'function') return;
    let reportVersion = null;
    const vid = Number(versionId);
    if (Number.isSafeInteger(vid) && vid > 0) {
      reportVersion = db.get('SELECT seq FROM versions WHERE id=:id AND report_id=:report',
        { id: vid, report: report.id })?.seq ?? null;
    }
    try {
      // 仅记录稳定标识与结果，不记录凭据、访问令牌、外审原文或报告正文。
      audit(actor || 'system', `deepReview.${action}`, report.slug, {
        reportId: report.id, reportVersion, action, ...detail,
      });
    } catch { /* 审计写入失败不改变已发生的远端操作结果 */ }
  }
  function list(report) {
    if (!client) return null;
    return db.all(`SELECT d.*, v.seq FROM deep_reviews d JOIN versions v ON v.id=d.version_id
      WHERE d.report_id=:report ORDER BY d.id DESC`, { report });
  }
  function choices(report, version) {
    return client ? db.all(`SELECT id, created_at, run_config FROM deep_reviews
      WHERE report_id=:report AND version_id=:version AND status='succeeded' ORDER BY id DESC`, { report, version }) : [];
  }
  function deleted(doc) {
    db.run(`UPDATE deep_reviews SET document_deleted_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
      WHERE document_name=:doc AND document_deleted_at IS NULL`, { doc });
  }
  async function clean(row, discard) {
    if (discard && !canDiscard(row)) throw new UserError('只能删除未提交外审的预估或失败记录');
    if (!row.document_deleted_at) {
      if (db.get(`SELECT id FROM deep_reviews WHERE document_name=:doc AND status IN ('pending','running','submitting')`,
        { doc: row.document_name })) throw new UserError('该文档仍有外审进行中，请先刷新任务', 409);
      await client.remove(row.document_name);
      deleted(row.document_name);
    }
    if (discard) db.run('DELETE FROM deep_reviews WHERE id=:id', { id: row.id });
    if (!discard) return '已清理远端文档，本地结果保留';
    return row.status === 'estimated' ? '已删除预估记录并清理远端文档' : '已删除失败记录并清理远端文档';
  }
  async function refresh(row) {
    if (!['pending', 'running'].includes(row.status)) throw new UserError('当前状态不可刷新', 409);
    let result;
    try {
      result = await client.refresh(row.operation_name, row.review_name);
    } catch (e) {
      if (e.upstream !== 404) throw e;
      result = { status: 'failed', error: '远端评审已不存在' };
    }
    db.run(`UPDATE deep_reviews SET status=:status, raw_text=:raw, error=:error,
      review_name=COALESCE(:name,review_name), updated_at=CURRENT_TIMESTAMP
      WHERE id=:id`, { id: row.id, name: result.name ?? null, status: result.status, raw: result.raw ?? null, error: result.error ?? null });
    return result.error || (result.status === 'succeeded' ? '外审已完成' : '外审进行中');
  }
  async function start(report, version, action, body, retry, onCreated) {
    const submitting = action !== 'estimate';
    let sent = false;
    const topology = retry ? JSON.parse(retry.run_config).topology : body.topology;
    const request = retry ? retry.request_id : body.requestId;
    if (!topologies.includes(topology) || typeof request !== 'string' || !uuid.test(request)) throw new UserError('档位或请求标识无效');
    if (!retry && db.get('SELECT id FROM deep_reviews WHERE request_id=:request', { request })) {
      throw new UserError('该请求已处理，请刷新查看', 409);
    }
    const v = db.get('SELECT content FROM versions WHERE id=:version AND report_id=:report', { version, report });
    if (!v) throw new UserError('报告版本不存在', 404);
    if (Buffer.byteLength(v.content) > 20 * 1024 * 1024) throw new UserError('报告超过 20 MiB', 413);
    const existing = db.get(`SELECT document_name FROM deep_reviews WHERE report_id=:report
      AND version_id=:version AND document_deleted_at IS NULL ORDER BY id DESC LIMIT 1`, { version, report });
    if (!retry && db.get(`SELECT id FROM deep_reviews WHERE report_id=:report AND version_id=:version
      AND status IN ('submitting','pending','running')`, { version, report })) {
      throw new UserError('该版本已有外审进行中，请先刷新或恢复原任务', 409);
    }
    let doc = retry?.document_name || existing?.document_name || await client.upload(v.content, randomUUID());
    // 上传期间版本可能被删除并复用编号，不能把远端文档关联到另一份正文。
    if (!retry && !existing && db.get('SELECT content FROM versions WHERE id=:version AND report_id=:report',
      { version, report })?.content !== v.content) {
      await client.remove(doc);
      throw new UserError('上传期间报告版本发生变化，请刷新后重试', 409);
    }
    let id = retry?.id;
    if (!id) {
      id = Number(db.run(`INSERT INTO deep_reviews(report_id,version_id,request_id,document_name,run_config,status)
        VALUES(:report,:version,:request,:doc,:config,:status)`, {
        report, version, request, doc, config: JSON.stringify({ topology }), status: submitting ? 'submitting' : 'estimated',
      }).lastInsertRowid);
    }
    if (typeof onCreated === 'function') onCreated(id);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if (!submitting) {
            const estimate = await client.estimate(doc, topology);
            db.run('UPDATE deep_reviews SET estimate=:estimate WHERE id=:id', { id, estimate });
            return { message: estimate, id, status: 'estimated' };
          }
          sent = true;
          const operation = await client.submit(doc, topology, request);
          db.run(`UPDATE deep_reviews SET operation_name=:operation,review_name=:review,status='pending',
            error=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=:id`, { id, operation, review: operation.slice('operations/'.length) });
          return { message: '已提交外审，请按需刷新进度', id, status: 'pending' };
        } catch (e) {
          if (e.upstream !== 404) throw e;
          sent = false;
          deleted(doc);
          if (attempt) throw e;
          doc = await client.upload(v.content, randomUUID());
          db.run('UPDATE deep_reviews SET document_name=:doc,document_deleted_at=NULL WHERE id=:id', { doc, id });
        }
      }
    } catch (e) {
      // 请求可能已经被受理。保留原 UUID，管理员可显式恢复，禁止后台自动重提。
      const unknown = sent && (!e.upstream || e.upstream >= 500 || e.upstream === 408);
      db.run('UPDATE deep_reviews SET status=:status,error=:error,updated_at=CURRENT_TIMESTAMP WHERE id=:id',
        { id, status: unknown ? 'submitting' : 'failed', error: unknown ? '提交结果未知，请用原请求恢复' : '上游请求失败' });
      throw e;
    }
  }
  async function run(reportId, action, body, actor) {
    if (!client) throw new UserError('Deep Review 未启用或凭据不完整', 503);
    const report = requireId(reportId);
    const reportRow = db.get('SELECT id, slug FROM reports WHERE id=:report', { report });
    if (!reportRow) throw new UserError('报告不存在', 404);
    if (!ACTIONS.includes(action)) throw new UserError('未知外审操作');
    if (action === 'quota') {
      try {
        const message = await client.quota();
        writeAudit(actor, 'quota', reportRow, null, { deepReviewId: null, outcome: 'ok' });
        return message;
      } catch (error) {
        writeAudit(actor, 'quota', reportRow, null, {
          deepReviewId: null, outcome: 'error', httpStatus: error instanceof UserError ? error.status : null,
        });
        throw error;
      }
    }
    let row;
    if (!['estimate', 'submit'].includes(action)) {
      try {
        row = db.get('SELECT * FROM deep_reviews WHERE report_id=:report AND id=:id', { report, id: requireId(body.id) });
        if (!row) throw new UserError('未找到外审记录', 404);
      } catch (error) {
        if (error instanceof UserError) {
          writeAudit(actor, action, reportRow, null, { deepReviewId: null, outcome: 'error', httpStatus: error.status });
        }
        throw error;
      }
    }
    let version;
    try {
      version = row ? row.version_id : requireId(body.version);
    } catch (error) {
      if (error instanceof UserError) {
        writeAudit(actor, action, reportRow, null, { deepReviewId: row?.id ?? null, outcome: 'error', httpStatus: error.status });
      }
      throw error;
    }
    if (busy.has(version)) {
      writeAudit(actor, action, reportRow, version, { deepReviewId: row?.id ?? null, outcome: 'error', httpStatus: 409 });
      throw new UserError('正在操作该版本，请稍后刷新', 409);
    }
    busy.add(version);
    let deepReviewId = row?.id ?? null;
    const writeActionAudit = (outcome, detail = {}) => writeAudit(actor, action, reportRow, version, {
      deepReviewId, outcome, ...detail,
    });
    try {
      if (action === 'clean' || action === 'discard') {
        const message = await clean(row, action === 'discard');
        writeActionAudit('ok', { status: row.status });
        return message;
      }
      if (action === 'refresh') {
        const message = await refresh(row);
        const latest = db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: row.id });
        writeActionAudit('ok', { status: latest?.status ?? null });
        return message;
      }
      if (action === 'recover' && row.status !== 'submitting') throw new UserError('无需恢复', 409);
      const started = await start(report, version, action, body, row, (id) => { deepReviewId = id; });
      writeActionAudit('ok', { status: started.status });
      return started.message;
    } catch (error) {
      const latest = deepReviewId
        ? db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: deepReviewId })
        : null;
      writeActionAudit('error', {
        status: latest?.status ?? null,
        httpStatus: error instanceof UserError ? error.status : null,
      });
      throw error;
    } finally { busy.delete(version); }
  }
  return { list, choices, run, enabled: !!client, paidKey: !!config?.geminiApiKey };
}
