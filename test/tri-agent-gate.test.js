import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';

import { evaluateGate, loadGateConfig } from '../scripts/ci/check-tri-agent-gate.mjs';
import { checkDesignDoc, checkFiles, collectDesignDocWarnings, countCodeBlockLines } from '../scripts/ci/check-design-docs.mjs';
import {
  DesignHandoffError,
  PREVIOUS_COMMIT_LOOKUP_LIMIT,
  archive,
  checkLitePaths,
  formatDesignHandoffNotes,
  formatSuggestionsCommentSection,
  isValidRequireDesignPaths,
  parseRawDiff,
  prepare,
  publish,
  readDesignHandoff,
  readIndexChanges,
  renderPrompt,
  validateChangedPaths,
  validateChanges,
} from '../scripts/ci/tri-agent-control.mjs';
import {
  ENV_COMMENT_ONLY_PATH,
  GATE_CONTEXT,
  GitHubApi,
  GitHubApiError,
  beginFullReview,
  classifyManagement,
  compareReviewEpochs,
  extractJsonObject,
  findValidDesignConvergeComment,
  formatAcceptedDescription,
  formatPendingDescription,
  hasDesignConvergeCandidate,
  isEnvCommentOnlyText,
  isExpectedAcceptedStatus,
  isExpectedPendingStatus,
  isStatusVisibleBefore,
  normalizeReviewEpoch,
  parseDesignConvergeCommand,
  postStatusIfCurrent,
  readZipEntry,
  renderManagedMarker,
  syncManagedMarker,
  validateReceipt,
  withTransientRetry,
} from '../scripts/ci/tri-agent-lib.mjs';
import { notifyAutomation } from '../scripts/ci/tri-agent-notify.mjs';

const SHA = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

function pr(overrides = {}) {
  return {
    number: 112,
    state: 'open',
    body: '',
    head: { ref: 'feat/issue-88-demo', sha: SHA },
    base: { ref: 'main', sha: BASE },
    ...overrides,
  };
}

function managedBody(overrides = {}) {
  return renderManagedMarker({
    schema: 1,
    pr_number: 112,
    issue_number: 88,
    phase: 'code',
    builder: 'codex',
    branch: 'feat/issue-88-demo',
    plan_path: 'docs/plans/issue-88-demo.md',
    ...overrides,
  });
}

function receipt(reviewer, overrides = {}) {
  return {
    schema: 2,
    pr_number: 112,
    issue_number: 88,
    phase: 'code',
    checked_out_sha: SHA,
    builder: 'codex',
    reviewer,
    verdict: 'APPROVE',
    blocking: [],
    suggestions: [],
    run_id: 123,
    ...overrides,
  };
}

function fakeApi({ pull = pr(), receipts = {}, error = null } = {}) {
  return {
    async getPull() {
      if (error) throw new Error(error);
      return pull;
    },
    async findReceipt({ reviewer }) {
      if (receipts[reviewer]) return { ok: true, receipt: receipts[reviewer] };
      return { ok: false, reason: `${reviewer} 回执缺失` };
    },
  };
}

test('门禁：纳管 PR 的旧人工核验前缀写入 blocking 仍按普通阻塞失败', async () => {
  const result = await evaluateGate({
    api: fakeApi({
      pull: pr({ body: managedBody(), head: { ref: 'feat/issue-88-demo', sha: SHA } }),
      receipts: {
        antigravity: receipt('antigravity', {
          verdict: 'REQUEST_CHANGES',
          blocking: [{ location: 'Issue 验收', detail: '【人工核验】在 320px/720px 视口核对页脚' }],
        }),
        opencode: receipt('opencode'),
      },
    }),
    prNumber: 112,
    expectedSha: SHA,
    config: {},
  });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /双审阻塞/);
});

test('门禁：非流水线纳管 PR 豁免双审', async () => {
  const result = await evaluateGate({
    api: fakeApi({ pull: pr({ head: { ref: 'feat/tri-agent-docs', sha: SHA } }) }),
    prNumber: 112,
    expectedSha: SHA,
  });
  assert.equal(result.state, 'success');
  assert.equal(result.managed, false);
  assert.match(result.description, /豁免双审/);
});

test('门禁：两家 APPROVE 才通过', async () => {
  const result = await evaluateGate({
    api: fakeApi({ pull: pr({ body: managedBody() }), receipts: { antigravity: receipt('antigravity'), opencode: receipt('opencode') } }),
    prNumber: 112,
    expectedSha: SHA,
  });
  assert.equal(result.state, 'success');
  assert.equal(result.managed, true);
});

test('门禁：轻量分支仍要求有效纳管标记和同 SHA 的两家审批', async () => {
  const branch = 'fix/issue-88-demo';
  const head = { ref: branch, sha: SHA };
  for (const body of [
    '',
    '<!-- tri-agent-managed\n{ invalid } -->',
    managedBody({ branch }),
    managedBody({ branch, plan_path: undefined }),
    managedBody({ branch, phase: 'design', plan_path: null }),
  ]) {
    const result = await evaluateGate({ api: fakeApi({ pull: pr({ head, body }) }), prNumber: 112, expectedSha: SHA });
    assert.equal(result.managed, true);
    assert.equal(result.state, 'failure');
  }
  const pull = pr({ head, body: managedBody({ branch, plan_path: null }) });
  const classification = classifyManagement(pull);
  assert.equal(classification.phase, 'code');
  assert.equal(classification.plan_path, null);
  assert.equal(classification.branch_rule.mode, 'lite');
  const receipts = { antigravity: receipt('antigravity'), opencode: receipt('opencode') };
  const checked = [];
  const api = {
    async getPull() { return pull; },
    async findReceipt({ sha, reviewer }) {
      checked.push(sha);
      const candidate = receipts[reviewer];
      return candidate.checked_out_sha === sha ? { ok: true, receipt: candidate } : { ok: false, reason: '仅有旧 SHA 回执' };
    },
  };
  receipts.opencode.checked_out_sha = BASE;
  const result = await evaluateGate({ api, prNumber: 112, expectedSha: SHA });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /旧 SHA 回执/);
  receipts.opencode.checked_out_sha = SHA;
  assert.equal((await evaluateGate({ api, prNumber: 112, expectedSha: SHA })).state, 'success');
  assert.deepEqual(checked, [SHA, SHA, SHA, SHA]);
});

test('门禁：纳管 PR 缺一家回执仍阻塞', async () => {
  const result = await evaluateGate({
    api: fakeApi({ pull: pr({ body: managedBody() }), receipts: { antigravity: receipt('antigravity') } }),
    prNumber: 112,
    expectedSha: SHA,
  });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /opencode 回执缺失/);
});

test('门禁：任一阻塞意见即失败', async () => {
  const result = await evaluateGate({
    api: fakeApi({
      pull: pr({ body: managedBody() }),
      receipts: {
        antigravity: receipt('antigravity'),
        opencode: receipt('opencode', { verdict: 'REQUEST_CHANGES', blocking: [{ location: 'src/a.js:1', detail: '存在缺陷' }] }),
      },
    }),
    prNumber: 112,
    expectedSha: SHA,
  });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /阻塞/);
});

test('门禁：旧 SHA 直接跳过，不覆盖新提交状态', async () => {
  const result = await evaluateGate({
    api: fakeApi({ pull: pr({ head: { ref: 'feat/issue-88-demo', sha: 'c'.repeat(40) } }) }),
    prNumber: 112,
    expectedSha: SHA,
  });
  assert.equal(result.skip, true);
});

test('门禁：有流水线分支但缺持久标记时 Fail-Closed', async () => {
  const result = await evaluateGate({ api: fakeApi({ pull: pr() }), prNumber: 112, expectedSha: SHA });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /缺失持久纳管标记/);
});

test('门禁：标记损坏时阻塞', async () => {
  const pull = pr({ body: '<!-- tri-agent-managed\n{broken}\n-->' });
  const result = await evaluateGate({ api: fakeApi({ pull }), prNumber: 112, expectedSha: SHA });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /不是有效 JSON/);
});

test('门禁：标记 PR 编号与当前 PR 不一致时阻塞', async () => {
  const pull = pr({ body: managedBody({ pr_number: 999 }) });
  const result = await evaluateGate({ api: fakeApi({ pull }), prNumber: 112, expectedSha: SHA });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /PR 编号/);
});

test('门禁：标记分支与 PR 分支不一致时阻塞', async () => {
  const pull = pr({ body: managedBody({ branch: 'feat/issue-88-other' }) });
  const result = await evaluateGate({ api: fakeApi({ pull }), prNumber: 112, expectedSha: SHA });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /不一致/);
});

test('门禁：读取 PR 异常时阻塞（Fail-Closed）', async () => {
  const result = await evaluateGate({ api: fakeApi({ error: 'API 不可用' }), prNumber: 112, expectedSha: SHA });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /API 不可用/);
});

test('门禁：已关闭 PR 不再视为通过', async () => {
  const result = await evaluateGate({ api: fakeApi({ pull: pr({ state: 'closed', body: managedBody() }) }), prNumber: 112, expectedSha: SHA });
  assert.equal(result.state, 'failure');
});

test('postStatusIfCurrent：复审轮次变化时拒绝旧结论写回', async () => {
  let posted = 0;
  const api = {
    getPull: async () => pr({ body: managedBody({ review_min_run_id: 200, review_min_run_attempt: 2 }) }),
    postStatus: async () => { posted += 1; },
  };
  const stale = await postStatusIfCurrent({ api, prNumber: 112, sha: SHA, state: 'success', context: 'tri-agent-gate', description: '旧结论', expectedReviewEpoch: 100 });
  assert.equal(stale.posted, false);
  assert.equal(posted, 0);
  const staleAttempt = await postStatusIfCurrent({ api, prNumber: 112, sha: SHA, state: 'success', context: 'tri-agent-gate', description: '旧尝试结论', expectedReviewEpoch: '200.1' });
  assert.equal(staleAttempt.posted, false);
  assert.equal(posted, 0);
  const current = await postStatusIfCurrent({ api, prNumber: 112, sha: SHA, state: 'success', context: 'tri-agent-gate', description: '当前结论', expectedReviewEpoch: '200.2' });
  assert.equal(current.posted, true);
  assert.equal(posted, 1);
});

test('review_epoch 数值比较与 pending 状态精确匹配：区分 .1/.10 与高低轮次', () => {
  assert.equal(normalizeReviewEpoch('500.10'), '500.10');
  assert.equal(normalizeReviewEpoch(500), '500.1');
  assert.equal(compareReviewEpochs(null, '500.1'), -1);
  assert.equal(compareReviewEpochs('500.1', '500.2'), -1);
  assert.equal(compareReviewEpochs('500.2', '500.10'), -1);
  assert.equal(compareReviewEpochs('500.2', '550.1'), -1);
  assert.equal(compareReviewEpochs('550.1', '550.1'), 0);
  assert.equal(compareReviewEpochs('550.1', '500.2'), 1);
  assert.equal(formatPendingDescription('500.10'), '全量复审占位 #500.10');
  assert.equal(isExpectedPendingStatus({ context: GATE_CONTEXT, state: 'pending', description: '全量复审占位 #500.1' }, '500.1'), true);
  assert.equal(isExpectedPendingStatus({ context: GATE_CONTEXT, state: 'pending', description: '全量复审占位 #5001.1' }, '500.1'), false);
  assert.equal(isExpectedPendingStatus({ context: GATE_CONTEXT, state: 'pending', description: '全量复审占位 #500.10' }, '500.1'), false);
  assert.equal(isExpectedPendingStatus({ context: GATE_CONTEXT, state: 'success', description: '全量复审占位 #500.1' }, '500.1'), false);
  assert.equal(formatAcceptedDescription('500.10'), '全量复审已受理 #500.10');
  assert.equal(isExpectedAcceptedStatus({ context: GATE_CONTEXT, state: 'pending', description: '全量复审已受理 #500.1' }, '500.1'), true);
  assert.equal(isExpectedAcceptedStatus({ context: GATE_CONTEXT, state: 'pending', description: '全量复审占位 #500.1' }, '500.1'), false);
  assert.equal(isExpectedAcceptedStatus({ context: GATE_CONTEXT, state: 'pending', description: '全量复审已受理 #500.10' }, '500.1'), false);
});

test('classifyManagement：普通分支 + 无标记 = 非纳管', () => {
  const result = classifyManagement(pr({ head: { ref: 'feat/tri-agent-docs', sha: SHA } }));
  assert.equal(result.managed, false);
  assert.equal(result.error, null);
});

test('validateReceipt：拒绝 APPROVE 携带阻塞意见', () => {
  const result = validateReceipt(receipt('antigravity', { blocking: [{ location: 'x', detail: 'y' }] }), {}, { requireRunId: true });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('；'), /verdict/);
});

test('validateReceipt：拒绝缺 run_id 的最终归档回执', () => {
  const raw = receipt('antigravity');
  delete raw.run_id;
  const result = validateReceipt(raw, {}, { requireRunId: true });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('；'), /run_id/);
});

test('validateReceipt：拒绝大小写不规范的 checked_out_sha', () => {
  const result = validateReceipt(receipt('antigravity', { checked_out_sha: SHA.toUpperCase() }), {}, { requireRunId: true });
  assert.equal(result.ok, false);
});

test('validateReceipt：严格匹配 PR/阶段/SHA/Builder/Reviewer', () => {
  const result = validateReceipt(
    receipt('antigravity'),
    { pr_number: 113, phase: 'design', checked_out_sha: 'd'.repeat(40), builder: 'codex', reviewer: 'opencode' },
    { requireRunId: true },
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.length >= 3);
});

test('extractJsonObject：支持日志包裹与 json 代码块，无围栏时取最后一个对象', () => {
  const parsed = extractJsonObject('前置日志\n```json\n{"ok":true}\n```\n后置日志');
  assert.deepEqual(parsed, { ok: true });
  assert.deepEqual(extractJsonObject('前缀 {"a":{"b":1}} 后缀'), { a: { b: 1 } });
  assert.deepEqual(extractJsonObject('事件 {"event":1} 结果 {"result":2}'), { result: 2 });
});

test('readZipEntry：读取 stored ZIP 中的 receipt.json', () => {
  const zip = makeStoredZip('receipt.json', JSON.stringify({ schema: 2 }));
  const entry = readZipEntry(zip, 'receipt.json');
  assert.equal(entry.name, 'receipt.json');
  assert.deepEqual(JSON.parse(entry.data.toString('utf8')), { schema: 2 });
});

test('readZipEntry：拒绝截断与 ZIP64 哨兵', () => {
  const zip = makeStoredZip('receipt.json', '{}');
  assert.throws(() => readZipEntry(zip.subarray(0, zip.length - 5)));
  const zip64 = Buffer.from(zip);
  zip64.writeUInt16LE(0xffff, zip64.length - 22 + 10);
  assert.throws(() => readZipEntry(zip64), /ZIP64/);
});

test('GitHubApi.listCommitStatuses：读取目标 SHA 的 pending 状态', async () => {
  const api = new GitHubApi({
    repo: 'o/r',
    token: 't',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify([{ context: 'tri-agent-gate', state: 'pending', description: '全量复审 pending #123' }]) }),
  });
  const rows = await api.listCommitStatuses(SHA);
  assert.equal(rows[0].context, 'tri-agent-gate');
  assert.equal(rows[0].state, 'pending');
  assert.match(rows[0].description, /#123/);
});

test('GitHubApi.getCombinedStatus / getLatestCommitStatus：只返回当前最新生效记录', async () => {
  const api = new GitHubApi({
    repo: 'o/r',
    token: 't',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        state: 'success',
        statuses: [
          { context: 'ci', state: 'success', description: 'ci passed' },
          { context: 'tri-agent-gate', state: 'success', description: '双审通过' },
        ],
      }),
    }),
  });
  const combined = await api.getCombinedStatus(SHA);
  assert.equal(combined.state, 'success');
  const latest = await api.getLatestCommitStatus(SHA, 'tri-agent-gate');
  assert.equal(latest.state, 'success');
  assert.equal(await api.getLatestCommitStatus(SHA, 'missing'), null);
});

test('GitHubApi.findReceipt：读取并获得最新有效归档回执', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [
    { id: 8, expired: false, workflow_run: { id: 123, head_branch: 'main' } },
  ];
  api.getWorkflowRun = async () => ({ path: '.github/workflows/tri-agent-dev.yml' });
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity')));
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, true);
  assert.equal(found.receipt.run_id, 123);
});

test('GitHubApi.findReceipt：Artifact 过期时阻塞', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [
    { id: 8, expired: true, workflow_run: { id: 123, head_branch: 'main' } },
  ];
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, false);
  assert.match(found.reason, /过期/);
});

test('GitHubApi.findReceipt：来源运行或尝试早于全量复审基线时阻塞', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [{ id: 8, expired: false, workflow_run: { id: 100, head_branch: 'main' } }];
  api.getWorkflowRun = async () => ({ path: '.github/workflows/tri-agent-dev.yml' });
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity', { run_id: 100 })));
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88, minRunId: 101 });
  assert.equal(found.ok, false);
  assert.match(found.reason, /早于全量复审基线/);

  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity', { run_id: 101, run_attempt: 1 })));
  api.listArtifacts = async () => [{ id: 8, expired: false, workflow_run: { id: 101, head_branch: 'main' } }];
  const staleAttempt = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88, minRunId: 101, minRunAttempt: 2 });
  assert.equal(staleAttempt.ok, false);
  assert.match(staleAttempt.reason, /尝试早于全量复审基线/);

  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity', { run_id: 101, run_attempt: 2 })));
  const okAttempt = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88, minRunId: 101, minRunAttempt: 2 });
  assert.equal(okAttempt.ok, true);
  assert.equal(okAttempt.receipt.run_attempt, 2);
});

test('GitHubApi.findReceipt：按原始审核身份而非归档运行尝试校验下限', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [{ id: 8, expired: false, workflow_run: { id: 600, head_branch: 'main' } }];
  api.getWorkflowRun = async () => ({ path: '.github/workflows/tri-agent-dev.yml' });
  const withIdentity = (extra) => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity', {
    run_id: 600, run_attempt: 2, ...extra,
  })));

  // 仅重跑归档：封装尝试已递增到 2，但原审核仍为 600.1，满足下限 600.1。
  api.downloadArtifactZip = async () => withIdentity({ review_run_id: 600, review_run_attempt: 1 });
  const continued = await api.findReceipt({
    prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88,
    minRunId: 600, minRunAttempt: 1,
  });
  assert.equal(continued.ok, true);
  assert.equal(continued.receipt.review_run_id, 600);
  assert.equal(continued.receipt.review_run_attempt, 1);

  // 较早的普通补审运行只刷新封装：原审核 600.1 满足下限 600.1，仍应放行。
  api.listArtifacts = async () => [{ id: 7, expired: false, workflow_run: { id: 590, head_branch: 'main' } }];
  api.getWorkflowRun = async () => ({ path: '.github/workflows/tri-agent-dev.yml' });
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity', {
    run_id: 590, run_attempt: 2, review_run_id: 600, review_run_attempt: 1,
  })));
  const earlierArchive = await api.findReceipt({
    prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88,
    minRunId: 600, minRunAttempt: 1,
  });
  assert.equal(earlierArchive.ok, true);
  assert.equal(earlierArchive.receipt.review_run_id, 600);

  // 全量复审已推进到 600.2，旧审核 600.1 即使封装到 600.2 也必须拒绝。
  api.listArtifacts = async () => [{ id: 8, expired: false, workflow_run: { id: 600, head_branch: 'main' } }];
  api.downloadArtifactZip = async () => withIdentity({ review_run_id: 600, review_run_attempt: 1 });
  const staleAttempt = await api.findReceipt({
    prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88,
    minRunId: 600, minRunAttempt: 2,
  });
  assert.equal(staleAttempt.ok, false);
  assert.match(staleAttempt.reason, /尝试早于全量复审基线/);

  // 原审核运行早于当前下限时直接拒绝。
  api.downloadArtifactZip = async () => withIdentity({ review_run_id: 590, review_run_attempt: 4 });
  const staleRun = await api.findReceipt({
    prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88,
    minRunId: 600, minRunAttempt: 1,
  });
  assert.equal(staleRun.ok, false);
  assert.match(staleRun.reason, /运行早于全量复审基线/);

  // 旧格式缺少原始身份时回填封装字段。
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity', { run_id: 600, run_attempt: 2 })));
  const legacy = await api.findReceipt({
    prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88,
    minRunId: 600, minRunAttempt: 2,
  });
  assert.equal(legacy.ok, true);
});

test('tri-agent-dev.yml：prepare 输出复审下限并完整传到 archive', () => {
  const workflow = readFileSync(new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url), 'utf8');
  assert.match(workflow, /review_min_run_id: \$\{\{ steps\.prepare\.outputs\.review_min_run_id \}\}/);
  assert.match(workflow, /review_min_run_attempt: \$\{\{ steps\.prepare\.outputs\.review_min_run_attempt \}\}/);
  assert.match(workflow, /raw_artifact: \$\{\{ steps\.raw-meta\.outputs\.name \}\}/);
  assert.match(workflow, /--review-run-id "\$\{RAW_REVIEW_RUN_ID:-\$GITHUB_RUN_ID\}"/);
  assert.match(workflow, /--review-run-attempt "\$\{RAW_REVIEW_RUN_ATTEMPT:-\$\{GITHUB_RUN_ATTEMPT:-1\}\}"/);
  assert.match(workflow, /--review-min-run-id "\$\{REVIEW_MIN_RUN_ID:-\}"/);
  assert.match(workflow, /--review-min-run-attempt "\$\{REVIEW_MIN_RUN_ATTEMPT:-\}"/);
  assert.match(workflow, /REVIEW_MIN_RUN_ID: \$\{\{ needs\.prepare\.outputs\.review_min_run_id \}\}/);
  assert.match(workflow, /REVIEW_MIN_RUN_ATTEMPT: \$\{\{ needs\.prepare\.outputs\.review_min_run_attempt \}\}/);
  assert.match(workflow, /REVISIONS_USED: \$\{\{ needs\.publish\.outputs\.revisions_used \|\| needs\.prepare\.outputs\.revisions_used \}\}/);
  assert.match(workflow, /--revision-number "\$REVISION_NUMBER"/);

  const archiveJob = workflow.slice(workflow.indexOf('\n  archive:'), workflow.indexOf('\n  revise:'));
  // 3 份权威回执 + 1 份自动修订请求 + 1 份轻量结构化事件产物（无 overwrite: true）。
  assert.equal((archiveJob.match(/actions\/upload-artifact@/g) || []).length, 5);
  assert.equal((archiveJob.match(/overwrite: true/g) || []).length, 4);
  const refreshStep = archiveJob.slice(archiveJob.indexOf('- name: 显式刷新 tri-agent-gate'));
  assert.match(refreshStep, /if: \$\{\{ always\(\) && env\.PR_NUMBER && env\.HEAD_SHA \}\}/);
  assert.match(refreshStep, /timeout-minutes: 2/);
});

test('tri-agent-dev.yml：从 review_pr 发布修订后跳过隐含成功条件，取消和发布失败仍不接力', () => {
  const workflow = readFileSync(new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url), 'utf8');
  const dispatchJob = workflow.slice(workflow.indexOf('\n  dispatch-review:'));
  assert.match(dispatchJob, /^    needs: \[prepare, publish-revision\]$/m);
  assert.match(dispatchJob, /^    if: \$\{\{ !cancelled\(\) && needs\.prepare\.result == 'success' && needs\.publish-revision\.result == 'success' && needs\.publish-revision\.outputs\.publish_result == 'published' \}\}$/m);
  assert.match(dispatchJob, /SHA: \$\{\{ needs\.publish-revision\.outputs\.head_sha \}\}/);
  for (const job of ['review', 'archive']) {
    const jobText = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
    assert.match(jobText, /needs\.publish\.result == 'success' && needs\.publish\.outputs\.publish_result == 'published'/);
    assert.match(jobText, /needs\.prepare\.outputs\.action == 'review_pr'/);
  }
  const notifyJob = workflow.split('\n  notify-stalled:')[1];
  assert.match(notifyJob, /needs\.publish\.outputs\.publish_result == 'no_changes' \|\| needs\.publish-revision\.outputs\.publish_result == 'no_changes'/);

});

test('归档覆盖上传期间取消后仍刷新门禁：缺失回执把旧绿灯收口为 failure', async () => {
  const workflow = readFileSync(new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url), 'utf8');
  const archiveJob = workflow.slice(workflow.indexOf('\n  archive:'), workflow.indexOf('\n  revise:'));
  const refreshStep = archiveJob.slice(archiveJob.indexOf('- name: 显式刷新 tri-agent-gate'));
  assert.match(refreshStep, /if: \$\{\{ always\(\) && env\.PR_NUMBER && env\.HEAD_SHA \}\}/);
  assert.match(refreshStep, /timeout-minutes: 2/);

  const result = await evaluateGate({
    api: fakeApi({ pull: pr({ body: managedBody() }), receipts: { antigravity: receipt('antigravity') } }),
    prNumber: 112,
    expectedSha: SHA,
  });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /opencode 回执缺失/);
});

test('GitHubApi.findReceipt：较新回执过期时不回退旧批准', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [
    { id: 9, expired: true, workflow_run: { id: 123, head_branch: 'main' } },
    { id: 8, expired: false, workflow_run: { id: 123, head_branch: 'main' } },
  ];
  api.getWorkflowRun = async () => ({ path: '.github/workflows/tri-agent-dev.yml' });
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity')));
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, false);
  assert.match(found.reason, /过期/);
});

test('GitHubApi.findReceipt：run_id 与来源运行不一致时拒绝', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [
    { id: 8, expired: false, workflow_run: { id: 999, head_branch: 'main' } },
  ];
  api.getWorkflowRun = async () => ({ path: '.github/workflows/tri-agent-dev.yml' });
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity')));
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, false);
  assert.match(found.reason, /run_id/);
});

test('GitHubApi.findReceipt：缺少来源运行 id 或 head_branch 时 Fail-Closed', async () => {
  for (const workflow_run of [{ head_branch: 'main' }, { id: 123 }]) {
    const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
    api.listArtifacts = async () => [{ id: 8, expired: false, workflow_run }];
    api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity')));
    const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
    assert.equal(found.ok, false);
  }
});

test('GitHubApi.findReceipt：来源运行工作流不符时 Fail-Closed', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [{ id: 8, expired: false, workflow_run: { id: 123, head_branch: 'main' } }];
  api.getWorkflowRun = async () => ({ path: '.github/workflows/other.yml' });
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity')));
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, false);
  assert.match(found.reason, /来源工作流/);
});

test('validateChangedPaths：方案阶段只允许 docs/plans/issue-<N>-*.md', () => {
  assert.deepEqual(validateChangedPaths('design', ['docs/plans/issue-88-demo.md']), []);
  assert.ok(validateChangedPaths('design', ['src/app.js']).length > 0);
  assert.ok(validateChangedPaths('design', ['docs/plans/other.md']).length > 0);
});

test('validateChangedPaths：代码阶段拒绝控制面与敏感路径', () => {
  assert.deepEqual(validateChangedPaths('code', ['src/app.js', 'test/a.test.js', 'docs/usage.md']), []);
  for (const file of ['.github/workflows/deploy.yml', '.github/tri-agent.json', 'scripts/ci/tri-agent-lib.mjs', 'deploy/deploy.env', 'data/site.db', '.tri-agent/prompt.md', '.tri-agent-artifacts/context.json', '.tri-agent', '.tri-agent-artifacts']) {
    assert.ok(validateChangedPaths('code', [file]).length > 0, `${file} 应被拒绝`);
  }
});

test('validateChanges：仅放行普通的部署环境配置模板，继续拦截实际配置及相似路径', () => {
  const template = 'deploy/deploy.env.example';
  assert.deepEqual(validateChangedPaths('code', [template]), []);
  for (const file of ['deploy/deploy.env', 'deploy/deploy.env.local', `${template}.bak`, `${template}/local`]) {
    assert.match(validateChangedPaths('code', [file]).join('\n'), /禁止自动修改控制面或敏感路径/);
  }
  const symlink = [{ path: template, oldMode: '100644', newMode: '120000', status: 'T' }];
  assert.match(validateChanges('code', 153, symlink).errors.join('\n'), /符号链接/);
});

test('parseRawDiff/validateChanges：封堵非 ASCII、重命名、符号链接与子目录 .env 绕过', () => {
  const raw = [
    ':000000 100644 000 111 A\0.github/workflows/中文.yml\0',
    ':100644 000000 111 000 D\0.github/workflows/deploy.yml\0',
    ':000000 100644 000 111 A\0src/moved.yml\0',
    ':000000 120000 000 111 A\0link-to-secret\0',
    ':000000 100644 000 111 A\0deploy/.env\0',
    ':000000 100644 000 111 A\0src/.env.local\0',
  ].join('');
  const changes = parseRawDiff(raw);
  assert.equal(changes[0].path, '.github/workflows/中文.yml');
  const errors = validateChanges('code', 88, changes).errors;
  assert.ok(errors.some((e) => e.includes('中文.yml')));
  assert.ok(errors.some((e) => e.includes('deploy.yml')));
  assert.ok(errors.some((e) => e.includes('符号链接')));
  assert.ok(errors.some((e) => e.includes('deploy/.env')));
  assert.ok(errors.some((e) => e.includes('src/.env.local')));
});

test('validateChanges：Design PR 只允许本 Issue 的单个方案文件', () => {
  const two = parseRawDiff([
    ':000000 100644 000 111 A\0docs/plans/issue-88-a.md\0',
    ':000000 100644 000 111 A\0docs/plans/issue-99-b.md\0',
  ].join(''));
  const errors = validateChanges('design', 88, two).errors;
  assert.ok(errors.some((e) => e.includes('只能包含 1 个')));
  assert.ok(errors.some((e) => e.includes('issue-99-b.md')));
  const renamed = parseRawDiff([
    ':100644 000000 111 000 D\0.github/workflows/deploy.yml\0',
    ':000000 100644 000 111 A\0docs/plans/issue-88-a.md\0',
  ].join(''));
  assert.ok(validateChanges('design', 88, renamed).errors.some((e) => e.includes('只能包含 1 个')));
});

