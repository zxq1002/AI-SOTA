// 三工具评审因外部额度/瞬态波动中断后的自动退避续跑回归测试（Issue #306）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ARCHIVE_STATE_PREFIX,
  classifyReviewerFailure,
  computeReviewPauseState,
  findLatestArchiveState,
  parseArchiveStateMarkers,
  parseQuotaResetTime,
  parseUpstreamDispatchMarkers,
  renderArchiveStateMarker,
  renderManagedMarker,
  renderUpstreamDispatchMarker,
  resolveReviewAutoResumeConfig,
} from '../scripts/ci/tri-agent-lib.mjs';
import { archive, prepare } from '../scripts/ci/tri-agent-control.mjs';
import { resumePausedReviews, DISPATCH_CONFIRM_GRACE_MS } from '../scripts/ci/tri-agent-auto.mjs';
import { notifyAutomation } from '../scripts/ci/tri-agent-notify.mjs';
import { GitHubApiError } from '../scripts/ci/tri-agent-lib.mjs';

const REPO = 'zxq1002/AI-SOTA';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const BASE_SHA = '1'.repeat(40);
const NOW_MS = Date.parse('2026-12-23T10:00:00.000Z');
const BASE_CONFIG = JSON.parse(readFileSync(new URL('../.github/tri-agent.json', import.meta.url), 'utf8'));

