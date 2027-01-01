// 讨论议题：申请 → 邮箱校验 → 管理员审批 → 排队 → 讨论（宿主机执行器）→ 完成 → 上架
// 同一时间只允许一个议题处于讨论中：执行器领取任务时在事务内判断
import { randomBytes, randomInt } from 'node:crypto';
import { now } from '../db.js';
import { UserError } from './store.js';
import { sha256, hashPassword, verifyPassword } from '../lib/auth.js';
import { normEmail } from '../lib/mailer.js';
import { readVersionState, headOf, parseVersionState, sameVersionState, reviewInputValid } from '../lib/version-state.js';
import { computeConfigDigest, RUNNER_TYPES, inferOrigin } from './discussion-models.js';
import { readDiscussionMaintenanceGate } from '../lib/discussion-maintenance.js';
import { countReportBodyWords, validReportBodyMaxWords, REPORT_BODY_DEFAULT, REPORT_BODY_USER_MAX, REPORT_BODY_ADMIN_MAX } from '../lib/report-length.js';
import { inspectMarkdownInlineImages } from '../lib/inline-images.js';
import { validatePreResearchInput, isValidStoredPreResearch } from '../lib/pre-research.js';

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

function reviewFailureFinalReview(value) {
  return isPlainObject(value) && (
    value.source === 'final-review'
    || value.finalReview === true
    || (isPlainObject(value.review) && (value.review.source === 'final-review' || value.review.finalReview === true))
  );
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
  const fromFinal = reviewFailureFinalReview(review)
    || (!review && recent.some((e) => e.kind === 'error' && e.stage === 'final'));
  const previousFinalQueuedAt = fromFinal ? topic.queued_at : null;
  return { reason, review, legacyR4, previousFinalQueuedAt };
}
// ---------- 第四轮有限自动续修（二期，站点事务与协议） ----------
export const R4_AUTO_PROTOCOL = 1;
export const R4_AUTO_SUCCESS_REASON = 'strong-revise';
export const R4_ATTEMPT_REASONS = Object.freeze({
  IDENTITY: 'identity', SOURCE: 'source', EVIDENCE: 'evidence', BUDGET: 'budget', SUCCESS: R4_AUTO_SUCCESS_REASON,
});
const R4_SUPPORTED_SOURCES = new Set(['first', 'manual-r4', 'auto']);
const R4_STRONG_REASON_TEXT = '强席位最终表决为异议';
const R4_HEX64 = /^[0-9a-f]{64}$/;
const R4_MAX_ATTEMPT_BYTES = 64 * 1024;
const R4_MAX_BLOCKING = 32;
const R4_VOTE_VALUES = new Set(['APPROVE', 'REVISE', 'REJECT', 'BLOCK']);
const R4_MATERIAL_ROLES = new Set(['report', 'r4-brief', 'r4-body', 'r4-evidence', 'sources']);
const R4_TOPIC_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const R4_FIVE_SEAT_IDS = ['primary-chair', 'skeptic', 'advisor', 'verifier', 'secondary-chair'];
const R4_SEAT_ROLES = {
  'primary-chair': 'chair', skeptic: 'skeptic', advisor: 'advisor', verifier: 'verifier', 'secondary-chair': 'chair',
};
const R4_V1_POLICIES = {
  'primary-chair': 'non_voting', skeptic: 'strong', advisor: 'ordinary_optional', verifier: 'strong', 'secondary-chair': 'non_voting',
};
const R4_DEFAULT_PERSONAS = {
  'primary-chair': 'strategy-analyst', skeptic: 'security-auditor', advisor: 'context-manager',
  verifier: 'code-reviewer', 'secondary-chair': 'research-synthesizer',
};

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function canonicalValue(value) {
  if (value === undefined) return '{"$undefined":true}';
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return JSON.stringify(String(value));
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalValue(item === undefined ? null : item)).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(',')}}`;
}

function fieldAlias(obj, names) {
  if (!isPlainObject(obj)) return { present: false, conflict: false, value: undefined };
  const present = names.filter((name) => hasOwn(obj, name));
  if (!present.length) return { present: false, conflict: false, value: undefined };
  const value = obj[present[0]];
  for (const name of present.slice(1)) {
    if (canonicalValue(value) !== canonicalValue(obj[name])) return { present: true, conflict: true, value };
  }
  return { present: true, conflict: false, value };
}

function parseAutoR4TopicSet(value) {
  if (value === undefined || value === null) return new Set();
  let items;
  if (value instanceof Set || Array.isArray(value)) items = [...value];
  else if (typeof value === 'string') {
    if (!value.trim()) return new Set();
    items = value.split(',').map((s) => s.trim());
  } else return new Set();
  const out = new Set();
  for (const item of items) {
    if (typeof item !== 'string') return new Set();
    const v = item.trim();
    if (!R4_TOPIC_ID_RE.test(v)) return new Set();
    out.add(v);
  }
  return out;
}

function councilTrustedDispatch(config) {
  if (!isPlainObject(config) || config.protocol !== 2) return false;
  const councilSeats = config.council?.seats;
  if (!Array.isArray(councilSeats) || councilSeats.length !== 5) return false;
  for (const seat of councilSeats) {
    if (!isPlainObject(seat) || !R4_FIVE_SEAT_IDS.includes(seat.id)) return false;
    const binding = config.bindings?.[seat.bindingRef];
    if (!isPlainObject(binding)) return false;
    if (binding.runnerType !== 'claude') continue;
    const routeId = binding.routeId || seat.routeId || 'native';
    if (routeId !== 'native' && routeId !== 'route-anthropic-native') return true;
  }
  return false;
}

function frozenSeatPlan(config) {
  if (!isPlainObject(config)) return null;
  if (config.protocol === 2) {
    const councilSeats = config.council?.seats;
    if (!Array.isArray(councilSeats) || councilSeats.length !== 5 || !isPlainObject(config.bindings)) return null;
    const seatById = new Map();
    for (const s of councilSeats) {
      if (!isPlainObject(s) || !R4_FIVE_SEAT_IDS.includes(s.id) || seatById.has(s.id)) return null;
      seatById.set(s.id, s);
    }
    if (seatById.size !== 5) return null;
    const out = [];
    for (let index = 0; index < 5; index += 1) {
      const id = R4_FIVE_SEAT_IDS[index];
      const seat = seatById.get(id);
      const binding = config.bindings?.[seat?.bindingRef];
      if (!isPlainObject(seat) || !isPlainObject(binding)) return null;
      const role = R4_SEAT_ROLES[id];
      const persona = R4_DEFAULT_PERSONAS[id];
      if (seat.role !== undefined && seat.role !== role) return null;
      if (seat.persona !== undefined && seat.persona !== persona) return null;
      const runnerType = binding.runnerType;
      const modelId = binding.modelId;
      if (typeof runnerType !== 'string' || !modelId || typeof modelId !== 'string') return null;
      const routeId = binding.routeId || seat.routeId || 'native';
      const routeRevision = String(binding.routeRevision ?? seat.routeRevision ?? '1');
      const compat = runnerType === 'claude' && routeId !== 'native' && routeId !== 'route-anthropic-native';
      let route = null;
      let mapped = null;
      let expectedModels;
      if (compat) {
        route = Array.isArray(config.routes) ? config.routes.find((r) => r?.id === routeId) : null;
        if (!isPlainObject(route) || route.originAssurance !== 'approved-route') return null;
        mapped = route.models?.[modelId] || route.models?.['*'];
        if (!isPlainObject(mapped)) return null;
        let upstream = mapped.upstreamModel;
        if (typeof upstream !== 'string' || !upstream.trim()) return null;
        if (upstream === '*') upstream = modelId;
        expectedModels = [upstream];
      } else if (runnerType === 'opencode') {
        const upstream = binding.upstreamProviderId;
        const effective = typeof upstream === 'string' && upstream && !modelId.startsWith(`${upstream}/`)
          ? `${upstream}/${modelId}` : modelId;
        expectedModels = [effective];
      } else {
        expectedModels = [modelId];
      }
      let originVendor;
      let modelFamily;
      let inferredAssurance;
      if (compat) {
        const expectedVendor = mapped.originVendor || route.originVendor || 'unknown';
        const expectedFamily = mapped.modelFamily || route.modelFamily || 'unknown';
        if (binding.originVendor && binding.originVendor !== expectedVendor) return null;
        if (binding.modelFamily && binding.modelFamily !== expectedFamily) return null;
        originVendor = binding.originVendor || expectedVendor;
        modelFamily = binding.modelFamily || expectedFamily;
        inferredAssurance = binding.originAssurance === 'approved-route' && route.originAssurance === 'approved-route'
          ? 'approved-route' : 'unknown';
      } else {
        const inferred = inferOrigin(runnerType, modelId, binding.upstreamProviderId || null, routeId === 'native' ? null : routeId);
        originVendor = inferred.vendor;
        modelFamily = inferred.family;
        if (binding.originVendor && binding.originVendor !== originVendor) return null;
        if (binding.modelFamily && binding.modelFamily !== modelFamily) return null;
        inferredAssurance = binding.originAssurance === 'approved-route' && inferred.assurance === 'approved-route'
          ? 'approved-route' : 'unknown';
      }
      if (inferredAssurance !== 'approved-route' || originVendor === 'unknown' || modelFamily === 'unknown') return null;
      const originFamily = `${originVendor}:${modelFamily}`;
      if (originFamily === 'unknown:unknown') return null;
      const declaredCanonical = binding.canonicalOriginKey || seat.canonicalOriginKey;
      if (declaredCanonical && declaredCanonical !== originFamily) return null;
      const canonicalOriginKey = declaredCanonical || originFamily;
      const canonicalAllowed = new Set([canonicalOriginKey, originFamily, `${runnerType}:${modelId}`].filter((x) => typeof x === 'string' && x));
      const expectedPolicy = id === 'skeptic' ? 'strong'
        : id === 'advisor' ? 'ordinary_optional'
          : id === 'verifier' ? (originVendor === 'anthropic' && modelFamily === 'claude' ? 'strong' : 'ordinary_required')
            : 'non_voting';
      if (seat.votingPolicy !== undefined && seat.votingPolicy !== expectedPolicy) return null;
      if (binding.votingPolicy !== undefined && binding.votingPolicy !== expectedPolicy) return null;
      out.push({
        index, id, role, persona, policy: expectedPolicy, canonicalOriginKey, canonicalAllowed, originFamily,
        runnerType, modelId, expectedModels, routeId, routeRevision, compat, route,
      });
    }
    return out;
  }
  if (config.protocol === 1 && Array.isArray(config.rows) && config.rows.length >= 5) {
    const out = [];
    for (let index = 0; index < 5; index += 1) {
      const row = config.rows[index];
      const id = R4_FIVE_SEAT_IDS[index];
      if (!isPlainObject(row) || row.id !== id) return null;
      const role = R4_SEAT_ROLES[id];
      const policy = R4_V1_POLICIES[id];
      const persona = R4_DEFAULT_PERSONAS[id];
      const origin = inferOrigin(row.provider, row.model, null, 'native');
      if (origin.assurance !== 'approved-route' || origin.vendor === 'unknown' || origin.family === 'unknown') return null;
      const originFamily = `${origin.vendor}:${origin.family}`;
      const legacyKey = `${row.provider}:${row.model}`;
      const canonicalAllowed = new Set([legacyKey, originFamily]);
      out.push({
        index, id, role, persona, policy, canonicalOriginKey: originFamily, canonicalAllowed, originFamily,
        runnerType: row.provider, modelId: row.model, expectedModels: [row.model], routeId: 'native', routeRevision: '1',
        compat: false, route: null,
      });
    }
    return out;
  }
  return null;
}

function validateR4Evidence({ attempt, topic, snapshot, configDigest, gateMode, validation, expectedSource, requestFinalReview = false }) {
  const fail = (reason) => ({ ok: false, reason });
  if (!isPlainObject(attempt) || !isPlainObject(snapshot) || !configDigest || attempt.configDigest !== configDigest) {
    return fail(R4_ATTEMPT_REASONS.IDENTITY);
  }
  if (!councilTrustedDispatch(snapshot)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  const seats = frozenSeatPlan(snapshot);
  if (!seats) return fail(R4_ATTEMPT_REASONS.IDENTITY);
  if (topic.kind !== 'discussion' || topic.report_type !== 'research') return fail(R4_ATTEMPT_REASONS.IDENTITY);
  if (gateMode !== 'normal' || validation) return fail(R4_ATTEMPT_REASONS.IDENTITY);

  const rawEvidenceField = fieldAlias(attempt, ['evidence', 'facts']);

  // 来源：所有支持的表示必须同时存在且一致；服务端事件推导与 Worker 观测逐字段一致，并明确没有终审退回等标记。
  const parseSource = (raw) => {
    if (!isPlainObject(raw)) return null;
    const readField = (names, type) => {
      const f = fieldAlias(raw, names);
      if (!f.present || f.conflict) return { ok: false };
      if (type === 'boolean' && typeof f.value !== 'boolean') return { ok: false };
      if (type === 'integerOrNull' && !(f.value === null || Number.isInteger(f.value))) return { ok: false };
      if (type === 'stringOrNull' && !(f.value === null || typeof f.value === 'string')) return { ok: false };
      if (type === 'string' && typeof f.value !== 'string') return { ok: false };
      return { ok: true, value: f.value };
    };
    const sKind = readField(['kind', 'sourceKind'], 'string');
    const sEvent = readField(['eventId', 'sourceEventId'], 'integerOrNull');
    const sPrevFinal = readField(['previousFinalQueuedAt', 'hasPreviousFinalQueuedAt'], 'boolean');
    const topReview = fieldAlias(raw, ['reviewSource']);
    if (topReview.conflict) return null;
    if (topReview.present && !(topReview.value === null || typeof topReview.value === 'string')) return null;
    let nestedReviewPresent = false;
    let nestedReviewSource = null;
    if (hasOwn(raw, 'review')) {
      if (!isPlainObject(raw.review)) return null;
      if (hasOwn(raw.review, 'source')) {
        if (!(raw.review.source === null || typeof raw.review.source === 'string')) return null;
        nestedReviewPresent = true;
        nestedReviewSource = raw.review.source;
      }
    }
    if (!topReview.present && !nestedReviewPresent) return null;
    if (topReview.present && nestedReviewPresent && topReview.value !== nestedReviewSource) return null;
    const reviewSource = topReview.present ? topReview.value : nestedReviewSource;
    const sFinalReview = readField(['finalReview'], 'boolean');
    const sFinalCouncil = readField(['finalCouncilHit', 'final_council_hit'], 'boolean');
    const sStrategy = readField(['strategySwitch'], 'boolean');
    const sLegacy = readField(['legacy'], 'boolean');
    if (![sKind, sEvent, sPrevFinal, sFinalReview, sFinalCouncil, sStrategy, sLegacy].every((x) => x.ok)) return null;
    return {
      kind: sKind.value, eventId: sEvent.value, previousFinalQueuedAt: sPrevFinal.value,
      reviewSource, finalReview: sFinalReview.value, finalCouncilHit: sFinalCouncil.value,
      strategySwitch: sStrategy.value, legacy: sLegacy.value,
    };
  };
  const sourceCandidates = [];
  if (hasOwn(attempt, 'source')) {
    const parsed = parseSource(attempt.source);
    if (!parsed) return fail(R4_ATTEMPT_REASONS.SOURCE);
    sourceCandidates.push(parsed);
  }
  for (const key of ['evidence', 'facts']) {
    if (!hasOwn(attempt, key)) continue;
    const container = attempt[key];
    if (isPlainObject(container) && hasOwn(container, 'source')) {
      const parsed = parseSource(container.source);
      if (!parsed) return fail(R4_ATTEMPT_REASONS.SOURCE);
      sourceCandidates.push(parsed);
    }
  }
  if (!sourceCandidates.length) return fail(R4_ATTEMPT_REASONS.SOURCE);
  const source = sourceCandidates[0];
  for (const candidate of sourceCandidates.slice(1)) {
    if (canonicalValue(candidate) !== canonicalValue(source)) return fail(R4_ATTEMPT_REASONS.SOURCE);
  }
  const src = source;
  if (requestFinalReview) return fail(R4_ATTEMPT_REASONS.SOURCE);
  if (!R4_SUPPORTED_SOURCES.has(expectedSource.kind) || !R4_SUPPORTED_SOURCES.has(src.kind)) return fail(R4_ATTEMPT_REASONS.SOURCE);
  if (expectedSource.previousFinalQueuedAt || expectedSource.finalReview || expectedSource.strategySwitch || expectedSource.legacy) {
    return fail(R4_ATTEMPT_REASONS.SOURCE);
  }
  if (expectedSource.reviewSource === 'final-review') return fail(R4_ATTEMPT_REASONS.SOURCE);
  if (src.kind !== expectedSource.kind || src.eventId !== expectedSource.eventId
      || src.previousFinalQueuedAt !== Boolean(expectedSource.previousFinalQueuedAt)
      || src.reviewSource !== (expectedSource.reviewSource ?? null)
      || src.finalReview !== false || src.finalReview !== Boolean(expectedSource.finalReview)
      || src.finalCouncilHit !== false
      || src.strategySwitch !== Boolean(expectedSource.strategySwitch)
      || src.legacy !== Boolean(expectedSource.legacy)) {
    return fail(R4_ATTEMPT_REASONS.SOURCE);
  }

  if (Buffer.byteLength(JSON.stringify(attempt), 'utf8') > R4_MAX_ATTEMPT_BYTES) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  const evidenceField = rawEvidenceField;
  if (!evidenceField.present || evidenceField.conflict || !isPlainObject(evidenceField.value)) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }
  const ev = evidenceField.value;
  const read = (obj, names, { required = true } = {}) => {
    const f = fieldAlias(obj, names);
    if (f.conflict) return { ok: false, present: true };
    if (!f.present) return required ? { ok: false, present: false } : { ok: true, value: undefined, present: false };
    return { ok: true, value: f.value, present: true };
  };
  const exactBool = (v) => typeof v === 'boolean';
  const exactInt = (v) => typeof v === 'number' && Number.isInteger(v);
  const nonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
  const stringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim().length > 0);
  const hexArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && R4_HEX64.test(x));

  // 任务与轮次：正常第四轮已完成，并在 rev4 前由门禁阻断（嵌套与扁平表示若同时存在必须一致）。
  const evStageRaw = read(ev, ['stage']);
  if (!evStageRaw.ok) return fail(R4_ATTEMPT_REASONS.IDENTITY);
  const nestedStage = isPlainObject(evStageRaw.value) ? evStageRaw.value : null;
  const evStage = nestedStage ? read(nestedStage, ['name', 'stage', 'key']) : evStageRaw;
  const readDual = (flatNames, nestedNames) => {
    const flat = fieldAlias(ev, flatNames);
    const nested = nestedStage ? fieldAlias(nestedStage, nestedNames) : { present: false, conflict: false, value: undefined };
    if (flat.conflict || nested.conflict) return { ok: false };
    if (flat.present && nested.present && canonicalValue(flat.value) !== canonicalValue(nested.value)) return { ok: false };
    if (flat.present) return { ok: true, value: flat.value };
    if (nested.present) return { ok: true, value: nested.value };
    return { ok: false };
  };
  const evStageStatus = readDual(['stage_status', 'stageStatus'], ['status', 'stage_status', 'stageStatus']);
  const evEntered = readDual(['entered_r4', 'enteredR4'], ['entered', 'entered_r4', 'enteredR4']);
  const evBlockedBefore = readDual(['blocked_before', 'blockedBefore'], ['blocked_before', 'blockedBefore', 'blockedBeforeStage']);
  const evPrepFailed = readDual(['preparation_failed', 'preparationFailed'], ['preparation_failed', 'preparationFailed']);
  if (!evStage.ok || evStage.value !== 'r4'
      || !evStageStatus.ok || evStageStatus.value !== 'done'
      || !evEntered.ok || evEntered.value !== true
      || !evBlockedBefore.ok || evBlockedBefore.value !== 'rev4'
      || !evPrepFailed.ok || evPrepFailed.value !== false) {
    return fail(R4_ATTEMPT_REASONS.IDENTITY);
  }

  const v = read(ev, ['verdict']);
  const verdict = v.ok && isPlainObject(v.value)
    ? v.value
    : (hasOwn(ev, 'seat_verdicts') || hasOwn(ev, 'seatVerdicts') || hasOwn(ev, 'strong_objections') ? ev : null);
  if (!isPlainObject(verdict)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);

  // 顶层 evidence 与嵌套 verdict 同时存在时，所有受支持的判定字段不得给出冲突值。
  if (verdict !== ev) {
    const duplicateVerdictFields = [
      ['status'], ['plugin_exit', 'pluginExit'], ['depth'], ['complete'],
      ['quorum_met', 'quorumMet'], ['collected_only', 'collectedOnly'],
      ['local_quorum_met', 'localQuorumMet'], ['voting_mode', 'votingMode'],
      ['required_delivery_met', 'requiredDeliveryMet'], ['passable'],
      ['not_passable_reasons', 'notPassableReasons'], ['problems'],
      ['degraded_seats', 'degradedSeats'], ['strong_unparsed', 'strongUnparsed'],
      ['voting_contract_problems', 'votingContractProblems'],
      ['ordinary_objections', 'ordinaryObjections'],
      ['seat_verdicts', 'seatVerdicts'], ['seat_origin_proofs', 'seatOriginProofs'],
      ['approving_origins', 'approvingOrigins'], ['strong_objections', 'strongObjections'],
      ['delivery', 'deliveries'], ['counts'], ['blocking'], ['blocking_items', 'blockingItems'],
    ];
    for (const names of duplicateVerdictFields) {
      const top = fieldAlias(ev, names);
      const inner = fieldAlias(verdict, names);
      if (top.conflict || inner.conflict) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      if (top.present && inner.present && canonicalValue(top.value) !== canonicalValue(inner.value)) {
        return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      }
    }
  }

  // 完整性
  const status = read(verdict, ['status']);
  const pluginExit = read(verdict, ['plugin_exit', 'pluginExit']);
  const depth = read(verdict, ['depth']);
  const complete = read(verdict, ['complete']);
  const quorumMet = read(verdict, ['quorum_met', 'quorumMet']);
  const collectedOnly = read(verdict, ['collected_only', 'collectedOnly']);
  const localQuorumMet = read(verdict, ['local_quorum_met', 'localQuorumMet']);
  const votingMode = read(verdict, ['voting_mode', 'votingMode']);
  if (!status.ok || status.value !== 'completed'
      || !pluginExit.ok || !exactInt(pluginExit.value) || pluginExit.value !== 0
      || !depth.ok || !['standard', 'deep'].includes(depth.value)
      || !complete.ok || complete.value !== true
      || !quorumMet.ok || quorumMet.value !== true
      || !collectedOnly.ok || collectedOnly.value !== false
      || !localQuorumMet.ok || localQuorumMet.value !== true
      || !votingMode.ok || votingMode.value !== null) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }

  // 交付：实际独立意见、互评、综合稿与对应深度交付；顶层与 verdict 内的重复表示必须一致。
  const parseDelivery = (container) => {
    const f = fieldAlias(container, ['delivery', 'deliveries']);
    if (f.conflict) return { ok: false };
    if (!f.present) return { ok: true, present: false };
    if (!isPlainObject(f.value)) return { ok: false };
    const obj = f.value;
    const names = {
      responses: ['responses'], critiques: ['critiques'], synthesis: ['synthesis'], revisions: ['revisions'],
      summary_parsed: ['summary_parsed', 'summaryParsed'], seat_artifacts: ['seat_artifacts', 'seatArtifacts'],
    };
    const normalized = {};
    for (const [key, aliases] of Object.entries(names)) {
      const item = fieldAlias(obj, aliases);
      if (!item.present || item.conflict) return { ok: false };
      normalized[key] = item.value;
    }
    return { ok: true, present: true, value: normalized };
  };
  const deliverySources = verdict === ev ? [ev] : [verdict, ev];
  const deliveryCandidates = [];
  for (const container of deliverySources) {
    const parsed = parseDelivery(container);
    if (!parsed.ok) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    if (parsed.present) deliveryCandidates.push(parsed.value);
  }
  if (!deliveryCandidates.length) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  const delivery = deliveryCandidates[0];
  for (const candidate of deliveryCandidates.slice(1)) {
    if (canonicalValue(candidate) !== canonicalValue(delivery)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }
  const dResponses = delivery.responses;
  const dCritiques = delivery.critiques;
  const dSynthesis = delivery.synthesis;
  const dRevisions = delivery.revisions;
  const dParsed = delivery.summary_parsed;
  const dSeatArtifacts = delivery.seat_artifacts;
  if (dResponses !== true || dCritiques !== true || dSynthesis !== true
      || !exactBool(dRevisions) || (depth.value === 'deep' && dRevisions !== true)
      || dParsed !== true || !exactInt(dSeatArtifacts) || dSeatArtifacts !== 5) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }

  // 独立门禁与阻断数组
  const requiredDeliveryMet = read(verdict, ['required_delivery_met', 'requiredDeliveryMet']);
  const passable = read(verdict, ['passable']);
  const reasons = read(verdict, ['not_passable_reasons', 'notPassableReasons']);
  const problems = read(verdict, ['problems']);
  const degradedSeats = read(verdict, ['degraded_seats', 'degradedSeats']);
  const strongUnparsed = read(verdict, ['strong_unparsed', 'strongUnparsed']);
  const contractProblems = read(verdict, ['voting_contract_problems', 'votingContractProblems']);
  const ordinaryObjections = read(verdict, ['ordinary_objections', 'ordinaryObjections']);
  for (const arr of [reasons, problems, degradedSeats, strongUnparsed, contractProblems, ordinaryObjections]) {
    if (!arr.ok || !Array.isArray(arr.value)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }
  if (requiredDeliveryMet.ok !== true || requiredDeliveryMet.value !== true
      || passable.ok !== true || passable.value !== false
      || problems.value.length !== 0 || degradedSeats.value.length !== 0
      || strongUnparsed.value.length !== 0 || contractProblems.value.length !== 0
      || ordinaryObjections.value.length !== 0) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }
  if (!reasons.value.length || !reasons.value.every((x) => x === R4_STRONG_REASON_TEXT)) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }

  // 席位明细、票源与证明
  const seatVerdicts = read(verdict, ['seat_verdicts', 'seatVerdicts']);
  const proofs = read(verdict, ['seat_origin_proofs', 'seatOriginProofs']);
  const approvingOrigins = read(verdict, ['approving_origins', 'approvingOrigins']);
  const strongObjections = read(verdict, ['strong_objections', 'strongObjections']);
  const blockingDescriptors = [];
  if (verdict !== ev) blockingDescriptors.push([verdict, ['blocking']]);
  blockingDescriptors.push([ev, ['blocking']], [ev, ['blocking_items', 'blockingItems']]);
  const blockingCandidates = [];
  for (const [container, names] of blockingDescriptors) {
    const f = fieldAlias(container, names);
    if (f.conflict) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    if (!f.present) continue;
    if (!Array.isArray(f.value)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    blockingCandidates.push(f.value);
  }
  if (!blockingCandidates.length) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  const blockingList = blockingCandidates[0];
  for (const candidate of blockingCandidates.slice(1)) {
    if (canonicalValue(candidate) !== canonicalValue(blockingList)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }
  if (!seatVerdicts.ok || !Array.isArray(seatVerdicts.value) || seatVerdicts.value.length !== 5
      || !proofs.ok || !Array.isArray(proofs.value) || proofs.value.length !== 5
      || !strongObjections.ok || !Array.isArray(strongObjections.value) || strongObjections.value.length === 0 || strongObjections.value.length > 5
      || blockingList.length === 0 || blockingList.length > R4_MAX_BLOCKING
      || !approvingOrigins.ok || !exactInt(approvingOrigins.value)
      || approvingOrigins.value < 2 || approvingOrigins.value > 5) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }

  // 计数覆盖：完整数组逐项传送，原始条目数必须一致；重复位置必须一致。
  const countDescriptors = verdict === ev ? [[ev, ['counts']]] : [[verdict, ['counts']], [ev, ['counts']]];
  const countValues = [];
  for (const [container, names] of countDescriptors) {
    const f = fieldAlias(container, names);
    if (f.conflict) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    if (!f.present) continue;
    if (!isPlainObject(f.value)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    countValues.push(f.value);
  }
  if (!countValues.length) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  const counts = countValues[0];
  for (const candidate of countValues.slice(1)) {
    if (canonicalValue(candidate) !== canonicalValue(counts)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }
  const countPairs = [
    [['seat_verdicts', 'seatVerdicts'], seatVerdicts.value.length],
    [['seat_origin_proofs', 'seatOriginProofs'], proofs.value.length],
    [['strong_objections', 'strongObjections'], strongObjections.value.length],
    [['strong_unparsed', 'strongUnparsed'], strongUnparsed.value.length],
    [['ordinary_objections', 'ordinaryObjections'], ordinaryObjections.value.length],
    [['degraded_seats', 'degradedSeats'], degradedSeats.value.length],
    [['problems'], problems.value.length],
    [['voting_contract_problems', 'votingContractProblems'], contractProblems.value.length],
    [['not_passable_reasons', 'notPassableReasons'], reasons.value.length],
    [['blocking'], blockingList.length],
  ];
  for (const [names, len] of countPairs) {
    const c = read(counts, names);
    if (!c.ok || !exactInt(c.value) || c.value !== len) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }

  // 逐席核对冻结五席（index/seat/persona/策略/规范来源/实际模型）。
  const seenSeatIndexes = new Set();
  for (const rawSeat of seatVerdicts.value) {
    if (!isPlainObject(rawSeat)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    const index = read(rawSeat, ['index']);
    if (!index.ok || !exactInt(index.value) || index.value < 0 || index.value > 4 || seenSeatIndexes.has(index.value)) {
      return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    seenSeatIndexes.add(index.value);
    const plan = seats[index.value];
    const seatField = read(rawSeat, ['seat']);
    const persona = read(rawSeat, ['persona']);
    const policy = read(rawSeat, ['policy']);
    const origin = read(rawSeat, ['canonicalOriginKey', 'canonical_origin_key']);
    const responses = read(rawSeat, ['responses']);
    const critiques = read(rawSeat, ['critiques']);
    const finalPhase = read(rawSeat, ['final_phase', 'finalPhase']);
    const final = read(rawSeat, ['final']);
    if (!seatField.ok || seatField.value !== plan.role
        || !persona.ok || persona.value !== plan.persona
        || !policy.ok || policy.value !== plan.policy
        || !origin.ok || typeof origin.value !== 'string' || !plan.canonicalAllowed.has(origin.value)
        || !responses.ok || typeof responses.value !== 'string' || !R4_VOTE_VALUES.has(responses.value)
        || !critiques.ok || typeof critiques.value !== 'string' || !R4_VOTE_VALUES.has(critiques.value)
        || !finalPhase.ok || !['critiques', 'revisions'].includes(finalPhase.value)
        || !final.ok || typeof final.value !== 'string' || !R4_VOTE_VALUES.has(final.value)) {
      return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    if (depth.value === 'standard') {
      if (finalPhase.value !== 'critiques' || final.value !== critiques.value) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    } else {
      const revisions = read(rawSeat, ['revisions']);
      if (!revisions.ok || typeof revisions.value !== 'string' || !R4_VOTE_VALUES.has(revisions.value)
          || finalPhase.value !== 'revisions' || final.value !== revisions.value) {
        return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      }
    }
  }
  if (seenSeatIndexes.size !== 5) return fail(R4_ATTEMPT_REASONS.EVIDENCE);

  // 票源证明：逐席绑定冻结计划；兼容席核对路由/映射/请求/产物，原生席核对来源与实际模型。
  const seenProofSeats = new Set();
  const seenRequestIds = new Set();
  const requiredCompatPhases = depth.value === 'deep'
    ? ['independent-advice', 'cross-critique', 'revision-after-critique']
    : ['independent-advice', 'cross-critique'];
  const allowedCompatPhases = new Set(['independent-advice', 'cross-critique', 'revision-after-critique', 'chair-synthesis']);
  for (const proof of proofs.value) {
    if (!isPlainObject(proof)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    const seatId = read(proof, ['seatId', 'seat_id']);
    if (!seatId.ok || typeof seatId.value !== 'string') return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    const plan = seats.find((s) => s.id === seatId.value);
    if (!plan || seenProofSeats.has(seatId.value)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    seenProofSeats.add(seatId.value);
    const proofSeat = read(proof, ['seat'], { required: plan.compat ? false : true });
    const proofPersona = read(proof, ['persona'], { required: plan.compat ? false : true });
    const expectedOrigin = read(proof, ['expectedOrigin', 'expected_origin']);
    const actualModel = read(proof, ['actualModel', 'actual_model']);
    const verified = read(proof, ['verified']);
    const correlations = read(proof, ['requestCorrelationIds', 'request_correlation_ids'], { required: false });
    if ((plan.compat ? (proofSeat.present && (!proofSeat.ok || proofSeat.value !== plan.role))
        : (!proofSeat.ok || proofSeat.value !== plan.role))
        || (plan.compat ? (proofPersona.present && (!proofPersona.ok || proofPersona.value !== plan.persona))
          : (!proofPersona.ok || proofPersona.value !== plan.persona))
        || !expectedOrigin.ok || typeof expectedOrigin.value !== 'string' || !plan.canonicalAllowed.has(expectedOrigin.value)
        || !actualModel.ok || typeof actualModel.value !== 'string' || !plan.expectedModels.includes(actualModel.value)
        || !verified.ok || verified.value !== true) {
      return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    if (correlations.present) {
      if (!correlations.ok || !stringArray(correlations.value)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      for (const correlationId of correlations.value) {
        if (seenRequestIds.has(correlationId)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
        seenRequestIds.add(correlationId);
      }
    }
    if (plan.compat) {
      const routeId = read(proof, ['routeId', 'route_id']);
      const routeRevision = read(proof, ['routeRevision', 'route_revision']);
      const modelVerified = read(proof, ['modelVerified', 'model_verified']);
      const requestModel = read(proof, ['requestModel', 'request_model']);
      const expectedModel = read(proof, ['expectedModel', 'expected_model']);
      const responseSha = read(proof, ['responseSha256', 'response_sha256']);
      const artifactSha = read(proof, ['artifactSha256', 'artifact_sha256']);
      if (!routeId.ok || typeof routeId.value !== 'string' || routeId.value !== plan.routeId
          || !routeRevision.ok || typeof routeRevision.value !== 'string' || routeRevision.value !== plan.routeRevision
          || !modelVerified.ok || modelVerified.value !== true
          || !requestModel.ok || typeof requestModel.value !== 'string' || requestModel.value !== plan.modelId
          || !expectedModel.ok || typeof expectedModel.value !== 'string'
          || plan.expectedModels.length !== 1 || expectedModel.value !== plan.expectedModels[0]
          || !correlations.present || !correlations.ok) {
        return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      }
      const correlationIds = correlations.value;
      if (!Array.isArray(correlationIds) || correlationIds.length === 0
          || !stringArray(correlationIds) || new Set(correlationIds).size !== correlationIds.length) {
        return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      }
      if (!responseSha.ok || !Array.isArray(responseSha.value)
          || responseSha.value.length !== correlationIds.length || !hexArray(responseSha.value)) {
        return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      }
      if (!artifactSha.ok || !isPlainObject(artifactSha.value)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      const artifactKeys = Object.keys(artifactSha.value);
      if (!artifactKeys.every((key) => allowedCompatPhases.has(key))) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      for (const phase of requiredCompatPhases) {
        const digest = artifactSha.value[phase];
        if (typeof digest !== 'string' || !R4_HEX64.test(digest)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      }
    }
  }
  if (seenProofSeats.size !== 5) return fail(R4_ATTEMPT_REASONS.EVIDENCE);

  // 计算入口聚合赞成来源数与有计票权的有效赞成来源数（两者分别按规范厂商族去重，不要求相等）。
  const seatByIndex = new Map(seatVerdicts.value.map((s) => [s.index, s]));
  const approveOriginFamilies = new Set();
  const votingApproveOrigins = new Set();
  for (const seat of seatVerdicts.value) {
    const plan = seats[seat.index];
    if (seat.final === 'APPROVE') {
      approveOriginFamilies.add(plan.originFamily);
      if (plan.policy !== 'non_voting') votingApproveOrigins.add(plan.originFamily);
    }
  }
  if (approveOriginFamilies.size !== approvingOrigins.value || votingApproveOrigins.size < 2) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }

  // 强席与内容：原始 strong_objections 非空、精确 REVISE，与 strong policy 的非赞成终票双向全等。
  for (const seat of seatVerdicts.value) {
    const plan = seats[seat.index];
    if (plan.policy !== 'strong' && seat.final !== 'APPROVE') return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }
  const expectedStrong = new Map();
  for (const seat of seatVerdicts.value) {
    const plan = seats[seat.index];
    if (plan.policy === 'strong' && seat.final !== 'APPROVE') {
      if (seat.final !== 'REVISE') return fail(R4_ATTEMPT_REASONS.EVIDENCE);
      expectedStrong.set(`${seat.index}|${plan.role}|${seat.finalPhase || seat.final_phase}`, seat);
    }
  }
  const strongKeys = new Set();
  for (const item of strongObjections.value) {
    if (!isPlainObject(item)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    for (const key of ['index', 'seat', 'phase', 'verdict']) {
      if (!hasOwn(item, key)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    if (!exactInt(item.index) || item.index < 0 || item.index > 4
        || typeof item.seat !== 'string' || typeof item.phase !== 'string'
        || typeof item.verdict !== 'string' || item.verdict !== 'REVISE') {
      return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    const seat = seatByIndex.get(item.index);
    const plan = seats[item.index];
    if (!seat || !plan || plan.policy !== 'strong' || item.seat !== plan.role
        || item.phase !== (seat.final_phase || seat.finalPhase)
        || seat.final !== 'REVISE') {
      return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    const key = `${item.index}|${item.seat}|${item.phase}`;
    if (strongKeys.has(key) || !expectedStrong.has(key)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    strongKeys.add(key);
  }
  if (strongKeys.size !== expectedStrong.size) return fail(R4_ATTEMPT_REASONS.EVIDENCE);

  // 报告内容阻塞项：逐项核对定位、原文、摘要与校验结果；每票至少一项、每项恰归一票、无额外阻断。
  const strongCoverage = new Map([...strongKeys].map((key) => [key, 0]));
  const ordinals = new Set();
  for (const item of blockingList) {
    if (!isPlainObject(item)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    const ordinal = read(item, ['ordinal', 'index']);
    const seatIndex = read(item, ['seatIndex', 'seat_index']);
    const seatRole = read(item, ['seat']);
    const phase = read(item, ['phase']);
    const materialRole = read(item, ['materialRole', 'material_role']);
    const startLine = read(item, ['startLine', 'start_line']);
    const endLine = read(item, ['endLine', 'end_line']);
    const quote = read(item, ['quote']);
    const quoteDigest = read(item, ['quoteDigest', 'quote_digest']);
    const targetDigest = read(item, ['targetDigest', 'target_digest']);
    const requirement = read(item, ['requirementSummary', 'requirement_summary', 'issue']);
    const origin = read(item, ['origin']);
    const verification = read(item, ['verification']);
    if (!ordinal.ok || !exactInt(ordinal.value) || ordinal.value < 0 || ordinals.has(ordinal.value)
        || !seatIndex.ok || !exactInt(seatIndex.value) || seatIndex.value < 0 || seatIndex.value > 4
        || !seatRole.ok || typeof seatRole.value !== 'string'
        || !phase.ok || typeof phase.value !== 'string'
        || !materialRole.ok || !R4_MATERIAL_ROLES.has(materialRole.value)
        || !startLine.ok || !exactInt(startLine.value) || startLine.value < 1
        || !endLine.ok || !exactInt(endLine.value) || endLine.value < startLine.value
        || !quote.ok || !nonEmptyString(quote.value) || quote.value.length > 4000
        || !quoteDigest.ok || typeof quoteDigest.value !== 'string' || !R4_HEX64.test(quoteDigest.value)
        || quoteDigest.value !== sha256(quote.value)
        || !targetDigest.ok || typeof targetDigest.value !== 'string' || !R4_HEX64.test(targetDigest.value)
        || !requirement.ok || !nonEmptyString(requirement.value) || requirement.value.length > 1000
        || !origin.ok || origin.value !== 'stage'
        || !verification.ok || !isPlainObject(verification.value)) {
      return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    ordinals.add(ordinal.value);
    const verifyNames = [
      ['quoteMatched', 'quote_matched'], ['rangeValid', 'range_valid'],
      ['targetLocated', 'target_located'], ['digestValid', 'digest_valid'],
    ];
    for (const names of verifyNames) {
      const flag = read(verification.value, names);
      if (!flag.ok || flag.value !== true) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    }
    const key = `${seatIndex.value}|${seatRole.value}|${phase.value}`;
    if (!strongCoverage.has(key)) return fail(R4_ATTEMPT_REASONS.EVIDENCE);
    strongCoverage.set(key, strongCoverage.get(key) + 1);
  }
  if (blockingList.length === 0 || [...strongCoverage.values()].some((count) => count < 1)) {
    return fail(R4_ATTEMPT_REASONS.EVIDENCE);
  }

  return {
    ok: true,
    reason: R4_AUTO_SUCCESS_REASON,
    review: {
      stage: 'r4',
      approvingOrigins: approvingOrigins.value,
      strongObjections: strongObjections.value.map(({ seat, verdict }) => ({ seat, verdict })),
      issues: [],
      substantive: true,
    },
  };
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

export function createTopicStore(db, { audit, discussionModels, autoR4Topics = [] }) {
  const autoR4TopicSet = parseAutoR4TopicSet(autoR4Topics);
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
  // 第四轮自动续修：与 topics 同库同事务；失败即抛错阻止启动，绝不在内存中继续自动授权。
  db.run(`
    CREATE TABLE IF NOT EXISTS topic_r4_attempts (
      topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      public_id TEXT NOT NULL,
      resubmits INTEGER NOT NULL DEFAULT 0,
      start_event_id INTEGER NOT NULL,
      queued_at TEXT,
      resume_event_id INTEGER,
      config_digest TEXT,
      generation INTEGER,
      lease_hash TEXT,
      attempt_id TEXT,
      archive_digest TEXT,
      result_digest TEXT,
      outcome TEXT CHECK(outcome IS NULL OR outcome IN ('queued', 'failed')),
      reason TEXT,
      settled_at TEXT,
      auto_no INTEGER CHECK(auto_no IS NULL OR auto_no IN (1, 2)),
      next_resume_id INTEGER,
      next_queued_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (topic_id, start_event_id)
    )
  `);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_topic_r4_attempts_attempt
    ON topic_r4_attempts(topic_id, attempt_id) WHERE attempt_id IS NOT NULL`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_topic_r4_attempts_archive
    ON topic_r4_attempts(topic_id, archive_digest) WHERE archive_digest IS NOT NULL`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_topic_r4_attempts_auto_no
    ON topic_r4_attempts(topic_id, auto_no) WHERE auto_no IS NOT NULL`);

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
    const res = db.run('INSERT INTO topic_events(topic_id, at, kind, stage, message, internal) VALUES(:id, :at, :kind, :stage, :message, :internal)', {
      id: topicId, at: now(), kind, stage: stage ? String(stage).slice(0, 40) : null, message: ['resume', 'review-blocked'].includes(kind) ? message : String(message || '').slice(0, 8000), internal: internal ? 1 : 0,
    });
    return Number(res.lastInsertRowid);
  }

  function events(topicId, { includeInternal = false } = {}) {
    return db.all(`SELECT * FROM topic_events WHERE topic_id = :id ${includeInternal ? '' : 'AND internal = 0'} ORDER BY id`, { id: topicId });
  }

  function parseEventJson(message) {
    try { return JSON.parse(message); } catch { return null; }
  }

  function allEvents(topicId) {
    return db.all('SELECT * FROM topic_events WHERE topic_id = :id ORDER BY id', { id: Number(topicId) });
  }

  function latestStartEventId(topicId) {
    const row = db.get(`SELECT id FROM topic_events WHERE topic_id = :id AND kind = 'status'
      AND message IN ('开始讨论', '开始翻译解读') ORDER BY id DESC LIMIT 1`, { id: Number(topicId) });
    return row ? Number(row.id) : null;
  }

  function finalReviewHistory(evts) {
    let seen = false;
    let previousFinalQueuedAt = null;
    for (const e of evts) {
      if (e.kind === 'resume') {
        const g = parseEventJson(e.message);
        if (!isPlainObject(g)) continue;
        if (typeof g.previousFinalQueuedAt === 'string' && g.previousFinalQueuedAt) {
          seen = true;
          if (!previousFinalQueuedAt) previousFinalQueuedAt = g.previousFinalQueuedAt;
        }
        if (reviewFailureFinalReview(g)) seen = true;
      } else if (e.kind === 'review-blocked') {
        const r = parseEventJson(e.message);
        if (reviewFailureFinalReview(r)) seen = true;
      } else if (e.kind === 'error' && e.stage === 'final') {
        seen = true;
      }
    }
    return { seen, previousFinalQueuedAt };
  }

  function attemptsForTopic(topicId) {
    return db.all('SELECT * FROM topic_r4_attempts WHERE topic_id = :id ORDER BY start_event_id', { id: Number(topicId) });
  }

  function autoUsedCount(topicId) {
    return db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id = :id AND outcome = 'queued'", { id: Number(topicId) }).n;
  }

  function topicRequiresAutoWorker(topic) {
    if (!topic) return false;
    if (db.get('SELECT 1 AS x FROM topic_r4_attempts WHERE topic_id = :id LIMIT 1', { id: topic.id })) return true;
    return allEvents(topic.id).some((e) => {
      if (e.kind !== 'resume') return false;
      const g = parseEventJson(e.message);
      return isPlainObject(g) && (g.mode === 'auto' || g.autoResumeId || g.autoNo);
    });
  }

  function resumeEventForQueued(topic) {
    const evts = allEvents(topic.id);
    for (let i = evts.length - 1; i >= 0; i -= 1) {
      const e = evts[i];
      if (e.kind === 'status' && e.message === '开始讨论') break;
      if (e.kind !== 'resume') continue;
      const g = parseEventJson(e.message);
      if (!isPlainObject(g)) continue;
      if (g.queuedAt === topic.queued_at) return { id: Number(e.id), guidance: g };
      break;
    }
    return null;
  }

  function sourceResult(overrides = {}) {
    return {
      kind: 'unknown', eventId: null, previousFinalQueuedAt: false, reviewSource: null,
      finalReview: false, strategySwitch: false, legacy: false, ...overrides,
    };
  }

  /**
   * 判定当前（或即将开始的）队列批次的续做来源。
   * queuedTopic=true 时在 queued→discussing 前调用；否则按 discussing 的开始事件求值。
   */
  function classifyBatchSource(topic, { startEventId = null, queued = false, resumeEventIdHint = null } = {}) {
    const evts = allEvents(topic.id);
    const starts = evts.filter((e) => e.kind === 'status' && ['开始讨论', '开始翻译解读'].includes(e.message));
    let prevStartId = null;
    if (queued) {
      prevStartId = starts.length ? Number(starts[starts.length - 1].id) : null;
    } else {
      if (!startEventId || !starts.some((e) => Number(e.id) === Number(startEventId))) return sourceResult();
      const before = starts.filter((e) => Number(e.id) < Number(startEventId));
      prevStartId = before.length ? Number(before[before.length - 1].id) : null;
    }
    const limitId = queued ? Infinity : Number(startEventId);
    const resumes = evts.filter((e) => e.kind === 'resume' && (!prevStartId || Number(e.id) > prevStartId) && Number(e.id) < limitId);
    const history = finalReviewHistory(evts);
    if (!resumes.length) {
      const priorStart = queued ? starts.length > 0 : prevStartId !== null;
      const anyResume = evts.some((e) => e.kind === 'resume');
      const hasAttempts = startEventId
        ? !!db.get('SELECT 1 AS x FROM topic_r4_attempts WHERE topic_id = :id AND start_event_id <> :sid LIMIT 1', { id: topic.id, sid: Number(startEventId) })
        : !!db.get('SELECT 1 AS x FROM topic_r4_attempts WHERE topic_id = :id LIMIT 1', { id: topic.id });
      if (!priorStart && !anyResume && !hasAttempts && !history.seen) {
        return sourceResult({ kind: 'first', eventId: null });
      }
      return sourceResult({ previousFinalQueuedAt: history.seen, reviewSource: history.seen ? 'final-review' : null });
    }
    const resumeEvt = resumes[resumes.length - 1];
    const resumeId = Number(resumeEvt.id);
    const guidance = parseEventJson(resumeEvt.message);
    if (!isPlainObject(guidance)) return sourceResult({ previousFinalQueuedAt: history.seen });
    if (resumeEventIdHint !== null && resumeEventIdHint !== undefined && Number(resumeEventIdHint) !== resumeId) {
      return sourceResult({ previousFinalQueuedAt: history.seen || Boolean(guidance.previousFinalQueuedAt) });
    }
    if (guidance.queuedAt !== topic.queued_at) {
      return sourceResult({ previousFinalQueuedAt: history.seen || Boolean(guidance.previousFinalQueuedAt) });
    }
    const reviewSource = typeof guidance.review?.source === 'string' ? guidance.review.source : null;
    const baseFlags = {
      previousFinalQueuedAt: history.seen || Boolean(guidance.previousFinalQueuedAt),
      reviewSource: history.seen && reviewSource === 'final-review' ? 'final-review' : reviewSource,
      finalReview: guidance.finalReview === true,
      strategySwitch: guidance.strategySwitch === true,
      legacy: guidance.legacy === true,
    };
    if (history.seen || history.previousFinalQueuedAt || guidance.previousFinalQueuedAt
        || reviewSource === 'final-review' || baseFlags.finalReview || baseFlags.strategySwitch || baseFlags.legacy) {
      const kind = history.seen || guidance.previousFinalQueuedAt || reviewSource === 'final-review' ? 'final-review' : 'unknown';
      return sourceResult({ ...baseFlags, kind, eventId: resumeId });
    }
    if (guidance.mode === 'auto') {
      const row = db.get(`SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND public_id = :pid
        AND outcome = 'queued' AND next_resume_id = :rid`, { id: topic.id, pid: topic.public_id, rid: resumeId });
      if (!row || !(row.auto_no === 1 || row.auto_no === 2) || guidance.autoNo !== row.auto_no
          || guidance.parentAttemptId !== row.attempt_id || row.next_queued_at !== topic.queued_at
          || guidance.stage !== 'r4' || guidance.revise !== true) {
        return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
      }
      return sourceResult({
        ...baseFlags, kind: 'auto', eventId: resumeId, autoNo: row.auto_no,
        originResumeEventId: resumeId, dispatchResumeEventId: resumeId, executionMode: 'auto',
      });
    }
    if (guidance.mode === 'manual' || guidance.mode === undefined) {
      if (guidance.autoResumeId !== undefined && guidance.autoResumeId !== null) {
        const row = db.get(`SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND public_id = :pid
          AND outcome = 'queued' AND next_resume_id = :rid`, { id: topic.id, pid: topic.public_id, rid: Number(guidance.autoResumeId) });
        if (!row || !(row.auto_no === 1 || row.auto_no === 2) || guidance.autoNo !== row.auto_no
            || guidance.parentAttemptId !== row.attempt_id || guidance.stage !== 'r4' || guidance.revise !== true) {
          return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
        }
        return sourceResult({
          ...baseFlags, kind: 'auto', eventId: resumeId, autoNo: row.auto_no,
          originResumeEventId: Number(guidance.autoResumeId), dispatchResumeEventId: resumeId,
          executionMode: 'manual_recovery',
        });
      }
      if (guidance.source && !['manual-r4', 'manual-other', 'cancelled', 'final-review'].includes(guidance.source)) {
        return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
      }
      if (guidance.source === 'manual-other' || guidance.source === 'cancelled') {
        return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
      }
      if (guidance.stage !== 'r4' || guidance.revise !== true || !isPlainObject(guidance.review)
          || guidance.review.stage !== 'r4' || guidance.review.substantive !== true
          || guidance.review.source === 'final-review') {
        return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
      }
      if (prevStartId === null) return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
      const cycle = evts.filter((e) => Number(e.id) > prevStartId && Number(e.id) < resumeId);
      const errors = cycle.filter((e) => e.kind === 'error');
      if (!errors.length || errors.some((e) => e.stage && !['r4', 'rev4'].includes(e.stage))) {
        return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
      }
      const blocked = cycle.filter((e) => e.kind === 'review-blocked').map((e) => parseEventJson(e.message)).filter(isPlainObject);
      const lastBlocked = blocked.length ? blocked[blocked.length - 1] : null;
      if (!lastBlocked || lastBlocked.stage !== 'r4' || lastBlocked.substantive !== true
          || lastBlocked.source === 'final-review') {
        return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
      }
      return sourceResult({ ...baseFlags, kind: 'manual-r4', eventId: resumeId });
    }
    return sourceResult({ ...baseFlags, kind: 'unknown', eventId: resumeId });
  }

  function autoSuccessRowForResume(topic, resumeId) {
    if (!resumeId) return null;
    return db.get(`SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND public_id = :pid
      AND outcome = 'queued' AND next_resume_id = :rid`, {
      id: topic.id, pid: topic.public_id, rid: Number(resumeId),
    }) || null;
  }

  function resumeGuideForStart(topic, startEventId) {
    const evts = allEvents(topic.id);
    const startIndex = evts.findIndex((e) => Number(e.id) === Number(startEventId));
    if (startIndex < 0) return null;
    for (let i = startIndex - 1; i >= 0; i -= 1) {
      const e = evts[i];
      if (e.kind === 'status' && ['开始讨论', '开始翻译解读'].includes(e.message)) break;
      if (e.kind !== 'resume') continue;
      const g = parseEventJson(e.message);
      if (isPlainObject(g) && g.queuedAt === topic.queued_at) return { id: Number(e.id), guidance: g };
    }
    return null;
  }

  /** 已承诺的自动续做领取/重领：核对原成功行与本批绑定的冻结摘要及议题身份，不匹配时保持既有状态、租约与绑定。 */
  function checkAutoBatchSnapshot(topic, digest, { startEventId = null, queued = false } = {}) {
    if (startEventId) {
      const bindingRow = db.get('SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND start_event_id = :sid', {
        id: topic.id, sid: Number(startEventId),
      });
      if (bindingRow && (bindingRow.public_id !== topic.public_id || !digest || bindingRow.config_digest !== digest)) {
        throw new UserError('已协商的第四轮批次与当前冻结模型快照不一致，请人工处理', 409);
      }
    }
    const resume = queued ? resumeEventForQueued(topic) : (startEventId ? resumeGuideForStart(topic, startEventId) : null);
    if (!resume) return;
    const guidance = resume.guidance;
    let resumeId = null;
    if (guidance.mode === 'auto') resumeId = resume.id;
    else if (guidance.autoResumeId !== undefined && guidance.autoResumeId !== null) resumeId = Number(guidance.autoResumeId);
    if (!resumeId) return;
    const row = autoSuccessRowForResume(topic, resumeId);
    if (!row || !digest || row.config_digest !== digest
        || (guidance.mode === 'auto' && row.next_queued_at !== topic.queued_at)) {
      throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
    }
  }

  // 状态迁移：from 为允许的当前状态；不满足时报错，避免并发操作把议题推到错误状态
  function transition(id, from, to, patch = {}, message = null, eventMeta = null) {
    const t = get(id);
    if (!t) throw new UserError('议题不存在', 404);
    if (!from.includes(t.status)) throw new UserError(`议题当前状态为“${TOPIC_STATUS[t.status]}”，不能执行该操作`, 409);
    const sets = ['status = :to', 'updated_at = :t', ...Object.keys(patch).map((k) => `${k} = :${k}`)];
    db.run(`UPDATE topics SET ${sets.join(', ')} WHERE id = :id AND status = :from`, { ...patch, to, t: now(), id: t.id, from: t.status });
    const eventId = event(t.id, { kind: 'status', message: message || `状态：${TOPIC_STATUS[t.status]} → ${TOPIC_STATUS[to]}` });
    if (eventMeta && typeof eventMeta === 'object') eventMeta.eventId = eventId;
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
  function saveManualPreResearch(topicId, pre) {
    db.run(`INSERT INTO topic_pre_research(topic_id, content, bytes, sha256, updated_at)
      VALUES(:id, :content, :bytes, :sha256, :t)
      ON CONFLICT(topic_id) DO UPDATE SET content = excluded.content, bytes = excluded.bytes,
        sha256 = excluded.sha256, updated_at = excluded.updated_at`, {
      id: topicId, content: pre.content, bytes: pre.bytes, sha256: pre.sha256, t: now(),
    });
  }

  function createReportReview({ reportId, versionId, deepReviewId, versionState, body, reportBodyMaxWords, reportType, preResearchMode, preResearchContent }, actor) {
    return db.tx(() => {
      const r = db.get('SELECT * FROM reports WHERE id = :id', { id: Number(reportId) || 0 });
      if (!r) throw new UserError('报告不存在', 404);
      const state = readVersionState(db, r.id);
      const head = headOf(state);
      if (!head || head !== Number(versionId)) throw new UserError('报告版本已变更，请刷新后重新提交审议', 409);
      if (versionState !== undefined && (
        typeof versionState !== 'string' || versionState.length === 0
        || !sameVersionState(parseVersionState(versionState), state)
      )) {
        throw new UserError('报告版本已变更，请刷新后重新提交审议', 409);
      }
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
      // 预研校验先于所有写入，仅允许再审议入口冻结 report_review 类型材料；失败不留下任务、事件、审计或私有记录。
      const pre = validatePreResearchInput(
        { kind: 'report_review', preResearchMode, preResearchContent },
        { allowedKinds: ['report_review'] },
      );
      const t = now();
      const pid = randomBytes(9).toString('base64url');
      const snapshot = { title, seq: v.seq, label: v.label, docDate: v.doc_date, markdown: v.content };
      if (deepReviewId !== undefined && deepReviewId !== '') {
        if (!['number', 'string'].includes(typeof deepReviewId) || !/^[1-9]\d*$/.test(deepReviewId) || !Number.isSafeInteger(Number(deepReviewId))) throw new UserError('外审编号无效');
        const row = db.get(`SELECT id, review_name, created_at, raw_text FROM deep_reviews
          WHERE id=:id AND report_id=:report AND version_id=:version AND status='succeeded'`,
        { id: Number(deepReviewId), report: r.id, version: v.id });
        if (!row?.raw_text?.trim()) throw new UserError('须选择本报告该版本已完成的外审');
        const bytes = Buffer.from(row.raw_text);
        const limit = 256 * 1024;
        const suffix = '\n[外审原文超过 256 KiB，已截断]';
        let end = limit - Buffer.byteLength(suffix);
        while ((bytes[end] & 0xc0) === 0x80) end--;
        snapshot.externalReview = { source: 'google-deep-review', reviewId: row.id, reviewName: row.review_name,
          createdAt: row.created_at, rawText: bytes.length > limit ? bytes.toString('utf8', 0, end) + suffix : row.raw_text };
      }
      const id = Number(db.run(`INSERT INTO topics(public_id, title, body, email, status, access_hash, kind,
        source_report_id, source_version_id, source_snapshot, source_state, created_at, updated_at, reviewed_at, queued_at, report_body_max_words, report_type, pre_research_mode)
        VALUES(:pid, :title, :body, '', 'queued', :ah, 'report_review', :rid, :vid, :snapshot, :state, :t, :t, :t, :t, :maxWords, :rtype, :preMode)`, {
        pid, title: `再次审议：${title}`.slice(0, 200), body: b.text || '重新核实报告的事实、来源与结论，按讨论组规约修订并复审。',
        ah: sha256(randomBytes(32)), rid: r.id, vid: v.id, snapshot: JSON.stringify(snapshot), state: JSON.stringify(state), t, maxWords, rtype,
        preMode: pre.mode,
      }).lastInsertRowid);
      if (pre.mode === 'manual') saveManualPreResearch(id, pre);
      event(id, { kind: 'status', message: `管理员已提交报告${v.staged ? '暂存版本' : ''} r${v.seq}${v.label ? `（${v.label}）` : ''} 再次审议，进入待讨论队列` });
      audit(actor, 'report.review', r.slug, {
        topic: pid, version: v.seq, reportBodyMaxWords: maxWords, originalBodyWords: originalWords, reportType: rtype,
        preResearchMode: pre.mode,
        ...(pre.mode === 'manual' ? { preResearchBytes: pre.bytes, preResearchSha256: pre.sha256 } : {}),
        ...(snapshot.externalReview ? { deepReviewId: snapshot.externalReview.reviewId } : {}),
      });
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

  function approve(id, actor, { reportBodyMaxWords, reportType, runner, runnerOptions, preResearchMode, preResearchContent } = {}) {
    return db.tx(() => {
      const cur = get(id);
      if (!cur) throw new UserError('议题不存在', 404);
      // 预研校验在任何状态迁移之前：非讨论议题显式携参、未知模式或非法正文均不改变状态、不留下材料。
      const pre = validatePreResearchInput({ kind: cur.kind, preResearchMode, preResearchContent });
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
      const isDiscussion = cur.kind === 'discussion';
      const mode = isDiscussion ? pre.mode : 'none';
      const t = transition(id, ['pending'], 'queued', {
        reviewed_at: now(), queued_at: now(), reject_reason: null, report_body_max_words: maxWords, report_type: rtype,
        ...(isDiscussion ? { pre_research_mode: mode } : {}),
      }, '管理员已通过审批，进入待讨论队列');
      if (isDiscussion) {
        if (mode === 'manual') saveManualPreResearch(t.id, pre);
        else db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: t.id });
      }
      audit(actor, 'topic.approve', t.public_id, {
        title: t.title, reportBodyMaxWords: maxWords, reportType: rtype,
        ...(isDiscussion ? {
          preResearchMode: mode,
          ...(mode === 'manual' ? { preResearchBytes: pre.bytes, preResearchSha256: pre.sha256 } : {}),
        } : {}),
      });
      return t;
    });
  }

  /** 后台详情页专用的预研材料读取入口；除该函数外任何查询均不读取私有正文。 */
  function getPreResearch(topicId) {
    const id = Number(topicId) || 0;
    const t = get(id);
    if (!t || !['discussion', 'report_review'].includes(t.kind) || t.pre_research_mode !== 'manual') return null;
    const row = db.get('SELECT content, bytes, sha256, updated_at FROM topic_pre_research WHERE topic_id = :id', { id });
    if (!row) return null;
    return { mode: 'manual', content: row.content, bytes: row.bytes, sha256: row.sha256, updatedAt: row.updated_at };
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
      // 拒绝重提回到待审批：清除旧材料、模型快照、执行目录绑定与进度，确保再次审批不复用旧底稿产物与断点。
      db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: t.id });
      db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
      const res = db.run(`UPDATE topics SET status = 'pending', title = :title, body = :body, resubmits = :round, resubmit_allowed = 0,
          reject_reason = NULL, reviewed_at = NULL, queued_at = NULL, updated_at = :t, report_body_max_words = :maxWords, report_type = :rtype,
          pre_research_mode = 'none', workdir = NULL, started_at = NULL, finished_at = NULL, progress = '{}',
          result_title = NULL, result_summary = NULL, result_md = NULL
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
    return db.tx(() => {
      db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: t.id });
      const res = db.run("DELETE FROM topics WHERE id = :id AND status IN ('pending', 'rejected')", { id: t.id });
      if (!Number(res.changes)) throw new UserError('议题状态已变化，请刷新页面后重试', 409);
      audit('submitter', 'topic.withdraw', t.public_id, { title: t.title, status: t.status });
      return t;
    });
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
  function requeue(id, actor, note = '', { reportType, runner, runnerOptions, preResearchMode, preResearchContent } = {}) {
    return db.tx(() => {
      const current = get(id);
      if (!current) throw new UserError('议题不存在', 404);
      if (preResearchMode !== undefined || preResearchContent !== undefined) {
        const error = new UserError('预研材料在审批时已冻结，重新排队不能修改', 400);
        error.code = 'PRE_RESEARCH_IMMUTABLE';
        throw error;
      }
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
      const evts = events(current.id, { includeInternal: true });
      const last = current.status === 'failed' ? lastInterruption(current, evts) : null;
      const history = finalReviewHistory(evts);
      let autoIdentity = null;
      if (current.status === 'failed') {
        const bound = evts.findLast((e) => {
          if (e.kind !== 'resume') return false;
          const g = parseEventJson(e.message);
          return isPlainObject(g) && g.queuedAt === current.queued_at;
        });
        const boundGuidance = bound ? parseEventJson(bound.message) : null;
        if (isPlainObject(boundGuidance)) {
          const autoResumeId = boundGuidance.mode === 'auto' ? Number(bound.id)
            : (boundGuidance.autoResumeId !== undefined && boundGuidance.autoResumeId !== null ? Number(boundGuidance.autoResumeId) : null);
          if (autoResumeId) {
            const row = db.get(`SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND public_id = :pid
              AND outcome = 'queued' AND next_resume_id = :rid`, { id: current.id, pid: current.public_id, rid: autoResumeId });
            if (row && row.auto_no === boundGuidance.autoNo && row.attempt_id === boundGuidance.parentAttemptId) {
              autoIdentity = {
                autoResumeId, parentAttemptId: boundGuidance.parentAttemptId,
                autoNo: boundGuidance.autoNo, review: boundGuidance.review || null,
              };
            }
          }
        }
      }
      let stage = last?.review?.stage ?? (last?.legacyR4 ? 'r4' : null);
      let review = last?.review ?? null;
      let revise = last?.review?.substantive === true;
      let legacy = last?.legacyR4 === true && !last?.review;
      const latestStartId = latestStartEventId(current.id);
      const batchRow = latestStartId
        ? db.get('SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND start_event_id = :sid', { id: current.id, sid: latestStartId })
        : null;
      let failureStage = null;
      try {
        const prog = JSON.parse(current.progress || '{}');
        if (isPlainObject(prog)) failureStage = prog.failed || prog.current || null;
      } catch { /* ignore malformed progress */ }
      for (let i = evts.length - 1; i >= 0; i -= 1) {
        const e = evts[i];
        if (e.kind === 'status' && e.message === '开始讨论') break;
        if ((e.kind === 'stage' || e.kind === 'error') && e.stage) { failureStage = e.stage; break; }
      }
      if (current.status === 'cancelled') {
        stage = null;
        review = null;
        revise = false;
        legacy = false;
        autoIdentity = null;
      } else if (autoIdentity) {
        const adjudicated = !!(batchRow && batchRow.outcome !== null);
        const sameReview = !!(autoIdentity.review && review
          && canonicalValue(review) === canonicalValue(autoIdentity.review));
        const technical = !adjudicated && (failureStage === 'resume-r4' || !stage || !review || sameReview);
        if (technical) {
          // 自动续修在途因技术错误（含前修失败回传原复核摘要）中断后，管理员空说明重排仍沿用原 r4 前修身份。
          stage = 'r4';
          revise = true;
          review = review || autoIdentity.review;
          legacy = false;
        } else {
          // 已裁决的内容中断按新人工动作处理，不再沿用原自动续做身份。
          autoIdentity = null;
        }
      }
      const prevFinal = (history.seen || history.previousFinalQueuedAt || last?.previousFinalQueuedAt
        || review?.source === 'final-review')
        ? (last?.previousFinalQueuedAt || history.previousFinalQueuedAt || current.queued_at) : null;
      const source = (history.seen || history.previousFinalQueuedAt || review?.source === 'final-review' || prevFinal)
        ? 'final-review'
        : autoIdentity ? 'auto-continuation'
          : (stage === 'r4' && revise && review ? 'manual-r4' : (current.status === 'cancelled' ? 'cancelled' : 'manual-other'));
      const t = transition(id, ['failed', 'cancelled'], 'queued', {
        queued_at: now(), finished_at: null, ...(strategySwitch ? { report_type: 'strategy' } : {}),
      }, '管理员已重新排队');
      event(t.id, { kind: 'resume', internal: true, message: JSON.stringify({
        queuedAt: t.queued_at, note: clean.text,
        mode: 'manual',
        source,
        stage,
        review,
        ...(strategySwitch ? { strategySwitch: true } : {}),
        ...(prevFinal ? { previousFinalQueuedAt: prevFinal } : {}),
        ...(autoIdentity ? {
          autoResumeId: autoIdentity.autoResumeId, parentAttemptId: autoIdentity.parentAttemptId, autoNo: autoIdentity.autoNo,
        } : {}),
        revise, legacy,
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
    let guidance;
    try { guidance = JSON.parse(row.message); } catch { return null; }
    if (!isPlainObject(guidance) || guidance.queuedAt !== t.queued_at) return null;
    return (guidance.note || guidance.revise || guidance.legacy || guidance.previousFinalQueuedAt
      || guidance.strategySwitch || guidance.mode === 'auto' || guidance.autoResumeId)
      ? { ...guidance, id: row.id } : null;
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
      db.run('DELETE FROM topic_r4_attempts WHERE topic_id = :id', { id: t.id });
      db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
      db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: t.id });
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

  function validationIdentityMatches(item, topic) {
    if (!item || !topic || !item.topicId || !item.publicId) return false;
    if (Number(item.topicId) !== topic.id || String(item.publicId) !== topic.public_id) return false;
    if (!item.expiresAt) return false;
    const exp = Date.parse(item.expiresAt);
    return Number.isFinite(exp) && exp > Date.now();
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

  function prepareAutoR4Binding({ topic, config, startEventId, freshStart, resumeEventId, configDigest, leaseToken, generation, isValidation, workerSupports, tracking = false }) {
    if (!workerSupports || isValidation) return null;
    if (!startEventId) return null;
    if (topic.kind !== 'discussion' || topic.report_type !== 'research') return null;
    const source = classifyBatchSource(topic, { startEventId, queued: false, resumeEventIdHint: resumeEventId });
    const used = autoUsedCount(topic.id);
    const gray = autoR4TopicSet.has(topic.public_id);
    const trusted = councilTrustedDispatch(config);
    const leaseHash = sha256(leaseToken);
    const canSubmit = trusted && R4_SUPPORTED_SOURCES.has(source.kind) && gray && used < 2
      && !source.previousFinalQueuedAt && !source.finalReview && !source.strategySwitch && !source.legacy
      && source.reviewSource !== 'final-review';
    if (freshStart) {
      const committedAuto = source.kind === 'auto';
      if (!gray && !committedAuto) return null;
      if (!configDigest || !config) return null;
      if (!trusted && !committedAuto) return null;
      checkAutoBatchSnapshot(topic, configDigest, { startEventId, queued: false });
      // 只在双方协商且允许取证或需恢复已承诺自动续做时登记未结算批次。
      db.run(`INSERT INTO topic_r4_attempts(topic_id, public_id, resubmits, start_event_id, queued_at, resume_event_id,
          config_digest, generation, lease_hash, created_at, updated_at)
        VALUES(:topic_id, :public_id, :resubmits, :start_event_id, :queued_at, :resume_event_id,
          :config_digest, :generation, :lease_hash, :now, :now)`, {
        topic_id: topic.id, public_id: topic.public_id, resubmits: Number(topic.resubmits) || 0,
        start_event_id: Number(startEventId), queued_at: topic.queued_at || null,
        resume_event_id: source.eventId === null || source.eventId === undefined ? null : Number(source.eventId),
        config_digest: configDigest, generation, lease_hash: leaseHash, now: now(),
      });
    } else {
      const row = db.get('SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND start_event_id = :sid', {
        id: topic.id, sid: Number(startEventId),
      });
      if (!row || row.outcome !== null) return null;
      if (row.public_id !== topic.public_id || Number(row.resubmits || 0) !== (Number(topic.resubmits) || 0)
          || row.queued_at !== (topic.queued_at || null)) {
        throw new UserError('任务批次绑定与当前议题不一致，不能继续领取', 409);
      }
      if (!configDigest) throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
      if (!row.config_digest || row.config_digest !== configDigest) {
        throw new UserError('已协商的第四轮批次与当前冻结模型快照不一致，请人工处理', 409);
      }
      checkAutoBatchSnapshot(topic, configDigest, { startEventId, queued: false });
      db.run(`UPDATE topic_r4_attempts SET generation = :generation,
          lease_hash = :lease_hash, updated_at = :now
        WHERE topic_id = :id AND start_event_id = :sid AND outcome IS NULL`, {
        generation, lease_hash: leaseHash, now: now(), id: topic.id, sid: Number(startEventId),
      });
    }
    return {
      version: R4_AUTO_PROTOCOL,
      startEventId: Number(startEventId),
      resumeEventId: source.eventId === null || source.eventId === undefined ? null : Number(source.eventId),
      configDigest,
      used,
      usedCount: used,
      remaining: Math.max(0, 2 - used),
      source: source.kind,
      canSubmit,
      allowSubmit: canSubmit,
      previousFinalQueuedAt: Boolean(source.previousFinalQueuedAt),
      reviewSource: source.reviewSource ?? null,
      finalReview: Boolean(source.finalReview),
      strategySwitch: Boolean(source.strategySwitch),
      legacy: Boolean(source.legacy),
      ...(tracking ? {
        trackingVersion: 1,
        originResumeEventId: source.kind === 'auto'
          ? (Number.isInteger(source.originResumeEventId) ? source.originResumeEventId : null) : null,
        dispatchResumeEventId: source.eventId === null || source.eventId === undefined ? null : Number(source.eventId),
        executionMode: source.kind === 'auto' ? (source.executionMode || 'auto') : null,
        ...(source.kind === 'auto' && Number.isInteger(source.autoNo) ? { autoNo: source.autoNo } : {}),
      } : {}),
    };
  }

  function claim({ interpretationProtocol = 0, autoR4Protocol = 0, r4TrackingProtocol = 0, readiness = null, protocolIncompatible = false, needsRevalidation = false, councilReady = true, requiredProtocol = 2 } = {}) {
    return db.tx(() => {
      const gate = getMaintenanceGate();
      if (gate.mode === 'maintenance') return null;
      const newInterpreter = Number(interpretationProtocol) >= 1;
      const newAuto = Number.isInteger(autoR4Protocol) && autoR4Protocol === R4_AUTO_PROTOCOL;
      const newTracking = newAuto && Number.isInteger(r4TrackingProtocol) && r4TrackingProtocol === 1;
      const autoProtocolError = () => new UserError('有任务已协商第四轮自动续修协议，旧版执行器无法续做；请升级执行器后重试', 409);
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
      let autoStartEventId = null;
      let autoResumeEventId = null;
      let autoFreshStart = false;
      const autoMetaOf = (t) => {
        const evts = allEvents(t.id);
        for (let i = evts.length - 1; i >= 0; i -= 1) {
          const e = evts[i];
          if (e.kind === 'status' && e.message === '开始讨论') break;
          if (e.kind !== 'resume') continue;
          const g = parseEventJson(e.message);
          if (isPlainObject(g) && g.queuedAt === t.queued_at) return Number(e.id);
          break;
        }
        return null;
      };

      let preResearch = null;
      const claimPreResearch = (t) => {
        if (!['discussion', 'report_review'].includes(t.kind) || t.pre_research_mode !== 'manual') return { ok: true, value: null };
        const row = db.get('SELECT content, bytes, sha256 FROM topic_pre_research WHERE topic_id = :id', { id: t.id });
        if (!row || !isValidStoredPreResearch(row.content, row.bytes, row.sha256)) return { ok: false };
        return { ok: true, value: { mode: 'manual', content: row.content, bytes: row.bytes, sha256: row.sha256 } };
      };
      const abortBrokenPreResearchTopic = (t) => {
        transition(t.id, ['discussing', 'queued'], 'failed', { finished_at: now() }, '人工预研材料异常，讨论中断，等待管理员处理');
        event(t.id, {
          kind: 'error', internal: true,
          message: '人工预研材料记录缺失或完整性校验失败，议题已中断，未交付执行器',
        });
        db.run('DELETE FROM topic_execution_leases WHERE topic_id = :id', { id: t.id });
      };

      for (let selectionAttempt = 0; selectionAttempt < 1000; selectionAttempt += 1) {
        chosen = null;
        isFresh = false;
        isResumed = false;
        chosenConfig = null;
        chosenDigest = null;
        isValidation = false;
        autoStartEventId = null;
        autoResumeEventId = null;
        autoFreshStart = false;
        preResearch = null;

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
            if (topicRequiresAutoWorker(active) && !newAuto) throw autoProtocolError();
            if (!gate.allowlist.some((item) => validationIdentityMatches(item, active))) return null;
            const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: active.id });
            if (saved && saved.public_id !== active.public_id) {
              throw new UserError('冻结模型快照与当前议题身份不匹配，请人工处理', 409);
            }
            let cfg = null;
            if (saved) {
              try {
                cfg = JSON.parse(saved.snapshot);
              } catch {
                throw new UserError('冻结模型快照格式无效，请人工处理', 409);
              }
              if (!isPlainObject(cfg)) throw new UserError('冻结模型快照格式无效，请人工处理', 409);
            } else {
              cfg = discussionModels?.snapshot(active) ?? null;
            }
            const digest = computeConfigDigest(cfg);
            if (cfg) cfg.configDigest = digest;
            const activeStartEventId = latestStartEventId(active.id);
            checkAutoBatchSnapshot(active, digest, { startEventId: activeStartEventId });
            const allowed = gate.allowlist.some((item) => matchValidationItem(item, active, digest));
            if (allowed) {
              if (saved) {
                // 已有快照复用模型服务结构校验；摘要一致但结构无效时拒绝并保留原租约与绑定。
                let validated = null;
                try {
                  validated = discussionModels ? discussionModels.snapshot(active) : null;
                } catch {
                  validated = null;
                }
                if (!validated) throw new UserError('冻结模型快照格式无效，请人工处理', 409);
                const validatedDigest = computeConfigDigest(validated);
                if (!validatedDigest || validatedDigest !== digest) {
                  throw new UserError('冻结模型快照格式无效，请人工处理', 409);
                }
                cfg = validated;
                cfg.configDigest = validatedDigest;
              }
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
            if (topicRequiresAutoWorker(q) && !newAuto) continue;
            if (!gate.allowlist.some((item) => validationIdentityMatches(item, q))) continue;
            const preSource = newAuto ? classifyBatchSource(q, { queued: true }) : null;
            const committedAuto = preSource?.kind === 'auto';
            const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: q.id });
            let savedCfg = null;
            if (saved) {
              if (saved.public_id !== q.public_id) {
                if (committedAuto) throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
              } else if (committedAuto) {
                try {
                  savedCfg = discussionModels ? discussionModels.snapshot(q) : JSON.parse(saved.snapshot);
                } catch {
                  throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
                }
              } else {
                savedCfg = JSON.parse(saved.snapshot);
              }
            }
            if (committedAuto && !savedCfg) {
              throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
            }
            const candidateDigest = savedCfg ? computeConfigDigest(savedCfg) : activeDigest;
            if (committedAuto) checkAutoBatchSnapshot(q, candidateDigest, { queued: true });
            if (gate.allowlist.some((item) => matchValidationItem(item, q, candidateDigest))) {
              // 匹配成功时，仅对最终选中的任务原子创建快照并转入 discussing；已承诺续做禁止 fresh 重建。
              isResumed = Boolean(q.started_at || q.workdir);
              chosenConfig = committedAuto ? savedCfg : (savedCfg || discussionModels?.snapshot(q, { fresh: true }));
              chosenDigest = computeConfigDigest(chosenConfig);
              if (chosenConfig) chosenConfig.configDigest = chosenDigest;
              const startMeta = {};
              const queuedResumeId = autoMetaOf(q);
              chosen = transition(q.id, ['queued'], 'discussing', { started_at: now(), finished_at: null }, '开始讨论', startMeta);
              autoStartEventId = startMeta.eventId || null;
              autoFreshStart = true;
              autoResumeEventId = queuedResumeId;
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
            if (topicRequiresAutoWorker(active) && !newAuto) throw autoProtocolError();
            chosen = active;
            isFresh = false;
            chosenConfig = discussionModels?.snapshot(active);
            chosenDigest = computeConfigDigest(chosenConfig);
            if (chosenConfig) chosenConfig.configDigest = chosenDigest;
            isValidation = isValidationTopic(active.id, active.public_id);
            autoStartEventId = latestStartEventId(active.id);
            autoFreshStart = false;
            const bound = autoStartEventId
              ? db.get('SELECT resume_event_id FROM topic_r4_attempts WHERE topic_id = :id AND start_event_id = :sid', { id: active.id, sid: autoStartEventId })
              : null;
            autoResumeEventId = bound ? bound.resume_event_id : null;
            checkAutoBatchSnapshot(active, chosenDigest, { startEventId: autoStartEventId });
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
            if (topicRequiresAutoWorker(next) && !newAuto) continue;
            const preSource = newAuto ? classifyBatchSource(next, { queued: true }) : null;
            const committedAuto = preSource?.kind === 'auto';
            const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: next.id });
            let savedCfg = null;
            if (saved) {
              if (saved.public_id !== next.public_id) {
                if (committedAuto) throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
              } else if (committedAuto) {
                try {
                  savedCfg = discussionModels ? discussionModels.snapshot(next) : JSON.parse(saved.snapshot);
                } catch {
                  throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
                }
              } else {
                savedCfg = JSON.parse(saved.snapshot);
              }
            }
            if (committedAuto && !savedCfg) {
              throw new UserError('已承诺的自动续修缺少匹配的冻结模型快照，请人工处理', 409);
            }
            isResumed = resumed;
            chosenConfig = committedAuto ? savedCfg : discussionModels?.snapshot(next, { fresh: !resumed });
            chosenDigest = computeConfigDigest(chosenConfig);
            if (chosenConfig) chosenConfig.configDigest = chosenDigest;
            if (committedAuto) checkAutoBatchSnapshot(next, chosenDigest, { queued: true });
            const startMeta = {};
            const queuedResumeId = autoMetaOf(next);
            chosen = transition(next.id, ['queued'], 'discussing', { started_at: now(), finished_at: null }, '开始讨论', startMeta);
            autoStartEventId = startMeta.eventId || null;
            autoFreshStart = true;
            autoResumeEventId = queuedResumeId;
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
        const pre = claimPreResearch(chosen);
        if (!pre.ok) {
          abortBrokenPreResearchTopic(chosen);
          chosen = null;
          continue;
        }
        preResearch = pre.value;
        break;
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

      const autoR4 = prepareAutoR4Binding({
        topic: chosen, config: chosenConfig, startEventId: autoStartEventId, freshStart: autoFreshStart,
        resumeEventId: autoResumeEventId, configDigest: chosenDigest, leaseToken,
        generation: gate.maintenanceGeneration, isValidation, workerSupports: newAuto, tracking: newTracking,
      });

      const claimedTopic = autoR4 ? { ...chosen, autoR4 } : { ...chosen };
      if (preResearch) claimedTopic.preResearch = preResearch;
      return {
        topic: claimedTopic,
        preResearch,
        fresh: isFresh,
        resumed: isResumed,
        validation: isValidation,
        validationRunId: gate.validationRunId,
        maintenanceGeneration: gate.maintenanceGeneration,
        leaseToken,
        modelConfig: chosenConfig,
        autoR4,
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

  function attemptSourceFinalReview(attempt) {
    if (!isPlainObject(attempt)) return false;
    const sources = [];
    if (hasOwn(attempt, 'source')) sources.push(attempt.source);
    for (const key of ['evidence', 'facts']) {
      const container = attempt[key];
      if (isPlainObject(container) && hasOwn(container, 'source')) sources.push(container.source);
    }
    // 准入一致性校验由 validateR4Evidence 负责；这里只提取历史排除信号，
    // 任一受支持的别名显式为 true 或明示 final-review 即保守持久化（含别名冲突载荷）。
    const anyAliasTrue = (raw, names) => names.some((name) => hasOwn(raw, name) && raw[name] === true);
    const anyAliasFinalReview = (raw, names) => names.some((name) => hasOwn(raw, name) && raw[name] === 'final-review');
    return sources.some((raw) => {
      if (!isPlainObject(raw)) return false;
      if (anyAliasTrue(raw, ['previousFinalQueuedAt', 'hasPreviousFinalQueuedAt'])) return true;
      if (raw.finalReview === true) return true;
      if (anyAliasTrue(raw, ['finalCouncilHit', 'final_council_hit'])) return true;
      if (anyAliasFinalReview(raw, ['kind', 'sourceKind'])) return true;
      if (raw.reviewSource === 'final-review') return true;
      if (isPlainObject(raw.review) && raw.review.source === 'final-review') return true;
      return false;
    });
  }

  function reviewBlockedEvent(topicId, reviewFailure, { sourceFinalReview = false, fallbackStage = null } = {}) {
    const failureStage = reviewFailure?.stage === 'r4' || reviewFailure?.stage === 'r3' ? reviewFailure.stage : null;
    if (!failureStage && !(sourceFinalReview && fallbackStage)) return;
    const stage = failureStage || fallbackStage;
    const finalReview = reviewFailureFinalReview(reviewFailure) || sourceFinalReview;
    const strong = Array.isArray(reviewFailure?.strongObjections) ? reviewFailure.strongObjections.filter(
      (o) => ['verifier', 'skeptic'].includes(o?.seat) && ['REVISE', 'REJECT', 'BLOCK'].includes(o?.verdict)
    ).slice(0, 5).map(({ seat, verdict }) => ({ seat, verdict })) : [];
    const issues = Array.isArray(reviewFailure?.issues)
      ? reviewFailure.issues.filter((x) => typeof x === 'string').slice(0, 5).map((x) => x.slice(0, 240))
      : [];
    const count = reviewFailure?.approvingOrigins;
    event(topicId, { kind: 'review-blocked', stage, internal: true, message: JSON.stringify({
      stage,
      ...(finalReview ? { source: 'final-review' } : {}),
      approvingOrigins: Number.isInteger(count) && count >= 0 && count <= 5 ? count : null,
      strongObjections: strong, issues, substantive: reviewFailure?.substantive === true,
    }) });
  }

  function nextQueuedTimestamp(topic) {
    const nowIso = now();
    const nowMs = Date.parse(nowIso);
    const queuedRows = db.all("SELECT queued_at FROM topics WHERE status = 'queued' AND queued_at IS NOT NULL");
    const queuedMs = queuedRows.map((r) => Date.parse(r.queued_at)).filter((x) => Number.isFinite(x));
    const ownMs = Date.parse(topic.queued_at);
    const candidates = [nowMs];
    if (queuedMs.length) candidates.push(Math.max(...queuedMs) + 1);
    if (Number.isFinite(ownMs)) candidates.push(ownMs + 1);
    return new Date(Math.max(...candidates)).toISOString();
  }

  function clearedAutoProgress(raw, forIso) {
    if (!raw) return raw;
    let progress;
    try { progress = JSON.parse(raw); } catch { return raw; }
    if (!isPlainObject(progress)) return raw;
    progress.activity = null;
    progress.waiting = null;
    progress.current = null;
    delete progress.failed;
    if (Array.isArray(progress.stages)) {
      progress.stages = progress.stages.map((stage) => {
        if (!isPlainObject(stage) || !['r4', 'rev4', 'final', 'resume-r4'].includes(stage.key)) return stage;
        if (['done', 'failed', 'running', 'waiting', 'paused'].includes(stage.status)) {
          const next = { ...stage, status: 'pending' };
          delete next.summary;
          return next;
        }
        return stage;
      });
    }
    progress.updated_at = forIso;
    return JSON.stringify(progress);
  }

  const REVIEW_PROGRESS_ORDER = ['r1', 'draft', 'r2', 'rev2', 'r3', 'rev3', 'r4', 'rev4', 'final'];

  function failedReviewProgress(raw, failedStage, forIso) {
    if (!raw) return raw;
    let progress;
    try { progress = JSON.parse(raw); } catch { return raw; }
    if (!isPlainObject(progress)) return raw;
    progress.activity = null;
    progress.waiting = null;
    progress.current = null;
    progress.failed = failedStage;
    const failedIndex = REVIEW_PROGRESS_ORDER.indexOf(failedStage);
    if (Array.isArray(progress.stages)) {
      progress.stages = progress.stages.map((stage) => {
        if (!isPlainObject(stage)) return stage;
        if (stage.key === failedStage) {
          const next = { ...stage, status: 'failed' };
          delete next.summary;
          return next;
        }
        const stageIndex = REVIEW_PROGRESS_ORDER.indexOf(stage.key);
        if (failedIndex >= 0 && stageIndex > failedIndex && stage.status !== 'pending') {
          const next = { ...stage, status: 'pending' };
          delete next.summary;
          return next;
        }
        return stage;
      });
    }
    progress.updated_at = forIso;
    return JSON.stringify(progress);
  }

  function failedR4Progress(raw, forIso) {
    return failedReviewProgress(raw, 'r4', forIso);
  }

  // 普通 /fail 可以携带历史复审意见。只有本轮进度与复审阶段相符时才补偿丢失的 /report。
  function canRestoreReviewFailure(topic, stage) {
    let progress;
    try { progress = JSON.parse(topic.progress || '{}'); } catch { return false; }
    if (!isPlainObject(progress)) return false;
    if ([progress.failed, progress.current].some((key) => key && key !== stage)) return false;
    if (Array.isArray(progress.stages) && progress.stages.some((item) => isPlainObject(item)
      && (item.key === stage ? item.status === 'pending'
        : ['failed', 'running', 'waiting', 'paused'].includes(item.status)))) return false;

    // 续修刚完成时 current 已清空，空转检查仍属于 resume-r4。
    const latest = db.get(`SELECT stage FROM topic_events WHERE topic_id = :id AND id > :start
      AND kind IN ('stage', 'error') AND stage IS NOT NULL AND stage <> ''
      ORDER BY id DESC LIMIT 1`, { id: topic.id, start: latestStartEventId(topic.id) ?? 0 });
    return latest?.stage !== 'resume-r4';
  }

  function fail(id, message, { generation, leaseToken, reviewFailure, r4Attempt, businessPayload } = {}) {
    const gate = getMaintenanceGate();
    if (gate.mode === 'maintenance') {
      throw new UserError('系统维护中，禁止提交任务失败状态', 503);
    }

    const t = get(id);
    if (!t) throw new UserError('议题不存在', 404);

    if (r4Attempt === undefined || r4Attempt === null) {
      return db.tx(() => {
        const gateNow = getMaintenanceGate();
        if (gateNow.mode === 'maintenance') throw new UserError('系统维护中，禁止提交任务失败状态', 503);
        const cur = get(id);
        if (!cur) throw new UserError('议题不存在', 404);
        // 强制要求并严格验证维护代际、非空租约 token、topic/publicId 和有效租约
        if (generation === undefined || generation === null || !leaseToken || typeof leaseToken !== 'string') {
          throw new UserError('缺少任务维护代际或租约凭证', 409);
        }
        const lease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id = :id AND public_id = :pid', {
          id: cur.id, pid: cur.public_id,
        });
        if (!lease) throw new UserError('未找到有效的任务执行租约', 409);
        if (lease.lease_token !== leaseToken) throw new UserError('任务租约不匹配', 409);
        if (gateNow.mode === 'validation') {
          const cfg = db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id = :id', { id: cur.id });
          const targetDigest = cfg ? computeConfigDigest(JSON.parse(cfg.snapshot)) : lease.config_digest;
          const isAllowed = cur.kind === 'interpretation'
            ? interpretationValidationAllowed(cur, gateNow.allowlist)
            : gateNow.allowlist?.some((item) => matchValidationItem(item, cur, targetDigest));
          if (!isAllowed) throw new UserError('系统处于封闭验收状态，非白名单议题禁止提交任务状态', 503);
        }
        if (lease.generation !== gateNow.maintenanceGeneration || Number(generation) !== gateNow.maintenanceGeneration) {
          throw new UserError('任务所属维护代际已过期', 409);
        }
        const isValidation = isValidationTopic(cur.id, cur.public_id) || lease.is_validation === 1 || gateNow.mode === 'validation';
        const failureStage = isPlainObject(reviewFailure) && (reviewFailure.stage === 'r4' || reviewFailure.stage === 'r3')
          ? reviewFailure.stage : null;
        const failedAt = now();
        let failedProgress = null;
        let errorStage = null;
        if (failureStage && !reviewFailureFinalReview(reviewFailure) && canRestoreReviewFailure(cur, failureStage)) {
          failedProgress = failedReviewProgress(cur.progress, failureStage, failedAt);
          errorStage = failureStage;
        }
        const res = transition(cur.id, ['discussing'], 'failed', {
          finished_at: failedAt,
          ...(failedProgress !== null ? { progress: failedProgress } : {}),
        }, '讨论中断，等待管理员处理');
        if (message) event(cur.id, { kind: 'error', ...(errorStage ? { stage: errorStage } : {}), message, internal: true });
        reviewBlockedEvent(cur.id, reviewFailure);
        res.validation = isValidation;
        return res;
      });
    }

    // 新协议：第一优先级核对协议外壳与已结算回执（之后才检查当前租约）。
    const shellInvalid = () => {
      console.warn('topic-r4: 拒绝身份缺失或冲突的第四轮自动续修请求（不输出请求内容）');
      throw new UserError('第四轮自动续修请求身份无效或已过期', 409);
    };
    const shell = r4Attempt;
    if (!isPlainObject(shell) || shell.version !== R4_AUTO_PROTOCOL
        || !Number.isInteger(shell.topicId) || shell.topicId !== Number(t.id)
        || typeof shell.publicId !== 'string' || shell.publicId !== t.public_id
        || !Number.isInteger(shell.startEventId) || shell.startEventId < 1
        || !(shell.resumeEventId === null || (Number.isInteger(shell.resumeEventId) && shell.resumeEventId >= 1))
        || typeof shell.attemptId !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(shell.attemptId)
        || typeof shell.archiveDigest !== 'string' || !R4_HEX64.test(shell.archiveDigest)
        || typeof shell.configDigest !== 'string' || !R4_HEX64.test(shell.configDigest)
        || shell.stage !== 'r4') {
      shellInvalid();
    }
    const digestInput = isPlainObject(businessPayload)
      ? businessPayload
      : {
          ...(hasOwn({ message }, 'message') ? { message: message ?? '' } : {}),
          ...(reviewFailure !== undefined ? { reviewFailure } : {}),
          r4Attempt: shell,
        };
    const resultDigest = sha256(canonicalValue(digestInput));

    return db.tx(() => {
      const gateNow = getMaintenanceGate();
      if (gateNow.mode === 'maintenance') throw new UserError('系统维护中，禁止提交任务失败状态', 503);
      const cur = get(id);
      if (!cur) throw new UserError('议题不存在', 404);
      if (cur.public_id !== shell.publicId) shellInvalid();

      const settled = db.get(`SELECT * FROM topic_r4_attempts
        WHERE topic_id = :id AND attempt_id = :aid AND outcome IS NOT NULL`, { id: cur.id, aid: shell.attemptId });
      if (settled) {
        if (settled.public_id !== cur.public_id || settled.result_digest !== resultDigest
            || settled.archive_digest !== shell.archiveDigest || Number(settled.start_event_id) !== shell.startEventId
            || (settled.resume_event_id === null ? null : Number(settled.resume_event_id)) !== shell.resumeEventId
            || settled.config_digest !== shell.configDigest
            || Number(settled.resubmits || 0) !== (Number(cur.resubmits) || 0)
            || Number(settled.generation) !== Number(generation)
            || settled.lease_hash !== sha256(String(leaseToken || ''))) {
          throw new UserError('同一尝试标识与历史第四轮自动续修结果或凭证不一致', 409);
        }
        const replay = get(cur.id) || cur;
        return {
          ...replay,
          status: settled.outcome === 'queued' ? 'queued' : 'failed',
          validation: true,
          firstFailed: false,
          replayed: true,
          outcome: settled.outcome,
          attemptId: shell.attemptId,
          reason: settled.reason,
          ...(settled.outcome === 'queued' ? { autoNo: settled.auto_no, resumeId: settled.next_resume_id } : {}),
        };
      }
      const archiveConflict = db.get(`SELECT 1 AS x FROM topic_r4_attempts
        WHERE topic_id = :id AND archive_digest = :ad AND (attempt_id IS NULL OR attempt_id <> :aid)`, {
        id: cur.id, ad: shell.archiveDigest, aid: shell.attemptId,
      });
      if (archiveConflict) throw new UserError('该第四轮归档已被其他批次或尝试消费，不能换键重复提交', 409);

      // 第二优先级：当前 discussing、租约、代际、批次绑定、冻结快照与配置摘要。
      if (generation === undefined || generation === null || !leaseToken || typeof leaseToken !== 'string') {
        throw new UserError('缺少任务维护代际或租约凭证', 409);
      }
      const lease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id = :id AND public_id = :pid', {
        id: cur.id, pid: cur.public_id,
      });
      if (!lease) throw new UserError('未找到有效的任务执行租约', 409);
      if (lease.lease_token !== leaseToken) throw new UserError('任务租约不匹配', 409);
      if (gateNow.mode === 'validation') {
        const cfg = db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id = :id', { id: cur.id });
        const targetDigest = cfg ? computeConfigDigest(JSON.parse(cfg.snapshot)) : lease.config_digest;
        const isAllowed = gateNow.allowlist?.some((item) => matchValidationItem(item, cur, targetDigest));
        if (!isAllowed) throw new UserError('系统处于封闭验收状态，非白名单议题禁止提交任务状态', 503);
      }
      if (lease.generation !== gateNow.maintenanceGeneration || Number(generation) !== gateNow.maintenanceGeneration) {
        throw new UserError('任务所属维护代际已过期', 409);
      }
      if (cur.status !== 'discussing') {
        throw new UserError(`议题当前状态为“${TOPIC_STATUS[cur.status]}”，不能提交讨论结果`, 409);
      }
      const startEventId = latestStartEventId(cur.id);
      if (!startEventId || Number(startEventId) !== shell.startEventId) shellInvalid();
      const binding = db.get('SELECT * FROM topic_r4_attempts WHERE topic_id = :id AND start_event_id = :sid', {
        id: cur.id, sid: startEventId,
      });
      if (!binding) shellInvalid();
      if (binding.outcome !== null) throw new UserError('该第四轮开始批次已经结算，不能再次提交', 409);
      if (binding.public_id !== cur.public_id
          || Number(binding.resubmits || 0) !== (Number(cur.resubmits) || 0)
          || (binding.queued_at || null) !== (cur.queued_at || null)
          || (binding.resume_event_id === null ? null : Number(binding.resume_event_id)) !== shell.resumeEventId
          || binding.config_digest !== shell.configDigest
          || Number(binding.generation) !== Number(generation)
          || binding.lease_hash !== sha256(String(leaseToken))) {
        shellInvalid();
      }
      const cfgRow = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: cur.id });
      if (!cfgRow || cfgRow.public_id !== cur.public_id) shellInvalid();
      let snapshot;
      try { snapshot = JSON.parse(cfgRow.snapshot); } catch { shellInvalid(); }
      const snapshotDigest = computeConfigDigest(snapshot);
      if (!snapshotDigest || snapshotDigest !== shell.configDigest || lease.config_digest !== snapshotDigest) {
        throw new UserError('第四轮自动续修配置摘要与冻结快照不一致', 409);
      }

      // 第三优先级：当前有效提交重算来源、证据与预算；不满足沿原失败路径转人工并写失败回执。
      const isValidation = isValidationTopic(cur.id, cur.public_id) || lease.is_validation === 1 || gateNow.mode === 'validation';
      const sourceInfo = classifyBatchSource(cur, {
        startEventId, queued: false, resumeEventIdHint: shell.resumeEventId,
      });
      const expectedSource = {
        kind: sourceInfo.kind, eventId: sourceInfo.eventId ?? null,
        previousFinalQueuedAt: Boolean(sourceInfo.previousFinalQueuedAt), reviewSource: sourceInfo.reviewSource ?? null,
        finalReview: Boolean(sourceInfo.finalReview), strategySwitch: Boolean(sourceInfo.strategySwitch),
        legacy: Boolean(sourceInfo.legacy),
      };
      const requestFinalReview = reviewFailureFinalReview(reviewFailure);
      let assessment = validateR4Evidence({
        attempt: shell, topic: cur, snapshot, configDigest: snapshotDigest,
        gateMode: gateNow.mode, validation: isValidation, expectedSource, requestFinalReview,
      });
      const used = autoUsedCount(cur.id);
      const gray = autoR4TopicSet.has(cur.public_id);
      if (assessment.ok && (!gray || used >= 2)) {
        assessment = { ok: false, reason: R4_ATTEMPT_REASONS.BUDGET };
      }
      if (assessment.ok && sourceInfo.kind && !R4_SUPPORTED_SOURCES.has(sourceInfo.kind)) {
        assessment = { ok: false, reason: R4_ATTEMPT_REASONS.SOURCE };
      }

      if (assessment.ok) {
        const nextAutoNo = used + 1;
        const nextQueuedAt = nextQueuedTimestamp(cur);
        const nextProgress = clearedAutoProgress(cur.progress, nextQueuedAt);
        const queuedTopic = transition(cur.id, ['discussing'], 'queued', {
          queued_at: nextQueuedAt, finished_at: null, progress: nextProgress,
        });
        const resumeId = event(cur.id, {
          kind: 'resume', internal: true, message: JSON.stringify({
            queuedAt: nextQueuedAt, note: '', mode: 'auto', stage: 'r4', revise: true,
            review: assessment.review, parentAttemptId: shell.attemptId, autoNo: nextAutoNo,
            reason: R4_AUTO_SUCCESS_REASON,
          }),
        });
        const updated = db.run(`UPDATE topic_r4_attempts SET
            attempt_id = :aid, archive_digest = :ad, result_digest = :rd, outcome = 'queued',
            reason = :reason, settled_at = :now, auto_no = :auto_no, next_resume_id = :rid,
            next_queued_at = :nq, config_digest = :cd, generation = :gen, lease_hash = :lh, updated_at = :now
          WHERE topic_id = :id AND start_event_id = :sid AND outcome IS NULL`, {
          aid: shell.attemptId, ad: shell.archiveDigest, rd: resultDigest, reason: R4_AUTO_SUCCESS_REASON,
          now: now(), auto_no: nextAutoNo, rid: resumeId, nq: nextQueuedAt,
          cd: snapshotDigest, gen: gateNow.maintenanceGeneration, lh: sha256(leaseToken),
          id: cur.id, sid: startEventId,
        });
        if (Number(updated.changes) !== 1) throw new Error('第四轮自动续修结算写入未命中');
        const deleted = db.run(`DELETE FROM topic_execution_leases
          WHERE topic_id = :id AND public_id = :pid AND generation = :gen AND lease_token = :token`, {
          id: cur.id, pid: cur.public_id, gen: gateNow.maintenanceGeneration, token: leaseToken,
        });
        if (Number(deleted.changes) !== 1) throw new Error('第四轮自动续修释放原租约失败');
        audit('system', 'topic.auto_requeue', cur.public_id, {
          autoNo: nextAutoNo, reason: R4_AUTO_SUCCESS_REASON, resumeEventId: resumeId,
          startEventId, attemptId: shell.attemptId, archiveDigest: shell.archiveDigest,
        });
        return {
          ...(get(cur.id) || queuedTopic),
          status: 'queued', validation: isValidation, firstFailed: false,
          replayed: false, outcome: 'queued', attemptId: shell.attemptId,
          reason: R4_AUTO_SUCCESS_REASON, autoNo: nextAutoNo, resumeId,
        };
      }

      const failedAt = now();
      const failedProgress = failedR4Progress(cur.progress, failedAt);
      const failed = transition(cur.id, ['discussing'], 'failed', { finished_at: failedAt, progress: failedProgress }, '讨论中断，等待管理员处理');
      if (message) event(cur.id, { kind: 'error', stage: 'r4', message, internal: true });
      reviewBlockedEvent(cur.id, reviewFailure, {
        sourceFinalReview: attemptSourceFinalReview(shell), fallbackStage: 'r4',
      });
      const settledFailed = db.run(`UPDATE topic_r4_attempts SET
          attempt_id = :aid, archive_digest = :ad, result_digest = :rd, outcome = 'failed',
          reason = :reason, settled_at = :now, updated_at = :now
        WHERE topic_id = :id AND start_event_id = :sid AND outcome IS NULL`, {
        aid: shell.attemptId, ad: shell.archiveDigest, rd: resultDigest, reason: assessment.reason,
        now: now(), id: cur.id, sid: startEventId,
      });
      if (Number(settledFailed.changes) !== 1) throw new Error('第四轮自动续修失败回执写入未命中');
      return {
        ...failed, validation: isValidation, firstFailed: true, replayed: false,
        outcome: 'failed', attemptId: shell.attemptId, reason: assessment.reason,
      };
    });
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
        db.run('DELETE FROM topic_r4_attempts WHERE topic_id = :id', { id: item.id });
        db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: item.id });
        db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: item.id });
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
        db.run('DELETE FROM topic_r4_attempts WHERE topic_id = :id', { id: t.id });
        db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: t.id });
        db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: t.id });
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
    listPublic, pendingCount, queuePosition, queueBusy, listAdmin, counts, approve, getPreResearch, reject, resubmit, withdraw, revisions, cancel, requeue, resumeGuidance, remove,
    claim, report, complete, fail, linkReport, byReport, purgeUnverified, purgeRejected, createReportReview, latestReviews,
    inheritedReportType,
    isOpen, setOpen,
    setPublicVisible,
    getMaintenanceGate, setMaintenanceGate, isMaintenanceBlocked,
    isValidationTopic, recordValidationTopic,
    r4Attempts: attemptsForTopic,
    autoR4UsedCount: autoUsedCount,
    autoR4SourceForTopic: (topic, opts = {}) => {
      const cur = typeof topic === 'object' ? topic : get(topic);
      return cur ? classifyBatchSource(cur, opts) : null;
    },
  };
}