test('readIndexChanges：真实 git 索引覆盖非 ASCII 路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-index-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'a.txt'), 'a');
    execFileSync('git', ['add', 'a.txt'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: dir });
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', '中文.yml'), 'x');
    execFileSync('git', ['add', '-A'], { cwd: dir });
    const changes = readIndexChanges(dir);
    assert.ok(changes.some((c) => c.path === '.github/workflows/中文.yml'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderPrompt：--extra 覆盖 null，且正文中的 {{...}} 不触发误报', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-prompt-'));
  const oldWorkspace = process.env.GITHUB_WORKSPACE;
  try {
    const template = join(dir, 't.md');
    const context = join(dir, 'c.json');
    const out = join(dir, 'o.md');
    writeFileSync(template, 'PR={{PR_NUMBER}} SHA={{HEAD_SHA}} BODY={{ISSUE_BODY}}');
    writeFileSync(context, JSON.stringify({ pr_number: null, head_sha: null, issue_body: '示例 {{TOKEN}}' }));
    process.env.GITHUB_WORKSPACE = dir;
    renderPrompt({ template, context, out, extra: `PR_NUMBER=114,HEAD_SHA=${SHA}` });
    const rendered = readFileSync(out, 'utf8');
    assert.match(rendered, /PR=114/);
    assert.match(rendered, new RegExp(`SHA=${SHA}`));
    assert.match(rendered, /\{\{TOKEN\}\}/);
  } finally {
    if (oldWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = oldWorkspace;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderPrompt：--extra 覆盖 PLAN_PATH 后按新路径读取 PLAN_CONTENT', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-prompt-'));
  const oldWorkspace = process.env.GITHUB_WORKSPACE;
  try {
    mkdirSync(join(dir, 'docs', 'plans'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'plans', 'issue-88-custom.md'), '# 自定义方案\n\n正文内容。\n');
    const template = join(dir, 't.md');
    const context = join(dir, 'c.json');
    const out = join(dir, 'o.md');
    writeFileSync(template, 'PATH={{PLAN_PATH}}\nCONTENT={{PLAN_CONTENT}}');
    writeFileSync(context, JSON.stringify({ plan_path: 'docs/plans/issue-88-old.md' }));
    process.env.GITHUB_WORKSPACE = dir;
    renderPrompt({ template, context, out, extra: 'PLAN_PATH=docs/plans/issue-88-custom.md' });
    const rendered = readFileSync(out, 'utf8');
    assert.match(rendered, /PATH=docs\/plans\/issue-88-custom\.md/);
    assert.match(rendered, /自定义方案/);
  } finally {
    if (oldWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = oldWorkspace;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive：读取真实临时目录并归档有效回执', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldOut = process.env.GITHUB_OUTPUT;
  try {
    const raw = join(dir, 'raw');
    const existing = join(dir, 'existing');
    const out = join(dir, 'out');
    mkdirSync(raw, { recursive: true });
    mkdirSync(existing, { recursive: true });
    const rawReceipt = (reviewer, extra = {}) => ({
      schema: 2, pr_number: 114, issue_number: 88, phase: 'code',
      checked_out_sha: SHA, builder: 'codex', reviewer,
      verdict: 'APPROVE', blocking: [], suggestions: [], run_id: 12345, run_attempt: 1, ...extra,
    });
    writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify(rawReceipt('antigravity')));
    writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify(rawReceipt('opencode')));
    process.env.GITHUB_RUN_ID = '12345';
    delete process.env.GITHUB_OUTPUT;
    archive({
      action: 'implement_code', phase: 'code', builder: 'codex', pr: '114', sha: SHA, issue: '88', round: '1',
      'review-run-attempt': '1',
      'raw-dir': raw, 'existing-dir': existing, 'out-dir': out,
      'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
      'revision-out': join(dir, 'revision.json'), 'max-revisions': '1', 'revisions-used': '0', 'run-url': 'https://x',
    });
    const receipt = JSON.parse(readFileSync(join(out, 'antigravity', 'receipt.json'), 'utf8'));
    assert.equal(receipt.run_id, 12345);
    assert.match(readFileSync(join(dir, 'comment.md'), 'utf8'), /双审通过/);
    assert.equal(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).approved, true);
  } finally {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRun;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive：旧运行/旧尝试的原始回执不会被改写成本轮结果', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldOut = process.env.GITHUB_OUTPUT;
  try {
    const raw = join(dir, 'raw');
    const existing = join(dir, 'existing');
    mkdirSync(raw, { recursive: true });
    mkdirSync(existing, { recursive: true });
    const base = { schema: 2, pr_number: 114, issue_number: 88, phase: 'code', checked_out_sha: SHA, builder: 'codex', verdict: 'APPROVE', blocking: [], suggestions: [] };
    writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify({ ...base, reviewer: 'antigravity', run_id: 11111, run_attempt: 1 }));
    writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify({ ...base, reviewer: 'opencode', run_id: 11111, run_attempt: 1 }));
    process.env.GITHUB_RUN_ID = '12345';
    delete process.env.GITHUB_OUTPUT;
    archive({
      action: 'implement_code', phase: 'code', builder: 'codex', pr: '114', sha: SHA, issue: '88', round: '1',
      'raw-dir': raw, 'existing-dir': existing, 'out-dir': join(dir, 'out'),
      'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
      'revision-out': join(dir, 'revision.json'), 'max-revisions': '1', 'revisions-used': '0', 'run-url': 'https://x',
    });
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
    assert.equal(summary.approved, false);
    assert.equal(summary.paused, true);
    assert.match(readFileSync(join(dir, 'comment.md'), 'utf8'), /暂停/);
    assert.equal(existsSync(join(dir, 'out', 'antigravity', 'receipt.json')), false);
  } finally {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRun;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive：仅重跑归档时用 review 声明的原尝试原始回执接续审核', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const oldOut = process.env.GITHUB_OUTPUT;
  try {
    const raw = join(dir, 'raw');
    const existing = join(dir, 'existing');
    mkdirSync(raw, { recursive: true });
    mkdirSync(existing, { recursive: true });
    const base = { schema: 2, pr_number: 114, issue_number: 88, phase: 'code', checked_out_sha: SHA, builder: 'codex', verdict: 'APPROVE', blocking: [], suggestions: [], run_id: 12345, run_attempt: 2 };
    writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify({ ...base, reviewer: 'antigravity' }));
    writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify({ ...base, reviewer: 'opencode' }));
    process.env.GITHUB_RUN_ID = '12345';
    process.env.GITHUB_RUN_ATTEMPT = '3';
    delete process.env.GITHUB_OUTPUT;
    archive({
      action: 'implement_code', phase: 'code', builder: 'codex', pr: '114', sha: SHA, issue: '88', round: '1',
      'raw-dir': raw, 'existing-dir': existing, 'out-dir': join(dir, 'out'),
      'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
      'revision-out': join(dir, 'revision.json'), 'max-revisions': '1', 'revisions-used': '0', 'run-url': 'https://x',
      'review-run-id': '12345', 'review-run-attempt': '2',
      'review-min-run-id': '12345', 'review-min-run-attempt': '2',
    });
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
    assert.equal(summary.approved, true);
    const receipt = JSON.parse(readFileSync(join(dir, 'out', 'antigravity', 'receipt.json'), 'utf8'));
    assert.equal(receipt.run_id, 12345);
    assert.equal(receipt.run_attempt, 3);
    assert.equal(receipt.review_run_id, 12345);
    assert.equal(receipt.review_run_attempt, 2);
  } finally {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRun;
    if (oldAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT; else process.env.GITHUB_RUN_ATTEMPT = oldAttempt;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive：全量重跑缺少新审核时拒绝旧尝试原始回执', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const oldOut = process.env.GITHUB_OUTPUT;
  try {
    const raw = join(dir, 'raw');
    const existing = join(dir, 'existing');
    mkdirSync(raw, { recursive: true });
    mkdirSync(existing, { recursive: true });
    const base = { schema: 2, pr_number: 114, issue_number: 88, phase: 'code', checked_out_sha: SHA, builder: 'codex', verdict: 'APPROVE', blocking: [], suggestions: [], run_id: 12345, run_attempt: 1 };
    writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify({ ...base, reviewer: 'antigravity' }));
    writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify({ ...base, reviewer: 'opencode' }));
    process.env.GITHUB_RUN_ID = '12345';
    process.env.GITHUB_RUN_ATTEMPT = '2';
    delete process.env.GITHUB_OUTPUT;
    archive({
      action: 'implement_code', phase: 'code', builder: 'codex', pr: '114', sha: SHA, issue: '88', round: '1',
      'raw-dir': raw, 'existing-dir': existing, 'out-dir': join(dir, 'out'),
      'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
      'revision-out': join(dir, 'revision.json'), 'max-revisions': '1', 'revisions-used': '0', 'run-url': 'https://x',
      'review-run-id': '12345', 'review-run-attempt': '2',
      'review-min-run-id': '12345', 'review-min-run-attempt': '2',
    });
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
    assert.equal(summary.approved, false);
    assert.equal(summary.paused, true);
    assert.match(readFileSync(join(dir, 'comment.md'), 'utf8'), /暂停/);
    assert.equal(existsSync(join(dir, 'out', 'antigravity', 'receipt.json')), false);
    assert.match(summary.reviewers.antigravity.errors[0], /run_attempt 期望 2，实际 1/);
  } finally {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRun;
    if (oldAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT; else process.env.GITHUB_RUN_ATTEMPT = oldAttempt;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive：连续补审保留原始审核身份，仅旧格式回填', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const oldOut = process.env.GITHUB_OUTPUT;
  try {
    const base = { schema: 2, pr_number: 114, issue_number: 88, phase: 'code', checked_out_sha: SHA, builder: 'codex', verdict: 'APPROVE', blocking: [], suggestions: [], run_id: 550, run_attempt: 4, review_run_id: 550, review_run_attempt: 4 };
    mkdirSync(join(dir, 'existing1'), { recursive: true });
    const writeExisting = (agent) => {
      writeFileSync(join(dir, 'existing1', `${agent}.json`), JSON.stringify({ ...base, reviewer: agent }));
    };
    writeExisting('antigravity');
    writeExisting('opencode');
    delete process.env.GITHUB_OUTPUT;
    const runArchive = (runId, attempt, existingDir, outDir) => {
      process.env.GITHUB_RUN_ID = String(runId);
      process.env.GITHUB_RUN_ATTEMPT = String(attempt);
      archive({
        action: 'implement_code', phase: 'code', builder: 'codex', pr: '114', sha: SHA, issue: '88', round: '1',
        'raw-dir': join(dir, 'raw'), 'existing-dir': existingDir, 'out-dir': outDir,
        'comment-out': join(dir, `comment-${attempt}.md`), 'summary-out': join(dir, `summary-${attempt}.json`),
        'revision-out': join(dir, `revision-${attempt}.json`), 'max-revisions': '1', 'revisions-used': '0', 'run-url': 'https://x',
        'review-min-run-id': '550', 'review-min-run-attempt': '4',
      });
      return JSON.parse(readFileSync(join(outDir, 'antigravity', 'receipt.json'), 'utf8'));
    };
    const first = runArchive(600, 2, join(dir, 'existing1'), join(dir, 'out1'));
    assert.equal(first.run_id, 600);
    assert.equal(first.run_attempt, 2);
    assert.equal(first.review_run_id, 550);
    assert.equal(first.review_run_attempt, 4);
    mkdirSync(join(dir, 'existing2'), { recursive: true });
    for (const agent of ['antigravity', 'opencode']) {
      writeFileSync(join(dir, 'existing2', `${agent}.json`), readFileSync(join(dir, 'out1', agent, 'receipt.json')));
    }
    const second = runArchive(700, 1, join(dir, 'existing2'), join(dir, 'out2'));
    assert.equal(second.run_id, 700);
    assert.equal(second.run_attempt, 1);
    assert.equal(second.review_run_id, 550);
    assert.equal(second.review_run_attempt, 4);
    {
      const legacyDir = join(dir, 'legacy');
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, 'antigravity.json'), JSON.stringify({ ...base, reviewer: 'antigravity', run_id: 600, run_attempt: 5, review_run_id: undefined, review_run_attempt: undefined }));
      const legacy = runArchive(800, 1, legacyDir, join(dir, 'out3'));
      assert.equal(legacy.review_run_id, 600);
      assert.equal(legacy.review_run_attempt, 5);
    }
  } finally {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRun;
    if (oldAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT; else process.env.GITHUB_RUN_ATTEMPT = oldAttempt;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive：两次自动修订用尽后停止，缺一家则暂停', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldOut = process.env.GITHUB_OUTPUT;
  try {
    const raw = join(dir, 'raw');
    const existing = join(dir, 'existing');
    mkdirSync(raw, { recursive: true });
    mkdirSync(existing, { recursive: true });
    const base = { schema: 2, pr_number: 114, issue_number: 88, phase: 'code', checked_out_sha: SHA, builder: 'codex', run_id: 12345, run_attempt: 1 };
    writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify({ ...base, reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'src/a.js:1', detail: '需要修复' }], suggestions: [] }));
    writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify({ ...base, reviewer: 'opencode', verdict: 'APPROVE', blocking: [], suggestions: [] }));
    process.env.GITHUB_RUN_ID = '12345';
    delete process.env.GITHUB_OUTPUT;
    const args = {
      action: 'implement_code', phase: 'code', builder: 'codex', pr: '114', sha: SHA, issue: '88', round: '1',
      'review-run-attempt': '1',
      'raw-dir': raw, 'existing-dir': existing, 'out-dir': join(dir, 'out'),
      'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
      'revision-out': join(dir, 'revision.json'), 'max-revisions': '2', 'run-url': 'https://x',
    };
    for (const used of [0, 1]) {
      archive({ ...args, action: used ? 'review_pr' : 'implement_code', 'revisions-used': String(used) });
      const revision = JSON.parse(readFileSync(args['revision-out'], 'utf8'));
      assert.equal(revision.revision_number, used + 1);
      assert.equal(revision.checked_out_sha, SHA);
      assert.equal(revision.blocking.length, 1);
      assert.match(readFileSync(args['comment-out'], 'utf8'), new RegExp(`第 ${used + 1} 次自动修订`));
    }
    rmSync(args['revision-out']);
    for (const action of ['review_pr', 'implement_code', 'draft_design']) {
      archive({ ...args, action, 'revisions-used': '2' });
      const summary = JSON.parse(readFileSync(args['summary-out'], 'utf8'));
      assert.equal(summary.revise, false);
      assert.equal(summary.escalated, true);
      assert.equal(existsSync(args['revision-out']), false);
    }
    assert.match(readFileSync(args['comment-out'], 'utf8'), /已达自动修订上限.*review_pr/);
    for (const [limit, used, revise] of [[0, 0, false], [1, 0, true], [1, 1, false]]) {
      rmSync(args['revision-out'], { force: true });
      archive({ ...args, 'max-revisions': String(limit), 'revisions-used': String(used) });
      assert.equal(existsSync(args['revision-out']), revise);
      assert.equal(JSON.parse(readFileSync(args['summary-out'], 'utf8')).escalated, !revise);
      assert.match(readFileSync(args['comment-out'], 'utf8'), new RegExp(`自动修订已用：${used}/${limit}`));
    }
    rmSync(join(raw, 'review-opencode.json'));
    archive({
      ...args, action: 'review_pr', 'revisions-used': '1', 'out-dir': join(dir, 'out2'),
    });
    const paused = JSON.parse(readFileSync(args['summary-out'], 'utf8'));
    assert.equal(paused.revisions_used, 1);
    assert.equal(paused.paused, true);
    assert.equal(paused.revise, false);
  } finally {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRun;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive：旧人工核验前缀不再豁免阻塞，按普通阻塞触发自动修订与上限', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-manual-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldOut = process.env.GITHUB_OUTPUT;
  try {
    const raw = join(dir, 'raw');
    const existing = join(dir, 'existing');
    mkdirSync(raw, { recursive: true });
    mkdirSync(existing, { recursive: true });
    const base = { schema: 2, pr_number: 114, issue_number: 88, phase: 'code', checked_out_sha: SHA, builder: 'codex', run_id: 12345, run_attempt: 1, suggestions: [] };
    const args = {
      action: 'implement_code', phase: 'code', builder: 'codex', pr: '114', sha: SHA, issue: '88', round: '1',
      'review-run-attempt': '1',
      'raw-dir': raw, 'existing-dir': existing, 'out-dir': join(dir, 'out'),
      'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
      'revision-out': join(dir, 'revision.json'), 'max-revisions': '2', 'revisions-used': '0', 'run-url': 'https://x',
    };
    const writeReceipts = (blocking) => {
      writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify({ ...base, reviewer: 'antigravity', verdict: 'REQUEST_CHANGES', blocking }));
      writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify({ ...base, reviewer: 'opencode', verdict: 'APPROVE', blocking: [] }));
    };
    process.env.GITHUB_RUN_ID = '12345';
    delete process.env.GITHUB_OUTPUT;

    writeReceipts([{ location: 'Issue 验收', detail: '【人工核验】在 320px/720px 视口核对页脚，无横向溢出' }]);
    archive(args);
    let summary = JSON.parse(readFileSync(args['summary-out'], 'utf8'));
    assert.equal(summary.revise, true, '旧前缀阻塞必须按普通阻塞触发自动修订');
    assert.equal(summary.escalated, false);
    assert.equal('manual_only' in summary, false);
    assert.equal(summary.blocking_count, 1);
    const revision = JSON.parse(readFileSync(args['revision-out'], 'utf8'));
    assert.equal(revision.blocking.length, 1);
    assert.equal(revision.blocking[0].detail, '【人工核验】在 320px/720px 视口核对页脚，无横向溢出');
    const comment = readFileSync(args['comment-out'], 'utf8');
    assert.match(comment, /自动修订/);
    assert.ok(!comment.includes('待维护者核验'));

    writeReceipts([
      { location: 'Issue 验收', detail: '【人工核验】在 320px/720px 视口核对页脚，无横向溢出' },
      { location: 'src/a.js:1', detail: '需要修复' },
    ]);
    archive(args);
    summary = JSON.parse(readFileSync(args['summary-out'], 'utf8'));
    assert.equal(summary.revise, true);
    assert.equal(summary.blocking_count, 2);
    const mixed = JSON.parse(readFileSync(args['revision-out'], 'utf8'));
    assert.equal(mixed.blocking.length, 2);

    archive({ ...args, 'revisions-used': '2' });
    summary = JSON.parse(readFileSync(args['summary-out'], 'utf8'));
    assert.equal(summary.revise, false);
    assert.equal(summary.escalated, true);
    assert.match(readFileSync(args['comment-out'], 'utf8'), /已达自动修订上限/);
  } finally {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = oldRun;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkDesignDoc：校验头部版本/日期与占位符', () => {
  const good = '# 方案\n\n> 版本 v1.45.0 · 更新日期 2026-11-26 · 状态：待实施\n\n## 目标\n\n内容。\n';
  assert.deepEqual(checkDesignDoc('docs/plans/issue-88-demo.md', good, { version: '1.45.0', date: '2026-11-26' }), []);
  assert.ok(checkDesignDoc('docs/plans/issue-88-demo.md', good.replace('1.45.0', '1.44.2'), { version: '1.45.0', date: '2026-11-26' }).length > 0);
  assert.ok(checkDesignDoc('docs/plans/issue-88-demo.md', `${good}\nTBD\n`, { version: '1.45.0', date: '2026-11-26' }).length > 0);
  assert.ok(checkDesignDoc('docs/other.md', good, { version: '1.45.0', date: '2026-11-26' }).length > 0);
});

function createPrepareFixture({
  headSha = SHA,
  initialBody = managedBody({ head_sha: headSha }),
  initialStatuses = [{ context: GATE_CONTEXT, state: 'success', description: '双审通过：antigravity、opencode' }],
  onDispatch = null,
  onStatusQuery = null,
  onPostStatus = null,
  onPatchPull = null,
  onFindOpenPull = null,
  artifacts = {
    [`tri-agent-receipt-pr112-${headSha}-antigravity`]: [{ id: 101 }],
    [`tri-agent-receipt-pr112-${headSha}-opencode`]: [{ id: 102 }],
  },
  receiptPayloads = {},
} = {}) {
  const currentPr = pr({
    body: initialBody,
    head: { ref: 'feat/issue-88-demo', sha: headSha, repo: { full_name: 'o/r' } },
    base: { ref: 'main', sha: BASE, repo: { full_name: 'o/r' } },
  });
  const statusHistory = [...initialStatuses];
  const dispatched = [];
  const deletedArtifacts = [];
  const patchCalls = [];
  let statusPollCount = 0;

  const jsonRes = (data, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (data === null ? '' : JSON.stringify(data)),
  });

  const api = new GitHubApi({
    repo: 'o/r',
    token: 't',
    fetchImpl: async (url, init = {}) => {
      const parsedUrl = new URL(url);
      const { pathname } = parsedUrl;
      const method = init.method || 'GET';
      const payload = init.body ? JSON.parse(init.body) : null;

      if (method === 'GET' && pathname === '/repos/o/r/pulls') {
        if (parsedUrl.searchParams.get('state') === 'closed') {
          return jsonRes([{
            number: 111,
            state: 'closed',
            merged_at: '2026-12-01T00:00:00Z',
            base: { ref: 'main', sha: BASE },
            head: { ref: 'design/issue-88-demo', sha: BASE },
            body: managedBody({
              pr_number: 111,
              issue_number: 88,
              phase: 'design',
              builder: 'antigravity',
              branch: 'design/issue-88-demo',
              plan_path: 'docs/plans/issue-88-demo.md',
            }),
          }]);
        }
        const snapshot = structuredClone(currentPr);
        if (onFindOpenPull) {
          await onFindOpenPull({ snapshot, currentPr, statusHistory, api });
        }
        return jsonRes([snapshot]);
      }
      if (method === 'GET' && pathname === '/repos/o/r/pulls/112') return jsonRes(currentPr);
      if (method === 'PATCH' && pathname === '/repos/o/r/pulls/112') {
        patchCalls.push(payload);
        if (onPatchPull) {
          const override = await onPatchPull({ payload, currentPr, statusHistory, jsonRes });
          if (override) return override;
        }
        currentPr.body = payload.body;
        return jsonRes(currentPr);
      }
      if (method === 'GET' && pathname === '/repos/o/r/issues/88') {
        return jsonRes({ number: 88, title: '示例需求', body: '内容' });
      }
      if (method === 'GET' && pathname === '/repos/o/r/pulls/112/commits') return jsonRes([]);
      if (method === 'POST' && pathname === `/repos/o/r/statuses/${headSha}`) {
        if (onPostStatus) {
          const override = onPostStatus({ payload, currentPr, statusHistory, jsonRes });
          if (override) return override;
        }
        statusHistory.unshift({
          context: payload.context,
          state: payload.state,
          description: payload.description,
        });
        return jsonRes({ state: payload.state }, 201);
      }
      if (method === 'GET' && pathname === `/repos/o/r/commits/${headSha}/status`) {
        statusPollCount += 1;
        if (onStatusQuery) {
          const override = await onStatusQuery({ count: statusPollCount, statusHistory, currentPr, jsonRes, api });
          if (override) return override;
        }
        const latestByContext = new Map();
        for (const row of statusHistory) {
          if (!latestByContext.has(row.context)) latestByContext.set(row.context, row);
        }
        return jsonRes({ state: latestByContext.get(GATE_CONTEXT)?.state || 'pending', statuses: [...latestByContext.values()] });
      }
      if (method === 'POST' && pathname.startsWith('/repos/o/r/actions/workflows/') && pathname.endsWith('/dispatches')) {
        dispatched.push({ workflow: pathname.split('/')[6], ...payload });
        if (onDispatch) {
          const override = await onDispatch({ workflow: pathname.split('/')[6], payload, statusHistory, currentPr, jsonRes, api });
          if (override) return override;
        }
        return jsonRes(null, 204);
      }
      if (method === 'GET' && pathname === '/repos/o/r/actions/artifacts') {
        const name = parsedUrl.searchParams.get('name');
        if (name === `tri-agent-receipt-pr111-${BASE}-codex`) {
          return jsonRes({ artifacts: [{ id: 901, name, expired: false, workflow_run: { id: 900, head_branch: 'main' } }] });
        }
        if (name === `tri-agent-receipt-pr111-${BASE}-opencode`) {
          return jsonRes({ artifacts: [{ id: 902, name, expired: false, workflow_run: { id: 900, head_branch: 'main' } }] });
        }
        const rows = (artifacts[name] || []).map((row) => ({ ...row, name }));
        return jsonRes({ artifacts: rows });
      }
      const runMatch = /^\/repos\/o\/r\/actions\/runs\/(\d+)$/.exec(pathname);
      if (method === 'GET' && runMatch) {
        return jsonRes({ id: Number(runMatch[1]), path: '.github/workflows/tri-agent-dev.yml' });
      }
      const zipMatch = /^\/repos\/o\/r\/actions\/artifacts\/(\d+)\/zip$/.exec(pathname);
      if (method === 'GET' && zipMatch) {
        const artifactId = Number(zipMatch[1]);
        let payloadObj = receiptPayloads[artifactId];
        if (!payloadObj && (artifactId === 901 || artifactId === 902)) {
          payloadObj = receipt(artifactId === 901 ? 'codex' : 'opencode', {
            pr_number: 111,
            issue_number: 88,
            phase: 'design',
            checked_out_sha: BASE,
            builder: 'antigravity',
            verdict: 'APPROVE',
            blocking: [],
            suggestions: [],
            run_id: 900,
          });
        }
        if (!payloadObj) return jsonRes({ message: 'Not Found' }, 404);
        const zip = makeStoredZip('receipt.json', JSON.stringify(payloadObj));
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          arrayBuffer: async () => zip,
          text: async () => '',
        };
      }
      const delMatch = /^\/repos\/o\/r\/actions\/artifacts\/(\d+)$/.exec(pathname);
      if (method === 'DELETE' && delMatch) {
        deletedArtifacts.push(Number(delMatch[1]));
        return jsonRes(null, 204);
      }
      throw new Error(`未模拟的 API 调用：${method} ${pathname}`);
    },
  });

  return {
    api,
    currentPr,
    statusHistory,
    dispatched,
    deletedArtifacts,
    patchCalls,
    getStatusPollCount: () => statusPollCount,
  };
}