function withEnv(t, entries) {
  const prev = {};
  for (const [k, v] of Object.entries(entries)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function botComment(id, body, createdAt = '2026-12-23T09:00:00.000Z') {
  return {
    id,
    user: { type: 'Bot', login: 'github-actions[bot]' },
    issue_url: `https://api.github.com/repos/${REPO}/issues/306`,
    created_at: createdAt,
    body,
  };
}

function makeManagedPr({
  number = 306,
  issueNumber = 299,
  phase = 'code',
  builder = 'opencode',
  branch = 'fix/issue-299-demo',
  planPath = null,
  sha = SHA_A,
  state = 'open',
  draft = false,
  headRepo = REPO,
  reviewMinRunId = null,
  reviewMinRunAttempt = null,
} = {}) {
  const marker = renderManagedMarker({
    schema: 1,
    pr_number: number,
    issue_number: issueNumber,
    phase,
    builder,
    branch,
    plan_path: planPath,
    ...(reviewMinRunId ? { review_min_run_id: reviewMinRunId, review_min_run_attempt: reviewMinRunAttempt || 1 } : {}),
  });
  return {
    number,
    state,
    draft,
    body: `${marker}\n\nRelates to #${issueNumber}`,
    head: { ref: branch, sha, repo: { full_name: headRepo } },
    base: { ref: 'main', sha: BASE_SHA, repo: { full_name: REPO } },
  };
}

function makeReceipt(overrides = {}) {
  return {
    schema: 2,
    pr_number: 306,
    issue_number: 299,
    phase: 'code',
    checked_out_sha: SHA_A,
    builder: 'opencode',
    reviewer: 'codex',
    verdict: 'APPROVE',
    blocking: [],
    suggestions: [],
    run_id: 9001,
    run_attempt: 1,
    ...overrides,
  };
}

test('resolveReviewAutoResumeConfig 与逐 Reviewer 异常分类及重置时间解析', () => {
  const cfg = resolveReviewAutoResumeConfig(BASE_CONFIG);
  assert.deepEqual(cfg, {
    enabled: true,
    max_retries: 3,
    transient_backoff_minutes: [30, 60, 120],
    quota_backoff_minutes: [60, 120, 300],
  });

  // 缺省配置回退默认值，显式 disabled 保持关闭
  assert.equal(resolveReviewAutoResumeConfig({}).enabled, true);
  assert.equal(resolveReviewAutoResumeConfig({ automation: { review_auto_resume: { enabled: false } } }).enabled, false);

  // 明确外部重置时间解析（ISO UTC / HTTP-date / 相对秒数 / 相对时长）
  assert.equal(
    parseQuotaResetTime('error: rate limit exceeded, resets at 2026-12-23T11:30:00Z', NOW_MS),
    '2026-12-23T11:30:00.000Z',
  );
  assert.equal(
    parseQuotaResetTime('error: try again at 2026-12-23 12:15:00 UTC', NOW_MS),
    '2026-12-23T12:15:00.000Z',
  );
  assert.equal(
    parseQuotaResetTime('Retry-After: Wed, 23 Dec 2026 11:00:00 GMT', NOW_MS),
    '2026-12-23T11:00:00.000Z',
  );
  assert.equal(
    parseQuotaResetTime('Retry-After: 5400', NOW_MS),
    '2026-12-23T11:30:00.000Z',
  );
  assert.equal(
    parseQuotaResetTime('error: usage limit reached, resets in 1h 30m', NOW_MS),
    '2026-12-23T11:30:00.000Z',
  );
  // 模糊无时区本地时间或超过 24h 的时间返回 null
  assert.equal(parseQuotaResetTime('resets at 5:00 PM', NOW_MS), null);
  assert.equal(parseQuotaResetTime('resets at 2026-12-25T11:30:00Z', NOW_MS), null);
  assert.equal(parseQuotaResetTime('resets at 2026-12-23T09:00:00Z', NOW_MS), null);

  // 五类错误严格优先级判定
  assert.deepEqual(
    classifyReviewerFailure({ agent: 'codex', exitCode: 10, logText: 'error: rate limit 429', nowMs: NOW_MS }),
    { category: 'auth_error', retryable: false, reset_at_utc: null },
  );
  assert.deepEqual(
    classifyReviewerFailure({ agent: 'codex', exitCode: 11, logText: 'error: quota exceeded, resets in 2h', nowMs: NOW_MS }),
    { category: 'quota_exhausted', retryable: true, reset_at_utc: '2026-12-23T12:00:00.000Z' },
  );
  assert.deepEqual(
    classifyReviewerFailure({
      agent: 'antigravity',
      exitCode: 1,
      logText: `${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: '403 forbidden: organization restricted' } })}\n`,
      nowMs: NOW_MS,
    }),
    { category: 'permission_error', retryable: false, reset_at_utc: null },
  );
  assert.deepEqual(
    classifyReviewerFailure({ agent: 'codex', exitCode: 1, logText: 'error: HTTP 503 service unavailable', nowMs: NOW_MS }),
    { category: 'transient_error', retryable: true, reset_at_utc: null },
  );
  assert.deepEqual(
    classifyReviewerFailure({ agent: 'codex', exitCode: 124, logText: '', nowMs: NOW_MS }),
    { category: 'transient_error', retryable: true, reset_at_utc: null },
  );
  assert.deepEqual(
    classifyReviewerFailure({ agent: 'codex', exitCode: 1, logText: 'error: something unexpected happened', nowMs: NOW_MS }),
    { category: 'other', retryable: false, reset_at_utc: null },
  );
  // 工作区脏/HEAD 变更/无效回执一律 other 不自动重试
  for (const reason of ['worktree_dirty', 'head_changed', 'invalid_receipt']) {
    assert.deepEqual(
      classifyReviewerFailure({ agent: 'codex', exitCode: 0, logText: 'quota exceeded', reason, nowMs: NOW_MS }),
      { category: 'other', retryable: false, reset_at_utc: null },
    );
  }
  // Codex 源码正文出现 429/quota 但 error: 行不含时不误判
  assert.equal(
    classifyReviewerFailure({
      agent: 'codex',
      exitCode: 1,
      logText: 'const err = "quota exceeded 429";\nerror: unexpected EOF in parser\n',
      nowMs: NOW_MS,
    }).category,
    'other',
  );
});

test('分级退避计算：瞬态 30m→60m→120m、额度 1h→2h→5h、明确重置时间优先、双缺失取较晚与独立错误隔离', () => {
  const transientWaits = [0, 1, 2].map((count) => {
    const state = computeReviewPauseState({
      prNumber: 306,
      headSha: SHA_A,
      missingReviewers: ['codex'],
      reviewerErrors: { codex: 'transient_error' },
      autoRetryCount: count,
      config: BASE_CONFIG,
      nowMs: NOW_MS,
    });
    assert.equal(state.retryable, true);
    assert.equal(state.exhausted, false);
    return (Date.parse(state.markerPayload.next_retry_after_utc) - NOW_MS) / 60_000;
  });
  assert.deepEqual(transientWaits, [30, 60, 120]);

  const quotaWaits = [0, 1, 2].map((count) => {
    const state = computeReviewPauseState({
      prNumber: 306,
      headSha: SHA_A,
      missingReviewers: ['codex'],
      reviewerErrors: { codex: 'quota_exhausted' },
      autoRetryCount: count,
      config: BASE_CONFIG,
      nowMs: NOW_MS,
    });
    return (Date.parse(state.markerPayload.next_retry_after_utc) - NOW_MS) / 60_000;
  });
  assert.deepEqual(quotaWaits, [60, 120, 300]);

  // 明确重置时间优先于默认退避阶梯
  const explicit = computeReviewPauseState({
    prNumber: 306,
    headSha: SHA_A,
    reviewEpoch: '501.2',
    missingReviewers: ['codex'],
    reviewerErrors: { codex: 'quota_exhausted' },
    resetAtByReviewer: { codex: '2026-12-23T12:45:00.000Z' },
    autoRetryCount: 0,
    config: BASE_CONFIG,
    nowMs: NOW_MS,
  });
  assert.equal(explicit.markerPayload.next_retry_after_utc, '2026-12-23T12:45:00.000Z');
  assert.equal(explicit.markerPayload.review_epoch, '501.2');

  // 双缺失：一方瞬态(30m) + 一方额度(60m) 取较晚时间
  const mixedRetryable = computeReviewPauseState({
    prNumber: 306,
    headSha: SHA_A,
    missingReviewers: ['codex', 'antigravity'],
    reviewerErrors: { codex: 'quota_exhausted', antigravity: 'transient_error' },
    autoRetryCount: 0,
    config: BASE_CONFIG,
    nowMs: NOW_MS,
  });
  assert.equal(mixedRetryable.retryable, true);
  assert.equal((Date.parse(mixedRetryable.markerPayload.next_retry_after_utc) - NOW_MS) / 60_000, 60);

  // 独立分类隔离：一方 quota_exhausted + 一方 auth_error/permission_error/other 时绝不连带自动续跑
  for (const fatal of ['auth_error', 'permission_error', 'other']) {
    const blocked = computeReviewPauseState({
      prNumber: 306,
      headSha: SHA_A,
      missingReviewers: ['codex', 'antigravity'],
      reviewerErrors: { codex: 'quota_exhausted', antigravity: fatal },
      autoRetryCount: 0,
      config: BASE_CONFIG,
      nowMs: NOW_MS,
    });
    assert.equal(blocked.retryable, false);
    assert.equal(blocked.exhausted, false);
    assert.equal(blocked.markerPayload.next_retry_after_utc, null);
    assert.deepEqual(blocked.nonRetryableReviewers, ['antigravity']);
  }

  // 达到上限 3 次时硬停，next_retry_after_utc 为 null
  const exhausted = computeReviewPauseState({
    prNumber: 306,
    headSha: SHA_A,
    missingReviewers: ['codex'],
    reviewerErrors: { codex: 'quota_exhausted' },
    autoRetryCount: 3,
    config: BASE_CONFIG,
    nowMs: NOW_MS,
  });
  assert.equal(exhausted.retryable, true);
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.markerPayload.next_retry_after_utc, null);
});

test('归档隐藏状态标记：渲染/解析/损坏 Fail-Closed 与 classify-review-error CLI', (t) => {
  const payload = {
    schema: 1,
    status: 'paused',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: '888.1',
    missing_reviewers: ['codex'],
    reviewer_errors: { codex: 'quota_exhausted' },
    auto_retry_count: 1,
    next_retry_after_utc: '2026-12-23T12:00:00.000Z',
  };
  const rendered = renderArchiveStateMarker(payload);
  assert.ok(rendered.startsWith(ARCHIVE_STATE_PREFIX));
  const parsed = parseArchiveStateMarkers(`${rendered}\n## 三工具双审汇总（第 1 轮）\n`);
  assert.equal(parsed.invalidCount, 0);
  assert.deepEqual(parsed.markers, [payload]);

  // 损坏 JSON / 多标记 / 缺失字段 -> invalidCount > 0
  assert.equal(parseArchiveStateMarkers(`${ARCHIVE_STATE_PREFIX}{bad json -->`).invalidCount, 1);
  assert.equal(parseArchiveStateMarkers(`${rendered}\n${rendered}`).invalidCount, 0);
  assert.equal(findLatestArchiveState([botComment(1, `${rendered}\n${rendered}`)]).invalid, true);
  assert.equal(findLatestArchiveState([botComment(2, '## 三工具双审汇总（第 1 轮）\nlegacy')]).legacy, true);
  // 忽略非机器人评论伪造的归档标记
  const spoofed = { id: 99, user: { type: 'User', login: 'attacker' }, body: `${rendered}\n## 三工具双审汇总` };
  assert.equal(findLatestArchiveState([spoofed]).found, false);

  // CLI classify-review-error
  const dir = mkdtempSync(join(tmpdir(), 'tri-classify-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, 'raw-codex.txt.log');
  const outFile = join(dir, 'review-error-codex.json');
  writeFileSync(logFile, 'error: You have exceeded your usage limit, resets in 90m\n');
  const run = spawnSync(process.execPath, [
    'scripts/ci/tri-agent-lib.mjs',
    'classify-review-error',
    '--reviewer', 'codex',
    '--pr', '306',
    '--sha', SHA_A,
    '--run-id', '777',
    '--run-attempt', '2',
    '--exit-code', '11',
    '--log', logFile,
    '--out', outFile,
    '--now-ms', String(NOW_MS),
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const rec = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.deepEqual(rec, {
    schema: 1,
    pr_number: 306,
    checked_out_sha: SHA_A,
    run_id: 777,
    run_attempt: 2,
    reviewer: 'codex',
    exit_code: 11,
    category: 'quota_exhausted',
    retryable: true,
    reset_at_utc: '2026-12-23T11:30:00.000Z',
  });
});

test('archive：暂停写入首行结构化标记不扣减配额，超长截断不裁切标记，终态覆盖旧暂停', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ghaOut = join(dir, 'gha.out');
  withEnv(t, { GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '2', GITHUB_OUTPUT: ghaOut });

  const raw = join(dir, 'raw');
  const existing = join(dir, 'existing');
  mkdirSync(raw, { recursive: true });
  mkdirSync(existing, { recursive: true });

  // antigravity 返回含阻塞项的有效回执，codex 因额度耗尽失败且带明确重置时间
  writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify(makeReceipt({
    reviewer: 'antigravity',
    verdict: 'REQUEST_CHANGES',
    blocking: [{ location: 'src/a.js:1', detail: 'A'.repeat(200) }],
    run_id: 12345,
    run_attempt: 2,
  })));
  writeFileSync(join(raw, 'review-error-codex.json'), JSON.stringify({
    schema: 1,
    pr_number: 306,
    checked_out_sha: SHA_A,
    run_id: 12345,
    run_attempt: 2,
    reviewer: 'codex',
    exit_code: 11,
    category: 'quota_exhausted',
    retryable: true,
    reset_at_utc: '2026-12-23T12:30:00.000Z',
  }));
  const eventsFile = join(dir, 'events.jsonl');
  const commentOut = join(dir, 'comment.md');
  const summaryOut = join(dir, 'summary.json');
  const baseArgs = {
    action: 'review_pr', phase: 'code', builder: 'opencode', pr: '306', sha: SHA_A, issue: '299',
    'raw-dir': raw, 'existing-dir': existing, 'out-dir': join(dir, 'out'),
    'comment-out': commentOut, 'summary-out': summaryOut, 'revision-out': join(dir, 'revision.json'),
    'max-revisions': '2', 'revisions-used': '1', 'run-url': 'https://github.com/x/runs/12345',
    'review-run-id': '12345', 'review-run-attempt': '2',
    'review-epoch': '500.1', 'auto-retry-count': '0',
    'events-out': eventsFile,
  };
  archive(baseArgs, { now: NOW_MS, config: BASE_CONFIG, maxCommentChars: 420 });
  const comment = readFileSync(commentOut, 'utf8');
  const firstLine = comment.split('\n')[0];
  const parsed = parseArchiveStateMarkers(firstLine);
  assert.equal(parsed.invalidCount, 0);
  assert.deepEqual(parsed.markers[0], {
    schema: 1,
    status: 'paused',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: '500.1',
    missing_reviewers: ['codex'],
    reviewer_errors: { codex: 'quota_exhausted' },
    auto_retry_count: 0,
    next_retry_after_utc: '2026-12-23T12:30:00.000Z',
  });
  const summary = JSON.parse(readFileSync(summaryOut, 'utf8'));
  assert.equal(summary.paused, true);
  assert.equal(summary.revisions_used, 1);
  assert.equal(summary.auto_resume_exhausted, false);
  const events = readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const pausedEv = events.find((e) => e.event === 'review_paused');
  assert.equal(pausedEv.detail.auto_retry_count, 0);
  assert.equal(pausedEv.detail.next_retry_after_utc, '2026-12-23T12:30:00.000Z');
  assert.deepEqual(pausedEv.detail.reviewer_errors, { codex: 'quota_exhausted' });
  assert.equal(pausedEv.detail.auto_resume_exhausted, false);

  // 缺失 review-error-*.json 时回退到 raw-*.txt.log 分类
  rmSync(join(raw, 'review-error-codex.json'));
  writeFileSync(join(raw, 'raw-codex.txt.log'), 'error: HTTP 502 bad gateway\n');
  archive({ ...baseArgs, 'auto-retry-count': '1' }, { now: NOW_MS, config: BASE_CONFIG });
  const fallbackMarker = parseArchiveStateMarkers(readFileSync(commentOut, 'utf8')).markers[0];
  assert.equal(fallbackMarker.reviewer_errors.codex, 'transient_error');
  assert.equal(fallbackMarker.next_retry_after_utc, '2026-12-23T11:00:00.000Z');

  // 达到上限 3 次 -> auto_resume_exhausted=true
  archive({ ...baseArgs, 'auto-retry-count': '3' }, { now: NOW_MS, config: BASE_CONFIG });
  const exSummary = JSON.parse(readFileSync(summaryOut, 'utf8'));
  assert.equal(exSummary.auto_resume_exhausted, true);
  assert.equal(exSummary.pause_state.next_retry_after_utc, null);
  assert.match(readFileSync(ghaOut, 'utf8'), /auto_resume_exhausted<<[^\n]+\ntrue\n/);

  // 补齐 codex（APPROVE）后 -> 完整保留 antigravity 阻塞项并写出终态 revise 覆盖标记
  writeFileSync(join(raw, 'review-codex.json'), JSON.stringify(makeReceipt({
    reviewer: 'codex',
    verdict: 'APPROVE',
    blocking: [],
    run_id: 12345,
    run_attempt: 2,
  })));
  archive({ ...baseArgs, 'auto-retry-count': '1' }, { now: NOW_MS, config: BASE_CONFIG });
  const revMarker = parseArchiveStateMarkers(readFileSync(commentOut, 'utf8')).markers[0];
  assert.equal(revMarker.status, 'revise');
  assert.equal(revMarker.blocking_count, 1);
  const revReq = JSON.parse(readFileSync(join(dir, 'revision.json'), 'utf8'));
  assert.equal(revReq.blocking.length, 1);
  assert.equal(revReq.blocking[0].reviewer, 'antigravity');
});

test('prepare：部分回执含阻塞项时仅补跑缺失方并保留阻塞回执；上游 review-resume 四重校验与人工优先权', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-prep-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), JSON.stringify(BASE_CONFIG));
  const contextOut = join(dir, 'context.json');
  const existingDir = join(dir, 'existing');
  mkdirSync(existingDir, { recursive: true });

  const pauseComment = botComment(10, [
    renderArchiveStateMarker({
      schema: 1,
      status: 'paused',
      pr_number: 306,
      head_sha: SHA_A,
      review_epoch: '500.1',
      missing_reviewers: ['codex'],
      reviewer_errors: { codex: 'quota_exhausted' },
      auto_retry_count: 1,
      next_retry_after_utc: '2026-12-23T09:30:00.000Z',
    }),
    '## 三工具双审汇总（第 1 轮）',
  ].join('\n'), '2026-12-23T08:30:00.000Z');

  const dispatchMarker = renderUpstreamDispatchMarker({
    upstream_run_id: 8001,
    upstream_run_attempt: 1,
    source: 'review-resume',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: '500.1',
    retry_count: 2,
  });
  const dispatchComment = botComment(20, `resume\n\n${dispatchMarker}`, '2026-12-23T10:00:00.000Z');

  const makeApi = ({
    comments = [pauseComment],
    run = {
      id: 8001,
      run_attempt: 1,
      path: '.github/workflows/tri-agent-auto.yml',
      event: 'schedule',
      head_branch: 'main',
      repository: { full_name: REPO },
      actor: { login: 'github-actions[bot]' },
      triggering_actor: { login: 'github-actions[bot]' },
      conclusion: null,
      created_at: '2026-12-23T09:59:00.000Z',
    },
    jobs = [{ name: 'resume paused reviews', status: 'in_progress', conclusion: null }],
    receipts = {
      antigravity: {
        ok: true,
        receipt: makeReceipt({
          reviewer: 'antigravity',
          verdict: 'REQUEST_CHANGES',
          blocking: [{ location: 'src/a.js:10', detail: '必须保留既有阻塞项' }],
        }),
      },
      codex: { ok: false },
    },
  } = {}) => ({
    repo: REPO,
    async getPull() {
      return makeManagedPr({ reviewMinRunId: 500, reviewMinRunAttempt: 1 });
    },
    async getIssue() { return { number: 299, title: 'Demo', state: 'open', body: 'ok' }; },
    async getIssueComment() { return dispatchComment; },
    async listIssueComments() { return comments; },
    async getWorkflowRunFresh() { return run; },
    async listWorkflowRunAttemptJobs() { return jobs; },
    async listPullCommits() { return []; },
    async findReceipt({ reviewer }) { return receipts[reviewer] || { ok: false }; },
    async getCommit() { throw new Error('review-resume 不应强绑 tri-agent[bot] 提交作者'); },
  });

  // 1) 自动续跑正例：支持人工提交 head、保留 antigravity 的 REQUEST_CHANGES 阻塞回执、仅跑 codex、auto_retry_count=2
  withEnv(t, {
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]',
    GITHUB_OUTPUT: join(dir, 'out.txt'),
  });
  await prepare(
    { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'context-out': contextOut, 'existing-dir': existingDir },
    { api: makeApi(), upstreamRetryAttempts: 1, upstreamRetryMs: 0 },
  );
  const ctx = JSON.parse(readFileSync(contextOut, 'utf8'));
  assert.deepEqual(ctx.reviewers, ['codex']);
  assert.deepEqual(ctx.existing_reviewers, ['antigravity']);
  assert.equal(ctx.trigger_type, 'auto_review_resume');
  assert.equal(ctx.review_epoch, '500.1');
  assert.equal(ctx.auto_retry_count, 2);
  const reused = JSON.parse(readFileSync(join(existingDir, 'antigravity.json'), 'utf8'));
  assert.equal(reused.verdict, 'REQUEST_CHANGES');
  assert.equal(reused.blocking[0].detail, '必须保留既有阻塞项');

  // 2) 上游 review-resume 负向拒绝（非 schedule / 含不可重试分类 / ci_recheck=true / 非 paused 归档）
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: makeApi({ run: { ...makeApi().getWorkflowRunFresh && {}, id: 8001, run_attempt: 1, path: '.github/workflows/tri-agent-auto.yml', event: 'workflow_dispatch', head_branch: 'main', repository: { full_name: REPO }, actor: { login: 'github-actions[bot]' }, triggering_actor: { login: 'github-actions[bot]' }, conclusion: null, created_at: '2026-12-23T09:59:00.000Z' } }), upstreamRetryAttempts: 1, upstreamRetryMs: 0 },
    ),
    /schedule/,
  );
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: makeApi(), upstreamRetryAttempts: 1, upstreamRetryMs: 0 },
    ),
    /禁止启用 ci_recheck/,
  );
  const fatalPause = botComment(11, renderArchiveStateMarker({
    schema: 1, status: 'paused', pr_number: 306, head_sha: SHA_A, review_epoch: '500.1',
    missing_reviewers: ['codex'], reviewer_errors: { codex: 'auth_error' }, auto_retry_count: 1, next_retry_after_utc: null,
  }), '2026-12-23T08:30:00.000Z');
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: makeApi({ comments: [fatalPause] }), upstreamRetryAttempts: 1, upstreamRetryMs: 0 },
    ),
    /不可自动重试/,
  );

  // 3) 维护者手动优先权：冷却窗未到甚至达上限 3 次时仍可立即运行，且沿用原 auto_retry_count
  const coolingExhaustedPause = botComment(12, renderArchiveStateMarker({
    schema: 1, status: 'paused', pr_number: 306, head_sha: SHA_A, review_epoch: '500.1',
    missing_reviewers: ['codex'], reviewer_errors: { codex: 'quota_exhausted' }, auto_retry_count: 3, next_retry_after_utc: '2026-12-23T20:00:00.000Z',
  }), '2026-12-23T08:30:00.000Z');
  withEnv(t, { GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002' });
  await prepare(
    { action: 'review_pr', pr: '306', 'context-out': contextOut, 'existing-dir': existingDir },
    { api: makeApi({ comments: [coolingExhaustedPause] }) },
  );
  const manualCtx = JSON.parse(readFileSync(contextOut, 'utf8'));
  assert.equal(manualCtx.auto_retry_count, 3);
  assert.deepEqual(manualCtx.reviewers, ['codex']);

  // 4) 双方回执均齐备且维护者手动触发 review_pr 时，保持既有语义重审 REQUEST_CHANGES 方
  await prepare(
    { action: 'review_pr', pr: '306', 'context-out': contextOut, 'existing-dir': existingDir },
    {
      api: makeApi({
        comments: [],
        receipts: {
          antigravity: { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'a.js:1', detail: 'fix' }] }) },
          codex: { ok: true, receipt: makeReceipt({ reviewer: 'codex', verdict: 'APPROVE', blocking: [] }) },
        },
      }),
    },
  );
  const bothCtx = JSON.parse(readFileSync(contextOut, 'utf8'));
  assert.deepEqual(bothCtx.reviewers, ['antigravity']);
  assert.deepEqual(bothCtx.existing_reviewers, ['codex']);
});

test('resumePausedReviews：完整状态机、防重入、失效矩阵、上限硬停去重告警与 422 回滚', async () => {
  const makeSchedulerFixture = ({
    prs = [makeManagedPr()],
    commentsByPr = {},
    activeRuns = [],
    receiptsByPr = {},
    dispatchError = null,
  } = {}) => {
    const dispatched = [];
    const posted = [];
    const deleted = [];
    const alerts = [];
    const api = {
      repo: REPO,
      async request(method, path, opts) {
        if (method === 'GET' && path.includes('/pulls?state=open')) {
          return path.includes('page=1') ? prs : [];
        }
        if (method === 'GET' && path.includes('/workflows/tri-agent-dev.yml/runs?')) {
          return { workflow_runs: path.includes('page=1') ? activeRuns : [] };
        }
        if (method === 'DELETE' && path.includes('/issues/comments/')) {
          deleted.push(Number(path.split('/').pop()));
          return {};
        }
        throw new Error(`unexpected request ${method} ${path} ${JSON.stringify(opts)}`);
      },
      async getPull(n) { return prs.find((p) => p.number === n); },
      async listIssueComments(n) { return commentsByPr[n] || []; },
      async findReceipt({ prNumber, reviewer }) {
        return receiptsByPr[prNumber]?.[reviewer] || { ok: false };
      },
      async commentIssue(n, body) {
        const id = 700 + posted.length;
        const row = { id, pr: n, body, user: { type: 'Bot', login: 'github-actions[bot]' } };
        posted.push(row);
        return { id };
      },
      async dispatchWorkflow(wf, ref, inputs) {
        if (dispatchError) throw dispatchError;
        dispatched.push({ wf, ref, inputs });
      },
    };
    const alert = async (kind, pr, sha, issue, extra) => {
      alerts.push({ kind, pr, sha, issue, extra });
      return true;
    };
    return { api, alert, dispatched, posted, deleted, alerts };
  };

  const duePause = (overrides = {}) => botComment(1, renderArchiveStateMarker({
    schema: 1,
    status: 'paused',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: null,
    missing_reviewers: ['codex'],
    reviewer_errors: { codex: 'quota_exhausted' },
    auto_retry_count: 0,
    next_retry_after_utc: '2026-12-23T09:50:00.000Z',
    ...overrides,
  }));

  // 1) 无开放纳管 PR 秒级退出
  const empty = makeSchedulerFixture({ prs: [] });
  assert.equal((await resumePausedReviews({ api: empty.api, config: BASE_CONFIG, now: NOW_MS, runId: 900, runAttempt: 1 })).scanned, 0);

  // 2) TRI_AGENT_AUTO_PAUSED 与配置关闭均跳过
  const pausedFix = makeSchedulerFixture({ commentsByPr: { 306: [duePause()] } });
  assert.equal((await resumePausedReviews({ api: pausedFix.api, config: BASE_CONFIG, paused: true, now: NOW_MS, runId: 900, runAttempt: 1 })).outcome, 'skipped');
  assert.equal((await resumePausedReviews({ api: pausedFix.api, config: { automation: { review_auto_resume: { enabled: false } } }, now: NOW_MS, runId: 900, runAttempt: 1 })).outcome, 'skipped');

  // 3) 拒绝 fork / 非开放 / 草稿 PR
  const badPrs = [
    makeManagedPr({ number: 1, headRepo: 'evil/fork' }),
    makeManagedPr({ number: 2, draft: true }),
    makeManagedPr({ number: 3, state: 'closed' }),
  ];
  assert.equal((await resumePausedReviews({ api: makeSchedulerFixture({ prs: badPrs }).api, config: BASE_CONFIG, now: NOW_MS, runId: 900, runAttempt: 1 })).scanned, 0);

  // 4) 到期可恢复 PR（且另一方含 blocking > 0）成功派发唯一 review_pr，写入幂等键与 review-resume 标记
  const okFix = makeSchedulerFixture({
    commentsByPr: { 306: [duePause()] },
    receiptsByPr: {
      306: {
        antigravity: { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'x.js:1', detail: 'keep' }] }) },
        codex: { ok: false },
      },
    },
  });
  const okRes = await resumePausedReviews({ api: okFix.api, config: BASE_CONFIG, now: NOW_MS, alert: okFix.alert, runId: 900, runAttempt: 1 });
  assert.equal(okRes.dispatched.length, 1);
  assert.equal(okFix.dispatched[0].wf, 'tri-agent-dev.yml');
  assert.equal(okFix.dispatched[0].inputs.action, 'review_pr');
  assert.ok(okFix.posted[0].body.startsWith(`<!-- tri-agent-auto:review-resume:306:${SHA_A}:0:1 -->\n`));
  assert.equal(parseUpstreamDispatchMarkers(okFix.posted[0].body).markers[0].source, 'review-resume');

  // 5) 跳过矩阵：冷却窗未到 / head_sha 变更 / review_epoch 变更 / 双回执齐备(含 blocking) / 在途评审 / 幂等重入 / 非可重试错误
  const cases = [
    { name: 'backoff_active', comment: duePause({ next_retry_after_utc: '2026-12-23T10:30:00.000Z' }) },
    { name: 'stale_pause', comment: duePause({ head_sha: SHA_B }) },
    { name: 'stale_pause', comment: duePause({ review_epoch: '999.1' }) },
    {
      name: 'non_retryable_error',
      comment: duePause({ missing_reviewers: ['antigravity', 'codex'], reviewer_errors: { codex: 'quota_exhausted', antigravity: 'permission_error' } }),
    },
    {
      name: 'receipts_complete',
      comment: duePause(),
      receipts: {
        antigravity: { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'a.js:1', detail: 'bug' }] }) },
        codex: { ok: true, receipt: makeReceipt({ reviewer: 'codex', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'a.js:2', detail: 'bug2' }] }) },
      },
    },
    {
      name: 'in_flight_run',
      comment: duePause(),
      activeRuns: [{ id: 55, display_title: 'tri-agent:review_pr:issue=299:pr=306', path: '.github/workflows/tri-agent-dev.yml' }],
    },
    {
      name: 'in_flight_run',
      comment: duePause(),
      activeRuns: [{ id: 56, display_title: 'unexpected-title', path: '.github/workflows/tri-agent-dev.yml' }],
    },
    {
      name: 'already_dispatched',
      comment: duePause(),
      extraComments: [botComment(5, `<!-- tri-agent-auto:review-resume:306:${SHA_A}:0:1 -->\n已派发`, '2026-12-23T09:55:00.000Z')],
    },
    {
      name: 'missing_set_drifted',
      comment: duePause(),
      receipts: {
        antigravity: { ok: false },
        codex: { ok: false },
      },
    },
  ];
  for (const tc of cases) {
    const f = makeSchedulerFixture({
      commentsByPr: { 306: [tc.comment, ...(tc.extraComments || [])] },
      activeRuns: tc.activeRuns || [],
      receiptsByPr: tc.receipts ? { 306: tc.receipts } : {},
    });
    const res = await resumePausedReviews({ api: f.api, config: BASE_CONFIG, now: NOW_MS, alert: f.alert, runId: 900, runAttempt: 1 });
    assert.equal(res.dispatched.length, 0, `${tc.name} 不应派发`);
    assert.equal(res.skipped[0]?.reason, tc.name);
  }

  // 6) 上限硬停发送告警且绝不派发
  const exFix = makeSchedulerFixture({ commentsByPr: { 306: [duePause({ auto_retry_count: 3, next_retry_after_utc: null })] } });
  const exRes = await resumePausedReviews({ api: exFix.api, config: BASE_CONFIG, now: NOW_MS, alert: exFix.alert, runId: 900, runAttempt: 1 });
  assert.equal(exRes.dispatched.length, 0);
  assert.equal(exRes.exhausted.length, 1);
  assert.equal(exFix.alerts[0].kind, 'review_resume_exhausted');

  // 7) GitHub 明确 422 拒派时回滚刚写入的登记评论
  const failFix = makeSchedulerFixture({
    commentsByPr: { 306: [duePause()] },
    receiptsByPr: {
      306: {
        antigravity: { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'APPROVE', blocking: [] }) },
        codex: { ok: false },
      },
    },
    dispatchError: new GitHubApiError(422, 'Validation Failed'),
  });
  const failRes = await resumePausedReviews({ api: failFix.api, config: BASE_CONFIG, now: NOW_MS, alert: failFix.alert, runId: 900, runAttempt: 1 });
  assert.equal(failRes.errors.length, 1);
  assert.deepEqual(failFix.deleted, [700]);

  // 8) 终态标记（approved/revise/escalated）覆写旧暂停后不再续跑
  const doneComment = botComment(50, renderArchiveStateMarker({
    schema: 1, status: 'escalated', pr_number: 306, head_sha: SHA_A, review_epoch: null, blocking_count: 2,
  }));
  const doneFix = makeSchedulerFixture({ commentsByPr: { 306: [duePause(), doneComment] } });
  const doneRes = await resumePausedReviews({ api: doneFix.api, config: BASE_CONFIG, now: NOW_MS, alert: doneFix.alert, runId: 900, runAttempt: 1 });
  assert.equal(doneRes.dispatched.length, 0);
  assert.equal(doneRes.skipped[0]?.reason, 'not_paused');
});