async function runFullReviewPrepare(fixture, { runId = '500', runAttempt = '1', pollAttempts = 3, pollIntervalMs = 3000, clock = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tri-prepare-'));
  const saved = {
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
    GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT,
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
  };
  let nowMs = 1_700_000_000_000;
  const now = clock ? clock.now : () => nowMs;
  const sleep = clock ? clock.sleep : async (ms) => { nowMs += ms; };
  try {
    mkdirSync(join(dir, '.github'), { recursive: true });
    writeFileSync(join(dir, '.github', 'tri-agent.json'), JSON.stringify({
      agents: ['codex', 'antigravity', 'opencode'],
      defaults: { design_builder: 'codex', code_builder: 'codex' },
      max_auto_revisions: 1,
      gate: { design_maintainer_override: { enabled: true, allowed_approvers: ['zxq1002'] } },
    }));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.45.0' }));
    writeFileSync(join(dir, 'CHANGELOG.md'), '| v1.45.0 | 2026-11-26 | 初始 |\n');
    process.env.GITHUB_REPOSITORY = 'o/r';
    process.env.GITHUB_TOKEN = 't';
    process.env.GITHUB_RUN_ID = runId;
    process.env.GITHUB_RUN_ATTEMPT = runAttempt;
    process.env.GITHUB_WORKSPACE = dir;
    process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
    process.env.GITHUB_REF = 'refs/heads/main';
    process.env.GITHUB_ACTOR = 'zxq1002';
    process.env.GITHUB_TRIGGERING_ACTOR = 'zxq1002';
    delete process.env.GITHUB_OUTPUT;

    await prepare(
      {
        action: 'review_pr',
        pr: '112',
        'full-review': 'true',
        'context-out': join(dir, '.tri-agent', 'context.json'),
        'existing-dir': join(dir, '.tri-agent', 'existing'),
      },
      { api: fixture.api, pollAttempts, pollIntervalMs, now, sleep },
    );
    return JSON.parse(readFileSync(join(dir, '.tri-agent', 'context.json'), 'utf8'));
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('isStatusVisibleBefore：以 created_at 判定可见时点，不按本地响应时间', () => {
  const deadline = Date.parse('2026-11-27T00:00:00Z');
  assert.equal(isStatusVisibleBefore({ created_at: '2026-11-26T23:59:59Z' }, deadline, deadline + 1000), true);
  assert.equal(isStatusVisibleBefore({ created_at: '2026-11-27T00:00:01Z' }, deadline, deadline - 1000), false);
  assert.equal(isStatusVisibleBefore({ created_at: '2026-11-27T00:00:00Z' }, deadline, deadline - 1000), false);
  assert.equal(isStatusVisibleBefore({ created_at: '2026-11-27T00:00:00Z' }, deadline + 400, deadline + 1000), false);
  assert.equal(isStatusVisibleBefore({ created_at: '2026-11-26T23:59:59Z' }, deadline + 400, deadline + 1000), true);
  assert.equal(isStatusVisibleBefore({}, deadline, deadline - 1), true);
});

test('beginFullReview：确认状态在截止后才可见时收口为可重试 failure', async () => {
  const deadline = Date.parse('2026-11-27T00:00:00Z');
  const confirm = deadline + 2000;
  const now = deadline - 100;
  const fixture = createPrepareFixture({
    onPostStatus: ({ payload, statusHistory, jsonRes }) => {
      if (payload.description === formatAcceptedDescription('600.1')) {
        statusHistory.unshift({
          context: GATE_CONTEXT,
          state: 'pending',
          description: payload.description,
          created_at: new Date(confirm + 1000).toISOString(),
        });
        return jsonRes({ state: payload.state }, 201);
      }
      return null;
    },
  });
  const result = await beginFullReview({
    api: fixture.api,
    prNumber: 112,
    sha: SHA,
    reviewEpoch: '600.1',
    targetUrl: 'https://g/r/600',
    deadlineMs: deadline,
    confirmDeadlineMs: confirm,
    now: () => now,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.status_closed, true);
  assert.match(result.reason, /截止后生效/);
  assert.equal(fixture.statusHistory[0].state, 'failure');
});

test('beginFullReview：确认状态截止前已可见、仅 HTTP 响应晚到时仍受理', async () => {
  const deadline = Date.parse('2026-11-27T00:00:00Z');
  const confirm = deadline + 2000;
  let now = deadline - 100;
  const fixture = createPrepareFixture({
    onPostStatus: ({ payload, statusHistory, jsonRes }) => {
      if (payload.description === formatAcceptedDescription('600.1')) {
        statusHistory.unshift({
          context: GATE_CONTEXT,
          state: 'pending',
          description: payload.description,
          created_at: new Date(confirm - 1000).toISOString(),
        });
        now = confirm + 1000;
        return jsonRes({ state: payload.state }, 201);
      }
      return null;
    },
  });
  const result = await beginFullReview({
    api: fixture.api,
    prNumber: 112,
    sha: SHA,
    reviewEpoch: '600.1',
    targetUrl: 'https://g/r/600',
    deadlineMs: deadline,
    confirmDeadlineMs: confirm,
    now: () => now,
  });
  assert.equal(result.accepted, true);
  assert.equal(classifyManagement(fixture.currentPr).review_epoch, '600.1');
  assert.equal(fixture.statusHistory[0].description, '全量复审已受理 #600.1');
});

test('prepare(full_review)：仅在串行门禁入口受理（推进标记且写入最新 pending）后才删除旧回执', async () => {
  let pendingEpoch = null;
  let deletedBeforeGateAccept = -1;
  const fixture = createPrepareFixture({
    onDispatch: ({ payload }) => {
      pendingEpoch = payload.inputs.review_epoch;
    },
    onStatusQuery: async ({ count, api }) => {
      if (count === 3 && pendingEpoch) {
        deletedBeforeGateAccept = fixture.deletedArtifacts.length;
        await beginFullReview({ api, prNumber: 112, sha: SHA, reviewEpoch: pendingEpoch, targetUrl: 'https://g/r/500' });
      }
    },
  });
  const ctx = await runFullReviewPrepare(fixture, { runId: '500', runAttempt: '1', pollAttempts: 5 });
  assert.equal(deletedBeforeGateAccept, 0);
  assert.ok(fixture.getStatusPollCount() >= 5);
  assert.equal(fixture.dispatched[0].inputs.review_epoch, '500.1');
  assert.equal(classifyManagement(fixture.currentPr).review_epoch, '500.1');
  assert.equal(fixture.statusHistory[0].state, 'pending');
  assert.equal(fixture.statusHistory[0].description, '全量复审已受理 #500.1');
  assert.equal(fixture.statusHistory[1].description, '全量复审占位 #500.1');
  assert.deepEqual(fixture.deletedArtifacts, [101, 102]);
  assert.deepEqual(ctx.reviewers, ['antigravity', 'opencode']);
  assert.equal(ctx.review_epoch, '500.1');
});

test('prepare(full_review)：确认查询首次 503 后在确认窗口内重试并受理', async () => {
  let nowMs = 1_700_000_000_000;
  const clock = { now: () => nowMs, sleep: async (ms) => { nowMs += ms; } };
  let gateDone = false;
  let prepareQueries = 0;
  const fixture = createPrepareFixture({
    onDispatch: async ({ payload, api }) => {
      await beginFullReview({
        api, prNumber: 112, sha: SHA, reviewEpoch: payload.inputs.review_epoch, targetUrl: 'https://g/r/600',
        deadlineMs: payload.inputs.deadline_ms, confirmDeadlineMs: payload.inputs.confirm_deadline_ms,
        now: clock.now, sleep: clock.sleep,
      });
      gateDone = true;
    },
    onStatusQuery: ({ jsonRes }) => {
      if (gateDone) {
        prepareQueries += 1;
        if (prepareQueries === 1) return jsonRes({ message: 'Service Unavailable' }, 503);
      }
      return null;
    },
  });
  const ctx = await runFullReviewPrepare(fixture, { runId: '600', runAttempt: '1', pollAttempts: 4, pollIntervalMs: 1000, clock });
  assert.equal(ctx.review_epoch, '600.1');
  assert.ok(prepareQueries >= 2);
  assert.deepEqual(fixture.deletedArtifacts, [101, 102]);
});

test('prepare(full_review)：确认查询窗口内持续 503 时不删回执并报告未读取', async () => {
  let nowMs = 1_700_000_000_000;
  const clock = { now: () => nowMs, sleep: async (ms) => { nowMs += ms; } };
  let gateDone = false;
  const fixture = createPrepareFixture({
    onDispatch: async ({ payload, api }) => {
      await beginFullReview({
        api, prNumber: 112, sha: SHA, reviewEpoch: payload.inputs.review_epoch, targetUrl: 'https://g/r/600',
        deadlineMs: payload.inputs.deadline_ms, confirmDeadlineMs: payload.inputs.confirm_deadline_ms,
        now: clock.now, sleep: clock.sleep,
      });
      gateDone = true;
    },
    onStatusQuery: ({ jsonRes }) => (gateDone ? jsonRes({ message: 'Service Unavailable' }, 503) : null),
  });
  await assert.rejects(
    () => runFullReviewPrepare(fixture, { runId: '600', runAttempt: '1', pollAttempts: 3, pollIntervalMs: 100, clock }),
    /未被门禁入口受理.*查询门禁受理状态失败/,
  );
  assert.equal(fixture.deletedArtifacts.length, 0);
});

test('prepare(full_review)：主窗口末次查询 503 后仍在确认窗口内重试并受理', async () => {
  let nowMs = 1_700_000_000_000;
  const clock = { now: () => nowMs, sleep: async (ms) => { nowMs += ms; } };
  let dispatchInputs = null;
  let armed = false;
  let mainQueries = 0;
  let heldAccepted = null;
  const fixture = createPrepareFixture({
    onDispatch: async ({ payload, statusHistory, api }) => {
      dispatchInputs = payload.inputs;
      const result = await beginFullReview({
        api, prNumber: 112, sha: SHA, reviewEpoch: dispatchInputs.review_epoch, targetUrl: 'https://g/r/600',
        deadlineMs: Number(dispatchInputs.deadline_ms),
        confirmDeadlineMs: Number(dispatchInputs.confirm_deadline_ms),
        now: clock.now, sleep: clock.sleep,
      });
      assert.equal(result.accepted, true);
      // 隐藏受理状态，模拟主窗口内迟迟读不到、末次查询又遇到 503。
      heldAccepted = statusHistory.shift();
      assert.match(heldAccepted.description, /全量复审已受理 #600\.1/);
      armed = true;
      return null;
    },
    onStatusQuery: ({ statusHistory, jsonRes }) => {
      if (!armed) return null;
      mainQueries += 1;
      if (mainQueries === 2) return jsonRes({ message: 'Service Unavailable' }, 503);
      if (mainQueries === 3 && heldAccepted) statusHistory.unshift(heldAccepted);
      return null;
    },
  });
  const ctx = await runFullReviewPrepare(fixture, { runId: '600', runAttempt: '1', pollAttempts: 2, pollIntervalMs: 1000, clock });
  assert.equal(ctx.review_epoch, '600.1');
  assert.equal(ctx.review_min_run_id, 600);
  assert.equal(ctx.review_min_run_attempt, 1);
  assert.ok(mainQueries >= 3);
  assert.deepEqual(fixture.deletedArtifacts, [101, 102]);
});

test('prepare(full_review)：主窗口后持续 503 时不删回执并报告确认未读取', async () => {
  let nowMs = 1_700_000_000_000;
  const clock = { now: () => nowMs, sleep: async (ms) => { nowMs += ms; } };
  let dispatchInputs = null;
  let armed = false;
  const fixture = createPrepareFixture({
    onDispatch: async ({ payload, statusHistory, api }) => {
      dispatchInputs = payload.inputs;
      await beginFullReview({
        api, prNumber: 112, sha: SHA, reviewEpoch: dispatchInputs.review_epoch, targetUrl: 'https://g/r/600',
        deadlineMs: Number(dispatchInputs.deadline_ms),
        confirmDeadlineMs: Number(dispatchInputs.confirm_deadline_ms),
        now: clock.now, sleep: clock.sleep,
      });
      statusHistory.shift();
      armed = true;
      return null;
    },
    onStatusQuery: ({ jsonRes }) => (armed ? jsonRes({ message: 'Service Unavailable' }, 503) : null),
  });
  await assert.rejects(
    () => runFullReviewPrepare(fixture, { runId: '600', runAttempt: '1', pollAttempts: 2, pollIntervalMs: 1000, clock }),
    /未被门禁入口受理.*查询门禁受理状态失败/,
  );
  assert.equal(fixture.deletedArtifacts.length, 0);
});

test('prepare：新开发默认 OpenCode，断点续做保留原 Builder、复审下限和修订次数', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-resume-'));
  const saved = {
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
  };
  const branch = 'design/issue-88-plan';
  const receiptCalls = [];
  const revisionOne = { sha: '1'.repeat(40), commit: { message: 'revise\n\nTri-Agent-Revision: 1\n' } };
  const commits = [revisionOne, revisionOne]; // 分页重复的 SHA 只计一次
  let existing = null;
  let receiptMode = 'blocked';
  const existingPr = pr({
    body: managedBody({
      phase: 'design', branch, builder: 'codex', plan_path: 'docs/plans/issue-88-plan.md',
      review_min_run_id: 600, review_min_run_attempt: 2,
    }),
    head: { ref: branch, sha: SHA, repo: { full_name: 'o/r' } },
    base: { ref: 'main', sha: BASE, repo: { full_name: 'o/r' } },
  });
  const api = {
    async getIssue() {
      return {
        number: 88, title: '示例需求', state: 'open', body: '内容',
        user: { login: 'zxq1002' },
        labels: [{ name: 'tri-agent:start' }, { name: 'tri-agent:lite' }],
      };
    },
    async findOpenPullByHead() { return existing; },
    async listPullCommits() { return commits; },
    async findReceipt(args) {
      receiptCalls.push(args);
      if (receiptMode === 'missing') return { ok: false };
      if (receiptMode === 'manual') {
        return { ok: true, receipt: { blocking: [{ detail: '【人工核验】在 320px/720px 视口核对页脚' }] } };
      }
      if (receiptMode === 'mixed') {
        return { ok: true, receipt: { blocking: args.reviewer === 'antigravity'
          ? [{ detail: '【人工核验】在 320px/720px 视口核对页脚' }, { detail: '需要修复' }]
          : [{ detail: '需要修复' }] } };
      }
      return { ok: true, receipt: { blocking: receiptMode === 'blocked' ? [{ detail: '需要修复' }] : [] } };
    },
  };
  try {
    mkdirSync(join(dir, '.github'), { recursive: true });
    writeFileSync(join(dir, '.github', 'tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.45.0' }));
    writeFileSync(join(dir, 'CHANGELOG.md'), '| v1.45.0 | 2026-11-26 | 初始 |\n');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
    writeFileSync(join(dir, 'seed.txt'), 'seed\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
    process.env.GITHUB_REPOSITORY = 'o/r';
    process.env.GITHUB_WORKSPACE = dir;
    process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
    process.env.GITHUB_REF = 'refs/heads/main';
    process.env.GITHUB_ACTOR = 'zxq1002';
    process.env.GITHUB_TRIGGERING_ACTOR = 'zxq1002';
    delete process.env.GITHUB_OUTPUT;

    const baseArgs = {
      action: 'draft_design',
      issue: '88',
      'context-out': join(dir, '.tri-agent', 'context.json'),
      'existing-dir': join(dir, '.tri-agent', 'existing'),
    };
    const readContext = () => JSON.parse(readFileSync(baseArgs['context-out'], 'utf8'));
    const codeArgs = { ...baseArgs, action: 'implement_code' };
    for (const standardArgs of [codeArgs, { ...codeArgs, 'skip-design': 'false' }]) {
      await assert.rejects(() => prepare(standardArgs, { api }), /未找到.*已合并的方案文档/);
    }
    await prepare({ ...codeArgs, 'skip-design': true }, { api });
    assert.match(readContext().branch, /^fix\/issue-88-/);
    assert.equal(readContext().plan_path, null);
    assert.equal(readContext().issue_body, '内容');
    assert.deepEqual(readContext().reviewers, ['codex', 'antigravity']);

    mkdirSync(join(dir, 'docs/plans'), { recursive: true });
    writeFileSync(join(dir, 'docs/plans/issue-88-plan.md'), '# 方案\n');
    await prepare(codeArgs, { api });
    assert.match(readContext().branch, /^feat\/issue-88-/);
    assert.equal(readContext().plan_path, 'docs/plans/issue-88-plan.md');
    assert.equal(readContext().builder, 'opencode');
    assert.deepEqual(readContext().reviewers, ['codex', 'antigravity']);
    assert.equal(readContext().revisions_used, 0);
    assert.equal(readContext().max_auto_revisions, 2);
    rmSync(join(dir, 'docs'), { recursive: true });

    await prepare({ ...baseArgs, 'skip-design': true }, { api });
    assert.match(readContext().branch, /^design\/issue-88-/);
    assert.equal(readContext().builder, 'antigravity');
    assert.equal(readContext().revisions_used, 0);
    existing = existingPr;
    await prepare(baseArgs, { api });
    assert.equal(readContext().builder, 'codex');
    assert.equal(readContext().revisions_used, 1);
    assert.equal(receiptCalls.length, 2);
    for (const call of receiptCalls) {
      assert.equal(call.minRunId, 600);
      assert.equal(call.minRunAttempt, 2);
    }
    const revision = JSON.parse(readFileSync(join(dir, '.tri-agent', 'revision-request.json'), 'utf8'));
    assert.equal(revision.blocking.length, 2);
    assert.equal(revision.builder, 'codex');
    assert.equal(revision.revision_number, 2);
    const template = join(dir, 'template.md');
    const prompt = join(dir, 'prompt.md');
    writeFileSync(template, '第 {{ROUND}} 次修订\n{{REVISION_REQUEST}}\n');
    renderPrompt({ template, context: baseArgs['context-out'], revision: join(dir, '.tri-agent', 'revision-request.json'), out: prompt });
    assert.match(readFileSync(prompt, 'utf8'), /^第 2 次修订/);
    assert.match(readFileSync(prompt, 'utf8'), /NO_CHANGES_REASON:/);

    const before = receiptCalls.length;
    await assert.rejects(
      () => prepare({ ...baseArgs, builder: 'opencode' }, { api }),
      /Builder 为 codex，与本次 opencode 不一致/,
    );
    assert.equal(receiptCalls.length, before);
    receiptMode = 'approved';
    await assert.rejects(() => prepare(baseArgs, { api }), /没有待自动修订的阻塞意见.*review_pr/);
    receiptMode = 'manual';
    rmSync(join(dir, '.tri-agent', 'revision-request.json'), { force: true });
    await prepare(baseArgs, { api });
    const legacyPrefixRevision = JSON.parse(readFileSync(join(dir, '.tri-agent', 'revision-request.json'), 'utf8'));
    assert.equal(legacyPrefixRevision.blocking.length, 2, '旧人工核验前缀应按普通阻塞交给 Builder');
    assert.ok(legacyPrefixRevision.blocking.every((item) => item.detail.startsWith('【人工核验】')));
    receiptMode = 'mixed';
    await prepare(baseArgs, { api });
    const mixedRevision = JSON.parse(readFileSync(join(dir, '.tri-agent', 'revision-request.json'), 'utf8'));
    assert.equal(mixedRevision.blocking.length, 3);
    assert.ok(mixedRevision.blocking.some((item) => item.detail.startsWith('【人工核验】')));
    assert.ok(mixedRevision.blocking.some((item) => item.detail === '需要修复'));
    receiptMode = 'missing';
    await assert.rejects(() => prepare(baseArgs, { api }), /尚缺.*有效回执.*review_pr/);
    commits.push({ sha: '2'.repeat(40), commit: { message: 'revise\n\nTri-Agent-Revision: 2\n' } });
    const beforeLimit = receiptCalls.length;
    await assert.rejects(() => prepare(baseArgs, { api }), /已无自动修订额度（2\/2）/);
    assert.equal(receiptCalls.length, beforeLimit);
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('beginFullReview：确认 POST 201 已返回时不因回读 503 撤销受理', async () => {
  const deadline = Date.parse('2026-11-27T00:00:00Z');
  const confirm = deadline + 2000;
  const now = deadline - 100;
  let acceptedCreated = false;
  let postAcceptedQueries = 0;
  const fixture = createPrepareFixture({
    onPostStatus: ({ payload, statusHistory, jsonRes }) => {
      if (payload.description === formatAcceptedDescription('600.1')) {
        acceptedCreated = true;
        const row = { context: GATE_CONTEXT, state: 'pending', description: payload.description, created_at: new Date(confirm - 1000).toISOString() };
        statusHistory.unshift(row);
        return jsonRes(row, 201);
      }
      return null;
    },
    onStatusQuery: ({ jsonRes }) => {
      if (acceptedCreated) {
        postAcceptedQueries += 1;
        return jsonRes({ message: 'Service Unavailable' }, 503);
      }
      return null;
    },
  });
  const result = await beginFullReview({
    api: fixture.api, prNumber: 112, sha: SHA, reviewEpoch: '600.1', targetUrl: 'https://g/r/600',
    deadlineMs: deadline, confirmDeadlineMs: confirm, now: () => now,
  });
  assert.equal(result.accepted, true);
  assert.equal(postAcceptedQueries, 0);
  assert.equal(fixture.statusHistory[0].description, '全量复审已受理 #600.1');
});

test('prepare(full_review) + beginFullReview：串行旧裁决先收口且在途迟到覆盖不推进标记', async () => {
  // 1) 模拟 PR 级严格串行（cancel-in-progress: false）：
  // 在途旧裁决先提交 success，随后排队的 beginFullReview 推进到 500.1 并覆盖为 pending #500.1，不会出现回跳。
  const serialized = createPrepareFixture({
    initialStatuses: [{ context: GATE_CONTEXT, state: 'pending', description: '等待旧裁决' }],
    onDispatch: async ({ payload, api }) => {
      await postStatusIfCurrent({
        api, prNumber: 112, sha: SHA, state: 'success', context: GATE_CONTEXT,
        description: '旧裁决先收口', expectedReviewEpoch: null,
      });
      await beginFullReview({
        api, prNumber: 112, sha: SHA, reviewEpoch: payload.inputs.review_epoch, targetUrl: 'https://g/r/500',
      });
    },
  });
  await runFullReviewPrepare(serialized, { runId: '500', runAttempt: '1', pollAttempts: 2 });
  assert.equal(serialized.statusHistory[0].state, 'pending');
  assert.equal(serialized.statusHistory[0].description, '全量复审已受理 #500.1');
  assert.equal(serialized.statusHistory[1].description, '全量复审占位 #500.1');
  assert.equal(serialized.statusHistory[2].state, 'success');
  assert.equal(classifyManagement(serialized.currentPr).review_epoch, '500.1');
  assert.deepEqual(serialized.deletedArtifacts, [101, 102]);

  // 2) 对抗场景：若在 beginFullReview 写完 pending 后、推进纳管标记前，在途旧请求仍写入了 success，
  // beginFullReview 必须拒绝对 PR 纳管标记的推进并报错，prepare 也不删旧回执。
  const raceBeforePatch = createPrepareFixture({
    onPostStatus: ({ payload, statusHistory }) => {
      if (payload.state === 'pending') {
        statusHistory.unshift({ context: payload.context, state: payload.state, description: payload.description });
        // 紧随其后由在途请求覆写为旧 success
        statusHistory.unshift({ context: GATE_CONTEXT, state: 'success', description: '在途旧裁决覆盖' });
        return { ok: true, status: 201, text: async () => '{}' };
      }
    },
  });
  await assert.rejects(
    () => beginFullReview({
      api: raceBeforePatch.api, prNumber: 112, sha: SHA, reviewEpoch: '500.1', targetUrl: 'https://g/r/500',
    }),
    /未成为 .* 当前最新状态/,
  );
  assert.equal(classifyManagement(raceBeforePatch.currentPr).review_epoch, null);
  await assert.rejects(
    () => runFullReviewPrepare(raceBeforePatch, { runId: '500', runAttempt: '1', pollAttempts: 2 }),
    /未被门禁入口受理/,
  );
  assert.equal(raceBeforePatch.deletedArtifacts.length, 0);
});

test('beginFullReview + prepare：写 pending 失败或更新标记与补写 failure 均返回 503 时保持未受理且不推进标记', async () => {
  // 1) postStatus(pending) 返回 503：纳管标记必须保持不变，prepare 未受理且不删旧回执
  const pending503 = createPrepareFixture({
    onPostStatus: ({ jsonRes }) => jsonRes({ message: 'Service Unavailable' }, 503),
  });
  await assert.rejects(
    () => beginFullReview({ api: pending503.api, prNumber: 112, sha: SHA, reviewEpoch: '500.1', targetUrl: 'https://g/r/500' }),
    /Service Unavailable/,
  );
  assert.equal(classifyManagement(pending503.currentPr).review_epoch, null);
  assert.equal(pending503.statusHistory[0].state, 'success');

  // 2) updatePull(PATCH) 返回 503，且补写 failure 也返回 503：必须保持未受理并向上抛出原始错误，不推进标记
  let postCount = 0;
  const both503 = createPrepareFixture({
    onPostStatus: ({ payload, jsonRes }) => {
      postCount += 1;
      if (payload.state === 'failure') {
        return jsonRes({ message: 'Fallback 503' }, 503);
      }
    },
    onPatchPull: ({ jsonRes }) => jsonRes({ message: 'PR Update 503' }, 503),
  });
  await assert.rejects(
    () => beginFullReview({
      api: both503.api,
      prNumber: 112,
      sha: SHA,
      reviewEpoch: '500.1',
      targetUrl: 'https://g/r/500',
      statusCloseRetryDelayMs: 0,
    }),
    /PR Update 503/,
  );
  assert.equal(postCount, 4);
  assert.equal(classifyManagement(both503.currentPr).review_epoch, null);
  await assert.rejects(
    () => runFullReviewPrepare(both503, { runId: '500', runAttempt: '1', pollAttempts: 2 }),
    /未被门禁入口受理/,
  );
  assert.equal(both503.deletedArtifacts.length, 0);
});

test('prepare(full_review)：派发/查询 503、占位取消与更高轮次接管均中止且不改写标记和回执', async () => {
  const cancelled = createPrepareFixture();
  await assert.rejects(
    () => runFullReviewPrepare(cancelled, { runId: '500', runAttempt: '1', pollAttempts: 3 }),
    /未被门禁入口受理/,
  );
  assert.equal(classifyManagement(cancelled.currentPr).review_epoch, null);
  assert.equal(cancelled.statusHistory[0].state, 'success');
  assert.equal(cancelled.deletedArtifacts.length, 0);

  const dispatch503 = createPrepareFixture({
    onDispatch: ({ jsonRes }) => jsonRes({ message: 'Service Unavailable' }, 503),
  });
  await assert.rejects(
    () => runFullReviewPrepare(dispatch503, { runId: '500', runAttempt: '1', pollAttempts: 3 }),
    /派发 tri-agent-gate 失败.*Service Unavailable/,
  );
  assert.equal(classifyManagement(dispatch503.currentPr).review_epoch, null);
  assert.equal(dispatch503.statusHistory[0].state, 'success');
  assert.equal(dispatch503.deletedArtifacts.length, 0);

  const query503 = createPrepareFixture({
    onStatusQuery: ({ jsonRes }) => jsonRes({ message: 'Service Unavailable' }, 503),
  });
  await assert.rejects(
    () => runFullReviewPrepare(query503, { runId: '500', runAttempt: '1', pollAttempts: 3 }),
    /查询门禁受理状态失败.*Service Unavailable/,
  );
  assert.equal(query503.deletedArtifacts.length, 0);

  const superseded = createPrepareFixture({
    onStatusQuery: ({ count, currentPr, statusHistory }) => {
      if (count === 2) {
        currentPr.body = managedBody({ review_min_run_id: 501, review_min_run_attempt: 1 });
        statusHistory.unshift({ context: GATE_CONTEXT, state: 'pending', description: '全量复审占位 #501.1' });
      }
    },
  });
  await assert.rejects(
    () => runFullReviewPrepare(superseded, { runId: '500', runAttempt: '1', pollAttempts: 3 }),
    /已有更高轮次 501\.1 接管/,
  );
  assert.equal(classifyManagement(superseded.currentPr).review_epoch, '501.1');
  assert.equal(superseded.deletedArtifacts.length, 0);
});

test('full_review 单调轮次：当前 550.1 时重跑更早 500.2 被拒绝，且同一 run_id 重跑 500.1 -> 500.2 正常通过', async () => {
  // 1) 当前已处于 550.1，并保有两份 550.1 有效 APPROVE 回执；尝试重跑更早工作流 500.2。
  const rollbackFixture = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'failure', description: '旧状态' }],
    artifacts: {
      [`tri-agent-receipt-pr112-${SHA}-antigravity`]: [{ id: 201, expired: false, workflow_run: { id: 550, head_branch: 'main' } }],
      [`tri-agent-receipt-pr112-${SHA}-opencode`]: [{ id: 202, expired: false, workflow_run: { id: 550, head_branch: 'main' } }],
    },
    receiptPayloads: {
      201: receipt('antigravity', { run_id: 550, run_attempt: 1 }),
      202: receipt('opencode', { run_id: 550, run_attempt: 1 }),
    },
  });

  await assert.rejects(
    () => runFullReviewPrepare(rollbackFixture, { runId: '500', runAttempt: '2', pollAttempts: 2 }),
    /早于或等于当前轮次（当前 550\.1，本次 500\.2）/,
  );
  assert.equal(rollbackFixture.dispatched.length, 0);
  assert.equal(rollbackFixture.deletedArtifacts.length, 0);
  assert.equal(classifyManagement(rollbackFixture.currentPr).review_epoch, '550.1');

  const gateRes = await beginFullReview({
    api: rollbackFixture.api, prNumber: 112, sha: SHA, reviewEpoch: '500.2', targetUrl: 'https://g/r/500',
  });
  assert.equal(gateRes.accepted, false);
  assert.match(gateRes.reason, /拒绝回退/);
  assert.equal(classifyManagement(rollbackFixture.currentPr).review_epoch, '550.1');

  // 若旧工作流（500.2）已留存过更早回执，基线仍稳固停留在 550.1，门禁会拒绝 500.2 回执且采信 550.1。
  const gatedWith550 = await evaluateGate({ api: rollbackFixture.api, prNumber: 112, expectedSha: SHA });
  assert.equal(gatedWith550.state, 'success');
  assert.equal(gatedWith550.review_epoch, '550.1');

  // 2) 同一 run_id 正常重跑：500.1 -> 500.2 必须放行，且拒绝 500.1 的旧占位直到 500.2 生效。
  let dispatchedEpoch = null;
  const rerunFixture = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 500, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'pending', description: '全量复审占位 #500.1' }],
    onDispatch: ({ payload }) => {
      dispatchedEpoch = payload.inputs.review_epoch;
    },
    onStatusQuery: async ({ count, api }) => {
      if (count === 2 && dispatchedEpoch) {
        await beginFullReview({ api, prNumber: 112, sha: SHA, reviewEpoch: dispatchedEpoch, targetUrl: 'https://g/r/500' });
      }
    },
  });
  const ctx = await runFullReviewPrepare(rerunFixture, { runId: '500', runAttempt: '2', pollAttempts: 3 });
  assert.equal(ctx.review_epoch, '500.2');
  assert.equal(classifyManagement(rerunFixture.currentPr).review_epoch, '500.2');
  assert.equal(rerunFixture.statusHistory[0].description, '全量复审已受理 #500.2');
  assert.deepEqual(rerunFixture.deletedArtifacts, [101, 102]);
});

test('设计补修只对维护者确认的当前双审提交开放，成功发布后不能重用', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'tri-design-supplement-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
  const branch = 'design/issue-88-demo';
  const plan = 'docs/plans/issue-88-demo.md';
  const context = join(work, '.tri-agent/context.json');
  const patch = join(work, '.tri-agent/change.patch');
  const repo = 'o/r';
  const env = { GITHUB_WORKSPACE: work, GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'maintainer', GITHUB_TRIGGERING_ACTOR: 'maintainer', GITHUB_OUTPUT: undefined };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  git('init', '-qb', 'main');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 't@example.com');
  const origin = join(work, '.git/origin.git');
  git('init', '--bare', '-q', origin);
  git('remote', 'add', 'origin', origin);
  mkdirSync(join(work, '.github'));
  const config = JSON.parse(readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  config.gate.design_maintainer_override.allowed_approvers = ['maintainer'];
  writeFileSync(join(work, '.github/tri-agent.json'), JSON.stringify(config));
  writeFileSync(join(work, 'package.json'), '{"version":"1.59.0"}');
  writeFileSync(join(work, 'CHANGELOG.md'), '| v1.59.0 | 2026-12-09 | 初始 |\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('push', '-q', 'origin', 'main');
  const baseSha = git('rev-parse', 'HEAD');
  git('checkout', '-qb', branch);
  mkdirSync(join(work, 'docs/plans'), { recursive: true });
  writeFileSync(join(work, plan), 'Initial plan\n');
  git('add', plan);
  git('commit', '-qm', 'Initial plan');
  const revisionBaseSha = git('rev-parse', 'HEAD');
  for (const n of [1, 2]) {
    writeFileSync(join(work, plan), `Plan after revision ${n}\n`);
    git('commit', '-qam', `Revision ${n}`, '-m', `Tri-Agent-Revision: ${n}`);
  }
  git('push', '-q', 'origin', branch);
  const remoteHead = () => git('--git-dir', origin, 'rev-parse', branch);
  const head = remoteHead();
  let phase = 'design';
  const getPr = () => pr({
    body: renderManagedMarker({
      schema: 1, pr_number: 112, issue_number: 88, phase, builder: 'antigravity',
      branch: phase === 'design' ? branch : 'feat/issue-88-demo', plan_path: plan, revision_base_sha: revisionBaseSha,
    }),
    head: { ref: phase === 'design' ? branch : 'feat/issue-88-demo', sha: remoteHead(), repo: { full_name: repo } },
    base: { ref: 'main', sha: baseSha, repo: { full_name: repo } },
  });
  let missingReceipt = false;
  let approvals = 1;
  let message = '回收后的包装器仍残留';
  let includeManual = false;
  const dispatches = [];
  const api = {
    async getPull() { return getPr(); },
    async findOpenPullByHead() { return getPr(); },
    async getIssue() { return { title: 'Demo', body: '', state: 'open' }; },
    async findReceipt({ sha, reviewer }) {
      assert.equal(sha, head);
      if (reviewer === 'codex' && missingReceipt) return { ok: false };
      const approved = approvals === 2 || (approvals === 1 && reviewer === 'opencode');
      const blocking = approved ? [] : [
        { location: plan, detail: message },
        ...(includeManual ? [{ location: 'Issue 验收', detail: '【人工核验】在 320px/720px 视口核对方案页' }] : []),
      ];
      return { ok: true, receipt: { verdict: approved ? 'APPROVE' : 'REQUEST_CHANGES', blocking } };
    },
    async dispatchWorkflow(workflow, ref, inputs) { dispatches.push({ workflow, ref, inputs }); },
  };
  const request = { action: 'supplement_design', pr: 112, 'head-sha': head, contract: '回收契约', 'context-out': context };
  const prepareSupplement = (overrides = {}) => prepare({ ...request, ...overrides }, { api });
  await assert.rejects(() => prepareSupplement({ 'head-sha': BASE }), /当前 PR 的完整 head SHA/);
  await assert.rejects(() => prepareSupplement({ contract: '' }), /同一条契约/);
  process.env.GITHUB_TRIGGERING_ACTOR = 'outsider';
  await assert.rejects(prepareSupplement, /白名单维护者/);
  process.env.GITHUB_TRIGGERING_ACTOR = 'maintainer';
  phase = 'code';
  await assert.rejects(prepareSupplement, /开放纳管设计 PR/);
  phase = 'design';
  missingReceipt = true;
  await assert.rejects(prepareSupplement, /尚缺.*有效回执/);
  missingReceipt = false;
  for (const count of [0, 2]) {
    approvals = count;
    await assert.rejects(prepareSupplement, /至少一方批准且仍有阻塞/);
  }
  approvals = 1;
  message = '【人工核验】在 320px/720px 视口核对方案页';
  await prepareSupplement();
  const legacyPrepared = JSON.parse(readFileSync(context, 'utf8'));
  const legacyRevision = JSON.parse(readFileSync(join(work, '.tri-agent', 'revision-request.json'), 'utf8'));
  assert.equal(legacyRevision.blocking.length, 1, '设计补修不得豁免旧人工核验前缀');
  assert.equal(legacyRevision.blocking[0].detail, message);
  assert.equal(legacyPrepared.previous_review.blocking.length, 1);
  message = '回收后的包装器仍残留';
  includeManual = true;
  await prepareSupplement();
  const prepared = JSON.parse(readFileSync(context, 'utf8'));
  assert.equal(prepared.max_auto_revisions, 2);
  assert.deepEqual(prepared.reviewers, ['codex', 'opencode']);
  assert.equal(prepared.retry_sha, head);
  assert.equal(prepared.previous_review.sha, head);
  assert.deepEqual(prepared.previous_review.sources, { codex: head, opencode: head });
  assert.equal(prepared.previous_review_verdicts.codex, 'REQUEST_CHANGES');
  assert.equal(prepared.previous_review_verdicts.opencode, 'APPROVE');
  const revision = JSON.parse(readFileSync(join(work, '.tri-agent/revision-request.json'), 'utf8'));
  assert.equal(revision.maintainer_contract, request.contract);
  assert.equal(revision.revision_number, 3);
  assert.equal(revision.blocking.length, 2);
  assert.equal(revision.blocking[0].detail, '回收后的包装器仍残留');
  assert.ok(revision.blocking.some((item) => item.detail.startsWith('【人工核验】')));
  assert.equal(prepared.previous_review.blocking.length, 2);
  assert.ok(prepared.previous_review.blocking.some((item) => item.detail.startsWith('【人工核验】')));
  const submit = () => publish({ context, patch }, { api });
  writeFileSync(patch, '');
  await submit();
  assert.equal(remoteHead(), head);
  assert.deepEqual(dispatches, []);

  writeFileSync(join(work, plan), 'Plan with verified cleanup\n');
  writeFileSync(patch, `${git('diff', '--binary', '--', plan)}\n`);
  git('restore', plan);
  message = '不同的阻塞意见';
  await assert.rejects(submit, /阻塞回执已变化/);
  assert.equal(remoteHead(), head);
  message = '回收后的包装器仍残留';
  await submit();
  const revisedHead = remoteHead();
  assert.notEqual(revisedHead, head);
  assert.match(git('--git-dir', origin, 'log', '-1', '--format=%B', branch), /Tri-Agent-Design-Supplement: 1$/);
  assert.deepEqual(dispatches, [{ workflow: 'ci.yml', ref: 'main', inputs: { pr_number: '112', head_sha: revisedHead } }]);
  await assert.rejects(() => prepareSupplement({ 'head-sha': revisedHead }), /尚未发布补修/);
  await assert.rejects(submit, /偏离评审基线/);
});

test('设计补修按自动修订与补修分开计数，混合历史不放行', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'tri-design-supplement-mixed-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
  const branch = 'design/issue-89-demo';
  const plan = 'docs/plans/issue-89-demo.md';
  const repo = 'o/r';
  const env = { GITHUB_WORKSPACE: work, GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'maintainer', GITHUB_TRIGGERING_ACTOR: 'maintainer', GITHUB_OUTPUT: undefined };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  git('init', '-qb', 'main');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 't@example.com');
  const origin = join(work, '.git/origin.git');
  git('init', '--bare', '-q', origin);
  git('remote', 'add', 'origin', origin);
  mkdirSync(join(work, '.github'));
  const config = JSON.parse(readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  config.gate.design_maintainer_override.allowed_approvers = ['maintainer'];
  writeFileSync(join(work, '.github/tri-agent.json'), JSON.stringify(config));
  writeFileSync(join(work, 'package.json'), '{"version":"1.63.0"}');
  writeFileSync(join(work, 'CHANGELOG.md'), '| v1.63.0 | 2026-12-12 | 初始 |\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('push', '-q', 'origin', 'main');
  const baseSha = git('rev-parse', 'HEAD');
  git('checkout', '-qb', branch);
  mkdirSync(join(work, 'docs/plans'), { recursive: true });
  writeFileSync(join(work, plan), 'Initial plan\n');
  git('add', plan);
  git('commit', '-qm', 'Initial plan');
  const revisionBaseSha = git('rev-parse', 'HEAD');
  writeFileSync(join(work, plan), 'Plan after revision 1\n');
  git('commit', '-qam', 'Revision 1', '-m', 'Tri-Agent-Revision: 1');
  writeFileSync(join(work, plan), 'Plan after supplement\n');
  git('commit', '-qam', 'Supplement', '-m', 'Tri-Agent-Design-Supplement: 1');
  git('push', '-q', 'origin', branch);
  const head = git('--git-dir', origin, 'rev-parse', branch);
  const body = renderManagedMarker({
    schema: 1, pr_number: 113, issue_number: 89, phase: 'design', builder: 'antigravity',
    branch, plan_path: plan, revision_base_sha: revisionBaseSha,
  });
  const getPr = () => pr({
    number: 113,
    body,
    head: { ref: branch, sha: head, repo: { full_name: repo } },
    base: { ref: 'main', sha: baseSha, repo: { full_name: repo } },
  });
  const api = {
    async getPull() { return getPr(); },
    async findReceipt({ reviewer }) {
      return reviewer === 'opencode'
        ? { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ file: plan, message: '仍需修订' }] } }
        : { ok: true, receipt: { verdict: 'APPROVE', blocking: [] } };
    },
  };
  await assert.rejects(
    () => prepare({ action: 'supplement_design', pr: 113, 'head-sha': head, contract: '回收契约',
      'context-out': join(work, '.tri-agent/context.json') }, { api }),
    /已用完两次自动修订且尚未发布补修.*自动 1\/2.*补修 1\/1/,
  );
});