test('review_resume_exhausted 告警按 PR + head_sha + review_epoch 严格去重', async () => {
  const comments = [];
  const api = {
    repo: REPO,
    async listIssueComments() { return comments; },
    async commentIssue(id, body) { comments.push({ id: comments.length + 1, user: { type: 'Bot', login: 'github-actions[bot]' }, body }); },
  };
  assert.equal(await notifyAutomation({ api, kind: 'review_resume_exhausted', pr: 306, sha: SHA_A, reviewEpoch: '500.1', notifier: null }), true);
  assert.equal(await notifyAutomation({ api, kind: 'review_resume_exhausted', pr: 306, sha: SHA_A, reviewEpoch: '500.1', notifier: null }), false);
  // 全量重审（epoch 变更）或新提交（SHA 变更）后允许再次告警
  assert.equal(await notifyAutomation({ api, kind: 'review_resume_exhausted', pr: 306, sha: SHA_A, reviewEpoch: '501.1', notifier: null }), true);
  assert.equal(await notifyAutomation({ api, kind: 'review_resume_exhausted', pr: 306, sha: SHA_C, reviewEpoch: '501.1', notifier: null }), true);
  assert.equal(comments.length, 3);
});

test('工作流静态契约：schedule 巡检、最小权限、分类产物与告警联动', () => {
  const autoWf = readFileSync(new URL('../.github/workflows/tri-agent-auto.yml', import.meta.url), 'utf8');
  assert.match(autoWf, /schedule:/);
  assert.match(autoWf, /cron: '7,37 \* \* \* \*'/);
  assert.match(autoWf, /name: resume paused reviews/);
  assert.match(autoWf, /github\.event_name == 'schedule'/);
  assert.match(autoWf, /node scripts\/ci\/tri-agent-auto\.mjs resume-paused-reviews/);

  const devWf = readFileSync(new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url), 'utf8');
  assert.match(devWf, /classify-review-error/);
  assert.match(devWf, /\.tri-agent\/review-error-\*\.json/);
  assert.match(devWf, /review_epoch: \$\{\{ steps\.prepare\.outputs\.review_epoch \}\}/);
  assert.match(devWf, /auto_retry_count: \$\{\{ steps\.prepare\.outputs\.auto_retry_count \}\}/);
  assert.match(devWf, /auto_resume_exhausted: \$\{\{ steps\.archive\.outputs\.auto_resume_exhausted \}\}/);
  assert.match(devWf, /notify review_resume_exhausted review --review-epoch "\$REVIEW_EPOCH"/);
});

test('PR #309 审查修复 P1-1：派发登记超宽限期后核对 Run，覆盖 503 有界补派、超时在途、归档前取消与无法确认去重告警', async () => {
  const duePause = (overrides = {}) => botComment(1, renderArchiveStateMarker({
    schema: 1,
    status: 'paused',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: '500.1',
    missing_reviewers: ['codex'],
    reviewer_errors: { codex: 'quota_exhausted' },
    auto_retry_count: 0,
    next_retry_after_utc: '2026-12-23T08:00:00.000Z',
    ...overrides,
  }), '2026-12-23T07:00:00.000Z');
  const regMarker = `<!-- tri-agent-auto:review-resume:306:${SHA_A}:500.1:1 -->`;
  const makeReg = (id, createdAt) => botComment(id, `${regMarker}\n已登记自动续跑`, createdAt);

  const makeFixture = ({ comments, activeRuns = [], recentRuns = [], runsError = null, dispatchError = null } = {}) => {
    const dispatched = [];
    const posted = [];
    const deleted = [];
    const alerts = [];
    const api = {
      repo: REPO,
      async request(method, path) {
        if (method === 'GET' && path.includes('/pulls?state=open')) {
          return path.includes('page=1') ? [makeManagedPr({ reviewMinRunId: 500, reviewMinRunAttempt: 1 })] : [];
        }
        if (method === 'GET' && path.includes('/workflows/tri-agent-dev.yml/runs?') && path.includes('status=')) {
          return { workflow_runs: path.includes('page=1') ? activeRuns : [] };
        }
        if (method === 'GET' && path.includes('/workflows/tri-agent-dev.yml/runs?')) {
          if (runsError) throw runsError;
          return { workflow_runs: path.includes('page=1') ? recentRuns : [] };
        }
        if (method === 'DELETE' && path.includes('/issues/comments/')) {
          deleted.push(Number(path.split('/').pop()));
          return {};
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
      async getPull() { return makeManagedPr({ reviewMinRunId: 500, reviewMinRunAttempt: 1 }); },
      async listIssueComments() { return comments; },
      async findReceipt({ reviewer }) {
        if (reviewer === 'antigravity') {
          return { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'a.js:1', detail: 'keep' }] }) };
        }
        return { ok: false };
      },
      async commentIssue(pr, body) {
        const id = 900 + posted.length;
        posted.push({ id, pr, body });
        return { id };
      },
      async dispatchWorkflow(wf, ref, inputs) {
        if (dispatchError) throw dispatchError;
        dispatched.push({ wf, ref, inputs });
      },
    };
    const alert = async (kind, pr, sha, issue, extra) => {
      alerts.push({ kind, pr, sha, issue, extra });
      return true;
    };
    return { api, alert, dispatched, posted, deleted, alerts };
  };

  const regTime = '2026-12-23T09:00:00.000Z';
  const withinGrace = Date.parse(regTime) + DISPATCH_CONFIRM_GRACE_MS - 1000;
  const afterGrace = Date.parse(regTime) + DISPATCH_CONFIRM_GRACE_MS + 1000;

  // 1) 503 派发失败且无下游 Run：宽限期内跳过，超宽限期后不删除旧登记、执行有界补派 (2/2)
  const retryWithin = makeFixture({ comments: [duePause(), makeReg(10, regTime)] });
  const rWithin = await resumePausedReviews({ api: retryWithin.api, config: BASE_CONFIG, now: withinGrace, alert: retryWithin.alert, runId: 910, runAttempt: 1 });
  assert.equal(rWithin.dispatched.length, 0);
  assert.equal(rWithin.skipped[0]?.reason, 'already_dispatched');

  const retryAfter = makeFixture({ comments: [duePause(), makeReg(10, regTime)], recentRuns: [] });
  const rAfter = await resumePausedReviews({ api: retryAfter.api, config: BASE_CONFIG, now: afterGrace, alert: retryAfter.alert, runId: 911, runAttempt: 1 });
  assert.equal(rAfter.dispatched.length, 1);
  assert.equal(rAfter.dispatched[0].dispatch_attempt, 2);
  assert.deepEqual(retryAfter.deleted, []);
  assert.match(retryAfter.posted[0].body, /有界补派 \(2\/2\)/);

  // 2) 第 2 次补派后仍未建 Run 且超宽限期 -> 停止重派并触发 review_resume_stalled 转人工
  const exhausted = makeFixture({
    comments: [duePause(), makeReg(10, regTime), makeReg(11, '2026-12-23T09:30:00.000Z')],
    recentRuns: [],
  });
  const rExhausted = await resumePausedReviews({ api: exhausted.api, config: BASE_CONFIG, now: Date.parse('2026-12-23T10:00:00.000Z'), alert: exhausted.alert, runId: 912, runAttempt: 1 });
  assert.equal(rExhausted.dispatched.length, 0);
  assert.equal(rExhausted.stalled[0]?.reason, 'dispatch_retry_exhausted');
  assert.equal(exhausted.alerts[0]?.kind, 'review_resume_stalled');

  // 3) 请求超时但下游 Run 已创建且仍在途 -> 识别为 in_flight_run，零重派、零误报
  const timedOutButRunning = makeFixture({
    comments: [duePause(), makeReg(10, regTime)],
    activeRuns: [{ id: 8801, display_title: 'tri-agent:review_pr:issue=299:pr=306', path: '.github/workflows/tri-agent-dev.yml' }],
  });
  const rRunning = await resumePausedReviews({ api: timedOutButRunning.api, config: BASE_CONFIG, now: afterGrace, alert: timedOutButRunning.alert, runId: 913, runAttempt: 1 });
  assert.equal(rRunning.dispatched.length, 0);
  assert.equal(rRunning.stalled.length, 0);
  assert.equal(rRunning.skipped[0]?.reason, 'in_flight_run');
  assert.equal(timedOutButRunning.alerts.length, 0);

  // 4) 下游 Run 在归档前取消 -> downstream_unarchived，转人工告警且绝不重派
  const cancelled = makeFixture({
    comments: [duePause(), makeReg(10, regTime)],
    recentRuns: [{
      id: 8802,
      display_title: 'tri-agent:review_pr:issue=299:pr=306',
      path: '.github/workflows/tri-agent-dev.yml',
      status: 'completed',
      conclusion: 'cancelled',
      created_at: '2026-12-23T09:01:00.000Z',
    }],
  });
  const rCancelled = await resumePausedReviews({ api: cancelled.api, config: BASE_CONFIG, now: afterGrace, alert: cancelled.alert, runId: 914, runAttempt: 1 });
  assert.equal(rCancelled.dispatched.length, 0);
  assert.equal(rCancelled.stalled[0]?.reason, 'downstream_unarchived');
  assert.equal(cancelled.alerts[0]?.kind, 'review_resume_stalled');

  // 5) 查询 runs 失败或标题不可解析 -> dispatch_unconfirmed，绝不盲目重派
  const unconfirmed = makeFixture({
    comments: [duePause(), makeReg(10, regTime)],
    runsError: new GitHubApiError(503, 'Service Unavailable'),
  });
  const rUnconfirmed = await resumePausedReviews({ api: unconfirmed.api, config: BASE_CONFIG, now: afterGrace, alert: unconfirmed.alert, runId: 915, runAttempt: 1 });
  assert.equal(rUnconfirmed.dispatched.length, 0);
  assert.equal(rUnconfirmed.stalled[0]?.reason, 'dispatch_unconfirmed');
  assert.equal(unconfirmed.alerts[0]?.kind, 'review_resume_stalled');

  // 6) review_resume_stalled 告警按 PR + head_sha + review_epoch + retry_count 严格去重
  const alertComments = [];
  const alertApi = {
    repo: REPO,
    async listIssueComments() { return alertComments; },
    async commentIssue(id, body) { alertComments.push({ id: alertComments.length + 1, user: { type: 'Bot', login: 'github-actions[bot]' }, body }); },
  };
  assert.equal(await notifyAutomation({ api: alertApi, kind: 'review_resume_stalled', pr: 306, sha: SHA_A, reviewEpoch: '500.1', retryCount: 1, notifier: null }), true);
  assert.equal(await notifyAutomation({ api: alertApi, kind: 'review_resume_stalled', pr: 306, sha: SHA_A, reviewEpoch: '500.1', retryCount: 1, notifier: null }), false);
  assert.equal(await notifyAutomation({ api: alertApi, kind: 'review_resume_stalled', pr: 306, sha: SHA_A, reviewEpoch: '500.1', retryCount: 2, notifier: null }), true);
});