test('publish / prepare：同一 PR 重开保留次数，复用旧分支开新 PR 从 0 开始', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-publish-revisions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const branch = 'feat/issue-88-demo';
  const patch = join(dir, 'change.patch');
  const context = join(dir, 'context.json');
  const output = join(dir, 'output');
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' });
  const remote = (...args) => git('--git-dir', origin, ...args).trim();
  const head = () => remote('rev-parse', branch);
  const trailers = () => remote('log', '--format=%B', branch).match(/^Tri-Agent-Revision: [12]$/gm) || [];
  const makePatch = (line) => {
    writeFileSync(join(work, 'app.js'), `${line}\n`);
    writeFileSync(patch, git('diff', '--binary', '--', 'app.js'));
    git('restore', 'app.js');
  };
  const dispatches = [];
  let currentPr;
  const getPr = () => ({ ...currentPr, head: { sha: head(), ref: branch, repo: { full_name: 'o/r' } }, base: { ref: 'main', sha: BASE, repo: { full_name: 'o/r' } } });
  const api = {
    async findOpenPullByHead() {
      return currentPr.state === 'open' ? getPr() : null;
    },
    async createPull({ body }) {
      currentPr = pr({ number: 113, body });
      return getPr();
    },
    async updatePull(number, { body }) {
      assert.equal(number, currentPr.number);
      currentPr.body = body;
    },
    async getPull(number) { assert.equal(number, currentPr.number); return getPr(); },
    async getIssue() { return { number: 88, title: 'Demo', state: 'open' }; },
    async listPullCommits() { assert.fail('具有初始 SHA 的 PR 不应采用旧历史计数'); },
    async findReceipt() { return { ok: false }; },
    async dispatchWorkflow(workflow, ref, inputs) {
      dispatches.push({ workflow, ref, inputs });
    },
  };
  const saved = {
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
  };
  try {
    mkdirSync(work);
    git('init', '--bare', '-q', origin);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Tester');
    git('config', 'user.email', 't@example.com');
    mkdirSync(join(work, '.github'), { recursive: true });
    mkdirSync(join(work, 'docs/plans'), { recursive: true });
    writeFileSync(join(work, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
    writeFileSync(join(work, 'docs/plans/issue-88-demo.md'), '# 方案\n');
    writeFileSync(join(work, 'app.js'), 'initial\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    git('remote', 'add', 'origin', origin);
    git('push', '-q', 'origin', 'main');
    git('checkout', '-qb', branch);
    writeFileSync(join(work, 'app.js'), 'draft\n');
    git('commit', '-qam', 'initial draft');
    git('push', '-q', 'origin', branch);

    process.env.GITHUB_WORKSPACE = work;
    process.env.GITHUB_OUTPUT = output;
    process.env.GITHUB_REPOSITORY = 'o/r';
    process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
    process.env.GITHUB_REF = 'refs/heads/main';
    process.env.GITHUB_ACTOR = 'zxq1002';
    process.env.GITHUB_TRIGGERING_ACTOR = 'zxq1002';
    const original = head();
    currentPr = pr({ body: managedBody({ builder: 'opencode', revision_base_sha: original }) });
    const input = {
      phase: 'code', builder: 'opencode', issue_number: 88, branch,
      plan_path: 'docs/plans/issue-88-demo.md', max_auto_revisions: 2,
    };
    writeFileSync(context, JSON.stringify(input));
    const first = { context, patch, revision: true, 'base-sha': original };
    writeFileSync(patch, '');
    const prBodyBefore = currentPr.body;
    await publish(first, { api });
    const emptyResult = readFileSync(output, 'utf8');
    assert.match(emptyResult, /publish_result<<[^\n]+\nno_changes\n/);
    assert.match(emptyResult, /revisions_used<<[^\n]+\n0\n/);
    assert.equal(head(), original);
    assert.equal(git('rev-parse', 'HEAD').trim(), original);
    assert.equal(currentPr.body, prBodyBefore);
    assert.deepEqual(trailers(), []);
    assert.deepEqual(dispatches, []);
    writeFileSync(output, '');

    makePatch('first revision');
    const hook = join(origin, 'hooks/pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await assert.rejects(() => publish(first, { api }), /git push/);
    assert.equal(readFileSync(output, 'utf8'), '');
    assert.equal(head(), original);
    assert.deepEqual(trailers(), []);
    assert.equal(dispatches.length, 0);
    rmSync(hook);

    await publish(first, { api });
    assert.match(readFileSync(output, 'utf8'), /publish_result<<[^\n]+\npublished\n/);
    const firstSha = head();
    assert.notEqual(firstSha, original);
    assert.deepEqual(trailers(), ['Tri-Agent-Revision: 1']);
    await assert.rejects(() => publish(first, { api }), /偏离评审基线/);

    const resumed = { context, patch };
    writeFileSync(context, JSON.stringify({ ...input, retry_sha: firstSha, revisions_used: 1 }));
    writeFileSync(patch, '');
    writeFileSync(output, '');
    await publish(resumed, { api });
    const resumedEmpty = readFileSync(output, 'utf8');
    assert.match(resumedEmpty, /publish_result<<[^\n]+\nno_changes\n/);
    assert.match(resumedEmpty, /revisions_used<<[^\n]+\n1\n/);
    assert.equal(head(), firstSha);
    assert.deepEqual(dispatches.map(({ inputs }) => inputs.head_sha), [firstSha]);
    makePatch('second revision on resume');
    await publish(resumed, { api });
    const secondSha = head();
    assert.notEqual(secondSha, firstSha);
    assert.deepEqual(trailers(), ['Tri-Agent-Revision: 2', 'Tri-Agent-Revision: 1']);
    assert.match(readFileSync(output, 'utf8'), /revisions_used<<[^\n]+\n2\n/);
    await assert.rejects(() => publish(resumed, { api }), /偏离评审基线/);
    await assert.rejects(
      () => publish({ ...first, 'base-sha': secondSha }, { api }),
      /已无自动修订额度（2\/2）/,
    );
    writeFileSync(context, JSON.stringify(input));
    await assert.rejects(() => publish(resumed, { api }), /旧构建不能覆盖/);
    assert.equal(head(), secondSha);
    assert.deepEqual(dispatches, [firstSha, secondSha].map((sha) => ({
      workflow: 'ci.yml', ref: 'main', inputs: { pr_number: '112', head_sha: sha },
    })));

    const request = { action: 'review_pr', pr: '112', 'context-out': context, 'existing-dir': join(dir, 'existing') };
    const readContext = () => JSON.parse(readFileSync(context, 'utf8'));
    currentPr.state = 'closed';
    await assert.rejects(() => prepare(request, { api }), /只支持打开状态/);
    currentPr.state = 'open';
    await prepare(request, { api });
    assert.equal(readContext().revisions_used, 2);
    assert.equal(classifyManagement(getPr()).marker.revision_base_sha, original);

    currentPr.state = 'closed';
    await prepare({ ...request, action: 'implement_code', issue: '88' }, { api });
    assert.equal(readContext().revisions_used, 0);
    writeFileSync(patch, '');
    writeFileSync(output, '');
    await publish({ context, patch }, { api });
    assert.equal(head(), secondSha);
    assert.equal(classifyManagement(getPr()).marker.revision_base_sha, secondSha);
    assert.match(readFileSync(output, 'utf8'), /revisions_used<<[^\n]+\n0\n/);
    await prepare({ ...request, pr: '113' }, { api });
    assert.equal(readContext().revisions_used, 0);
    makePatch('first revision for the new PR');
    await publish({ ...first, 'base-sha': secondSha }, { api });
    await prepare({ ...request, pr: '113' }, { api });
    assert.equal(readContext().revisions_used, 1);
    currentPr.body = managedBody({ pr_number: 113, builder: 'opencode', revision_base_sha: BASE });
    await assert.rejects(() => prepare({ ...request, pr: '113' }, { api }), /无法追溯到初始 SHA/);
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});

test('syncManagedMarker：补写新 PR 编号时保留创建时的初始 SHA', async () => {
  const pull = pr({ body: managedBody({ pr_number: 0, revision_base_sha: BASE }) });
  const api = {
    async getPull() { return pull; },
    async updatePull(number, { body }) {
      assert.equal(number, pull.number);
      pull.body = body;
    },
  };
  const input = {
    api, prNumber: 112, sha: SHA, issueNumber: 88, phase: 'code', builder: 'codex',
    branch: pull.head.ref, planPath: 'docs/plans/issue-88-demo.md',
  };
  const result = await syncManagedMarker(input);
  assert.equal(result.updated, true);
  assert.equal(classifyManagement(pull).marker.revision_base_sha, BASE);
  pull.body = managedBody({ pr_number: 111, revision_base_sha: BASE });
  await assert.rejects(() => syncManagedMarker(input), /修订计数起点无效或不属于本 PR/);
});

test('publish 与 full_review 交错：空补丁续做跳过更新，且需要同步元数据时通过门禁入口保留最新轮次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-publish-race-'));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const saved = {
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
  };
  try {
    execFileSync('git', ['init', '--bare', '-q', origin]);
    execFileSync('git', ['init', '-q', '-b', 'main', work]);
    writeFileSync(join(work, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: work });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'main'], { cwd: work });
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: work });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: work });
    execFileSync('git', ['checkout', '-q', '-b', 'feat/issue-88-demo'], { cwd: work });
    writeFileSync(join(work, 'app.js'), 'export const x = 1;\n');
    execFileSync('git', ['add', 'app.js'], { cwd: work });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'feat'], { cwd: work });
    execFileSync('git', ['push', '-q', 'origin', 'feat/issue-88-demo'], { cwd: work });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: work });

    const patchFile = join(dir, 'empty.patch');
    const contextFile = join(dir, 'context.json');
    writeFileSync(patchFile, '');
    writeFileSync(contextFile, JSON.stringify({
      phase: 'code',
      issue_number: 88,
      issue_title: '示例需求',
      builder: 'codex',
      branch: 'feat/issue-88-demo',
      plan_path: 'docs/plans/issue-88-demo.md',
    }));

    let interleaved = false;
    let patchesAfterBeginFullReview = -1;
    const fixture = createPrepareFixture({
      headSha,
      initialBody: renderManagedMarker({
        schema: 1,
        pr_number: 112,
        issue_number: 88,
        phase: 'code',
        builder: 'codex',
        branch: 'feat/issue-88-demo',
        plan_path: 'docs/plans/issue-88-demo.md',
        revision_base_sha: headSha,
        review_min_run_id: 550,
        review_min_run_attempt: 1,
      }),
      initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过：antigravity、opencode' }],
      onFindOpenPull: async ({ api }) => {
        if (!interleaved) {
          interleaved = true;
          const res = await beginFullReview({
            api, prNumber: 112, sha: headSha, reviewEpoch: '600.1', targetUrl: 'https://g/r/600',
          });
          assert.equal(res.accepted, true);
          patchesAfterBeginFullReview = fixture.patchCalls.length;
        }
      },
      artifacts: {
        [`tri-agent-receipt-pr112-${headSha}-antigravity`]: [{ id: 301, expired: false, workflow_run: { id: 550, head_branch: 'main' } }],
        [`tri-agent-receipt-pr112-${headSha}-opencode`]: [{ id: 302, expired: false, workflow_run: { id: 550, head_branch: 'main' } }],
      },
      receiptPayloads: {
        301: receipt('antigravity', { checked_out_sha: headSha, run_id: 550, run_attempt: 1 }),
        302: receipt('opencode', { checked_out_sha: headSha, run_id: 550, run_attempt: 1 }),
      },
    });

    process.env.GITHUB_REPOSITORY = 'o/r';
    process.env.GITHUB_TOKEN = 't';
    process.env.GITHUB_WORKSPACE = work;
    delete process.env.GITHUB_OUTPUT;

    await publish({
      phase: 'code',
      issue: '88',
      builder: 'codex',
      branch: 'feat/issue-88-demo',
      patch: patchFile,
      context: contextFile,
    }, { api: fixture.api, pollAttempts: 3, pollIntervalMs: 0 });

    // 空补丁续做期间已有 600.1 受理：publish 自身未发出任何 PATCH（仅 beginFullReview 产生 1 次 PATCH），且旧 550.1 回执继续被拒
    assert.equal(patchesAfterBeginFullReview, 1);
    assert.equal(fixture.patchCalls.length, patchesAfterBeginFullReview);
    assert.equal(classifyManagement(fixture.currentPr).review_epoch, '600.1');
    assert.equal(fixture.statusHistory[0].state, 'pending');
    assert.equal(fixture.statusHistory[0].description, '全量复审已受理 #600.1');
    const gated = await evaluateGate({ api: fixture.api, prNumber: 112, expectedSha: headSha });
    assert.equal(gated.state, 'failure');
    assert.equal(gated.review_epoch, '600.1');

    // 若确实需要更新元数据（例如方案路径变更），委派到 tri-agent-gate mode=sync-marker 保留最新轮次 600.1
    const syncFixture = createPrepareFixture({
      headSha,
      initialBody: renderManagedMarker({
        schema: 1,
        pr_number: 112,
        issue_number: 88,
        phase: 'design',
        builder: 'codex',
        branch: 'design/issue-88-demo',
        plan_path: 'docs/plans/issue-88-old.md',
        revision_base_sha: headSha,
        review_min_run_id: 550,
        review_min_run_attempt: 1,
      }),
      onDispatch: async ({ workflow, payload, api }) => {
        if (workflow === 'tri-agent-gate.yml' && payload.inputs.mode === 'sync-marker') {
          const meta = JSON.parse(payload.inputs.marker_json);
          await syncManagedMarker({
            api,
            prNumber: Number(payload.inputs.pr_number),
            sha: payload.inputs.head_sha,
            issueNumber: Number(meta.issue_number),
            phase: meta.phase,
            builder: meta.builder,
            branch: meta.branch,
            planPath: meta.plan_path,
          });
        }
      },
    });
    syncFixture.currentPr.head.ref = 'design/issue-88-demo';
    await beginFullReview({
      api: syncFixture.api, prNumber: 112, sha: headSha, reviewEpoch: '600.1', targetUrl: 'https://g/r/600',
    });
    const designBranchWork = work;
    execFileSync('git', ['checkout', '-q', '-b', 'design/issue-88-demo'], { cwd: designBranchWork });
    mkdirSync(join(designBranchWork, 'docs', 'plans'), { recursive: true });
    writeFileSync(join(designBranchWork, 'docs', 'plans', 'issue-88-custom.md'), '# 新方案\n');
    execFileSync('git', ['add', 'docs/plans/issue-88-custom.md'], { cwd: designBranchWork });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'design'], { cwd: designBranchWork });
    execFileSync('git', ['push', '-q', 'origin', 'design/issue-88-demo'], { cwd: designBranchWork });
    const designSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: designBranchWork, encoding: 'utf8' }).trim();
    syncFixture.currentPr.head.sha = designSha;
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: designBranchWork });

    writeFileSync(contextFile, JSON.stringify({
      phase: 'design',
      issue_number: 88,
      issue_title: '示例需求',
      builder: 'codex',
      branch: 'design/issue-88-demo',
      plan_path: 'docs/plans/issue-88-custom.md',
    }));
    await publish({
      phase: 'design',
      issue: '88',
      builder: 'codex',
      branch: 'design/issue-88-demo',
      patch: patchFile,
      context: contextFile,
    }, { api: syncFixture.api, pollAttempts: 3, pollIntervalMs: 0 });
    const syncedClass = classifyManagement(syncFixture.currentPr);
    assert.equal(syncedClass.plan_path, 'docs/plans/issue-88-custom.md');
    assert.equal(syncedClass.review_epoch, '600.1');
    assert.equal(syncedClass.marker.revision_base_sha, headSha);
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepare 超时后，排队中的 beginFullReview 因超过截止时间被拒绝且保持状态/轮次/回执原样', async () => {
  let nowMs = 1_700_000_000_000;
  const clock = {
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
  };
  const fixture = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过' }],
  });

  await assert.rejects(
    () => runFullReviewPrepare(fixture, { runId: '600', runAttempt: '1', pollAttempts: 3, pollIntervalMs: 3000, clock }),
    /未被门禁入口受理/,
  );
  const queuedInputs = fixture.dispatched[0]?.inputs;
  assert.ok(queuedInputs?.deadline_ms);
  assert.equal(fixture.deletedArtifacts.length, 0);

  // prepare 已超时退出；此时排队中的门禁任务终于获得执行机会，必须立即拒绝并保持一切原样
  const lateResult = await beginFullReview({
    api: fixture.api,
    prNumber: 112,
    sha: SHA,
    reviewEpoch: queuedInputs.review_epoch,
    targetUrl: 'https://g/r/600',
    deadlineMs: queuedInputs.deadline_ms,
    now: clock.now,
  });
  assert.equal(lateResult.accepted, false);
  assert.match(lateResult.reason, /超过截止时间/);
  assert.equal(classifyManagement(fixture.currentPr).review_epoch, '550.1');
  assert.equal(fixture.statusHistory.length, 1);
  assert.equal(fixture.statusHistory[0].state, 'success');
  assert.equal(fixture.deletedArtifacts.length, 0);
});

test('beginFullReview 写入 pending 请求跨过截止时间时，不推进轮次并补写 failure，prepare 超时退出不清理回执', async () => {
  let nowMs = 1_700_000_000_000;
  const clock = {
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
  };
  let dispatchedInputs = null;
  let gateResult = null;
  let invokationAttempted = false;

  const fixture = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过' }],
    onDispatch: ({ payload }) => {
      dispatchedInputs = payload.inputs;
    },
    onPostStatus: ({ payload }) => {
      if (payload.state === 'pending') {
        // 模拟 pending 写入耗时并跨过截止时间（截止后 +2000ms 返回）
        nowMs = Number(dispatchedInputs.deadline_ms) + 2000;
      }
    },
    onStatusQuery: async ({ count, api }) => {
      if (count === 2 && !invokationAttempted) {
        invokationAttempted = true;
        // 在截止前 1ms 发起 beginFullReview，但 postStatus('pending') 返回时已超时 2s
        nowMs = Number(dispatchedInputs.deadline_ms) - 1;
        gateResult = await beginFullReview({
          api,
          prNumber: 112,
          sha: SHA,
          reviewEpoch: dispatchedInputs.review_epoch,
          targetUrl: 'https://g/r/600',
          deadlineMs: dispatchedInputs.deadline_ms,
          now: clock.now,
        });
      }
    },
  });

  await assert.rejects(
    () => runFullReviewPrepare(fixture, { runId: '600', runAttempt: '1', pollAttempts: 3, pollIntervalMs: 3000, clock }),
    /未被门禁入口受理/,
  );
  assert.equal(gateResult?.accepted, false);
  assert.match(gateResult?.reason || '', /超过截止时间/);
  assert.equal(classifyManagement(fixture.currentPr).review_epoch, '550.1');
  assert.equal(fixture.patchCalls.length, 0);
  assert.equal(fixture.deletedArtifacts.length, 0);
  assert.equal(fixture.statusHistory[1].state, 'pending');
  assert.equal(fixture.statusHistory[1].description, '全量复审占位 #600.1');
  assert.equal(fixture.statusHistory[0].state, 'failure');
  assert.match(fixture.statusHistory[0].description, /受理超时 #600\.1/);
});

test('PATCH 跨截止时间：确认窗口内落地则启动复审，超出确认窗口则保留单调轮次并收口为可重试 failure', async () => {
  // 子场景 A：PATCH 在 [deadlineMs, confirmDeadlineMs) 内落地，prepare 在有界确认窗口内完成确认并启动复审
  let nowA = 1_700_000_000_000;
  let dispatchedA = null;
  let gatePromiseA = null;
  let gateResultA = null;
  let releasePatchA = null;
  const patchGateA = new Promise((resolve) => { releasePatchA = resolve; });

  const fixtureA = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过' }],
    onDispatch: ({ payload, api }) => {
      dispatchedA = payload.inputs;
      gatePromiseA = (async () => {
        gateResultA = await beginFullReview({
          api,
          prNumber: 112,
          sha: SHA,
          reviewEpoch: dispatchedA.review_epoch,
          targetUrl: 'https://g/r/600',
          deadlineMs: dispatchedA.deadline_ms,
          confirmDeadlineMs: dispatchedA.confirm_deadline_ms,
          now: () => nowA,
        });
      })();
    },
    onPatchPull: async () => {
      await patchGateA;
    },
  });

  const clockA = {
    now: () => nowA,
    sleep: async (ms) => {
      nowA += ms;
      if (dispatchedA && nowA >= Number(dispatchedA.deadline_ms) + 2000) {
        releasePatchA();
        await gatePromiseA;
      }
    },
  };

  const ctxA = await runFullReviewPrepare(fixtureA, {
    runId: '600',
    runAttempt: '1',
    pollAttempts: 3,
    pollIntervalMs: 3000,
    clock: clockA,
  });
  assert.equal(gateResultA?.accepted, true);
  assert.equal(gateResultA?.review_epoch, '600.1');
  assert.equal(classifyManagement(fixtureA.currentPr).review_epoch, '600.1');
  assert.equal(fixtureA.statusHistory[0].state, 'pending');
  assert.equal(fixtureA.statusHistory[0].description, '全量复审已受理 #600.1');
  assert.equal(fixtureA.statusHistory[1].description, '全量复审占位 #600.1');
  assert.deepEqual(fixtureA.deletedArtifacts, [101, 102]);
  assert.deepEqual(ctxA.reviewers, ['antigravity', 'opencode']);
  assert.equal(ctxA.confirm_deadline_ms, Number(dispatchedA.confirm_deadline_ms));
  assert.ok(nowA < Number(dispatchedA.confirm_deadline_ms));

  // 子场景 B：PATCH 晚于 confirmDeadlineMs 才落地，prepare 超时不删回执，beginFullReview 保留单调轮次并补写可重试 failure
  let nowB = 1_700_000_100_000;
  let dispatchedB = null;
  let gatePromiseB = null;
  let gateResultB = null;
  let releasePatchB = null;
  const patchGateB = new Promise((resolve) => { releasePatchB = resolve; });

  const fixtureB = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过' }],
    onDispatch: ({ payload, api }) => {
      dispatchedB = payload.inputs;
      gatePromiseB = (async () => {
        gateResultB = await beginFullReview({
          api,
          prNumber: 112,
          sha: SHA,
          reviewEpoch: dispatchedB.review_epoch,
          targetUrl: 'https://g/r/600',
          deadlineMs: dispatchedB.deadline_ms,
          confirmDeadlineMs: dispatchedB.confirm_deadline_ms,
          now: () => nowB,
        });
      })();
    },
    onPatchPull: async () => {
      await patchGateB;
    },
  });

  const clockB = {
    now: () => nowB,
    sleep: async (ms) => {
      nowB += ms;
      await Promise.resolve();
    },
  };

  await assert.rejects(
    () => runFullReviewPrepare(fixtureB, { runId: '600', runAttempt: '1', pollAttempts: 3, pollIntervalMs: 3000, clock: clockB }),
    /确认已超过截止时间|未被门禁入口受理/,
  );
  assert.equal(fixtureB.deletedArtifacts.length, 0);
  assert.equal(nowB, Number(dispatchedB.confirm_deadline_ms));

  // 确认窗口过后晚到的 PATCH 终于返回：不得回退已推进轮次，必须写入可重试 failure 并返回未受理
  nowB = Number(dispatchedB.confirm_deadline_ms) + 2000;
  releasePatchB();
  await gatePromiseB;

  assert.equal(gateResultB?.accepted, false);
  assert.equal(gateResultB?.review_epoch, '600.1');
  assert.equal(gateResultB?.status_closed, true);
  assert.equal(gateResultB?.cleanup_posted, true);
  assert.match(gateResultB?.reason || '', /确认已超过截止时间/);
  assert.match(gateResultB?.reason || '', /关闭待决状态/);
  assert.equal(classifyManagement(fixtureB.currentPr).review_epoch, '600.1');
  assert.equal(fixtureB.deletedArtifacts.length, 0);
  assert.equal(fixtureB.statusHistory[0].state, 'failure');
  assert.match(fixtureB.statusHistory[0].description, /轮次确认超时 #600\.1/);
});

test('prepare 末次查询跨过确认截止时间时不误受理且不删回执', async () => {
  // 子场景 1A：PATCH 在确认截止后 +2ms 才完成且暂缓补写 failure，prepare 不应在确认截止处越界放行
  let now1A = 1_700_000_200_000;
  let dispatched1A = null;
  let gatePromise1A = null;
  let gateResult1A = null;
  let releasePatch1A = null;
  const patchGate1A = new Promise((resolve) => { releasePatch1A = resolve; });

  const fixture1A = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过' }],
    onDispatch: ({ payload, api }) => {
      dispatched1A = payload.inputs;
      gatePromise1A = (async () => {
        gateResult1A = await beginFullReview({
          api,
          prNumber: 112,
          sha: SHA,
          reviewEpoch: dispatched1A.review_epoch,
          targetUrl: 'https://g/r/600',
          deadlineMs: dispatched1A.deadline_ms,
          confirmDeadlineMs: dispatched1A.confirm_deadline_ms,
          now: () => now1A,
        });
      })();
    },
    onPatchPull: async () => {
      await patchGate1A;
    },
  });

  await assert.rejects(
    () => runFullReviewPrepare(fixture1A, {
      runId: '600',
      runAttempt: '1',
      pollAttempts: 3,
      pollIntervalMs: 3000,
      clock: {
        now: () => now1A,
        sleep: async (ms) => {
          now1A += ms;
          await Promise.resolve();
        },
      },
    }),
    /未被门禁入口受理/,
  );
  assert.equal(fixture1A.deletedArtifacts.length, 0);

  now1A = Number(dispatched1A.confirm_deadline_ms) + 2;
  releasePatch1A();
  await gatePromise1A;
  assert.equal(gateResult1A?.accepted, false);
  assert.equal(gateResult1A?.status_closed, true);
  assert.equal(fixture1A.statusHistory[0].state, 'failure');
  assert.equal(fixture1A.deletedArtifacts.length, 0);

  // 子场景 1B：临近确认截止前的末次查询返回前时钟跨过 confirmDeadlineMs + 2ms，即便远端已呈已受理也不得放行
  let now1B = 1_700_000_300_000;
  let dispatched1B = null;
  let boundaryAdvanced = false;

  const fixture1B = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过' }],
    onDispatch: ({ payload }) => {
      dispatched1B = payload.inputs;
    },
    onStatusQuery: ({ count, currentPr, statusHistory }) => {
      if (count === 2) {
        statusHistory.unshift({ context: GATE_CONTEXT, state: 'pending', description: '全量复审占位 #600.1' });
      }
      if (!boundaryAdvanced && dispatched1B && now1B >= Number(dispatched1B.confirm_deadline_ms) - 10) {
        boundaryAdvanced = true;
        currentPr.body = managedBody({ review_min_run_id: 600, review_min_run_attempt: 1 });
        statusHistory.unshift({ context: GATE_CONTEXT, state: 'pending', description: '全量复审已受理 #600.1' });
        now1B = Number(dispatched1B.confirm_deadline_ms) + 2;
      }
    },
  });

  await assert.rejects(
    () => runFullReviewPrepare(fixture1B, {
      runId: '600',
      runAttempt: '1',
      pollAttempts: 3,
      pollIntervalMs: 3000,
      clock: {
        now: () => now1B,
        sleep: async (ms) => { now1B += ms; },
      },
    }),
    /已超过确认截止时间|未被门禁入口受理/,
  );
  assert.equal(boundaryAdvanced, true);
  assert.equal(fixture1B.deletedArtifacts.length, 0);
});

test('PR 标记早于 PATCH 响应可见时，未收到门禁确认信号前 prepare 不提前受理，迟到响应后双方一致未受理', async () => {
  let nowMs = 1_700_000_400_000;
  let dispatchedInputs = null;
  let gatePromise = null;
  let gateResult = null;
  let releasePatch = null;
  const patchGate = new Promise((resolve) => { releasePatch = resolve; });
  let sawNewEpochWithHoldInsideWindow = false;

  const fixture = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    initialStatuses: [{ context: GATE_CONTEXT, state: 'success', description: '双审通过' }],
    onDispatch: ({ payload, api }) => {
      dispatchedInputs = payload.inputs;
      gatePromise = (async () => {
        gateResult = await beginFullReview({
          api,
          prNumber: 112,
          sha: SHA,
          reviewEpoch: dispatchedInputs.review_epoch,
          targetUrl: 'https://g/r/600',
          deadlineMs: dispatchedInputs.deadline_ms,
          confirmDeadlineMs: dispatchedInputs.confirm_deadline_ms,
          now: () => nowMs,
        });
      })();
    },
    onPatchPull: async ({ payload, currentPr }) => {
      // 模拟 GitHub 服务端已先落盘 PR 正文（600.1 可见），但 PATCH HTTP 响应滞后返回
      currentPr.body = payload.body;
      await patchGate;
    },
    onStatusQuery: ({ currentPr, statusHistory }) => {
      if (
        dispatchedInputs
        && nowMs < Number(dispatchedInputs.confirm_deadline_ms)
        && classifyManagement(currentPr).review_epoch === '600.1'
        && statusHistory[0]?.description === '全量复审占位 #600.1'
      ) {
        sawNewEpochWithHoldInsideWindow = true;
      }
    },
  });

  await assert.rejects(
    () => runFullReviewPrepare(fixture, {
      runId: '600',
      runAttempt: '1',
      pollAttempts: 3,
      pollIntervalMs: 3000,
      clock: {
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
          await Promise.resolve();
        },
      },
    }),
    /未被门禁入口受理/,
  );
  assert.equal(sawNewEpochWithHoldInsideWindow, true);
  assert.equal(fixture.deletedArtifacts.length, 0);

  // PATCH 响应最终在 confirmDeadlineMs + 2000 返回：门禁不得发布“全量复审已受理”，双方一致未受理
  nowMs = Number(dispatchedInputs.confirm_deadline_ms) + 2000;
  releasePatch();
  await gatePromise;

  assert.equal(fixture.statusHistory.some((row) => String(row.description || '').includes('全量复审已受理')), false);
  assert.equal(gateResult?.accepted, false);
  assert.equal(gateResult?.review_epoch, '600.1');
  assert.equal(gateResult?.status_closed, true);
  assert.equal(gateResult?.cleanup_posted, true);
  assert.equal(classifyManagement(fixture.currentPr).review_epoch, '600.1');
  assert.equal(fixture.statusHistory[0].state, 'failure');
  assert.equal(fixture.deletedArtifacts.length, 0);
});

test('迟到 PATCH 补写 failure 遭遇 503 时有界重试并如实报告状态（成功 / 持续失败 / head 变化跳过）', async () => {
  // 3A：迟到 PATCH 后连续 3 次补写 failure 均返回 503，保留 600.1 与原占位并如实告知占位可能残留
  let now3A = 1_700_000_500_000;
  const deadline3A = now3A + 6000;
  const confirmDeadline3A = deadline3A + 15000;
  let failureAttempts3A = 0;

  const fixture3A = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    onPostStatus: ({ payload, jsonRes }) => {
      if (payload.state === 'failure') {
        failureAttempts3A += 1;
        return jsonRes({ message: 'HTTP 503 Service Unavailable' }, 503);
      }
    },
    onPatchPull: () => {
      now3A = confirmDeadline3A + 2000;
    },
  });

  const res3A = await beginFullReview({
    api: fixture3A.api,
    prNumber: 112,
    sha: SHA,
    reviewEpoch: '600.1',
    targetUrl: 'https://g/r/600',
    deadlineMs: deadline3A,
    confirmDeadlineMs: confirmDeadline3A,
    statusCloseRetries: 3,
    statusCloseRetryDelayMs: 0,
    now: () => now3A,
  });

  assert.equal(failureAttempts3A, 3);
  assert.equal(classifyManagement(fixture3A.currentPr).review_epoch, '600.1');
  assert.equal(fixture3A.statusHistory[0].state, 'pending');
  assert.equal(fixture3A.statusHistory[0].description, '全量复审占位 #600.1');
  assert.equal(res3A.accepted, false);
  assert.equal(res3A.review_epoch, '600.1');
  assert.equal(res3A.status_closed, false);
  assert.equal(res3A.cleanup_posted, false);
  assert.match(res3A.cleanup_error || '', /503/);
  assert.match(res3A.reason, /pending 占位可能仍残留/);
  assert.match(res3A.reason, /新的复审尝试/);
  assert.doesNotMatch(res3A.reason, /已关闭待决状态/);

  // 3B：首次补写 failure 返回 503，第 2 次重试成功收口
  let now3B = 1_700_000_600_000;
  const deadline3B = now3B + 6000;
  const confirmDeadline3B = deadline3B + 15000;
  let failureAttempts3B = 0;

  const fixture3B = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    onPostStatus: ({ payload, jsonRes }) => {
      if (payload.state === 'failure') {
        failureAttempts3B += 1;
        if (failureAttempts3B === 1) {
          return jsonRes({ message: 'HTTP 503 Transient' }, 503);
        }
      }
    },
    onPatchPull: () => {
      now3B = confirmDeadline3B + 2000;
    },
  });

  const res3B = await beginFullReview({
    api: fixture3B.api,
    prNumber: 112,
    sha: SHA,
    reviewEpoch: '600.1',
    targetUrl: 'https://g/r/600',
    deadlineMs: deadline3B,
    confirmDeadlineMs: confirmDeadline3B,
    statusCloseRetries: 3,
    statusCloseRetryDelayMs: 0,
    now: () => now3B,
  });

  assert.equal(failureAttempts3B, 2);
  assert.equal(res3B.accepted, false);
  assert.equal(res3B.status_closed, true);
  assert.equal(res3B.cleanup_posted, true);
  assert.equal(fixture3B.statusHistory[0].state, 'failure');
  assert.match(res3B.reason, /关闭待决状态/);

  // 3C：补写阶段 PR head SHA 已切换导致 postStatusIfCurrent 返回 posted: false，不得误报已关闭
  let now3C = 1_700_000_700_000;
  const deadline3C = now3C + 6000;
  const confirmDeadline3C = deadline3C + 15000;
  let failureAttempts3C = 0;

  const fixture3C = createPrepareFixture({
    initialBody: managedBody({ review_min_run_id: 550, review_min_run_attempt: 1 }),
    onPostStatus: ({ payload }) => {
      if (payload.state === 'failure') failureAttempts3C += 1;
    },
    onPatchPull: ({ payload, currentPr }) => {
      currentPr.body = payload.body;
      currentPr.head.sha = 'cccccccccccccccccccccccccccccccccccccccc';
      now3C = confirmDeadline3C + 2000;
    },
  });

  const res3C = await beginFullReview({
    api: fixture3C.api,
    prNumber: 112,
    sha: SHA,
    reviewEpoch: '600.1',
    targetUrl: 'https://g/r/600',
    deadlineMs: deadline3C,
    confirmDeadlineMs: confirmDeadline3C,
    statusCloseRetries: 3,
    statusCloseRetryDelayMs: 0,
    now: () => now3C,
  });

  assert.equal(failureAttempts3C, 0);
  assert.equal(res3C.accepted, false);
  assert.equal(res3C.status_closed, false);
  assert.equal(res3C.cleanup_posted, false);
  assert.match(res3C.reason, /未覆盖门禁状态/);
  assert.doesNotMatch(res3C.reason, /已关闭待决状态/);
});