test('PR #309 审查修复 P1-2：自动续跑 prepare 禁止将瞬态异常或集合外回执失败扩大为重跑既有阻塞方', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-prep-resume-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), JSON.stringify(BASE_CONFIG));
  const contextOut = join(dir, 'context.json');
  const existingDir = join(dir, 'existing');
  mkdirSync(existingDir, { recursive: true });

  const pauseComment = botComment(10, renderArchiveStateMarker({
    schema: 1,
    status: 'paused',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: '500.1',
    missing_reviewers: ['codex'],
    reviewer_errors: { codex: 'quota_exhausted' },
    auto_retry_count: 0,
    next_retry_after_utc: '2026-12-23T09:00:00.000Z',
  }), '2026-12-23T08:00:00.000Z');
  const dispatchComment = botComment(20, `resume\n\n${renderUpstreamDispatchMarker({
    upstream_run_id: 8001,
    upstream_run_attempt: 1,
    source: 'review-resume',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: '500.1',
    retry_count: 1,
  })}`, '2026-12-23T10:00:00.000Z');

  withEnv(t, {
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]',
    GITHUB_OUTPUT: join(dir, 'out.txt'),
  });

  const makeApi = (receipts) => ({
    repo: REPO,
    async getPull() { return makeManagedPr({ reviewMinRunId: 500, reviewMinRunAttempt: 1 }); },
    async getIssue() { return { number: 299, title: 'Demo', state: 'open', body: 'ok' }; },
    async getIssueComment() { return dispatchComment; },
    async listIssueComments() { return [pauseComment]; },
    async getWorkflowRunFresh() {
      return {
        id: 8001, run_attempt: 1, path: '.github/workflows/tri-agent-auto.yml', event: 'schedule',
        head_branch: 'main', repository: { full_name: REPO },
        actor: { login: 'github-actions[bot]' }, triggering_actor: { login: 'github-actions[bot]' },
        conclusion: null, created_at: '2026-12-23T09:59:00.000Z',
      };
    },
    async listWorkflowRunAttemptJobs() {
      return [{ name: 'resume paused reviews', status: 'in_progress', conclusion: null }];
    },
    async listPullCommits() { return []; },
    async findReceipt({ reviewer }) { return receipts[reviewer]; },
  });

  // 1) Antigravity（含阻塞项一方）回执读取 503 瞬态失败 -> 直接中止，不生成扩大重跑范围的 context.json
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: makeApi({ antigravity: { ok: false, transient: true, reason: '读取回执失败：HTTP 503' }, codex: { ok: false, transient: false, reason: '缺失' } }), upstreamRetryAttempts: 1, upstreamRetryMs: 0 },
    ),
    /瞬态异常.*antigravity|antigravity.*瞬态异常/,
  );
  assert.equal(existsSync(contextOut), false);

  // 2) Antigravity 回执 Artifact 不可用（集合外非瞬态）-> 同样中止，禁止扩大重跑范围
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: makeApi({ antigravity: { ok: false, transient: false, reason: 'Artifact 已过期' }, codex: { ok: false, transient: false, reason: '缺失' } }), upstreamRetryAttempts: 1, upstreamRetryMs: 0 },
    ),
    /禁止扩大重跑范围/,
  );
  assert.equal(existsSync(contextOut), false);

  // 3) Codex（允许补跑方）读取瞬态失败 -> 同样中止
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: makeApi({ antigravity: { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'x.js:1', detail: 'keep' }] }) }, codex: { ok: false, transient: true, reason: 'HTTP 503' } }), upstreamRetryAttempts: 1, upstreamRetryMs: 0 },
    ),
    /瞬态异常/,
  );

  // 4) Antigravity 有效 + Codex 确认非瞬态缺失 -> 仅补跑 Codex 并保留 Antigravity 阻塞回执
  await prepare(
    { action: 'review_pr', pr: '306', 'upstream-comment-id': '20', 'context-out': contextOut, 'existing-dir': existingDir },
    {
      api: makeApi({
        antigravity: { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'x.js:1', detail: 'keep' }] }) },
        codex: { ok: false, transient: false, reason: 'codex 回执缺失' },
      }),
      upstreamRetryAttempts: 1,
      upstreamRetryMs: 0,
    },
  );
  const ctx = JSON.parse(readFileSync(contextOut, 'utf8'));
  assert.deepEqual(ctx.reviewers, ['codex']);
  assert.deepEqual(ctx.existing_reviewers, ['antigravity']);
  assert.equal(JSON.parse(readFileSync(join(existingDir, 'antigravity.json'), 'utf8')).blocking[0].detail, 'keep');
});

test('PR #309 审查修复 P2-3：收紧 quota 匹配、权限优先于退出码 11，并核验 run-agent.sh 真实退出码', (t) => {
  const nonQuotaCases = [
    { line: 'ERROR: 403 Forbidden: insufficient permissions to read quota', expected: 'permission_error' },
    { line: 'ERROR: permission denied while loading quota configuration', expected: 'permission_error' },
    { line: 'ERROR: failed to load quota configuration', expected: 'other' },
  ];
  for (const tc of nonQuotaCases) {
    for (const exitCode of [1, 11]) {
      const classified = classifyReviewerFailure({ agent: 'codex', exitCode, logText: `${tc.line}\n`, nowMs: NOW_MS });
      assert.equal(classified.category, tc.expected, `${tc.line} (exit=${exitCode})`);
      assert.equal(classified.retryable, false, `${tc.line} (exit=${exitCode}) 不应可重试`);
    }
  }
  // 真实额度耗尽、429 与明确重置时间仍正常归类为 quota_exhausted
  const quotaCases = [
    'ERROR: quota exceeded, resets at 2026-12-23T12:00:00Z',
    'ERROR: 429 Too Many Requests',
    'ERROR: You have hit your usage limit.',
    'ERROR: insufficient quota for request',
    'ERROR: RESOURCE_EXHAUSTED',
  ];
  for (const line of quotaCases) {
    const classified = classifyReviewerFailure({ agent: 'codex', exitCode: 1, logText: `${line}\n`, nowMs: NOW_MS });
    assert.equal(classified.category, 'quota_exhausted', line);
    assert.equal(classified.retryable, true, line);
  }

  // 真实子进程验证 scripts/ci/run-agent.sh 不会将 3 条反例转为退出码 11
  const dir = mkdtempSync(join(tmpdir(), 'tri-run-agent-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  const workDir = join(dir, 'work');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const prompt = join(dir, 'prompt.md');
  writeFileSync(prompt, 'review');
  const fakeCodex = join(binDir, 'codex');
  writeFileSync(fakeCodex, '#!/usr/bin/env bash\nprintf "%s\\n" "$FAKE_CODEX_ERR" >&2\nexit 7\n', { mode: 0o755 });
  const scriptPath = new URL('../scripts/ci/run-agent.sh', import.meta.url).pathname;

  for (const tc of nonQuotaCases) {
    const out = join(dir, 'out.txt');
    const res = spawnSync('bash', [scriptPath, 'codex', 'reviewer', prompt, workDir, out], {
      env: { HOME: dir, PATH: `${binDir}:/usr/bin:/bin`, LANG: 'C', FAKE_CODEX_ERR: tc.line, TRI_AGENT_TIMEOUT_SECONDS: '10' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 7, `${tc.line} 应保留原退出码 7，实际 ${res.status}: ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /QUOTA_EXHAUSTED/);
  }
  const okOut = join(dir, 'out-ok.txt');
  const okRes = spawnSync('bash', [scriptPath, 'codex', 'reviewer', prompt, workDir, okOut], {
    env: { HOME: dir, PATH: `${binDir}:/usr/bin:/bin`, LANG: 'C', FAKE_CODEX_ERR: 'ERROR: quota exceeded, resets in 30m', TRI_AGENT_TIMEOUT_SECONDS: '10' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(okRes.status, 11, okRes.stderr);
  assert.match(okRes.stderr, /QUOTA_EXHAUSTED/);
});

test('PR #309 复审修复：已发转人工告警后跨轮永久停派，且连续 422/429 拒派严格封顶', async () => {
  const makePauseComment = () => botComment(1, renderArchiveStateMarker({
    schema: 1,
    status: 'paused',
    pr_number: 306,
    head_sha: SHA_A,
    review_epoch: '500.1',
    missing_reviewers: ['codex'],
    reviewer_errors: { codex: 'quota_exhausted' },
    auto_retry_count: 0,
    next_retry_after_utc: '2026-12-23T08:00:00.000Z',
  }), '2026-12-23T07:00:00.000Z');
  const regMarker = `<!-- tri-agent-auto:review-resume:306:${SHA_A}:500.1:1 -->`;
  const makeReg = (id, createdAt) => botComment(id, `${regMarker}\n已登记自动续跑`, createdAt);

  const createStatefulFixture = ({ initialComments, dispatchImpl, recentRunsImpl }) => {
    const comments = [...initialComments];
    let nextId = 100;
    let dispatchCalls = 0;
    let postedRegs = 0;
    let deletedRegs = 0;
    let stalledAlerts = 0;
    let recentRunsQueries = 0;
    const api = {
      repo: REPO,
      async request(method, path) {
        if (method === 'GET' && path.includes('/pulls?state=open')) {
          return path.includes('page=1') ? [makeManagedPr({ reviewMinRunId: 500, reviewMinRunAttempt: 1 })] : [];
        }
        if (method === 'GET' && path.includes('/workflows/tri-agent-dev.yml/runs?') && path.includes('status=')) {
          return { workflow_runs: [] };
        }
        if (method === 'GET' && path.includes('/workflows/tri-agent-dev.yml/runs?')) {
          recentRunsQueries += 1;
          return { workflow_runs: path.includes('page=1') ? await recentRunsImpl(recentRunsQueries) : [] };
        }
        if (method === 'DELETE' && path.includes('/issues/comments/')) {
          const targetId = Number(path.split('/').pop());
          const idx = comments.findIndex((c) => c.id === targetId);
          if (idx >= 0) {
            comments.splice(idx, 1);
            deletedRegs += 1;
          }
          return {};
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
      async getPull() { return makeManagedPr({ reviewMinRunId: 500, reviewMinRunAttempt: 1 }); },
      async listIssueComments() { return [...comments]; },
      async findReceipt({ reviewer }) {
        if (reviewer === 'antigravity') {
          return { ok: true, receipt: makeReceipt({ reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'a.js:1', detail: 'keep' }] }) };
        }
        return { ok: false };
      },
      async commentIssue(pr, body) {
        const id = nextId++;
        if (body.startsWith(`${regMarker}\n`)) postedRegs += 1;
        comments.push(botComment(id, body, '2026-12-23T10:00:00.000Z'));
        return { id };
      },
      async dispatchWorkflow(wf, ref, inputs) {
        dispatchCalls += 1;
        return dispatchImpl(dispatchCalls, wf, ref, inputs);
      },
    };
    const alert = async (kind, pr, sha, issue, extra) => {
      if (kind === 'review_resume_stalled') stalledAlerts += 1;
      return notifyAutomation({ api, kind, pr, sha, issue, notifier: null, ...extra });
    };
    return {
      api,
      alert,
      comments,
      stats: () => ({ dispatchCalls, postedRegs, deletedRegs, stalledAlerts, recentRunsQueries }),
    };
  };

  // 1) P1：第 1 轮查 Runs 503 发出真实 review_resume_stalled 告警；第 2 轮查 Runs 恢复为空，不得再自动补派
  const p1 = createStatefulFixture({
    initialComments: [makePauseComment(), makeReg(10, '2026-12-23T09:00:00.000Z')],
    recentRunsImpl: async (call) => {
      if (call === 1) throw new GitHubApiError(503, 'Service Unavailable');
      return [];
    },
    dispatchImpl: async () => {},
  });
  const r1 = await resumePausedReviews({ api: p1.api, config: BASE_CONFIG, now: Date.parse('2026-12-23T09:20:00.000Z'), alert: p1.alert, runId: 920, runAttempt: 1 });
  assert.equal(r1.stalled[0]?.reason, 'dispatch_unconfirmed');
  assert.equal(p1.stats().dispatchCalls, 0);
  assert.equal(p1.stats().stalledAlerts, 1);

  const r2 = await resumePausedReviews({ api: p1.api, config: BASE_CONFIG, now: Date.parse('2026-12-23T09:50:00.000Z'), alert: p1.alert, runId: 921, runAttempt: 1 });
  assert.equal(r2.dispatched.length, 0);
  assert.equal(r2.stalled[0]?.reason, 'already_stalled');
  assert.equal(p1.stats().dispatchCalls, 0);
  assert.equal(p1.stats().postedRegs, 0);
  assert.equal(p1.stats().stalledAlerts, 1);
  assert.equal(p1.stats().recentRunsQueries, 1);

  // 2) P2-A：已有首次登记且无下游 Run，连续 5 轮 422 拒派 -> 仅 1 次补派请求/写删登记 + 1 次停派告警，后续不再发起请求
  const p2a = createStatefulFixture({
    initialComments: [makePauseComment(), makeReg(10, '2026-12-23T09:00:00.000Z')],
    recentRunsImpl: async () => [],
    dispatchImpl: async () => { throw new GitHubApiError(422, 'Validation Failed'); },
  });
  for (let i = 0; i < 5; i++) {
    const res = await resumePausedReviews({
      api: p2a.api,
      config: BASE_CONFIG,
      now: Date.parse('2026-12-23T09:20:00.000Z') + i * 30 * 60_000,
      alert: p2a.alert,
      runId: 930 + i,
      runAttempt: 1,
    });
    if (i === 0) assert.equal(res.stalled[0]?.reason, 'dispatch_rejected');
    else assert.equal(res.stalled[0]?.reason, 'already_stalled');
  }
  assert.deepEqual(
    {
      dispatchCalls: p2a.stats().dispatchCalls,
      postedRegs: p2a.stats().postedRegs,
      deletedRegs: p2a.stats().deletedRegs,
      stalledAlerts: p2a.stats().stalledAlerts,
    },
    { dispatchCalls: 1, postedRegs: 1, deletedRegs: 1, stalledAlerts: 1 },
  );

  // 3) P2-B：从无登记起连续 5 轮 429 限流拒派 -> 独立持久化失败计数，严格封顶 2 次派发请求并停派告警
  const p2b = createStatefulFixture({
    initialComments: [makePauseComment()],
    recentRunsImpl: async () => [],
    dispatchImpl: async () => { throw new GitHubApiError(429, 'Too Many Requests'); },
  });
  for (let i = 0; i < 5; i++) {
    const res = await resumePausedReviews({
      api: p2b.api,
      config: BASE_CONFIG,
      now: Date.parse('2026-12-23T09:20:00.000Z') + i * 30 * 60_000,
      alert: p2b.alert,
      runId: 940 + i,
      runAttempt: 1,
    });
    if (i === 1) assert.equal(res.stalled[0]?.reason, 'dispatch_retry_exhausted');
    if (i >= 2) assert.equal(res.stalled[0]?.reason, 'already_stalled');
  }
  assert.deepEqual(
    {
      dispatchCalls: p2b.stats().dispatchCalls,
      postedRegs: p2b.stats().postedRegs,
      deletedRegs: p2b.stats().deletedRegs,
      stalledAlerts: p2b.stats().stalledAlerts,
    },
    { dispatchCalls: 2, postedRegs: 2, deletedRegs: 2, stalledAlerts: 1 },
  );
});