function makeStoredZip(name, text) {
  const data = Buffer.from(text, 'utf8');
  const nameBuf = Buffer.from(name, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(0, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  const localRecord = Buffer.concat([local, nameBuf, data]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(0, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);
  const centralRecord = Buffer.concat([central, nameBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralRecord.length, 12);
  eocd.writeUInt32LE(localRecord.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localRecord, centralRecord, eocd]);
}

test('轻量通道：发布、续做、修订与复审走同一纳管分支，可信发布拦截红线', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-lite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const branch = 'fix/issue-88-demo';
  const patch = join(dir, 'change.patch');
  const context = join(dir, 'context.json');
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' });
  const remoteHead = () => git('ls-remote', '--heads', 'origin', branch).split('\t')[0];
  const baseConfig = readFileSync(new URL('../.github/tri-agent.json', import.meta.url));
  const makePatch = (path, content) => {
    writeFileSync(join(work, path), content);
    writeFileSync(patch, git('diff', '--binary', '--', path));
    git('restore', '--', path);
  };
  const readContext = () => JSON.parse(readFileSync(context, 'utf8'));
  const start = { action: 'implement_code', issue: '88', 'skip-design': true, 'context-out': context };
  const review = { action: 'review_pr', pr: '112', 'context-out': context };
  const submit = { context, patch };
  let openPr = null;
  let blockedSha;
  const dispatches = [];
  const writes = [];
  const receiptCalls = [];
  const getPr = () => ({ ...openPr, head: { ref: branch, sha: remoteHead(), repo: { full_name: 'o/r' } }, base: { ref: 'main', sha: BASE, repo: { full_name: 'o/r' } } });
  const api = {
    async getIssue() {
      return {
        number: 88, title: 'Demo', state: 'open', body: '唯一验收基线：修复显示。',
        user: { login: 'zxq1002' }, labels: [{ name: 'tri-agent:start' }, { name: 'tri-agent:lite' }],
      };
    },
    async getPull() { return getPr(); },
    async findOpenPullByHead(head) {
      assert.equal(head, branch);
      return openPr ? getPr() : null;
    },
    async createPull(args) {
      assert.equal(args.head, branch);
      writes.push('create');
      openPr = pr({ body: args.body });
      return getPr();
    },
    async updatePull(number, { body }) {
      assert.equal(number, openPr.number);
      writes.push('update');
      openPr.body = body;
    },
    async dispatchWorkflow(workflow, ref, inputs) { dispatches.push({ workflow, ref, inputs }); },
    async getPullFiles() { assert.fail('轻量复审不能寻找或读取候选方案文档'); },
    async findReceipt({ sha, reviewer }) {
      receiptCalls.push([sha, reviewer]);
      if (sha !== blockedSha) return { ok: false };
      const blocking = reviewer === 'codex' ? [{ location: 'app.js:1', detail: '修复显示边界' }] : [];
      return { ok: true, receipt: { blocking, verdict: blocking.length ? 'REQUEST_CHANGES' : 'APPROVE' } };
    },
  };

  mkdirSync(work);
  git('init', '--bare', '-q', origin);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 't@example.com');
  for (const path of ['.github', 'discuss', 'deploy', 'src/db']) mkdirSync(join(work, path), { recursive: true });
  writeFileSync(join(work, '.github/tri-agent.json'), baseConfig);
  for (const path of ['app.js', 'discuss/worker.py', 'deploy/install.sh', 'src/db.js', 'src/db/migration.js']) {
    writeFileSync(join(work, path), 'initial\n');
  }
  git('add', '.');
  git('commit', '-qm', 'initial');
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  const saved = {
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.GITHUB_REPOSITORY = 'o/r';
  process.env.GITHUB_WORKSPACE = work;
  process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
  process.env.GITHUB_REF = 'refs/heads/main';
  process.env.GITHUB_ACTOR = 'zxq1002';
  process.env.GITHUB_TRIGGERING_ACTOR = 'zxq1002';
  delete process.env.GITHUB_OUTPUT;

  await prepare(start, { api });
  assert.equal(readContext().branch, branch);
  assert.equal(readContext().plan_path, null);
  assert.equal(readContext().max_auto_revisions, 2);
  assert.deepEqual(readContext().reviewers, ['codex', 'antigravity']);
  const out = join(dir, 'prompt.md');
  renderPrompt({ context, out, template: new URL('../.github/prompts/dev.md', import.meta.url) });
  assert.match(readFileSync(out, 'utf8'), /开发通道：轻量通道/);
  assert.match(readFileSync(out, 'utf8'), /唯一验收基线：修复显示/);
  assert.match(readFileSync(out, 'utf8'), /已合并方案：`（无）`/);

  for (const path of ['.github/tri-agent.json', 'discuss/worker.py', 'deploy/install.sh', 'src/db.js', 'src/db/migration.js']) {
    makePatch(path, 'changed\n');
    await assert.rejects(() => publish(submit, { api }), (error) =>
      error.message.includes(path) && error.message.includes('请先走标准 Design PR'));
    assert.equal(remoteHead(), '');
    git('reset', '--hard');
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(dispatches, []);

  makePatch('app.js', 'first draft\n');
  await publish(submit, { api });
  blockedSha = remoteHead();
  assert.equal(classifyManagement(getPr()).plan_path, null);
  assert.equal(classifyManagement(getPr()).marker.revision_base_sha, blockedSha);
  assert.deepEqual(writes, ['create', 'update']);

  await prepare(start, { api });
  assert.equal(readContext().retry_sha, blockedSha);
  assert.deepEqual(receiptCalls, [[blockedSha, 'codex'], [blockedSha, 'antigravity']]);
  makePatch('src/db.js', 'unsafe revision\n');
  await assert.rejects(() => publish(submit, { api }), /高风险路径.*src\/db\.js/);
  assert.equal(remoteHead(), blockedSha);
  git('reset', '--hard');

  makePatch('app.js', 'revised\n');
  await publish(submit, { api });
  const revisedSha = remoteHead();
  assert.notEqual(revisedSha, blockedSha);
  assert.deepEqual(dispatches, [blockedSha, revisedSha].map((sha) => ({
    workflow: 'ci.yml', ref: 'main', inputs: { pr_number: '112', head_sha: sha },
  })));
  receiptCalls.length = 0;
  await prepare(review, { api });
  assert.equal(readContext().plan_path, null);
  assert.equal(readContext().revisions_used, 1);
  assert.deepEqual(readContext().reviewers, ['codex', 'antigravity']);
  assert.deepEqual(receiptCalls, [revisedSha, blockedSha].flatMap((sha) => [[sha, 'codex'], [sha, 'antigravity']]));
  assert.deepEqual(readContext().previous_review, {
    sha: blockedSha,
    sources: { codex: blockedSha, antigravity: blockedSha },
    blocking: [{ reviewer: 'codex', location: 'app.js:1', detail: '修复显示边界' }],
  });
  renderPrompt({
    context, out, template: new URL('../.github/prompts/review-code.md', import.meta.url),
    reviewer: 'codex', extra: 'PLAN_PATH=docs/plans/issue-88-untrusted.md',
  });
  assert.match(readFileSync(out, 'utf8'), /已合并方案：`（无）`/);
  assert.match(readFileSync(out, 'utf8'), /修复显示边界/);

  openPr = null;
  await prepare(start, { api });
  writeFileSync(patch, '');
  await publish(submit, { api });
  assert.equal(remoteHead(), revisedSha);
  assert.equal(classifyManagement(getPr()).marker.revision_base_sha, revisedSha);

  // 模拟 PR 创建前留下的分支，红线检查不能读取候选分支篡改过的配置。
  openPr = null;
  writeFileSync(join(work, '.github/tri-agent.json'), '{"require_design_paths":["path-that-matches-nothing"]}\n');
  writeFileSync(join(work, 'src/db.js'), 'unsafe retained commit\n');
  git('commit', '-qam', 'unsafe retained commit');
  git('push', '-q', 'origin', branch);
  const unsafeHead = remoteHead();
  writeFileSync(context, JSON.stringify({
    ...readContext(),
    expected_start_sha: unsafeHead,
    resume_branch_sha: unsafeHead,
  }));
  const writeCount = writes.length;
  const dispatchCount = dispatches.length;
  await assert.rejects(() => publish(submit, { api }), /高风险路径.*\.github\/tri-agent\.json.*src\/db\.js/);
  assert.equal(remoteHead(), unsafeHead);
  assert.equal(writes.length, writeCount);
  assert.equal(dispatches.length, dispatchCount);
});

test('四份真实提示词均内联规则，首轮为 0，自动修订收到对应轮次与阻塞', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-prompt-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context = join(dir, 'context.json');
  const out = join(dir, 'prompt.md');
  const revision = join(dir, 'request.json');
  const plan = 'docs/plans/issue-88-demo.md';
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, plan), '方案正文测试资料\n');
  const previousWorkspace = process.env.GITHUB_WORKSPACE;
  process.env.GITHUB_WORKSPACE = dir;
  t.after(() => {
    if (previousWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = previousWorkspace;
  });
  writeFileSync(context, JSON.stringify({
    repo: 'demo/repo', issue_number: 88, issue_title: '真实模板渲染', issue_body: '正文示例 {{LITERAL}}',
    builder: 'opencode', pr_number: 112, base_sha: BASE, head_sha: SHA, plan_path: plan,
    project_version: '1.48.0', today: '2026-12-01', changelog_date: '2026-12-01',
  }));
  writeFileSync(revision, JSON.stringify({ revision_number: 2, blocking: [{ detail: '聚焦的修订意见' }] }));
  for (const name of ['design', 'dev', 'review-design', 'review-code']) {
    const template = new URL(`../.github/prompts/${name}.md`, import.meta.url);
    const rendered = () => readFileSync(out, 'utf8');
    const args = { template, context, out, reviewer: 'codex' };
    renderPrompt(args);
    const prompt = rendered();
    assert.doesNotMatch(prompt, /\{\{(?!LITERAL\}\})[A-Z0-9_]+\}\}/);
    assert.match(prompt, /\{\{LITERAL\}\}/);
    for (const rule of [
      /x\.y\.z/, /重大架构变动.*底层协议重构.*破坏性升级.*major/, /向下兼容的功能新增.*minor/,
      /缺陷修复.*文档\/界面.*微小改动.*patch/, /有内容变更的 `docs\/\*\.md`/, /worker\.py.*VERSION/,
      /占位符.*契约样本/, /CSP.*禁止.*内联脚本.*第三方脚本.*外链图片/,
      /仅在 `CF_WEB_ANALYTICS=true`.*放行.*Cloudflare Web Analytics.*脚本/, /front matter.*禁止执行代码/,
      /CSRF.*Origin/, /议题与报告订阅邮件链接.*PUBLIC_URL/, /敏感凭据禁止入库/,
    ]) assert.match(prompt, rule);
    assert.doesNotMatch(prompt, /先读 `docs\/development\.md`/);
    if (name.endsWith('design')) {
      assert.match(prompt, /方案 PR 只交付方案 Markdown.*版本和文档更新写入实施计划.*方案头部沿用当前项目版本/);
    }
    if (name === 'design') {
      assert.match(prompt, /文件路径、关键函数或路由名及对应测试文件路径/);
      assert.match(prompt, /程序负责确定性执行边界与安全底线.*复杂解析、状态机或专用隔离设施.*先对比更简单方案/);
    }
    if (name === 'dev') {
      assert.match(prompt, /程序约束.*以确定性自动化测试验证.*模型语义目标以代表性样例、反例和实际产物核对/);
      assert.match(prompt, /显著扩大系统边界.*提出最小替代方案并回到需求或设计确认/);
    }
    if (name === 'dev' || name === 'design') {
      assert.match(prompt, /自动修订轮次.*为 0/);
      assert.match(prompt, /ROUND > 0.*跳过全局文档通读/);
      renderPrompt({ ...args, revision });
      const revised = rendered();
      assert.doesNotMatch(revised, /\{\{(?!LITERAL\}\})[A-Z0-9_]+\}\}/);
      assert.match(revised, /自动修订轮次.*为 2/);
      assert.match(revised, /聚焦的修订意见/);
      if (name === 'design') assert.match(revised, /复杂解析、状态机或专用隔离设施.*先对比更简单方案/);
      if (name === 'dev') assert.match(revised, /显著扩大系统边界.*提出最小替代方案/);
    } else {
      assert.match(prompt, /方案正文测试资料/);
      assert.match(prompt, /具体触发路径.*最小修正方式/);
      assert.match(prompt, /自动修订后的复审优先核实上轮阻塞/);
      assert.match(prompt, /维护者手动修复提交同样适用/);
      assert.match(prompt, /此前漏审的 Issue 核心验收或项目硬性交付缺口/);
      assert.match(prompt, /同时检查\*\*控制不足\*\*与\*\*过度实现\*\*（首审与复审均适用）/);
      assert.match(prompt, /若将缺少程序硬约束列为 `blocking`，必须写明契约依据、触发路径、实际后果和最小修正/);
      if (name === 'review-design') {
        assert.match(prompt, /租约、幂等、授权、凭据隔离等确定性要求或真正的禁止外传边界转交模型或只靠提示词保障/);
      }
      if (name === 'review-code') {
        assert.match(prompt, /已合并方案在符合 Issue 已确认范围的前提下.*架构路线、范围与非目标视为既定基线/);
        assert.match(prompt, /要求维护者明确验收范围后再放行/);
        assert.match(prompt, /不得要求用关键词\/正则\/冻结清单等机械门禁替代模型语义核对/);
        assert.match(prompt, /仅凭关键词命中冒充语义核对通过的伪测试/);
      }
    }
  }
});

test('设计自动修订复审带入父提交的有效阻塞，评审名单仍以当前 SHA 的回执决定', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-design-followup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';
  const context = join(dir, 'context.json');
  const out = join(dir, 'prompt.md');
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, path), '旧方案\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (...args) => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...args);
  git('init', '-q');
  git('add', '.');
  commit('-m', 'initial plan');
  const initial = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, path), '本轮方案\n');
  commit('-am', 'Address review', '-m', 'Tri-Agent-Revision: 1');
  const revised = git('rev-parse', 'HEAD');
  const env = {
    GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: undefined, GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const applyEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  applyEnv(env);
  t.after(() => applyEnv(previousEnv));
  const lookups = [];
  const api = {
    async getPull() {
      return pr({
        body: managedBody({
          branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: initial,
        }),
        head: { ref: branch, sha: revised, repo: { full_name: 'demo/repo' } },
        base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
      });
    },
    async getIssue() { return { title: '重新审查', body: '核对方案契约' }; },
    async findReceipt({ sha, phase, reviewer }) {
      lookups.push({ sha, reviewer });
      assert.equal(phase, 'design');
      if (sha !== initial) return { ok: false };
      const blocking = reviewer === 'codex' ? [{ location: `${path}:1`, detail: '补充原阻塞涉及的失败路径' }] : [];
      return { ok: true, receipt: { verdict: blocking.length ? 'REQUEST_CHANGES' : 'APPROVE', blocking } };
    },
  };
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, { api });
  const prepared = JSON.parse(readFileSync(context, 'utf8'));
  assert.deepEqual(prepared.reviewers, ['codex', 'opencode']);
  assert.deepEqual(prepared.existing_reviewers, []);
  assert.deepEqual(lookups.map((entry) => entry.sha), [revised, revised, initial, initial]);
  assert.equal(prepared.previous_review.sha, initial);
  renderPrompt({ template: new URL('../.github/prompts/review-design.md', import.meta.url), context, out, reviewer: 'codex' });
  const prompt = readFileSync(out, 'utf8');
  assert.match(prompt, /补充原阻塞涉及的失败路径/);
  assert.match(prompt, /本轮方案/);
});

test('维护者手动修复（无 Auto-Revision 且跨越未审提交）同样透传最近已审提交的 blocking', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-manual-followup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';
  const context = join(dir, 'context.json');
  const out = join(dir, 'prompt.md');
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, path), '初版方案\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (...args) => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...args);
  git('init', '-q');
  git('add', '.');
  commit('-m', 'initial plan');
  const initial = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, path), '中间修订（未跑审）\n');
  commit('-am', 'wip intermediate tweak');
  const intermediate = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, path), '人工最终修复版\n');
  commit('-am', 'fix design manually without auto-revision footer');
  const manual = git('rev-parse', 'HEAD');
  const env = {
    GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: undefined, GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const applyEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  applyEnv(env);
  t.after(() => applyEnv(previousEnv));
  const lookups = [];
  const api = {
    async getPull() {
      return pr({
        body: managedBody({
          branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: initial,
        }),
        head: { ref: branch, sha: manual, repo: { full_name: 'demo/repo' } },
        base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
      });
    },
    async getIssue() { return { title: '手动修复复审', body: '验证手动修复不失忆' }; },
    async findReceipt({ sha, reviewer }) {
      lookups.push({ sha, reviewer });
      if (sha === initial) {
        const blocking = reviewer === 'codex' ? [{ location: `${path}:12`, detail: '修正接口字段契约' }] : [];
        return { ok: true, receipt: { verdict: blocking.length ? 'REQUEST_CHANGES' : 'APPROVE', blocking } };
      }
      return { ok: false };
    },
  };
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, { api });
  const prepared = JSON.parse(readFileSync(context, 'utf8'));
  assert.equal(prepared.revisions_used, 0);
  assert.deepEqual(prepared.previous_review, {
    sha: initial,
    sources: { codex: initial, opencode: initial },
    blocking: [{ reviewer: 'codex', location: `${path}:12`, detail: '修正接口字段契约' }],
  });
  // 检索顺序：当前 manual → 中间未审 intermediate → 最近已审 initial
  assert.deepEqual(lookups.map((entry) => entry.sha), [manual, manual, intermediate, intermediate, initial, initial]);
  renderPrompt({ template: new URL('../.github/prompts/review-design.md', import.meta.url), context, out, reviewer: 'codex' });
  const prompt = readFileSync(out, 'utf8');
  assert.match(prompt, /修正接口字段契约/);
  assert.match(prompt, /维护者手动修复提交同样适用/);
});

test('首轮提交不回查父提交回执，本地缺少提交历史时通过 listPullCommits 回退查找', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-first-and-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';
  const context = join(dir, 'context.json');
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, path), '方案\n');
  const env = {
    GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: undefined, GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const applyEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  applyEnv(env);
  t.after(() => applyEnv(previousEnv));

  // 1) 首轮提交（head === revision_base_sha）不回查祖先、不调用 listPullCommits
  let listCalls = 0;
  const firstLookups = [];
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({
            branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: SHA,
          }),
          head: { ref: branch, sha: SHA, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '首轮', body: '首轮审查' }; },
      async listPullCommits() { listCalls += 1; return []; },
      async findReceipt({ sha, reviewer }) { firstLookups.push({ sha, reviewer }); return { ok: false }; },
    },
  });
  const firstPrepared = JSON.parse(readFileSync(context, 'utf8'));
  assert.equal(listCalls, 0);
  assert.equal(firstPrepared.previous_review, null);
  assert.deepEqual(firstLookups.map((e) => e.sha), [SHA, SHA]);

  // 2) 本地工作区不含 PR 分支提交历史时，通过 listPullCommits 沿第一父链找回远端祖先阻塞回执
  const remotePrev = '1'.repeat(40);
  const remoteFix = '2'.repeat(40);
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({
            branch, phase: 'design', builder: 'antigravity', plan_path: path,
          }),
          head: { ref: branch, sha: remoteFix, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '远端回退', body: '回退' }; },
      async listPullCommits() {
        listCalls += 1;
        return [
          { sha: remotePrev, commit: { message: 'initial' }, parents: [] },
          { sha: remoteFix, commit: { message: 'manual fix' }, parents: [{ sha: remotePrev }] },
        ];
      },
      async findReceipt({ sha, reviewer }) {
        if (sha !== remotePrev) return { ok: false };
        const blocking = reviewer === 'codex' ? [{ location: `${path}:3`, detail: '远端祖先阻塞' }] : [];
        return { ok: true, receipt: { verdict: blocking.length ? 'REQUEST_CHANGES' : 'APPROVE', blocking } };
      },
    },
  });
  const remotePrepared = JSON.parse(readFileSync(context, 'utf8'));
  // countPullRevisions（无 revision_base_sha 时）与 collectPreviousCommits 共享缓存，仅调用 1 次 listPullCommits
  assert.ok(listCalls >= 1);
  assert.deepEqual(remotePrepared.previous_review, {
    sha: remotePrev,
    sources: { codex: remotePrev, opencode: remotePrev },
    blocking: [{ reviewer: 'codex', location: `${path}:3`, detail: '远端祖先阻塞' }],
  });
});

test('按 Reviewer 分别追溯最近有效回执：单家批准不截断另一家历史阻塞，双家批准保留比较基准', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-per-reviewer-lookup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';
  const context = join(dir, 'context.json');
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, path), 'A\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (...args) => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...args);
  git('init', '-q');
  git('add', '.');
  commit('-m', 'A');
  const shaA = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, path), 'B\n');
  commit('-am', 'B');
  const shaB = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, path), 'C\n');
  commit('-am', 'C');
  const shaC = git('rev-parse', 'HEAD');

  const env = {
    GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: undefined, GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const applyEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  applyEnv(env);
  t.after(() => applyEnv(previousEnv));

  // 场景 1：A 有 OpenCode 阻塞 + Codex 旧阻塞；B 仅归档 Codex APPROVE；C 为手动修复
  const calls1 = [];
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: shaA }),
          head: { ref: branch, sha: shaC, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '按席位回溯', body: '验证不遗漏缺席方阻塞' }; },
      async findReceipt({ sha, reviewer }) {
        calls1.push([sha, reviewer]);
        if (sha === shaB && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'APPROVE', blocking: [] } };
        }
        if (sha === shaA && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:1`, detail: 'Codex旧阻塞不应带回' }] } };
        }
        if (sha === shaA && reviewer === 'opencode') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:2`, detail: 'OpenCode待修复阻塞' }] } };
        }
        return { ok: false };
      },
    },
  });
  const res1 = JSON.parse(readFileSync(context, 'utf8'));
  assert.deepEqual(calls1, [
    [shaC, 'codex'], [shaC, 'opencode'],
    [shaB, 'codex'], [shaB, 'opencode'],
    [shaA, 'opencode'],
  ]);
  assert.deepEqual(res1.previous_review, {
    sha: shaB,
    sources: { codex: shaB, opencode: shaA },
    blocking: [{ reviewer: 'opencode', location: `${path}:2`, detail: 'OpenCode待修复阻塞', sha: shaA }],
  });

  // 场景 2：B 上两家均 APPROVE、C 为后续提交 → 保留 sha: shaB 与 blocking: [] 作为增量比较基准
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: shaA }),
          head: { ref: branch, sha: shaC, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '双家批准基准', body: '验证保留对比 SHA' }; },
      async findReceipt({ sha }) {
        if (sha === shaB) return { ok: true, receipt: { verdict: 'APPROVE', blocking: [] } };
        return { ok: false };
      },
    },
  });
  const res2 = JSON.parse(readFileSync(context, 'utf8'));
  assert.deepEqual(res2.previous_review, {
    sha: shaB,
    sources: { codex: shaB, opencode: shaB },
    blocking: [],
  });
});

test('现行带 revision_base_sha 标记在本地缺少 head 时自动补取并核对祖先链路，无法补取或分叉仍 Fail-Closed', async (t) => {
  const path = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';

  // 1) 工作副本只有 A、缺 B，但存在 origin 裸仓 → 自动 fetch 固定 SHA B 完成祖先校验、计数与回溯（不调 listPullCommits）
  const bare = mkdtempSync(join(tmpdir(), 'tri-bare-origin-'));
  const author = mkdtempSync(join(tmpdir(), 'tri-author-'));
  const runner = mkdtempSync(join(tmpdir(), 'tri-runner-'));
  t.after(() => {
    rmSync(bare, { recursive: true, force: true });
    rmSync(author, { recursive: true, force: true });
    rmSync(runner, { recursive: true, force: true });
  });
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const cmt = (cwd, ...args) => run(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...args);
  run(bare, 'init', '--bare', '-q', '-b', 'main');
  run(author, 'init', '-q', '-b', 'main');
  mkdirSync(join(author, '.github'), { recursive: true });
  mkdirSync(join(author, 'docs/plans'), { recursive: true });
  writeFileSync(join(author, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(author, path), 'A\n');
  run(author, 'add', '.');
  cmt(author, '-m', 'base A');
  const shaA = run(author, 'rev-parse', 'HEAD');
  run(author, 'remote', 'add', 'origin', bare);
  run(author, 'push', '-q', 'origin', 'main');
  run(author, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);

  // runner 仅克隆了 main（包含 A，尚未拉取分支上的 B）
  run(runner, 'clone', '-q', '-b', 'main', bare, '.');
  const context = join(runner, 'context.json');

  // author 继续提交自动修订并推送 B（runner 本地尚无 B）
  writeFileSync(join(author, path), 'B\n');
  cmt(author, '-am', 'revise B', '-m', 'Tri-Agent-Revision: 1');
  const shaB = run(author, 'rev-parse', 'HEAD');
  run(author, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);

  const env = {
    GITHUB_WORKSPACE: runner, GITHUB_OUTPUT: undefined, GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const applyEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  applyEnv(env);
  t.after(() => applyEnv(previousEnv));

  let listCalls = 0;
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: shaA }),
          head: { ref: branch, sha: shaB, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '补取固定head', body: '验证fetch' }; },
      async listPullCommits() { listCalls += 1; return []; },
      async findReceipt({ sha, reviewer }) {
        if (sha === shaA && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:1`, detail: '来自A的阻塞' }] } };
        }
        return { ok: false };
      },
    },
  });
  const fetchedPrepared = JSON.parse(readFileSync(context, 'utf8'));
  assert.equal(listCalls, 0);
  assert.equal(fetchedPrepared.revisions_used, 1);
  assert.deepEqual(fetchedPrepared.previous_review, {
    sha: shaA,
    sources: { codex: shaA },
    blocking: [{ reviewer: 'codex', location: `${path}:1`, detail: '来自A的阻塞' }],
  });

  // 2) 本地缺 PR 提交且无远端可用时，按模拟 API 第一父链计数与回溯；断链或分叉仍 Fail-Closed 抛错
  const offline = mkdtempSync(join(tmpdir(), 'tri-offline-fallback-'));
  t.after(() => rmSync(offline, { recursive: true, force: true }));
  mkdirSync(join(offline, '.github'), { recursive: true });
  mkdirSync(join(offline, 'docs/plans'), { recursive: true });
  writeFileSync(join(offline, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(offline, path), 'offline\n');
  process.env.GITHUB_WORKSPACE = offline;
  const offlineContext = join(offline, 'context.json');
  const remoteA = '1'.repeat(40);
  const remoteB = '2'.repeat(40);
  let offlineListCalls = 0;
  await prepare({ action: 'review_pr', pr: 112, 'context-out': offlineContext }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: remoteA }),
          head: { ref: branch, sha: remoteB, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '离线现行标记回退', body: '第一父链' }; },
      async listPullCommits() {
        offlineListCalls += 1;
        return [
          { sha: remoteA, commit: { message: 'initial' }, parents: [] },
          { sha: remoteB, commit: { message: 'fix\n\nTri-Agent-Revision: 1' }, parents: [{ sha: remoteA }] },
        ];
      },
      async findReceipt({ sha, reviewer }) {
        if (sha === remoteA && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:2`, detail: '离线第一父链阻塞' }] } };
        }
        return { ok: false };
      },
    },
  });
  const offlinePrepared = JSON.parse(readFileSync(offlineContext, 'utf8'));
  assert.equal(offlineListCalls, 1);
  assert.equal(offlinePrepared.revisions_used, 1);
  assert.deepEqual(offlinePrepared.previous_review, {
    sha: remoteA,
    sources: { codex: remoteA },
    blocking: [{ reviewer: 'codex', location: `${path}:2`, detail: '离线第一父链阻塞' }],
  });

  // 断链或不可达提交（无法沿第一父链追溯至 remoteA）必须 Fail-Closed 抛错
  await assert.rejects(
    prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
      api: {
        async getPull() {
          return pr({
            body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: shaA }),
            head: { ref: branch, sha: 'f'.repeat(40), repo: { full_name: 'demo/repo' } },
            base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
          });
        },
        async getIssue() { return { title: '缺失拒绝', body: '无法追溯' }; },
        async listPullCommits() { return [{ sha: 'f'.repeat(40), commit: { message: 'orphan' }, parents: [{ sha: 'e'.repeat(40) }] }]; },
        async findReceipt() { return { ok: false }; },
      },
    }),
    /无法追溯到初始 SHA/,
  );
});

test('远端列表缺少固定 head 或存在合并旁支时，跳过错位回执且只沿第一父链选取基准', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-merge-sidebranch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';
  const context = join(dir, 'context.json');
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, path), '方案\n');
  const env = {
    GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: undefined, GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const applyEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  applyEnv(env);
  t.after(() => applyEnv(previousEnv));

  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const shaC = 'c'.repeat(40);
  const shaSide = 'd'.repeat(40);
  const shaM = 'e'.repeat(40);

  // 1) 旧标记远端列表只含 A、C（缺少固定 head B），即使 C 有回执也跳过历史恢复
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path }),
          head: { ref: branch, sha: shaB, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '缺失head跳过', body: '不认C' }; },
      async listPullCommits() {
        return [
          { sha: shaA, commit: { message: 'A' }, parents: [] },
          { sha: shaC, commit: { message: 'C' }, parents: [{ sha: shaA }] },
        ];
      },
      async findReceipt({ sha }) {
        if (sha === shaC) {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:1`, detail: '旁支C回执不应采用' }] } };
        }
        return { ok: false };
      },
    },
  });
  const missingHeadRes = JSON.parse(readFileSync(context, 'utf8'));
  assert.equal(missingHeadRes.previous_review, null);

  // 2) 含合并提交 M（parents: [shaA, shaSide]），且 listPullCommits 顺序上 shaSide 紧邻 M 之前：仅沿第一父链选中 shaA
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path }),
          head: { ref: branch, sha: shaM, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '合并分支第一父链', body: '排除旁支' }; },
      async listPullCommits() {
        return [
          { sha: shaA, commit: { message: 'A' }, parents: [] },
          { sha: shaSide, commit: { message: 'Side' }, parents: [] },
          { sha: shaM, commit: { message: 'Merge Side into branch' }, parents: [{ sha: shaA }, { sha: shaSide }] },
        ];
      },
      async findReceipt({ sha, reviewer }) {
        if (sha === shaSide) {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:9`, detail: '旁支阻塞不得选入' }] } };
        }
        if (sha === shaA && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:4`, detail: '第一父链A阻塞' }] } };
        }
        return { ok: false };
      },
    },
  });
  const mergeRes = JSON.parse(readFileSync(context, 'utf8'));
  assert.deepEqual(mergeRes.previous_review, {
    sha: shaA,
    sources: { codex: shaA },
    blocking: [{ reviewer: 'codex', location: `${path}:4`, detail: '第一父链A阻塞' }],
  });
});

test('代码复审提示词在标准通道与轻量通道均保留漏审核心验收阻塞口径，标准通道冲突时要求维护者明确范围', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-code-rereview-channels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = 'docs/plans/issue-88-demo.md';
  const context = join(dir, 'context.json');
  const out = join(dir, 'prompt.md');
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, plan), '## 2. 非目标\n- 暂不覆盖既有输入的兼容性用例\n');
  const previousWorkspace = process.env.GITHUB_WORKSPACE;
  process.env.GITHUB_WORKSPACE = dir;
  t.after(() => {
    if (previousWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = previousWorkspace;
  });

  const template = new URL('../.github/prompts/review-code.md', import.meta.url);
  const basePayload = {
    repo: 'demo/repo',
    issue_number: 88,
    issue_title: '复审双通道核心验收口径',
    issue_body: '## 验收条件\n- 必须覆盖既有输入的兼容性用例',
    builder: 'opencode',
    pr_number: 112,
    base_sha: BASE,
    head_sha: SHA,
    plan_path: plan,
    project_version: '1.48.2',
    today: '2026-12-02',
    changelog_date: '2026-12-02',
    previous_review: {
      sha: BASE,
      sources: { codex: BASE, opencode: BASE },
      blocking: [{ reviewer: 'codex', location: 'src/a.js:10', detail: '上一轮已修复的问题' }],
    },
  };

  // 1) 标准通道：带历史回执且方案非目标与 Issue 必验场景冲突
  writeFileSync(context, JSON.stringify({ ...basePayload, branch: 'feat/issue-88-demo' }));
  renderPrompt({ template, context, out, reviewer: 'codex' });
  const stdPrompt = readFileSync(out, 'utf8');
  assert.match(stdPrompt, /开发通道：标准通道/);
  assert.match(stdPrompt, /上一轮已修复的问题/);
  assert.match(stdPrompt, /此前漏审的 Issue 核心验收或项目硬性交付缺口/);
  assert.match(stdPrompt, /已合并方案在符合 Issue 已确认范围的前提下/);
  assert.match(stdPrompt, /须开 `blocking` 要求维护者明确验收范围后再放行/);

  // 2) 轻量通道：无方案文档，带历史回执时同样保留漏审核心验收阻塞口径
  writeFileSync(context, JSON.stringify({ ...basePayload, branch: 'fix/issue-88-demo', plan_path: null }));
  renderPrompt({ template, context, out, reviewer: 'opencode' });
  const litePrompt = readFileSync(out, 'utf8');
  assert.match(litePrompt, /开发通道：轻量通道/);
  assert.match(litePrompt, /已合并方案：`（无）`/);
  assert.match(litePrompt, /以 Issue 正文为唯一验收基线/);
  assert.match(litePrompt, /上一轮已修复的问题/);
  assert.match(litePrompt, /此前漏审的 Issue 核心验收或项目硬性交付缺口/);
});

test('单家历史批准时始终记录 sources：缺席方在方案与代码提示词中保持完整审核，双家均有历史时各自按本人来源聚焦复审', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-single-reviewer-sources-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';
  const context = join(dir, 'context.json');
  const out = join(dir, 'prompt.md');
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, path), 'A\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (...args) => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...args);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  commit('-m', 'A');
  const shaA = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, path), 'B\n');
  commit('-am', 'B');
  const shaB = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, path), 'C\n');
  commit('-am', 'C');
  const shaC = git('rev-parse', 'HEAD');

  const env = {
    GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: undefined, GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002',
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const applyEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  applyEnv(env);
  t.after(() => applyEnv(previousEnv));

  const designTpl = new URL('../.github/prompts/review-design.md', import.meta.url);
  const codeTpl = new URL('../.github/prompts/review-code.md', import.meta.url);

  // 场景 1：仅 Codex 在 B 批准，OpenCode 在全部可回溯历史中均无回执
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: shaA }),
          head: { ref: branch, sha: shaC, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '单家批准不收窄缺席方', body: '核验完整独立审核' }; },
      async findReceipt({ sha, reviewer }) {
        if (sha === shaB && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'APPROVE', blocking: [] } };
        }
        return { ok: false };
      },
    },
  });
  const s1 = JSON.parse(readFileSync(context, 'utf8'));
  assert.deepEqual(s1.previous_review, {
    sha: shaB,
    sources: { codex: shaB },
    blocking: [],
  });
  for (const tpl of [designTpl, codeTpl]) {
    renderPrompt({ template: tpl, context, out, reviewer: 'opencode' });
    const absentPrompt = readFileSync(out, 'utf8');
    assert.match(absentPrompt, /"self_previous_sha": null/);
    assert.match(absentPrompt, new RegExp(`"codex": "${shaB}"`));
    assert.match(absentPrompt, /不得.*因其他席位已有批准或历史/);
    assert.match(absentPrompt, /完整(独立)?审核/);

    renderPrompt({ template: tpl, context, out, reviewer: 'codex' });
    const presentPrompt = readFileSync(out, 'utf8');
    assert.match(presentPrompt, new RegExp(`"self_previous_sha": "${shaB}"`));
    assert.match(presentPrompt, /优先以本人来源 SHA/);
  }

  // 场景 2：A 有 OpenCode 阻塞、B 有 Codex 批准 → 各自在两类提示词中优先用本人来源 SHA
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: shaA }),
          head: { ref: branch, sha: shaC, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '跨SHA各用本人来源', body: '核验本人SHA' }; },
      async findReceipt({ sha, reviewer }) {
        if (sha === shaB && reviewer === 'codex') return { ok: true, receipt: { verdict: 'APPROVE', blocking: [] } };
        if (sha === shaA && reviewer === 'opencode') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${path}:1`, detail: 'A的阻塞' }] } };
        }
        return { ok: false };
      },
    },
  });
  for (const tpl of [designTpl, codeTpl]) {
    renderPrompt({ template: tpl, context, out, reviewer: 'opencode' });
    assert.match(readFileSync(out, 'utf8'), new RegExp(`"self_previous_sha": "${shaA}"`));
    renderPrompt({ template: tpl, context, out, reviewer: 'codex' });
    assert.match(readFileSync(out, 'utf8'), new RegExp(`"self_previous_sha": "${shaB}"`));
  }

  // 场景 3：B 上两家均批准 → sources 含双方且均可聚焦复审
  await prepare({ action: 'review_pr', pr: 112, 'context-out': context }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: path, revision_base_sha: shaA }),
          head: { ref: branch, sha: shaC, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '双方均批准', body: '聚焦复审' }; },
      async findReceipt({ sha }) {
        if (sha === shaB) return { ok: true, receipt: { verdict: 'APPROVE', blocking: [] } };
        return { ok: false };
      },
    },
  });
  const s3 = JSON.parse(readFileSync(context, 'utf8'));
  assert.deepEqual(s3.previous_review, {
    sha: shaB,
    sources: { codex: shaB, opencode: shaB },
    blocking: [],
  });
  for (const tpl of [designTpl, codeTpl]) {
    for (const reviewer of ['codex', 'opencode']) {
      renderPrompt({ template: tpl, context, out, reviewer });
      assert.match(readFileSync(out, 'utf8'), new RegExp(`"self_previous_sha": "${shaB}"`));
    }
  }
});

test('旧版 previous_review 缺少 sources 时，方案与代码提示词均输出 self_previous_sha: null 并保持完整审核', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-legacy-prev-no-sources-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = 'docs/plans/issue-88-demo.md';
  const context = join(dir, 'context.json');
  const out = join(dir, 'prompt.md');
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, plan), '方案正文\n');
  const previousWorkspace = process.env.GITHUB_WORKSPACE;
  process.env.GITHUB_WORKSPACE = dir;
  t.after(() => {
    if (previousWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = previousWorkspace;
  });

  // 模拟旧版 prepare（无 sources）仅记录了 Codex 在 shaA 的阻塞回执，缺席方 OpenCode 无回执
  writeFileSync(context, JSON.stringify({
    repo: 'demo/repo',
    issue_number: 88,
    issue_title: '旧版上下文兼容',
    issue_body: '核对完整独立审核',
    builder: 'antigravity',
    pr_number: 112,
    base_sha: BASE,
    head_sha: SHA,
    branch: 'feat/issue-88-demo',
    plan_path: plan,
    project_version: '1.48.2',
    today: '2026-12-02',
    changelog_date: '2026-12-02',
    previous_review: {
      sha: BASE,
      blocking: [{ reviewer: 'codex', location: `${plan}:1`, detail: '旧版上下文仅有Codex阻塞' }],
    },
  }));

  for (const tplName of ['review-design', 'review-code']) {
    const template = new URL(`../.github/prompts/${tplName}.md`, import.meta.url);
    for (const reviewer of ['opencode', 'codex']) {
      renderPrompt({ template, context, out, reviewer });
      const rendered = readFileSync(out, 'utf8');
      assert.match(rendered, /"self_previous_sha": null/);
      assert.doesNotMatch(rendered, new RegExp(`"self_previous_sha": "${BASE}"`));
      assert.match(rendered, /旧版上下文仅有Codex阻塞/);
      assert.match(rendered, /完整(独立)?审核/);
      assert.match(rendered, /不得.*因其他席位已有批准或历史/);
    }
  }
});

test('Actions 逐次记录 Builder、修订及 Reviewer 耗时，保留退出码且失败后继续审核', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-agent-timing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const control = join(dir, 'control');
  const work = join(dir, 'work');
  mkdirSync(control);
  mkdirSync(work);
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'review target');
  const reviewSha = git('rev-parse', 'HEAD');
  writeFileSync(join(control, 'run-agent.sh'), `
if [ "$2" = builder ]; then exit "$BUILDER_CODE"; fi
if [ "$1" = codex ]; then sleep 1.1; exit 11; fi
exit 0
`);
  writeFileSync(join(control, 'tri-agent-control.mjs'), '');
  writeFileSync(join(control, 'tri-agent-lib.mjs'), 'console.log("回执校验 " + process.argv[process.argv.indexOf("--reviewer") + 1]);\n');
  const { jobs } = loadYaml(readFileSync(new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url), 'utf8'));
  const runStep = (job, label, builderCode) => {
    const step = jobs[job].steps.find((candidate) => candidate.name?.startsWith(label));
    assert.ok(step, job);
    return spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd: work, timeout: 10000, encoding: 'utf8', env: {
        ...process.env, RUNNER_TEMP: dir, GITHUB_WORKSPACE: work, BUILDER: 'opencode',
        BUILDER_CODE: String(builderCode), PHASE: 'design', REVIEWERS: '["codex","antigravity"]',
        ISSUE: '88', PR: '112', SHA: reviewSha, PLAN_PATH: 'docs/plans/issue-88-demo.md',
        GITHUB_RUN_ID: '10', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: join(dir, 'output'),
      },
    });
  };
  for (const [job, label, expected, status] of [
    ['build', '运行 Builder（', /Builder opencode 耗时：\d+s（退出码 0）/, 0],
    ['build', '运行 Builder（', /Builder opencode 耗时：\d+s（退出码 11）/, 11],
    ['revise', '运行 Builder 原地修订', /Revise Builder opencode 耗时：\d+s（退出码 10）/, 10],
  ]) {
    const run = runStep(job, label, status);
    assert.equal(run.status, status, run.stderr);
    assert.match(run.stdout, expected);
  }
  const review = runStep('review', '顺序运行两家 Reviewer', 0);
  assert.equal(review.status, 0, review.stderr);
  const codex = /Reviewer codex 耗时：(\d+)s（退出码 11）/.exec(review.stdout);
  assert.ok(codex && Number(codex[1]) >= 1, review.stdout);
  assert.match(review.stdout, /Reviewer antigravity 耗时：\d+s（退出码 0）/);
  assert.ok(review.stdout.indexOf('Reviewer codex 耗时') < review.stdout.indexOf('Reviewer antigravity 耗时'));
  assert.match(review.stdout, /回执校验 antigravity/);
  assert.doesNotMatch(review.stdout, /回执校验 codex/);
  assert.equal(readFileSync(join(dir, 'output'), 'utf8'), 'quota=true\nlogin=true\nquota=true\n');
});

test('解析：parseDesignConvergeCommand 与工作流 startsWith 忽略大小写前缀预筛对齐', () => {
  assert.deepEqual(parseDesignConvergeCommand('/tri-agent converge 2d51115 核心设计已批准，转代码实测'), {
    sha: '2d51115',
    reason: '核心设计已批准，转代码实测',
  });
  assert.deepEqual(parseDesignConvergeCommand(`/tri-agent converge ${SHA.toUpperCase()} 同意收敛\n补充说明`), {
    sha: SHA,
    reason: '同意收敛',
  });
  // 与工作流 startsWith(comment.body, '/tri-agent converge ') 忽略大小写规则对齐：接受大写或混合大小写指令前缀
  assert.deepEqual(parseDesignConvergeCommand(`/TRI-AGENT CONVERGE ${SHA} 大写指令`), {
    sha: SHA,
    reason: '大写指令',
  });
  assert.deepEqual(parseDesignConvergeCommand(`/Tri-Agent Converge ${SHA.slice(0, 7)} 混合大小写`), {
    sha: SHA.slice(0, 7),
    reason: '混合大小写',
  });
  // 不接受前导空行/空格、双空格或不同动词
  assert.equal(parseDesignConvergeCommand(`\n/tri-agent converge ${SHA} 有前导空行`), null);
  assert.equal(parseDesignConvergeCommand(`  /tri-agent converge ${SHA} 有前导空格`), null);
  assert.equal(parseDesignConvergeCommand(`/tri-agent  converge ${SHA} 双空格`), null);
  assert.equal(parseDesignConvergeCommand(`/tri-agent converged ${SHA} 动词不符`), null);
  assert.equal(parseDesignConvergeCommand('/tri-agent converge 2d51115'), null);
  assert.equal(parseDesignConvergeCommand('/tri-agent converge 2d5111 缺少7位hex'), null);
  assert.equal(parseDesignConvergeCommand('说明：\n/tri-agent converge 2d51115 非首行命令'), null);
  assert.equal(parseDesignConvergeCommand('普通评论'), null);
});

test('门禁：Design PR 维护者收敛放行校验（仅限 Design、严格时序、撤回重算与工作流隔离）', async () => {
  const designBranch = 'design/issue-88-demo';
  const planPath = 'docs/plans/issue-88-demo.md';
  const designBody = managedBody({ branch: designBranch, phase: 'design', builder: 'antigravity', plan_path: planPath });
  const designPull = pr({ branch: designBranch, head: { ref: designBranch, sha: SHA }, body: designBody });
  const codePull = pr({ body: managedBody() });
  const gateConfig = {
    gate: {
      design_maintainer_override: {
        enabled: true,
        allowed_approvers: ['zxq1002'],
        require_at_least_one_approve: true,
      },
    },
  };

  const makeReceipts = ({ opencodeApprove = true, blockingAt = '2026-12-02T08:00:00Z' } = {}) => ({
    opencode: {
      receipt: receipt('opencode', {
        phase: 'design',
        builder: 'antigravity',
        verdict: opencodeApprove ? 'APPROVE' : 'REQUEST_CHANGES',
        blocking: opencodeApprove ? [] : [{ location: `${planPath}:1`, detail: '尚有分歧' }],
      }),
      artifact: { created_at: blockingAt },
    },
    codex: {
      receipt: receipt('codex', {
        phase: 'design',
        builder: 'antigravity',
        verdict: 'REQUEST_CHANGES',
        blocking: [{ location: `${planPath}:281`, detail: '人工回滚步骤补充说明' }],
      }),
      artifact: blockingAt == null ? undefined : { created_at: blockingAt },
    },
  });

  const makeApi = ({ pull = designPull, recs = makeReceipts(), comments = [], commentsError = null } = {}) => ({
    async getPull() { return pull; },
    async findReceipt({ reviewer }) {
      const entry = recs[reviewer];
      if (!entry) return { ok: false, reason: `${reviewer} 回执缺失` };
      return { ok: true, receipt: entry.receipt, artifact: entry.artifact };
    },
    async listIssueComments() {
      if (commentsError) throw new Error(commentsError);
      return comments;
    },
  });

  // 1. 合法白名单人类维护者、SHA 前缀一致、时间严格晚于(+1s)最新阻塞回执且至少一方 APPROVE → 放行 success
  const allowed = await evaluateGate({
    api: makeApi({
      comments: [{
        id: 101,
        user: { login: 'zxq1002', type: 'User' },
        created_at: '2026-12-02T08:00:01Z',
        body: `/tri-agent converge ${SHA.slice(0, 7)} 核心设计获批，转代码阶段实测收敛`,
      }],
    }),
    prNumber: 112,
    expectedSha: SHA,
    config: gateConfig,
  });
  assert.equal(allowed.state, 'success');
  assert.equal(allowed.overridden, true);
  assert.equal(allowed.override.approver, 'zxq1002');
  assert.match(allowed.description, /设计门禁维护者收敛放行.*zxq1002/);

  // 2. P2-3：撤回（删除或编辑改写）唯一有效放行评论后重新裁决，状态回退 failure
  const liveComments = [{
    id: 105,
    user: { login: 'zxq1002', type: 'User' },
    created_at: '2026-12-02T08:01:00Z',
    body: `/tri-agent converge ${SHA} 暂时收敛放行`,
  }];
  const dynamicApi = makeApi({ comments: liveComments });
  assert.equal((await evaluateGate({ api: dynamicApi, prNumber: 112, expectedSha: SHA, config: gateConfig })).state, 'success');
  // 编辑改写为普通文本
  liveComments[0] = { ...liveComments[0], body: '已编辑：暂缓放行' };
  const afterEdit = await evaluateGate({ api: dynamicApi, prNumber: 112, expectedSha: SHA, config: gateConfig });
  assert.equal(afterEdit.state, 'failure');
  assert.equal(afterEdit.overridden, undefined);
  // 恢复后删除评论
  liveComments[0] = { ...liveComments[0], body: `/tri-agent converge ${SHA} 再次放行` };
  assert.equal((await evaluateGate({ api: dynamicApi, prNumber: 112, expectedSha: SHA, config: gateConfig })).state, 'success');
  liveComments.length = 0;
  const afterDelete = await evaluateGate({ api: dynamicApi, prNumber: 112, expectedSha: SHA, config: gateConfig });
  assert.equal(afterDelete.state, 'failure');
  assert.equal(afterDelete.overridden, undefined);

  // 3. Code PR 即使存在相同合法评论也绝不放行
  const codeResult = await evaluateGate({
    api: makeApi({
      pull: codePull,
      recs: {
        antigravity: { receipt: receipt('antigravity'), artifact: { created_at: '2026-12-02T08:00:00Z' } },
        opencode: {
          receipt: receipt('opencode', { verdict: 'REQUEST_CHANGES', blocking: [{ location: 'src/a.js:1', detail: '阻' }] }),
          artifact: { created_at: '2026-12-02T08:00:00Z' },
        },
      },
      comments: [{
        id: 102,
        user: { login: 'zxq1002', type: 'User' },
        created_at: '2026-12-02T08:05:00Z',
        body: `/tri-agent converge ${SHA} 代码阶段不适用`,
      }],
    }),
    prNumber: 112,
    expectedSha: SHA,
    config: gateConfig,
  });
  assert.equal(codeResult.state, 'failure');
  assert.equal(codeResult.overridden, undefined);

  // 4. P2-1 与 Fail-Closed：同秒、阻塞时间缺失/非法、早于阻塞时间、Bot/非白名单、旧 SHA、零 APPROVE、缺失回执、读评论报错、禁用 → 全保持 failure
  const staleAndInvalidCases = [
    // P2-1：同秒无法判定先后 → 必须保持 failure
    {
      comments: [{ id: 10, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T08:00:00Z', body: `/tri-agent converge ${SHA} same-second` }],
    },
    // P2-1：阻塞回执缺少 artifact 或 created_at → Fail-Closed
    {
      recs: makeReceipts({ blockingAt: null }),
      comments: [{ id: 11, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${SHA} missing artifact time` }],
    },
    // P2-1：阻塞回执时间不可解析 → Fail-Closed
    {
      recs: makeReceipts({ blockingAt: 'not-a-timestamp' }),
      comments: [{ id: 12, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${SHA} invalid artifact time` }],
    },
    // Bot / 非白名单
    {
      comments: [{ id: 1, user: { login: 'zxq1002', type: 'Bot' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${SHA} bot` }],
    },
    {
      comments: [{ id: 2, user: { login: 'other', type: 'User' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${SHA} other` }],
    },
    // 旧 SHA 不匹配
    {
      comments: [{ id: 3, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${BASE.slice(0, 7)} wrong sha` }],
    },
    // 早于最新阻塞回执
    {
      comments: [{ id: 4, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T07:59:59Z', body: `/tri-agent converge ${SHA} stale` }],
    },
    // 两家都未 APPROVE（require_at_least_one_approve: true）
    {
      recs: makeReceipts({ opencodeApprove: false }),
      comments: [{ id: 5, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${SHA} no approve` }],
    },
    // 一方回执缺失（即使有评论也不放行）
    {
      recs: { opencode: makeReceipts().opencode },
      comments: [{ id: 6, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${SHA} missing receipt` }],
    },
    // 拉取评论报错 Fail-Closed
    {
      commentsError: 'API 502',
    },
  ];
  for (const scenario of staleAndInvalidCases) {
    const res = await evaluateGate({ api: makeApi(scenario), prNumber: 112, expectedSha: SHA, config: gateConfig });
    assert.equal(res.state, 'failure');
    assert.equal(res.overridden, undefined);
  }
  const disabledRes = await evaluateGate({
    api: makeApi({
      comments: [{ id: 7, user: { login: 'zxq1002', type: 'User' }, created_at: '2026-12-02T08:05:00Z', body: `/tri-agent converge ${SHA} disabled` }],
    }),
    prNumber: 112,
    expectedSha: SHA,
    config: { gate: { design_maintainer_override: { enabled: false, allowed_approvers: ['zxq1002'] } } },
  });
  assert.equal(disabledRes.state, 'failure');

  // 5. P2-2 / P2-3 / P2-4 / P3：校验工作流并发域、撤回事件、解析一致性与提示词实质风险优先级
  const loadedCfg = loadGateConfig(new URL('..', import.meta.url).pathname);
  assert.equal(loadedCfg.gate.design_maintainer_override.enabled, true);
  assert.deepEqual(loadedCfg.gate.design_maintainer_override.allowed_approvers, ['zxq1002']);

  const gateYmlRaw = readFileSync(new URL('../.github/workflows/tri-agent-gate.yml', import.meta.url), 'utf8');
  const gateYml = loadYaml(gateYmlRaw);
  assert.equal(gateYml.concurrency, undefined, '工作流顶层不能挂 PR 并发锁，以免普通评论挤掉待运行的门禁刷新');
  assert.deepEqual(gateYml.on.issue_comment.types, ['created', 'edited', 'deleted']);
  assert.deepEqual(gateYml.permissions, {});
  const gateJob = gateYml.jobs['evaluate-gate'];
  assert.equal(gateJob.permissions.issues, 'read');
  assert.equal(gateJob.permissions.actions, 'write');
  assert.equal(gateJob.concurrency['cancel-in-progress'], false);
  assert.match(gateJob.concurrency.group, /github\.event\.issue\.number/);
  assert.match(gateJob.if, /github\.event\.issue\.state == 'open'/);
  assert.match(gateJob.if, /startsWith\(github\.event\.comment\.body,\s*'\/tri-agent converge '\)/);
  assert.match(gateJob.if, /github\.event\.changes\.body\.from/);
  const targetStep = gateJob.steps.find((s) => s.id === 'target');
  assert.match(targetStep.run, /EVENT_NAME:-.*issue_comment.*current_state.*open/);
  const evalStep = gateJob.steps.find((s) => s.id === 'gate');
  assert.match(evalStep.run, /--skip-closed/);

  const designPrompt = readFileSync(new URL('../.github/prompts/review-design.md', import.meta.url), 'utf8');
  assert.match(designPrompt, /无实质后果的人工运维或回滚操作手册/);
  assert.match(designPrompt, /无论出现在自动化流程还是人工步骤，一律优先适用前述 `blocking` 判准/);
  assert.match(designPrompt, /禁止围绕无实质后果的同一局部措辞/);
  assert.match(designPrompt, /触发条件、影响范围和验收结果均未受本次变更影响的存量历史问题/);
  assert.match(designPrompt, /本次变更新触发或放大了存量缺陷.*仍应列为 `blocking`/);
  assert.match(designPrompt, /禁止借局部不变量连环扩范围/);

  const designBuilderPrompt = readFileSync(new URL('../.github/prompts/design.md', import.meta.url), 'utf8');
  assert.match(designBuilderPrompt, /禁止盲目扩 scope 迎合/);
  assert.match(designBuilderPrompt, /不要修改方案原稿.*空补丁停止路径/);

  const codePrompt = readFileSync(new URL('../.github/prompts/review-code.md', import.meta.url), 'utf8');
  assert.match(codePrompt, /Issue 或已合并方案明确排除的威胁模型/);
  assert.match(codePrompt, /本次变更新触发或放大了存量缺陷.*仍须列为 `blocking`/);
});

test('门禁：已合并 Design PR 删改放行评论或队列竞态不得覆盖原 SHA 绿灯，打开 PR 删除唯一放行仍写回 failure', async () => {
  const designBranch = 'design/issue-88-demo';
  const planPath = 'docs/plans/issue-88-demo.md';
  const designBody = managedBody({ branch: designBranch, phase: 'design', builder: 'antigravity', plan_path: planPath });
  const gateConfig = {
    gate: {
      design_maintainer_override: {
        enabled: true,
        allowed_approvers: ['zxq1002'],
        require_at_least_one_approve: true,
      },
    },
  };
  const recs = {
    opencode: {
      receipt: receipt('opencode', { phase: 'design', builder: 'antigravity', verdict: 'APPROVE', blocking: [] }),
      artifact: { created_at: '2026-12-02T08:00:00Z' },
    },
    codex: {
      receipt: receipt('codex', {
        phase: 'design',
        builder: 'antigravity',
        verdict: 'REQUEST_CHANGES',
        blocking: [{ location: `${planPath}:281`, detail: '人工回滚步骤' }],
      }),
      artifact: { created_at: '2026-12-02T08:00:00Z' },
    },
  };

  function setupScenario({ mutateAfterEval = false } = {}) {
    const currentPr = pr({ branch: designBranch, head: { ref: designBranch, sha: SHA }, body: designBody });
    const comments = [{
      id: 201,
      user: { login: 'zxq1002', type: 'User' },
      created_at: '2026-12-02T08:01:00Z',
      body: `/tri-agent converge ${SHA} 确认收敛放行`,
    }];
    const statusHistory = [];
    const api = {
      async getPull() {
        const snapshot = { ...currentPr, head: { ...currentPr.head } };
        if (mutateAfterEval && currentPr.state === 'open') {
          currentPr.state = 'closed';
          currentPr.merged = true;
        }
        return snapshot;
      },
      async findReceipt({ reviewer }) {
        const entry = recs[reviewer];
        return { ok: true, receipt: entry.receipt, artifact: entry.artifact };
      },
      async listIssueComments() {
        return [...comments];
      },
      async postStatus(sha, payload) {
        statusHistory.unshift({ sha, ...payload });
      },
    };
    return { currentPr, comments, statusHistory, api };
  }

  // 场景 A：合并后删除原放行评论 — 评论入口 skipClosed=true 直接跳过，直接 postStatusIfCurrent 也拒绝写入，原绿灯保留
  const mergedScenario = setupScenario();
  const initialEval = await evaluateGate({ api: mergedScenario.api, prNumber: 112, expectedSha: SHA, config: gateConfig, skipClosed: true });
  assert.equal(initialEval.state, 'success');
  const initialPost = await postStatusIfCurrent({
    api: mergedScenario.api,
    prNumber: 112,
    sha: SHA,
    state: initialEval.state,
    context: GATE_CONTEXT,
    description: initialEval.description,
    expectedReviewEpoch: initialEval.review_epoch,
  });
  assert.equal(initialPost.posted, true);
  assert.equal(mergedScenario.statusHistory[0].state, 'success');

  mergedScenario.currentPr.state = 'closed';
  mergedScenario.currentPr.merged = true;
  mergedScenario.comments.length = 0;

  const skippedOnMerged = await evaluateGate({
    api: mergedScenario.api,
    prNumber: 112,
    expectedSha: SHA,
    config: gateConfig,
    skipClosed: true,
  });
  assert.equal(skippedOnMerged.skip, true);

  const nonSkippedEval = await evaluateGate({
    api: mergedScenario.api,
    prNumber: 112,
    expectedSha: SHA,
    config: gateConfig,
  });
  assert.equal(nonSkippedEval.state, 'failure');
  const blockedPostOnMerged = await postStatusIfCurrent({
    api: mergedScenario.api,
    prNumber: 112,
    sha: SHA,
    state: nonSkippedEval.state,
    context: GATE_CONTEXT,
    description: nonSkippedEval.description,
  });
  assert.equal(blockedPostOnMerged.posted, false);
  assert.match(blockedPostOnMerged.reason, /非 open/);
  assert.equal(mergedScenario.statusHistory.length, 1);
  assert.equal(mergedScenario.statusHistory[0].state, 'success');

  // 场景 B：竞态（删除评论并进入评估时 PR 仍 open，写回前 PR 已 merged）— 写回被拒绝，原绿灯保留
  const raceScenario = setupScenario();
  const raceInit = await evaluateGate({ api: raceScenario.api, prNumber: 112, expectedSha: SHA, config: gateConfig, skipClosed: true });
  await postStatusIfCurrent({
    api: raceScenario.api,
    prNumber: 112,
    sha: SHA,
    state: raceInit.state,
    context: GATE_CONTEXT,
    description: raceInit.description,
  });
  assert.equal(raceScenario.statusHistory[0].state, 'success');

  raceScenario.comments.length = 0;
  // evaluateGate 时仍为 open → 判 failure；随即切换为 merged 再调用 postStatusIfCurrent
  const raceEval = await evaluateGate({ api: raceScenario.api, prNumber: 112, expectedSha: SHA, config: gateConfig, skipClosed: true });
  assert.equal(raceEval.state, 'failure');
  raceScenario.currentPr.state = 'closed';
  raceScenario.currentPr.merged = true;
  const racePost = await postStatusIfCurrent({
    api: raceScenario.api,
    prNumber: 112,
    sha: SHA,
    state: raceEval.state,
    context: GATE_CONTEXT,
    description: raceEval.description,
    expectedReviewEpoch: raceEval.review_epoch,
  });
  assert.equal(racePost.posted, false);
  assert.equal(raceScenario.statusHistory.length, 1);
  assert.equal(raceScenario.statusHistory[0].state, 'success');

  // 场景 C：PR 保持 open 时删除唯一放行评论 — 仍正常重算并写回 failure 覆盖旧绿灯
  const openScenario = setupScenario();
  const openInit = await evaluateGate({ api: openScenario.api, prNumber: 112, expectedSha: SHA, config: gateConfig, skipClosed: true });
  await postStatusIfCurrent({
    api: openScenario.api,
    prNumber: 112,
    sha: SHA,
    state: openInit.state,
    context: GATE_CONTEXT,
    description: openInit.description,
  });
  assert.equal(openScenario.statusHistory[0].state, 'success');

  openScenario.comments.length = 0;
  const openAfterDelete = await evaluateGate({ api: openScenario.api, prNumber: 112, expectedSha: SHA, config: gateConfig, skipClosed: true });
  assert.equal(openAfterDelete.skip, undefined);
  assert.equal(openAfterDelete.state, 'failure');
  const openPost = await postStatusIfCurrent({
    api: openScenario.api,
    prNumber: 112,
    sha: SHA,
    state: openAfterDelete.state,
    context: GATE_CONTEXT,
    description: openAfterDelete.description,
    expectedReviewEpoch: openAfterDelete.review_epoch,
  });
  assert.equal(openPost.posted, true);
  assert.equal(openScenario.statusHistory.length, 2);
  assert.equal(openScenario.statusHistory[0].state, 'failure');
});

test('require_design_paths 字面契约与轻量发布拦截', (t) => {
  const types = (map) => (path) => map[path] ?? null;
  assert.equal(isValidRequireDesignPaths(
    ['.github/', 'scripts/ci/', 'src/db.js'],
    { getPathType: types({ '.github': 'dir', 'scripts/ci': 'dir', 'src/db.js': 'file' }) },
  ), true);
  for (const rules of [
    [], undefined, ['src/db..js'], ['../discuss/'], ['src/db/**'], ['discuss/**'], ['deploy/*'],
    ['discuss'], ['.github'], ['/discuss/'], ['discuss\\'], ['/'], ['a/./b'], ['a//b'],
  ]) {
    assert.equal(isValidRequireDesignPaths(rules, { getPathType: () => null }), false, JSON.stringify(rules));
  }
  assert.equal(isValidRequireDesignPaths(['discuss'], { getPathType: types({ discuss: 'dir' }) }), false);
  assert.equal(isValidRequireDesignPaths(['src/db.js/'], { getPathType: types({ 'src/db.js': 'file' }) }), false);
  assert.equal(isValidRequireDesignPaths(['foo'], { getPathType: () => null }), false);
  assert.equal(isValidRequireDesignPaths(['foo.md'], { getPathType: () => null }), true);
  assert.equal(isValidRequireDesignPaths(['foo/'], { getPathType: () => null }), true);

  const dir = mkdtempSync(join(tmpdir(), 'tri-lite-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trim();
  execFileSync('git', ['init', '--bare', '-q', origin]);
  mkdirSync(work);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@t');
  mkdirSync(join(work, '.github'), { recursive: true });
  writeFileSync(join(work, '.github/tri-agent.json'), JSON.stringify({ require_design_paths: ['.github/'] }));
  writeFileSync(join(work, 'app.js'), '1\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  git('fetch', '-q', 'origin');
  assert.throws(() => checkLitePaths(work, 'main', [{ path: '.github/workflows/x.yml' }]), /高风险路径/);

  writeFileSync(join(work, '.github/tri-agent.json'), JSON.stringify({ require_design_paths: ['src/db/**'] }));
  git('add', '.');
  git('commit', '-qm', 'invalid config');
  git('push', '-q', 'origin', 'main');
  git('fetch', '-q', 'origin');
  assert.throws(() => checkLitePaths(work, 'main', []), /require_design_paths/);
});

test('isEnvCommentOnlyText：仅放行注释行/空行与 CRLF 规范化，严格拦截有效行与控制字符绕过', () => {
  const base = 'PORT=3000\n# old comment\n# OPT_KEY=\nHOST=127.0.0.1\n';
  assert.equal(isEnvCommentOnlyText(base, 'PORT=3000\n\n# new comment\n  \t# indented\n# OPT_KEY=\nHOST=127.0.0.1\n'), true);
  assert.equal(isEnvCommentOnlyText(base, base.replace(/\n/g, '\r\n')), true);
  assert.equal(isEnvCommentOnlyText(base, '# header\n' + base), true);
  assert.equal(isEnvCommentOnlyText('PORT=3000\n# comment\n', 'PORT=3000\n'), true);

  const denied = [
    ['修改键值', 'PORT=3001\n# old comment\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['新增有效行', base + 'EXTRA=1\n'],
    ['删除有效行', '# old comment\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['重排有效行', 'HOST=127.0.0.1\n# old comment\n# OPT_KEY=\nPORT=3000\n'],
    ['行尾追加注释', 'PORT=3000 # note\n# old comment\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['取消注释启用配置', 'PORT=3000\n# old comment\nOPT_KEY=\nHOST=127.0.0.1\n'],
    ['注释掉有效项', '# PORT=3000\n# old comment\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['单独 CR 伪装注释', 'PORT=3000\n# ok\rEVIL=1\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['包含 NUL 字节', 'PORT=3000\n# ok\0\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['包含 U+2028 行分隔符', 'PORT=3000\n# ok\u2028EVIL=1\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['包含 U+2029 段分隔符', 'PORT=3000\n# ok\u2029EVIL=1\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['NBSP 前导伪注释', 'PORT=3000\n\u00a0# fake\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['BOM 前导伪注释', 'PORT=3000\n\ufeff# fake\n# OPT_KEY=\nHOST=127.0.0.1\n'],
    ['文件起始 BOM', '\ufeff' + base],
    ['文件起始 BOM 空行', '\ufeff\n' + base],
  ];
  for (const [label, after] of denied) {
    assert.equal(isEnvCommentOnlyText(base, after), false, label);
  }
  assert.equal(isEnvCommentOnlyText('\ufeff' + base, '\ufeff' + base), false, '双端起始 BOM');
  assert.equal(isEnvCommentOnlyText(null, base), false);
  assert.equal(isEnvCommentOnlyText(base, undefined), false);
  assert.equal(isEnvCommentOnlyText({}, base), false);
  assert.equal(isEnvCommentOnlyText(base, 123), false);
});

test('checkLitePaths：deploy/deploy.env.example 纯注释就地修改放行，其余情形保持 Fail-Closed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-lite-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trim();
  execFileSync('git', ['init', '--bare', '-q', origin]);
  mkdirSync(work);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@t');
  mkdirSync(join(work, '.github'), { recursive: true });
  mkdirSync(join(work, 'deploy'), { recursive: true });
  const initialEnv = '# 端口说明\nPORT=3000\n# CLOUDFLARE_API_TOKEN=\n';
  writeFileSync(join(work, '.github/tri-agent.json'), JSON.stringify({ require_design_paths: ['.github/', 'deploy/'] }));
  writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), initialEnv);
  writeFileSync(join(work, 'deploy/deploy.sh'), '#!/usr/bin/env bash\necho ok\n');
  writeFileSync(join(work, 'deploy/deploy.env'), '# secret note\nSECRET=1\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  git('fetch', '-q', 'origin');

  const reset = () => {
    git('checkout', '-f', '-B', 'fix/issue-999-test', 'origin/main');
    git('reset', '--hard', 'origin/main');
  };

  // 1. 仅改注释/空行（100644 就地修改）放行
  reset();
  writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), '# 端口说明（更新）\n\nPORT=3000\n# 新增 Token 权限说明\n# CLOUDFLARE_API_TOKEN=\n');
  git('add', ENV_COMMENT_ONLY_PATH);
  assert.doesNotThrow(() => checkLitePaths(work, 'main', readIndexChanges(work)));

  // 2. 改有效配置或取消注释启用 # KEY= 拦截
  for (const mutated of [
    '# 端口说明\nPORT=3001\n# CLOUDFLARE_API_TOKEN=\n',
    '# 端口说明\nPORT=3000\nCLOUDFLARE_API_TOKEN=\n',
  ]) {
    reset();
    writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), mutated);
    git('add', ENV_COMMENT_ONLY_PATH);
    assert.throws(() => checkLitePaths(work, 'main', readIndexChanges(work)), /高风险路径/);
  }

  // 2b. 暂存带起始 UTF-8 BOM 或非法 UTF-8 字节均拦截
  for (const bytes of [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(initialEnv)]),
    Buffer.from([0x23, 0xff, 0x0a]),
  ]) {
    reset();
    writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), bytes);
    git('add', ENV_COMMENT_ONLY_PATH);
    assert.throws(() => checkLitePaths(work, 'main', readIndexChanges(work)), /高风险路径/);
  }

  // 3. 仅改注释但权限位翻转为 100755 拦截
  reset();
  writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), '# 权限测试\nPORT=3000\n# CLOUDFLARE_API_TOKEN=\n');
  git('add', '--chmod=+x', ENV_COMMENT_ONLY_PATH);
  assert.throws(() => checkLitePaths(work, 'main', readIndexChanges(work)), /高风险路径/);

  // 4. 删除模板文件拦截
  reset();
  git('rm', '-q', ENV_COMMENT_ONLY_PATH);
  assert.throws(() => checkLitePaths(work, 'main', readIndexChanges(work)), /高风险路径/);

  // 5. 新增模板文件拦截
  const addDir = mkdtempSync(join(tmpdir(), 'tri-lite-env-add-'));
  t.after(() => rmSync(addDir, { recursive: true, force: true }));
  const addOrigin = join(addDir, 'origin.git');
  const addWork = join(addDir, 'work');
  const addGit = (...args) => execFileSync('git', args, { cwd: addWork, encoding: 'utf8', stdio: 'pipe' }).trim();
  execFileSync('git', ['init', '--bare', '-q', addOrigin]);
  mkdirSync(addWork);
  addGit('init', '-q', '-b', 'main');
  addGit('config', 'user.name', 'T');
  addGit('config', 'user.email', 't@t');
  mkdirSync(join(addWork, '.github'), { recursive: true });
  mkdirSync(join(addWork, 'deploy'), { recursive: true });
  writeFileSync(join(addWork, '.github/tri-agent.json'), JSON.stringify({ require_design_paths: ['.github/', 'deploy/'] }));
  writeFileSync(join(addWork, 'deploy/deploy.sh'), '#!/usr/bin/env bash\necho ok\n');
  addGit('add', '.');
  addGit('commit', '-qm', 'init');
  addGit('remote', 'add', 'origin', addOrigin);
  addGit('push', '-q', 'origin', 'main');
  addGit('fetch', '-q', 'origin');
  addGit('checkout', '-B', 'fix/issue-999-add', 'origin/main');
  writeFileSync(join(addWork, ENV_COMMENT_ONLY_PATH), '# only comments\n');
  addGit('add', ENV_COMMENT_ONLY_PATH);
  assert.throws(() => checkLitePaths(addWork, 'main', readIndexChanges(addWork)), /高风险路径/);

  // 6. deploy/deploy.sh 与 deploy/deploy.env 仅改注释仍拦截
  for (const [target, content] of [
    ['deploy/deploy.sh', '#!/usr/bin/env bash\n# note\necho ok\n'],
    ['deploy/deploy.env', '# updated secret note\nSECRET=1\n'],
  ]) {
    reset();
    writeFileSync(join(work, target), content);
    git('add', target);
    assert.throws(() => checkLitePaths(work, 'main', readIndexChanges(work)), /高风险路径/);
  }

  // 7. 多提交累计检查：前序提交改有效项、后序提交改注释仍拦截
  reset();
  writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), '# 端口说明\nPORT=4000\n# CLOUDFLARE_API_TOKEN=\n');
  git('add', ENV_COMMENT_ONLY_PATH);
  git('commit', '-qm', 'change active value');
  writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), '# 端口说明（再改注释）\nPORT=4000\n# CLOUDFLARE_API_TOKEN=\n');
  git('add', ENV_COMMENT_ONLY_PATH);
  assert.throws(() => checkLitePaths(work, 'main', readIndexChanges(work)), /高风险路径/);

  // 8. main 显式把 deploy/deploy.env.example 列入 require_design_paths 时即使仅改注释也拦截
  reset();
  git('checkout', 'main');
  writeFileSync(
    join(work, '.github/tri-agent.json'),
    JSON.stringify({ require_design_paths: ['.github/', 'deploy/', ENV_COMMENT_ONLY_PATH] }),
  );
  git('add', '.github/tri-agent.json');
  git('commit', '-qm', 'explicit rule');
  git('push', '-q', 'origin', 'main');
  git('fetch', '-q', 'origin');
  git('checkout', '-B', 'fix/issue-999-explicit', 'origin/main');
  writeFileSync(join(work, ENV_COMMENT_ONLY_PATH), '# 显式拦截测试\nPORT=3000\n# CLOUDFLARE_API_TOKEN=\n');
  git('add', ENV_COMMENT_ONLY_PATH);
  assert.throws(() => checkLitePaths(work, 'main', readIndexChanges(work)), /高风险路径/);
});

test('archive：suggestions 按独立预算完整条目截断且保留阻塞明细、结论与运行链接', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-suggestions-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldOut = process.env.GITHUB_OUTPUT;
  t.after(() => {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = oldRun;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  });

  const raw = join(dir, 'raw');
  const existing = join(dir, 'existing');
  const out = join(dir, 'out');
  mkdirSync(raw, { recursive: true });
  mkdirSync(existing, { recursive: true });

  const longSuggestions = Array.from({ length: 40 }, (_, i) => ({
    location: `src/mod-${i}.js:${i + 1}`,
    detail: `第${i + 1}条超长建议：${'请补充边界检查与中文注释。'.repeat(60)}#END_${i + 1}#`,
  }));
  writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify({
    schema: 2,
    pr_number: 175,
    issue_number: 175,
    phase: 'code',
    checked_out_sha: SHA,
    builder: 'codex',
    reviewer: 'antigravity',
    verdict: 'REQUEST_CHANGES',
    blocking: [{ location: 'src/gate.js:42', detail: '必须拦截空路径，否则会越权写入。' }],
    suggestions: longSuggestions.slice(0, 25),
    run_id: 22345,
    run_attempt: 1,
  }));
  writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify({
    schema: 2,
    pr_number: 175,
    issue_number: 175,
    phase: 'code',
    checked_out_sha: SHA,
    builder: 'codex',
    reviewer: 'opencode',
    verdict: 'APPROVE',
    blocking: [],
    suggestions: longSuggestions.slice(25),
    run_id: 22345,
    run_attempt: 1,
  }));

  process.env.GITHUB_RUN_ID = '22345';
  delete process.env.GITHUB_OUTPUT;
  const commentOut = join(dir, 'comment.md');
  const summaryOut = join(dir, 'summary.json');
  archive({
    action: 'implement_code',
    phase: 'code',
    builder: 'codex',
    pr: '175',
    sha: SHA,
    issue: '175',
    round: '1',
    'review-run-attempt': '1',
    'raw-dir': raw,
    'existing-dir': existing,
    'out-dir': out,
    'comment-out': commentOut,
    'summary-out': summaryOut,
    'revision-out': join(dir, 'revision.json'),
    'max-revisions': '2',
    'revisions-used': '0',
    'run-url': 'https://github.com/zxq1002/AI-SOTA/actions/runs/22345',
  });

  const comment = readFileSync(commentOut, 'utf8');
  const summary = JSON.parse(readFileSync(summaryOut, 'utf8'));
  assert.equal(summary.revise, true);
  assert.equal(summary.escalated, false);
  assert.equal(summary.blocking_count, 1);
  assert.ok(comment.length < 15000, `评论应受独立预算控制，实际 ${comment.length} 字符`);
  assert.match(comment, /<details><summary>阻塞意见明细<\/summary>/);
  assert.match(comment, /必须拦截空路径，否则会越权写入/);
  assert.match(comment, /<details><summary>改进建议与代码阶段注意事项（suggestions，共 40 条）<\/summary>/);
  assert.match(comment, /另有 \d+ 条建议因长度预算已省略；完整回执见 Actions Artifact/);
  assert.match(comment, /\*\*自动修订\*\*：存在阻塞意见，将进行第 1 次自动修订/);
  assert.match(comment, /Relates to #175/);
  assert.match(comment, /https:\/\/github\.com\/zxq1002\/AI-SOTA\/actions\/runs\/22345/);

  const suggestionLines = comment.split('\n').filter((line) => line.startsWith('- **antigravity** · `src/mod-') || line.startsWith('- **opencode** · `src/mod-'));
  assert.ok(suggestionLines.length >= 1);
  for (const line of suggestionLines) {
    assert.match(line, /#END_\d+#$/, 'suggestions 只能按完整条目截断，不得从条目中间切断');
  }

  // 验证边界预算：第 1 条恰好放不下时应 0 条展示并保留省略说明
  const tiny = formatSuggestionsCommentSection(longSuggestions, 50).join('\n');
  assert.match(tiny, /另有 40 条建议因长度预算已省略/);
});

test('archive：Design PR 收敛止损提示仅在双审收齐、至少一方 APPROVE 且 escalated 时展示', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-converge-hint-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldOut = process.env.GITHUB_OUTPUT;
  t.after(() => {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = oldRun;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.GITHUB_RUN_ID = '33445';
  delete process.env.GITHUB_OUTPUT;

  const runScenario = (name, { phase, builder, r1, r2, revisionsUsed = '2', maxRevisions = '2' }) => {
    const base = join(dir, name);
    const raw = join(base, 'raw');
    const existing = join(base, 'existing');
    mkdirSync(raw, { recursive: true });
    mkdirSync(existing, { recursive: true });
    if (r1) writeFileSync(join(raw, `review-${r1.reviewer}.json`), JSON.stringify(r1));
    if (r2) writeFileSync(join(raw, `review-${r2.reviewer}.json`), JSON.stringify(r2));
    const commentOut = join(base, 'comment.md');
    archive({
      action: 'review_pr',
      phase,
      builder,
      pr: '141',
      sha: SHA,
      issue: '140',
      round: '3',
      'review-run-attempt': '1',
      'raw-dir': raw,
      'existing-dir': existing,
      'out-dir': join(base, 'out'),
      'comment-out': commentOut,
      'summary-out': join(base, 'summary.json'),
      'revision-out': join(base, 'revision.json'),
      'max-revisions': maxRevisions,
      'revisions-used': revisionsUsed,
      'run-url': 'https://example.com/run/33445',
    });
    return readFileSync(commentOut, 'utf8');
  };

  const makeReceipt = (phase, builder, reviewer, verdict) => ({
    schema: 2,
    pr_number: 141,
    issue_number: 140,
    phase,
    checked_out_sha: SHA,
    builder,
    reviewer,
    verdict,
    blocking: verdict === 'REQUEST_CHANGES' ? [{ location: 'plan.md:10', detail: '需要核对细节' }] : [],
    suggestions: [],
    run_id: 33445,
    run_attempt: 1,
  });

  // 1) Design + 2 有效回执 + 1 APPROVE + escalated -> 展示止损提示
  const shown = runScenario('design-escalated-one-approve', {
    phase: 'design',
    builder: 'antigravity',
    r1: makeReceipt('design', 'antigravity', 'opencode', 'APPROVE'),
    r2: makeReceipt('design', 'antigravity', 'codex', 'REQUEST_CHANGES'),
  });
  assert.match(shown, /\*\*收敛止损提示\*\*/);
  assert.ok(shown.includes(`/tri-agent converge ${SHA.slice(0, 7)} <理由>`));

  // 2) paused（缺一方）-> 不展示
  const pausedComment = runScenario('design-paused', {
    phase: 'design',
    builder: 'antigravity',
    r1: makeReceipt('design', 'antigravity', 'opencode', 'APPROVE'),
    r2: null,
  });
  assert.doesNotMatch(pausedComment, /收敛止损提示|\/tri-agent converge/);

  // 3) 两家均 REQUEST_CHANGES（0 APPROVE）-> 不展示
  const zeroApprove = runScenario('design-two-rejects', {
    phase: 'design',
    builder: 'antigravity',
    r1: makeReceipt('design', 'antigravity', 'opencode', 'REQUEST_CHANGES'),
    r2: makeReceipt('design', 'antigravity', 'codex', 'REQUEST_CHANGES'),
  });
  assert.doesNotMatch(zeroApprove, /收敛止损提示|\/tri-agent converge/);

  // 4) 尚有自动修订额度（canRevise）-> 不展示
  const revising = runScenario('design-can-revise', {
    phase: 'design',
    builder: 'antigravity',
    r1: makeReceipt('design', 'antigravity', 'opencode', 'APPROVE'),
    r2: makeReceipt('design', 'antigravity', 'codex', 'REQUEST_CHANGES'),
    revisionsUsed: '0',
    maxRevisions: '2',
  });
  assert.doesNotMatch(revising, /收敛止损提示|\/tri-agent converge/);

  // 5) Code 阶段 escalated -> 不展示
  const codeEscalated = runScenario('code-escalated', {
    phase: 'code',
    builder: 'opencode',
    r1: makeReceipt('code', 'opencode', 'antigravity', 'APPROVE'),
    r2: makeReceipt('code', 'opencode', 'codex', 'REQUEST_CHANGES'),
  });
  assert.doesNotMatch(codeEscalated, /收敛止损提示|\/tri-agent converge/);
});

test('PR #141 历史回放：converge 放行在首次开发、断点续做、独立 review_pr 与截断保护下统一交接', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-replay-141-'));
  const saved = {
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
    GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.56.0' }));
  writeFileSync(join(dir, 'CHANGELOG.md'), '| v1.56.0 | 2026-12-06 | 测试 |\n');
  writeFileSync(join(dir, 'docs/plans/issue-140-plan.md'), '# 双语报告方案\n\nRelates to #140\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', '[Design] #140'], { cwd: dir });
  const mergeCommitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

  process.env.GITHUB_REPOSITORY = 'zxq1002/AI-SOTA';
  process.env.GITHUB_WORKSPACE = dir;
  process.env.GITHUB_RUN_ID = '9001';
  process.env.GITHUB_RUN_ATTEMPT = '1';
  process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
  process.env.GITHUB_REF = 'refs/heads/main';
  process.env.GITHUB_ACTOR = 'zxq1002';
  process.env.GITHUB_TRIGGERING_ACTOR = 'zxq1002';

  const designSha141 = '2d51115ea194aa0ebeb2329ef46474b707345c7f';
  const codeSha145 = 'e'.repeat(40);
  const designPr141 = {
    number: 141,
    state: 'closed',
    merged_at: '2026-12-02T11:12:36Z',
    merge_commit_sha: mergeCommitSha,
    base: { ref: 'main', sha: BASE, repo: { full_name: 'zxq1002/AI-SOTA' } },
    head: { ref: 'design/issue-140-plan', sha: designSha141, repo: { full_name: 'zxq1002/AI-SOTA' } },
    body: `${renderManagedMarker({
      schema: 1,
      pr_number: 141,
      issue_number: 140,
      phase: 'design',
      builder: 'antigravity',
      branch: 'design/issue-140-plan',
      plan_path: 'docs/plans/issue-140-plan.md',
    })}\nRelates to #140`,
  };
  const codePr145 = {
    number: 145,
    state: 'open',
    base: { ref: 'main', sha: mergeCommitSha, repo: { full_name: 'zxq1002/AI-SOTA' } },
    head: { ref: 'feat/issue-140-bilingual', sha: codeSha145, repo: { full_name: 'zxq1002/AI-SOTA' } },
    body: `${renderManagedMarker({
      schema: 1,
      pr_number: 145,
      issue_number: 140,
      phase: 'code',
      builder: 'opencode',
      branch: 'feat/issue-140-bilingual',
      plan_path: null,
    })}\nRelates to #140`,
  };

  let codexBlockingTime = '2026-12-02T08:12:32Z';
  let transientCommentsFailures = 0;
  let forceExpiredCodex = false;
  let forceTransientReceiptFailures = 0;
  let openCodePr = null;

  const designReceipts = {
    opencode: {
      ok: true,
      receipt: receipt('opencode', {
        pr_number: 141,
        issue_number: 140,
        phase: 'design',
        checked_out_sha: designSha141,
        builder: 'antigravity',
        verdict: 'APPROVE',
        blocking: [],
        suggestions: [{ location: 'docs/plans/issue-140-plan.md:L120', detail: '补充围栏配对失败回退测试' }],
        run_id: 7001,
      }),
      artifact: { id: 1, created_at: '2026-12-02T08:12:33Z' },
    },
    codex: {
      get ok() {
        return !forceExpiredCodex;
      },
      get reason() {
        return forceExpiredCodex ? 'codex 回执 Artifact 已过期' : '';
      },
      transient: false,
      get receipt() {
        return receipt('codex', {
          pr_number: 141,
          issue_number: 140,
          phase: 'design',
          checked_out_sha: designSha141,
          builder: 'antigravity',
          verdict: 'REQUEST_CHANGES',
          blocking: [
            { location: 'docs/plans/issue-140-plan.md:L281', detail: 'verify `claim` strip preserves CRLF boundaries' },
            { location: 'discuss/worker.py:L140', detail: `补齐双语状态边界处理：${'严格核验块级解析与原文回退路径。'.repeat(12)}` },
          ],
          suggestions: [],
          run_id: 7001,
        });
      },
      get artifact() {
        return { id: 2, created_at: codexBlockingTime };
      },
    },
  };

  const convergeComment141 = {
    id: 7343146278,
    user: { login: 'zxq1002', type: 'User' },
    created_at: '2026-12-02T10:54:17Z',
    body: '/tri-agent converge 2d51115 按当前方案与讨论组规约一致收口，遗留细节转代码阶段测试核验',
  };

  const api = {
    async getIssue(num) {
      return { number: num, title: 'bilingual', body: '双语报告字数与再审议预处理', state: 'open' };
    },
    async findOpenPullByHead() {
      return openCodePr;
    },
    async getPull(num) {
      if (num === 141) return designPr141;
      if (num === 145) return codePr145;
      return null;
    },
    async getPullFiles() {
      return [{ filename: 'src/lib/bilingual-fences.js' }];
    },
    async listPullCommits() {
      return [];
    },
    async listPullsForCommit(sha) {
      return sha === mergeCommitSha ? [designPr141] : [];
    },
    async listClosedPulls() {
      return [designPr141];
    },
    async listIssueComments(num) {
      if (num === 141) {
        if (transientCommentsFailures > 0) {
          transientCommentsFailures -= 1;
          throw new GitHubApiError(503, 'Service Unavailable');
        }
        return [convergeComment141];
      }
      return [];
    },
    async listCommitComments() {
      return [];
    },
    async getLatestCommitStatus() {
      return null;
    },
    async findReceipt({ prNumber, reviewer, phase }) {
      if (prNumber === 141 && phase === 'design') {
        if (reviewer === 'codex' && forceTransientReceiptFailures > 0) {
          forceTransientReceiptFailures -= 1;
          return { ok: false, reason: '读取回执失败：HTTP 503', transient: true };
        }
        const entry = designReceipts[reviewer];
        if (!entry.ok) return { ok: false, reason: entry.reason, transient: false };
        return { ok: true, receipt: entry.receipt, artifact: entry.artifact };
      }
      if (prNumber === 145 && phase === 'code') {
        return {
          ok: true,
          receipt: receipt(reviewer, {
            pr_number: 145,
            issue_number: 140,
            phase: 'code',
            checked_out_sha: codeSha145,
            builder: 'opencode',
            verdict: 'REQUEST_CHANGES',
            blocking: [{ location: 'src/lib/bilingual-fences.js:10', detail: 'Code 上轮阻塞示例' }],
            run_id: 8001,
          }),
          artifact: { id: 9, created_at: '2026-12-02T12:10:00Z' },
        };
      }
      return { ok: false, reason: `${reviewer} 回执缺失`, transient: false };
    },
  };

  // 先验证 Design PR #141 在 gate 下是 converge 放行成功
  const gate141 = await evaluateGate({
    api: {
      ...api,
      async getPull() {
        return { ...designPr141, state: 'open' };
      },
    },
    prNumber: 141,
    expectedSha: designSha141,
  });
  assert.equal(gate141.state, 'success');
  assert.equal(gate141.overridden, true);
  assert.equal(gate141.override.approver, 'zxq1002');

  const readOutputValue = (file, key) => {
    const raw = readFileSync(file, 'utf8');
    const m = new RegExp(`^${key}<<([^\\n]+)\\n([\\s\\S]*?)\\n\\1$`, 'm').exec(raw);
    return m ? m[2] : undefined;
  };

  // 1) Code 首次开发（含一次瞬态 503 自动重试成功）
  transientCommentsFailures = 1;
  const out1 = join(dir, 'out-first.txt');
  process.env.GITHUB_OUTPUT = out1;
  const ctxPath = join(dir, '.tri-agent/context.json');
  await prepare(
    { action: 'implement_code', issue: '140', 'context-out': ctxPath, 'existing-dir': join(dir, '.tri-agent/existing') },
    { api, handoffRetryOptions: { retries: 2, delayMs: 1 } },
  );
  const firstCtx = JSON.parse(readFileSync(ctxPath, 'utf8'));
  assert.equal(firstCtx.design_handoff.status, 'ok');
  assert.equal(firstCtx.design_handoff.mode, 'converged');
  assert.equal(firstCtx.design_handoff.design_pr, 141);
  assert.equal(firstCtx.design_handoff.converge_blocking_count, 2);
  assert.equal(firstCtx.design_handoff.converge_blocking, undefined);
  assert.equal(readOutputValue(out1, 'handoff_blocked'), 'false');
  const fullJson = JSON.parse(readFileSync(join(dir, '.tri-agent/design-handoff/converge-blocking.json'), 'utf8'));
  assert.equal(fullJson.blocking.length, 2);
  assert.equal(fullJson.override.comment_id, 7343146278);
  assert.equal(existsSync(join(dir, '.tri-agent/design-handoff/receipt-codex.json')), false);
  assert.equal(existsSync(join(dir, '.tri-agent/design-handoff/receipt-opencode.json')), false);

  // 提示词截断仅影响展示，完整清单路径仍在且本地 JSON 完整可读
  const truncatedNotes = formatDesignHandoffNotes(firstCtx.design_handoff, { budget: 280 });
  assert.match(truncatedNotes, /提示词展示超限已省略 \d+ 条；截断只影响展示/);
  assert.match(truncatedNotes, /\.tri-agent\/design-handoff\/converge-blocking\.json/);
  assert.equal(JSON.parse(readFileSync(join(dir, firstCtx.design_handoff.full_list_path), 'utf8')).blocking.length, 2);

  // 渲染 dev.md 与 review-code.md 均含交接清单
  const devPromptOut = join(dir, 'prompt-dev.md');
  renderPrompt({ template: new URL('../.github/prompts/dev.md', import.meta.url).pathname, context: ctxPath, out: devPromptOut });
  assert.match(readFileSync(devPromptOut, 'utf8'), /converge 放行未关闭阻塞项.*141.*2d51115/);
  assert.match(readFileSync(devPromptOut, 'utf8'), /verify `claim` strip preserves CRLF boundaries/);

  // 2) Code 断点续做（existingPr）
  openCodePr = codePr145;
  await prepare(
    { action: 'implement_code', issue: '140', 'context-out': ctxPath, 'existing-dir': join(dir, '.tri-agent/existing') },
    { api, handoffRetryOptions: { retries: 2, delayMs: 1 } },
  );
  const resumeCtx = JSON.parse(readFileSync(ctxPath, 'utf8'));
  assert.equal(resumeCtx.retry_pr_number, 145);
  assert.equal(resumeCtx.design_handoff.mode, 'converged');
  assert.equal(resumeCtx.design_handoff.converge_blocking_count, 2);

  // 3) 独立 Code review_pr（marker.plan_path=null 时走 findPlanFile 回退）
  const revOut = join(dir, 'out-review.txt');
  process.env.GITHUB_OUTPUT = revOut;
  await prepare(
    { action: 'review_pr', pr: '145', 'context-out': ctxPath, 'existing-dir': join(dir, '.tri-agent/existing') },
    { api, handoffRetryOptions: { retries: 2, delayMs: 1 } },
  );
  const revCtx = JSON.parse(readFileSync(ctxPath, 'utf8'));
  assert.equal(revCtx.plan_path, 'docs/plans/issue-140-plan.md');
  assert.equal(revCtx.design_handoff.mode, 'converged');
  assert.equal(revCtx.design_handoff.converge_blocking_count, 2);
  const rcPromptOut = join(dir, 'prompt-rc.md');
  renderPrompt({
    template: new URL('../.github/prompts/review-code.md', import.meta.url).pathname,
    context: ctxPath,
    reviewer: 'codex',
    out: rcPromptOut,
  });
  assert.match(readFileSync(rcPromptOut, 'utf8'), /converge-blocking\.json/);
  assert.match(readFileSync(rcPromptOut, 'utf8'), /zxq1002/);

  // 4) 瞬态重试耗尽 -> Fail-Closed 阻塞并输出 handoff_blocked=true
  forceTransientReceiptFailures = 5;
  const failTransientOut = join(dir, 'out-transient-fail.txt');
  process.env.GITHUB_OUTPUT = failTransientOut;
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '145', 'context-out': ctxPath, 'existing-dir': join(dir, '.tri-agent/existing') },
      { api, handoffRetryOptions: { retries: 2, delayMs: 1 } },
    ),
    DesignHandoffError,
  );
  assert.equal(readOutputValue(failTransientOut, 'handoff_blocked'), 'true');
  assert.equal(readOutputValue(failTransientOut, 'pr_number'), '145');
  assert.equal(readOutputValue(failTransientOut, 'head_sha'), codeSha145);
  forceTransientReceiptFailures = 0;

  // 5) converge 存在但回执过期不可读 -> 不得静默降级，必须阻塞
  forceExpiredCodex = true;
  await assert.rejects(
    () => readDesignHandoff({ api, issueNumber: 140, planPath: 'docs/plans/issue-140-plan.md', retryOptions: { retries: 1, delayMs: 1 } }),
    /存在 converge 放行记录但无法取得完整权威回执/,
  );
  forceExpiredCodex = false;

  // 6) 同 SHA 重新全量复审产生更晚阻塞回执 -> 旧 converge 作废
  codexBlockingTime = '2026-12-02T11:05:00Z';
  const invalidatedGate = await evaluateGate({
    api: {
      ...api,
      async getPull() {
        return { ...designPr141, state: 'open' };
      },
    },
    prNumber: 141,
    expectedSha: designSha141,
  });
  assert.equal(invalidatedGate.state, 'failure');
  await assert.rejects(
    () => readDesignHandoff({ api, issueNumber: 140, planPath: 'docs/plans/issue-140-plan.md', retryOptions: { retries: 1, delayMs: 1 } }),
    /可能已被重新全量复审作废/,
  );
});

test('PR #168 (86722b2) 历史回放：db[1]/ 未转义对象存储误删阻塞未放行时仍保持阻塞', async () => {
  const sha168 = `86722b2${'0'.repeat(33)}`;
  const pr168 = {
    number: 168,
    state: 'open',
    merged_at: '2026-12-05T03:00:00Z',
    base: { ref: 'main', sha: BASE },
    head: { ref: 'design/issue-153-oci', sha: sha168 },
    body: renderManagedMarker({
      schema: 1,
      pr_number: 168,
      issue_number: 153,
      phase: 'design',
      builder: 'antigravity',
      branch: 'design/issue-153-oci',
      plan_path: 'docs/plans/issue-153-oracle-cloud-object-storage-s3.md',
    }),
  };
  const api = {
    async getPull() {
      return pr168;
    },
    async listClosedPulls() {
      return [pr168];
    },
    async listIssueComments() {
      return [];
    },
    async findReceipt({ reviewer }) {
      if (reviewer === 'opencode') {
        return {
          ok: true,
          receipt: receipt('opencode', {
            pr_number: 168,
            issue_number: 153,
            phase: 'design',
            checked_out_sha: sha168,
            builder: 'antigravity',
            verdict: 'APPROVE',
            blocking: [],
          }),
          artifact: { id: 10, created_at: '2026-12-05T01:00:00Z' },
        };
      }
      return {
        ok: true,
        receipt: receipt('codex', {
          pr_number: 168,
          issue_number: 153,
          phase: 'design',
          checked_out_sha: sha168,
          builder: 'antigravity',
          verdict: 'REQUEST_CHANGES',
          blocking: [{ location: 'deploy/backup-remote.sh', detail: '未转义前缀 db[1]/ 可能导致 OCI 生命周期规则按字符类误删非目标备份' }],
        }),
        artifact: { id: 11, created_at: '2026-12-05T01:00:05Z' },
      };
    },
  };

  const gate = await evaluateGate({ api, prNumber: 168, expectedSha: sha168 });
  assert.equal(gate.state, 'failure');
  await assert.rejects(
    () => readDesignHandoff({
      api,
      issueNumber: 153,
      planPath: 'docs/plans/issue-153-oracle-cloud-object-storage-s3.md',
      config: { gate: { design_maintainer_override: { enabled: true, allowed_approvers: ['zxq1002'], require_at_least_one_approve: true } } },
    }),
    DesignHandoffError,
  );
});

test('普通双审通过 Design PR 的 suggestions 交接、过期回执显式降级记录与轻量通道跳过', async (t) => {
  const shaDesign = 'd'.repeat(40);
  const mergedDesign = {
    number: 170,
    state: 'closed',
    merged_at: '2026-12-05T08:00:00Z',
    base: { ref: 'main', sha: BASE },
    head: { ref: 'design/issue-169-demo', sha: shaDesign },
    body: renderManagedMarker({
      schema: 1,
      pr_number: 170,
      issue_number: 169,
      phase: 'design',
      builder: 'antigravity',
      branch: 'design/issue-169-demo',
      plan_path: 'docs/plans/issue-169-demo.md',
    }),
  };

  let codexExpired = false;
  let gateDescription = '双审通过：codex、opencode 已批准';
  const api = {
    async listClosedPulls() {
      return [mergedDesign];
    },
    async listIssueComments() {
      return [];
    },
    async getLatestCommitStatus() {
      return { state: 'success', description: gateDescription };
    },
    async findReceipt({ reviewer }) {
      if (reviewer === 'codex' && codexExpired) {
        return { ok: false, reason: 'codex 回执 Artifact 已过期', transient: false };
      }
      return {
        ok: true,
        receipt: receipt(reviewer, {
          pr_number: 170,
          issue_number: 169,
          phase: 'design',
          checked_out_sha: shaDesign,
          builder: 'antigravity',
          verdict: 'APPROVE',
          blocking: [],
          suggestions: [{ location: `src/${reviewer}.js:12`, detail: `${reviewer} 普通代码建议` }],
        }),
        artifact: { id: 20, created_at: '2026-12-05T07:30:00Z' },
      };
    },
  };

  // 1) 普通双审通过：带出 suggestions 且不写 converge 文件
  const dir = mkdtempSync(join(tmpdir(), 'tri-handoff-normal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const okHandoff = await readDesignHandoff({
    api,
    issueNumber: 169,
    planPath: 'docs/plans/issue-169-demo.md',
    handoffDir: join(dir, 'handoff'),
  });
  assert.equal(okHandoff.status, 'ok');
  assert.equal(okHandoff.mode, 'approved');
  assert.equal(okHandoff.suggestions.length, 2);
  assert.equal(existsSync(join(dir, 'handoff/converge-blocking.json')), false);
  const okNotes = formatDesignHandoffNotes(okHandoff);
  assert.match(okNotes, /Design 阶段改进建议（suggestions，来源 Design PR #170/);
  assert.match(okNotes, /codex 普通代码建议/);

  // 2) 回执过期但门禁确认为非 converge 双绿 -> 显式降级说明（非「（无）」）
  codexExpired = true;
  const degraded = await readDesignHandoff({ api, issueNumber: 169, planPath: 'docs/plans/issue-169-demo.md' });
  assert.equal(degraded.status, 'degraded');
  const degradedNotes = formatDesignHandoffNotes(degraded);
  assert.notEqual(degradedNotes, '（无）');
  assert.match(degradedNotes, /读取已合并 Design PR #170.*普通 suggestions 失败.*codex 回执 Artifact 已过期/);

  // 3) 门禁描述显示收敛放行但回执过期 -> 仍 Fail-Closed 阻塞
  gateDescription = '设计门禁维护者收敛放行（zxq1002；已批准：opencode）';
  await assert.rejects(
    () => readDesignHandoff({ api, issueNumber: 169, planPath: 'docs/plans/issue-169-demo.md' }),
    DesignHandoffError,
  );

  // 4) 轻量通道不触发交接，渲染（无）
  assert.equal(formatDesignHandoffNotes(undefined), '（无）');
  assert.equal(formatDesignHandoffNotes({ status: 'skipped' }), '（无）');
});

test('check-design-docs：35,000 字符与 80 行代码块软告警、历史方案 #142/#147 回放与 200KB 硬拦截', (t) => {
  // 围栏闭合行含非空白后缀时不提前结束外部代码块
  const embeddedFenceDoc = [
    '# 方案',
    '```markdown',
    '示例段落：```bash',
    ...Array.from({ length: 82 }, (_, i) => `echo line ${i}`),
    '```',
  ].join('\n');
  assert.equal(countCodeBlockLines(embeddedFenceDoc), 83);
  const fenceWarnings = collectDesignDocWarnings('docs/plans/issue-1-demo.md', embeddedFenceDoc);
  assert.equal(fenceWarnings.length, 1);
  assert.match(fenceWarnings[0], /代码块累计 83 行/);

  // 实仓历史案例：#142 (58,980 字符) 触发软告警，#147 (28,508 字符) 无告警
  const doc142 = readFileSync(new URL('../docs/plans/issue-142-runner.md', import.meta.url), 'utf8');
  const doc147 = readFileSync(new URL('../docs/plans/issue-147-tri-agent-lite.md', import.meta.url), 'utf8');
  assert.ok(doc142.length > 35_000);
  const w142 = collectDesignDocWarnings('docs/plans/issue-142-runner.md', doc142);
  assert.ok(w142.some((msg) => /字符（建议参考 ≤ 35000/.test(msg)));
  const w147 = collectDesignDocWarnings('docs/plans/issue-147-tri-agent-lite.md', doc147);
  assert.deepEqual(w147, []);

  // CLI 实际退出码验证：超软阈值但符合硬规范时退出 0 且输出 ::warning::
  const dir = mkdtempSync(join(tmpdir(), 'tri-doc-warn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const clDate = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
    .match(/^\| v\d+\.\d+\.\d+ \| (\d{4}-\d{2}-\d{2}) \|/m)[1];
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: pkg.version }));
  writeFileSync(join(dir, 'CHANGELOG.md'), `| v${pkg.version} | ${clDate} | 说明 |\n`);
  const heavyRel = 'docs/plans/issue-199-heavy.md';
  writeFileSync(
    join(dir, heavyRel),
    `# 大篇幅方案\n\n> 版本 v${pkg.version} · 更新日期 ${clDate} · 状态：待实施\n\n${'方案说明段落。'.repeat(7500)}\n\`\`\`js\n${'const x = 1;\n'.repeat(85)}\`\`\`\n`,
  );
  const cli = spawnSync(
    process.execPath,
    [new URL('../scripts/ci/check-design-docs.mjs', import.meta.url).pathname, heavyRel],
    { cwd: dir, env: { ...process.env, GITHUB_WORKSPACE: dir }, encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /::warning file=docs\/plans\/issue-199-heavy\.md::/);

  // 200KB 硬上限仍报错
  const tooHuge = `# 超限\n\n> 版本 v${pkg.version} · 更新日期 ${clDate} · 状态：待实施\n\n${'a'.repeat(200 * 1024 + 50)}`;
  const hardErrors = checkDesignDoc('docs/plans/issue-199-huge.md', tooHuge, { version: pkg.version, date: clDate });
  assert.ok(hardErrors.some((err) => /超过 200KB/.test(err)));
  assert.equal(checkFiles([heavyRel]).warnings.length >= 0, true);
});

test('renderPrompt：复审上下文变量、禁 REVIEW_ROUND 与旧版 context.json 兼容', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-review-ctx-'));
  const prevWs = process.env.GITHUB_WORKSPACE;
  t.after(() => {
    if (prevWs === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = prevWs;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.GITHUB_WORKSPACE = dir;
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, 'docs/plans/issue-175-demo.md'), '# Demo\n');

  const ctxFile = join(dir, 'context.json');
  const outFile = join(dir, 'prompt.md');

  // 1) 首审 vs 复审（同一 PR 分别给不同席位渲染）
  writeFileSync(ctxFile, JSON.stringify({
    repo: 'zxq1002/AI-SOTA',
    pr_number: 180,
    issue_number: 175,
    issue_title: 'converge',
    issue_body: 'body',
    builder: 'antigravity',
    branch: 'design/issue-175-converge',
    base_sha: BASE,
    head_sha: SHA,
    plan_path: 'docs/plans/issue-175-demo.md',
    project_version: '1.56.0',
    today: '2026-12-06',
    changelog_date: '2026-12-06',
    revisions_used: 1,
    max_auto_revisions: 2,
    previous_review: {
      sha: BASE,
      sources: { codex: BASE },
      blocking: [{ reviewer: 'codex', location: 'plan.md:1', detail: '旧阻塞' }],
    },
  }));
  const reviewDesignTpl = new URL('../.github/prompts/review-design.md', import.meta.url).pathname;
  const reviewCodeTpl = new URL('../.github/prompts/review-code.md', import.meta.url).pathname;
  assert.doesNotMatch(readFileSync(reviewDesignTpl, 'utf8'), /REVIEW_ROUND/);
  assert.doesNotMatch(readFileSync(reviewCodeTpl, 'utf8'), /REVIEW_ROUND/);

  renderPrompt({ template: reviewDesignTpl, context: ctxFile, reviewer: 'codex', out: outFile });
  const codexPrompt = readFileSync(outFile, 'utf8');
  assert.match(codexPrompt, /审核类型：复审（聚焦上轮阻塞与增量改动）/);
  assert.match(codexPrompt, /自动修订进度：1\/2/);
  assert.ok(codexPrompt.includes(`本席位上次有效回执 SHA：\`${BASE}\``));

  renderPrompt({ template: reviewDesignTpl, context: ctxFile, reviewer: 'opencode', out: outFile });
  const openCodePrompt = readFileSync(outFile, 'utf8');
  assert.match(openCodePrompt, /审核类型：首审（完整独立审核）/);
  assert.match(openCodePrompt, /本席位上次有效回执 SHA：无（首审）/);

  // 2) 旧版 context.json 缺少新字段时安全降级、无未绑定占位符
  writeFileSync(ctxFile, JSON.stringify({
    repo: 'zxq1002/AI-SOTA',
    pr_number: 181,
    issue_number: 175,
    issue_title: 'legacy',
    issue_body: 'body',
    builder: 'opencode',
    branch: 'feat/issue-175-legacy',
    base_sha: BASE,
    head_sha: SHA,
    plan_path: 'docs/plans/issue-175-demo.md',
    project_version: '1.55.1',
    today: '2026-12-06',
    changelog_date: '2026-12-06',
  }));
  renderPrompt({ template: reviewCodeTpl, context: ctxFile, reviewer: 'codex', out: outFile });
  const legacyPrompt = readFileSync(outFile, 'utf8');
  assert.match(legacyPrompt, /审核类型：首审（完整独立审核）/);
  assert.match(legacyPrompt, /自动修订进度：0\/1/);
  assert.match(legacyPrompt, /本席位上次有效回执 SHA：无（首审）/);
  assert.match(legacyPrompt, /```text\n（无）\n```/);
});

test('tri-agent-notify 与工作流接线：design_handoff_failed 无 PushPlus 评论告警与按次去重', async () => {
  const comments = [];
  const api = {
    async listIssueComments() {
      return comments;
    },
    async commentIssue(target, body) {
      comments.push({ id: comments.length + 1, user: { type: 'Bot', login: 'github-actions[bot]' }, body, target });
    },
  };
  const first = await notifyAutomation({
    api,
    kind: 'design_handoff_failed',
    phase: 'code',
    stage: 'build',
    issue: 140,
    runId: '9988',
    notifier: null,
  });
  assert.equal(first, true);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /<!-- tri-agent-alert:design_handoff_failed:run-9988 -->/);
  assert.match(comments[0].body, /设计到代码交接未完成，已保持阻塞/);

  const second = await notifyAutomation({
    api,
    kind: 'design_handoff_failed',
    phase: 'code',
    stage: 'build',
    issue: 140,
    runId: '9988',
    notifier: null,
  });
  assert.equal(second, false);
  assert.equal(comments.length, 1);

  const workflow = loadYaml(readFileSync(new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.jobs.prepare.outputs.handoff_blocked, '${{ steps.prepare.outputs.handoff_blocked }}');
  assert.match(workflow.jobs['notify-stalled'].if, /needs\.prepare\.outputs\.handoff_blocked == 'true'/);
  assert.deepEqual(workflow.jobs['notify-stalled'].permissions, {
    contents: 'read',
    issues: 'write',
    'pull-requests': 'write',
  });
  const notifyStep = workflow.jobs['notify-stalled'].steps.find((step) => step.env?.HANDOFF_BLOCKED);
  assert.ok(notifyStep);
  assert.match(notifyStep.run, /notify design_handoff_failed "\$stage"/);
});

test('tri-agent-notify：未配置 PushPlus 时 CI 硬停仍写 PR 评论并按 SHA 去重', async (t) => {
  const savedToken = process.env.TRI_AGENT_PUSHPLUS_TOKEN;
  delete process.env.TRI_AGENT_PUSHPLUS_TOKEN;
  t.after(() => {
    if (savedToken === undefined) delete process.env.TRI_AGENT_PUSHPLUS_TOKEN;
    else process.env.TRI_AGENT_PUSHPLUS_TOKEN = savedToken;
  });
  const repo = 'zxq1002/AI-SOTA';
  const runId = '4242';
  const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  const comments = [];
  const api = {
    repo,
    async listIssueComments() {
      return comments;
    },
    async commentIssue(target, body) {
      comments.push({ id: comments.length + 1, user: { type: 'Bot', login: 'github-actions[bot]' }, body, target });
    },
  };
  const cases = [
    ['ci_wait_failed', 'CI 等待未取得通过结论（Fail-Closed）'],
    ['ci_sensitive_failed', 'CI 敏感信息扫描失败（硬停）'],
    ['ci_non_fixable_failed', 'CI 基础设施或未知失败（硬停）'],
    ['ci_fix_exhausted', '本轮连续 CI 自动修复已达上限（2/2）'],
  ];
  for (const [index, [kind, title]] of cases.entries()) {
    const first = await notifyAutomation({
      api, kind, phase: 'code', stage: 'build', pr: 231, sha: SHA, runId, notifier: null,
    });
    assert.equal(first, true, `${kind} 应在无 PushPlus 时仍写评论`);
    assert.equal(comments.length, index + 1);
    const comment = comments.at(-1);
    assert.equal(comment.target, 231, `${kind} 应评论在 PR 上`);
    const body = comment.body;
    assert.ok(body.startsWith(`<!-- tri-agent-alert:${kind}:${SHA} -->`), body);
    assert.ok(body.includes(title), body);
    assert.ok(body.includes(`[运行记录](${runUrl})`), body);
    assert.ok(!body.includes('undefined'), body);
    const second = await notifyAutomation({
      api, kind, phase: 'code', stage: 'build', pr: 231, sha: SHA, runId, notifier: null,
    });
    assert.equal(second, false, `${kind} 同一 SHA 不得重复评论`);
  }
  // 未显式传入 notifier 时使用默认通知器：未设置 token 仍应退回评论登记。
  const defaultRunId = '4343';
  const defaultResult = await notifyAutomation({
    api, kind: 'ci_fix_exhausted', phase: 'code', stage: 'build', pr: 231, sha: 'c'.repeat(40), runId: defaultRunId,
  });
  assert.equal(defaultResult, true, '默认通知器在无 token 时也应写评论');
  assert.equal(comments.length, cases.length + 1);
  assert.equal(comments.at(-1).target, 231);
  assert.ok(comments.at(-1).body.includes(`[运行记录](https://github.com/${repo}/actions/runs/${defaultRunId})`));
  // 非 CI 硬停类别沿用原策略：没有 PushPlus 时不写评论。
  const ignored = await notifyAutomation({
    api, kind: 'login_required', phase: 'code', stage: 'build', pr: 231, sha: SHA, runId, notifier: null,
  });
  assert.equal(ignored, false);
  assert.equal(comments.length, cases.length + 1);
});

test('PR #178 复审回归 1：普通双审通过 Design PR 先读回执并直接交接 suggestions，不受评论接口 503 阻塞', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-handoff-comments503-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handoffDir = join(dir, 'design-handoff');
  mkdirSync(handoffDir, { recursive: true });
  // 预置遗留文件，确认普通双审通过时会清理旧清单
  writeFileSync(join(handoffDir, 'converge-blocking.json'), '{"stale":true}\n');

  const designSha = 'f'.repeat(40);
  const mergedDesign = {
    number: 201,
    state: 'closed',
    merged_at: '2026-12-06T01:00:00Z',
    base: { ref: 'main', sha: BASE },
    head: { ref: 'design/issue-201-demo', sha: designSha },
    body: renderManagedMarker({
      schema: 1,
      pr_number: 201,
      issue_number: 201,
      phase: 'design',
      builder: 'antigravity',
      branch: 'design/issue-201-demo',
      plan_path: 'docs/plans/issue-201-demo.md',
    }),
  };

  let commentCalls = 0;
  const api = {
    async listClosedPulls() {
      return [mergedDesign];
    },
    async listIssueComments() {
      commentCalls += 1;
      throw new GitHubApiError(503, 'Comments API down');
    },
    async findReceipt({ reviewer }) {
      return {
        ok: true,
        receipt: receipt(reviewer, {
          pr_number: 201,
          issue_number: 201,
          phase: 'design',
          checked_out_sha: designSha,
          builder: 'antigravity',
          verdict: 'APPROVE',
          blocking: [],
          suggestions: [{ location: `src/${reviewer}.js:5`, detail: `${reviewer} 普通建议` }],
        }),
        artifact: { id: 30, created_at: '2026-12-06T00:50:00Z' },
      };
    },
  };

  const handoff = await readDesignHandoff({
    api,
    issueNumber: 201,
    planPath: 'docs/plans/issue-201-demo.md',
    handoffDir,
    retryOptions: { retries: 1, delayMs: 1 },
  });
  assert.equal(handoff.status, 'ok');
  assert.equal(handoff.mode, 'approved');
  assert.equal(handoff.suggestions.length, 2);
  assert.equal(commentCalls, 0);
  assert.equal(existsSync(join(handoffDir, 'converge-blocking.json')), false);
});

test('PR #178 复审回归 2：优先沿方案引入提交定位来源 PR（>10 次后续提交不丢失），未知来源保持阻塞', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-handoff-introducing-commit-'));
  const saved = {
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.56.0' }));
  writeFileSync(join(dir, 'CHANGELOG.md'), '| v1.56.0 | 2026-12-06 | 测试 |\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });

  writeFileSync(join(dir, 'docs/plans/issue-202-deep.md'), '# Deep Plan\n\nRelates to #202\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', '[Design] #202 Add plan'], { cwd: dir });
  const introSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

  // 制造 12 个后续改动该方案文件的提交，超过原 `-n 10` 窗口
  for (let i = 1; i <= 12; i += 1) {
    writeFileSync(join(dir, 'docs/plans/issue-202-deep.md'), `# Deep Plan\n\nRelates to #202\nedit ${i}\n`);
    execFileSync('git', ['add', 'docs/plans/issue-202-deep.md'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', `chore: update plan line ${i}`], { cwd: dir });
  }

  process.env.GITHUB_WORKSPACE = dir;
  process.env.GITHUB_REPOSITORY = 'zxq1002/AI-SOTA';
  process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
  process.env.GITHUB_REF = 'refs/heads/main';
  process.env.GITHUB_ACTOR = 'zxq1002';
  process.env.GITHUB_TRIGGERING_ACTOR = 'zxq1002';

  const designSha202 = 'c'.repeat(40);
  const designPr202 = {
    number: 202,
    state: 'closed',
    merged_at: '2026-12-06T02:00:00Z',
    merge_commit_sha: introSha,
    base: { ref: 'main', sha: BASE },
    head: { ref: 'design/issue-202-deep', sha: designSha202 },
    body: renderManagedMarker({
      schema: 1,
      pr_number: 202,
      issue_number: 202,
      phase: 'design',
      builder: 'antigravity',
      branch: 'design/issue-202-deep',
      plan_path: 'docs/plans/issue-202-deep.md',
    }),
  };

  const queriedShas = [];
  const apiWithIntro = {
    async listPullsForCommit(sha) {
      queriedShas.push(sha);
      return sha === introSha ? [designPr202] : [];
    },
    async listClosedPulls() {
      return [];
    },
    async listIssueComments() {
      return [];
    },
    async findReceipt({ reviewer }) {
      return {
        ok: true,
        receipt: receipt(reviewer, {
          pr_number: 202,
          issue_number: 202,
          phase: 'design',
          checked_out_sha: designSha202,
          builder: 'antigravity',
          verdict: 'APPROVE',
          blocking: [],
          suggestions: [{ location: 'docs/plans/issue-202-deep.md:1', detail: '深历史引入 PR 成功命中' }],
        }),
        artifact: { id: 40, created_at: '2026-12-06T01:50:00Z' },
      };
    },
  };

  // 1) 首轮查询即命中引入提交，即使超过 10 个后续提交且 listClosedPulls 返回空仍成功交接
  const foundHandoff = await readDesignHandoff({
    api: apiWithIntro,
    issueNumber: 202,
    planPath: 'docs/plans/issue-202-deep.md',
  });
  assert.equal(foundHandoff.status, 'ok');
  assert.equal(foundHandoff.design_pr, 202);
  assert.equal(queriedShas[0], introSha);

  // 2) 当 listPullsForCommit 与 listClosedPulls 均找不到来源 Design PR 时，必须保持阻塞且输出 handoff_blocked=true
  const outBlocked = join(dir, 'out-missing-source.txt');
  process.env.GITHUB_OUTPUT = outBlocked;
  const missingSourceApi = {
    async getIssue(num) {
      return { number: num, title: 'deep', body: '标准通道找不到来源 PR', state: 'open' };
    },
    async findOpenPullByHead() {
      return null;
    },
    async listPullsForCommit() {
      return [];
    },
    async listClosedPulls() {
      return [];
    },
  };
  await assert.rejects(
    () => prepare(
      { action: 'implement_code', issue: '202', 'context-out': join(dir, '.tri-agent/context.json') },
      { api: missingSourceApi },
    ),
    (err) => err instanceof DesignHandoffError && /交接状态未知/.test(err.message),
  );
  assert.match(readFileSync(outBlocked, 'utf8'), /handoff_blocked<<[^\n]+\ntrue\n/);
});

test('PR #178 复审回归 3：13 条长阻塞与预算内建议叠加时仍完整保留门禁结论、止损提示与运行链接', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-heavy-mix-'));
  const oldRun = process.env.GITHUB_RUN_ID;
  const oldOut = process.env.GITHUB_OUTPUT;
  t.after(() => {
    if (oldRun === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = oldRun;
    if (oldOut === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = oldOut;
    rmSync(dir, { recursive: true, force: true });
  });

  process.env.GITHUB_RUN_ID = '55667';
  delete process.env.GITHUB_OUTPUT;

  const raw = join(dir, 'raw');
  const existing = join(dir, 'existing');
  mkdirSync(raw, { recursive: true });
  mkdirSync(existing, { recursive: true });

  // 精确复现：13 条超长阻塞（location 含模块路径 + 3,864 字符 detail，合计 ~54,500 字符）+ 2 条预算内建议（~7,100 字符），总计 > 60,000
  const longBlockings = Array.from({ length: 13 }, (_, i) => ({
    location: `${'src/modules/workflow/design-handoff/'.repeat(6)}issue-203-plan.md:L${i + 1}`,
    detail: `第${i + 1}条长阻塞：${'需详细核对契约边界、失败回滚、权限隔离与多阶段一致性。'.repeat(138)}#BLK_${i + 1}#`,
  }));
  const budgetSuggestions = Array.from({ length: 2 }, (_, i) => ({
    location: `src/service-${i}.js:${i + 10}`,
    detail: `第${i + 1}条预算内建议：${'代码阶段建议补充参数断言与边界日志。'.repeat(150)}#SUG_${i + 1}#`,
  }));

  writeFileSync(join(raw, 'review-codex.json'), JSON.stringify({
    schema: 2,
    pr_number: 203,
    issue_number: 203,
    phase: 'design',
    checked_out_sha: SHA,
    builder: 'antigravity',
    reviewer: 'codex',
    verdict: 'REQUEST_CHANGES',
    blocking: longBlockings,
    suggestions: budgetSuggestions,
    run_id: 55667,
    run_attempt: 1,
  }));
  writeFileSync(join(raw, 'review-opencode.json'), JSON.stringify({
    schema: 2,
    pr_number: 203,
    issue_number: 203,
    phase: 'design',
    checked_out_sha: SHA,
    builder: 'antigravity',
    reviewer: 'opencode',
    verdict: 'APPROVE',
    blocking: [],
    suggestions: [],
    run_id: 55667,
    run_attempt: 1,
  }));

  const commentOut = join(dir, 'comment.md');
  const summaryOut = join(dir, 'summary.json');
  const runUrl = 'https://github.com/zxq1002/AI-SOTA/actions/runs/55667';
  archive({
    action: 'review_pr',
    phase: 'design',
    builder: 'antigravity',
    pr: '203',
    sha: SHA,
    issue: '203',
    round: '3',
    'review-run-attempt': '1',
    'raw-dir': raw,
    'existing-dir': existing,
    'out-dir': join(dir, 'out'),
    'comment-out': commentOut,
    'summary-out': summaryOut,
    'revision-out': join(dir, 'revision.json'),
    'max-revisions': '2',
    'revisions-used': '2',
    'run-url': runUrl,
  });

  const comment = readFileSync(commentOut, 'utf8');
  const summary = JSON.parse(readFileSync(summaryOut, 'utf8'));
  assert.equal(summary.escalated, true);
  assert.ok(comment.length <= 60000, `主评论不得超出 60000 字符上限，实际 ${comment.length}`);
  assert.match(comment, /\*\*停止自动修订\*\*：已达自动修订上限，仍有阻塞意见/);
  assert.match(comment, /\*\*收敛止损提示\*\*/);
  assert.ok(comment.includes(`/tri-agent converge ${SHA.slice(0, 7)} <理由>`));
  assert.match(comment, /Relates to #203/);
  assert.ok(comment.split('\n').some((line) => line === `- 运行：${runUrl}`));
  assert.match(comment, /#BLK_1#/);
  assert.match(comment, /#BLK_13#/);

  // 极端边界：16 条超长阻塞自身超过 60,000 时，阻塞明细亦按完整条目截断，门禁结论、止损提示与运行链接仍 100% 完整保留
  const extremeRaw = join(dir, 'raw-extreme');
  mkdirSync(extremeRaw, { recursive: true });
  const extremeBlockings = Array.from({ length: 16 }, (_, i) => ({
    location: `${'src/modules/workflow/design-handoff/'.repeat(6)}issue-204-plan.md:L${i + 1}`,
    detail: `第${i + 1}条极端阻塞：${'需详细核对契约边界、失败回滚、权限隔离与多阶段一致性。'.repeat(138)}#EXT_${i + 1}#`,
  }));
  writeFileSync(join(extremeRaw, 'review-codex.json'), JSON.stringify({
    schema: 2,
    pr_number: 204,
    issue_number: 204,
    phase: 'design',
    checked_out_sha: SHA,
    builder: 'antigravity',
    reviewer: 'codex',
    verdict: 'REQUEST_CHANGES',
    blocking: extremeBlockings,
    suggestions: budgetSuggestions,
    run_id: 55667,
    run_attempt: 1,
  }));
  writeFileSync(join(extremeRaw, 'review-opencode.json'), JSON.stringify({
    schema: 2,
    pr_number: 204,
    issue_number: 204,
    phase: 'design',
    checked_out_sha: SHA,
    builder: 'antigravity',
    reviewer: 'opencode',
    verdict: 'APPROVE',
    blocking: [],
    suggestions: [],
    run_id: 55667,
    run_attempt: 1,
  }));
  const extremeOut = join(dir, 'comment-extreme.md');
  archive({
    action: 'review_pr',
    phase: 'design',
    builder: 'antigravity',
    pr: '204',
    sha: SHA,
    issue: '204',
    round: '3',
    'review-run-attempt': '1',
    'raw-dir': extremeRaw,
    'existing-dir': existing,
    'out-dir': join(dir, 'out-extreme'),
    'comment-out': extremeOut,
    'summary-out': join(dir, 'summary-extreme.json'),
    'revision-out': join(dir, 'revision-extreme.json'),
    'max-revisions': '2',
    'revisions-used': '2',
    'run-url': runUrl,
  });
  const extremeComment = readFileSync(extremeOut, 'utf8');
  assert.ok(extremeComment.length <= 60000, `极端场景主评论不得超出 60000 字符，实际 ${extremeComment.length}`);
  assert.match(extremeComment, /另有 \d+ 条阻塞意见因总长度预算已省略；完整回执见 Actions Artifact/);
  assert.match(extremeComment, /\*\*收敛止损提示\*\*/);
  assert.ok(extremeComment.split('\n').some((line) => line === `- 运行：${runUrl}`));
  const extLines = extremeComment.split('\n').filter((line) => line.startsWith('- **codex** · `src/modules/'));
  assert.ok(extLines.length >= 1);
  for (const line of extLines) {
    assert.match(line, /#EXT_\d+#$/, '阻塞明细同样只能按完整条目截断');
  }
});

test('复审历史回溯窗口：超过 10 个中间提交（本地与远端回退）仍可恢复首轮 self_previous_sha，不退化为首审', async (t) => {
  assert.ok(PREVIOUS_COMMIT_LOOKUP_LIMIT >= 50);
  const dir = mkdtempSync(join(tmpdir(), 'tri-deep-history-'));
  const prevEnv = {
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const planPath = 'docs/plans/issue-88-demo.md';
  const branch = 'design/issue-88-demo';
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, planPath), 'v0\n');

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (msg) => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', msg);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  commit('initial commit 0');
  const sha0 = git('rev-parse', 'HEAD');

  // 连续制造 15 个无回执中间提交，超过旧 limit = 10 窗口
  let headSha = sha0;
  for (let i = 1; i <= 15; i += 1) {
    writeFileSync(join(dir, planPath), `v${i}\n`);
    commit(`intermediate commit ${i}`);
    headSha = git('rev-parse', 'HEAD');
  }

  process.env.GITHUB_WORKSPACE = dir;
  delete process.env.GITHUB_OUTPUT;
  process.env.GITHUB_REPOSITORY = 'demo/repo';
  process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
  process.env.GITHUB_REF = 'refs/heads/main';
  process.env.GITHUB_ACTOR = 'zxq1002';
  process.env.GITHUB_TRIGGERING_ACTOR = 'zxq1002';
  const ctxPath = join(dir, 'context.json');
  const outPrompt = join(dir, 'prompt.md');

  // 1) 本地 git 历史回溯
  await prepare({ action: 'review_pr', pr: 112, 'context-out': ctxPath }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: planPath, revision_base_sha: sha0 }),
          head: { ref: branch, sha: headSha, repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '长历史复审', body: '验证不退化为首审' }; },
      async findReceipt({ sha, reviewer }) {
        if (sha === sha0 && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${planPath}:1`, detail: '15 次提交前的阻塞' }] } };
        }
        return { ok: false };
      },
    },
  });
  const localCtx = JSON.parse(readFileSync(ctxPath, 'utf8'));
  assert.equal(localCtx.previous_review?.sources?.codex, sha0);
  renderPrompt({ template: new URL('../.github/prompts/review-design.md', import.meta.url), context: ctxPath, out: outPrompt, reviewer: 'codex' });
  assert.match(readFileSync(outPrompt, 'utf8'), new RegExp(`"self_previous_sha": "${sha0}"`));

  // 2) 无本地 git 历史时走远端 listPullCommits 第一父链回退（同样 15 个中间提交）
  const offlineDir = mkdtempSync(join(tmpdir(), 'tri-deep-history-remote-'));
  t.after(() => rmSync(offlineDir, { recursive: true, force: true }));
  mkdirSync(join(offlineDir, '.github'), { recursive: true });
  mkdirSync(join(offlineDir, 'docs/plans'), { recursive: true });
  writeFileSync(join(offlineDir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(offlineDir, planPath), 'remote\n');
  process.env.GITHUB_WORKSPACE = offlineDir;

  const remoteShas = Array.from({ length: 16 }, (_, i) => i.toString(16).padStart(40, '0'));
  const remoteCommits = remoteShas.map((sha, i) => ({
    sha,
    commit: { message: `commit ${i}` },
    parents: i === 0 ? [] : [{ sha: remoteShas[i - 1] }],
  }));
  const remoteCtxPath = join(offlineDir, 'context.json');
  await prepare({ action: 'review_pr', pr: 112, 'context-out': remoteCtxPath }, {
    api: {
      async getPull() {
        return pr({
          body: managedBody({ branch, phase: 'design', builder: 'antigravity', plan_path: planPath, revision_base_sha: remoteShas[0] }),
          head: { ref: branch, sha: remoteShas[15], repo: { full_name: 'demo/repo' } },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'demo/repo' } },
        });
      },
      async getIssue() { return { title: '远端长历史复审', body: '验证远端回退' }; },
      async listPullCommits() { return remoteCommits; },
      async findReceipt({ sha, reviewer }) {
        if (sha === remoteShas[0] && reviewer === 'codex') {
          return { ok: true, receipt: { verdict: 'REQUEST_CHANGES', blocking: [{ location: `${planPath}:1`, detail: '远端 15 次提交前的阻塞' }] } };
        }
        return { ok: false };
      },
    },
  });
  const remoteCtx = JSON.parse(readFileSync(remoteCtxPath, 'utf8'));
  assert.equal(remoteCtx.previous_review?.sources?.codex, remoteShas[0]);
});
