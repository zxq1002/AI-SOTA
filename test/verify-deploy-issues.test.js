import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkHttpHealth,
  checkWorkerHealth,
  evaluateIssue,
  parseDeployEnv,
  parseIssueNumbers,
  referencesIssue,
  resolveLinkedIssue,
  resolveSiteUrl,
  selectLinkedCodePrs,
  timelineSourceMatchesRepo,
} from '../scripts/ci/verify-deploy-issues.mjs';

const DEPLOYED = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);

function pr(number, overrides = {}) {
  return {
    number,
    merged: true,
    merge_commit_sha: MERGED,
    base: { ref: 'main' },
    head: { ref: 'feat/issue-88-demo' },
    body: `实现改动。\n\nRelates to #88`,
    ...overrides,
  };
}

test('parseDeployEnv：只接受白名单键并去除引号', () => {
  const env = parseDeployEnv([
    '# 注释',
    'DEPLOY_HOST="ubuntu@example.com"',
    "DEPLOY_PORT='2222'",
    'DOMAIN=reports.example.com',
    'DISCUSS_ENABLED=true',
    'SECRET_VALUE=do-not-leak',
    'CHECK_URL=',
  ].join('\n'));
  assert.equal(env.DEPLOY_HOST, 'ubuntu@example.com');
  assert.equal(env.DEPLOY_PORT, '2222');
  assert.equal(env.DOMAIN, 'reports.example.com');
  assert.equal(env.DISCUSS_ENABLED, 'true');
  assert.equal(env.SECRET_VALUE, undefined);
});

test('resolveSiteUrl：override > CHECK_URL > PUBLIC_URL > DOMAIN', () => {
  assert.deepEqual(resolveSiteUrl({ override: 'https://a.example/', deployEnv: { CHECK_URL: 'https://b.example' } }).url, 'https://a.example');
  assert.equal(resolveSiteUrl({ deployEnv: { CHECK_URL: 'https://b.example' } }).url, 'https://b.example');
  assert.equal(resolveSiteUrl({ deployEnv: { PUBLIC_URL: 'https://c.example' } }).url, 'https://c.example');
  assert.equal(resolveSiteUrl({ deployEnv: { DOMAIN: 'd.example' } }).url, 'https://d.example');
  assert.equal(resolveSiteUrl({ deployEnv: { DOMAIN: ':80' } }).url, null);
  assert.equal(resolveSiteUrl({ deployEnv: {} }).url, null);
});

test('parseIssueNumbers：去重并忽略无效值', () => {
  assert.deepEqual(parseIssueNumbers('#12, 13，14 14 abc 0 -1'), [12, 13, 14]);
});

test('referencesIssue：只认普通引用，不认自动关单关键字', () => {
  assert.equal(referencesIssue('Relates to #88', 88), true);
  assert.equal(referencesIssue('Relates to: #88', 88), true);
  assert.equal(referencesIssue('Closes #88', 88), false);
  assert.equal(referencesIssue('Relates to #889', 88), false);
});

test('selectLinkedCodePrs：只保留已合并到 main 且普通引用的 PR', () => {
  const selected = selectLinkedCodePrs({
    issueNumber: 88,
    pullRequests: [
      pr(1),
      pr(2, { merged: false }),
      pr(3, { base: { ref: 'release' } }),
      pr(4, { body: 'Closes #88' }),
      pr(5, { merge_commit_sha: null }),
    ],
  });
  assert.deepEqual(selected.map((row) => row.number), [1]);
});

test('selectLinkedCodePrs：排除 Design PR 与设计分支', () => {
  const designMarker = `<!-- tri-agent-managed\n${JSON.stringify({
    schema: 1, pr_number: 9, issue_number: 88, phase: 'design',
    builder: 'antigravity', branch: 'design/issue-88-demo', plan_path: 'docs/plans/issue-88-demo.md',
  })}\n-->\n\nRelates to #88`;
  const codeMarker = `<!-- tri-agent-managed\n${JSON.stringify({
    schema: 1, pr_number: 10, issue_number: 88, phase: 'code',
    builder: 'codex', branch: 'feat/issue-88-demo', plan_path: 'docs/plans/issue-88-demo.md',
  })}\n-->\n\nRelates to #88`;
  const selected = selectLinkedCodePrs({
    issueNumber: 88,
    pullRequests: [
      pr(1),
      pr(2, { head: { ref: 'design/issue-88-demo' } }),
      pr(3, { body: designMarker }),
      pr(4, { body: codeMarker, head: { ref: 'feat/issue-88-demo' } }),
    ],
  });
  assert.deepEqual(selected.map((row) => row.number), [1, 4]);
});

test('timelineSourceMatchesRepo：只接受当前仓库的来源 Issue', () => {
  assert.equal(timelineSourceMatchesRepo({ repository_url: 'https://api.github.com/repos/o/r' }, 'o/r'), true);
  assert.equal(timelineSourceMatchesRepo({ repository_url: 'https://api.github.com/repos/o/r/' }, 'o/r'), true);
  assert.equal(timelineSourceMatchesRepo({ repository_url: 'https://api.github.com/repos/other/r' }, 'o/r'), false);
  assert.equal(timelineSourceMatchesRepo({}, 'o/r'), false);
});

test('evaluateIssue：合并提交是部署提交祖先时关单', () => {
  const result = evaluateIssue({ issueNumber: 88, pullRequests: [pr(1)], deployedSha: DEPLOYED, isAncestor: () => true });
  assert.equal(result.close, true);
  assert.equal(result.pr.number, 1);
});

test('evaluateIssue：合并提交不在部署提交内时保持打开', () => {
  const result = evaluateIssue({ issueNumber: 88, pullRequests: [pr(1)], deployedSha: DEPLOYED, isAncestor: () => false });
  assert.equal(result.close, false);
  assert.match(result.reason, /不在本次部署提交内/);
});

test('evaluateIssue：无关联 Code PR 时保持打开', () => {
  const result = evaluateIssue({ issueNumber: 88, pullRequests: [], deployedSha: DEPLOYED, isAncestor: () => true });
  assert.equal(result.close, false);
  assert.match(result.reason, /未找到/);
});

test('evaluateIssue：未合并 PR 不触发关单', () => {
  const result = evaluateIssue({ issueNumber: 88, pullRequests: [pr(1, { merged: false })], deployedSha: DEPLOYED, isAncestor: () => true });
  assert.equal(result.close, false);
});

function listedPr(number, overrides = {}) {
  const { merged, ...listed } = pr(number, overrides);
  return { ...listed, merged_at: merged ? '2026-11-30T04:42:05Z' : null };
}

const discovery = {
  repo: 'o/r',
  issueNumber: 123,
  deployedSha: DEPLOYED,
  isAncestor: (mergeSha, deployedSha) => mergeSha === MERGED && deployedSha === DEPLOYED,
};

function crossReference(number) {
  return { event: 'cross-referenced', source: { issue: {
    number,
    repository_url: 'https://api.github.com/repos/o/r',
    pull_request: {},
  } } };
}

test('resolveLinkedIssue：时间线已确认可关单时无需读取 PR 列表', async () => {
  const paths = [];
  const api = async (path) => {
    paths.push(path);
    if (path.includes('/timeline?')) return [crossReference(125)];
    if (path === '/repos/o/r/pulls/125') return pr(125, { body: 'Relates to #123' });
    assert.fail(path);
  };
  const result = await resolveLinkedIssue({ ...discovery, api });
  assert.equal(result.pr.number, 125);
  assert.deepEqual(paths, ['/repos/o/r/issues/123/timeline?per_page=100&page=1', '/repos/o/r/pulls/125']);
});

test('resolveLinkedIssue：时间线只有普通引用时，按页查找已合并代码 PR', async () => {
  const pages = [];
  const api = async (path) => {
    if (path.includes('/timeline?')) return [{ event: 'referenced', commit_id: MERGED }];
    const url = new URL(path, 'https://api.github.com');
    assert.equal(url.pathname, '/repos/o/r/pulls');
    assert.equal(url.searchParams.get('state'), 'closed');
    assert.equal(url.searchParams.get('base'), 'main');
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    if (page === 1) return [
      listedPr(124, { body: 'Relates to #123', head: { ref: 'design/issue-123-plan' } }),
      listedPr(123, { body: 'Relates to #123', merged: false }),
      ...Array.from({ length: 98 }, (_, index) => listedPr(200 + index, { body: 'Relates to #1234' })),
    ];
    assert.equal(page, 2);
    return [listedPr(125, { body: 'Relates to #123' })];
  };
  const result = await resolveLinkedIssue({ ...discovery, api });
  assert.equal(result.close, true);
  assert.equal(result.pr.number, 125);
  assert.deepEqual(pages, [1, 2]);
});

test('resolveLinkedIssue：时间线只找到未随本次部署的 PR 时，回退仍核验包含性', async () => {
  const newer = pr(127, { body: 'Relates to #123', merge_commit_sha: 'c'.repeat(40) });
  const api = async (path) => {
    if (path.includes('/timeline?')) return [crossReference(127)];
    if (path === '/repos/o/r/pulls/127') return newer;
    return [listedPr(127, newer), listedPr(125, { body: 'Relates to #123' })];
  };
  const included = await resolveLinkedIssue({ ...discovery, api });
  assert.equal(included.pr.number, 125);
  assert.deepEqual(included.linked.map((candidate) => candidate.number), [127, 125]);
  const excluded = await resolveLinkedIssue({ ...discovery, api, isAncestor: () => false });
  assert.equal(excluded.close, false);
  assert.match(excluded.reason, /#127、#125.*不在本次部署提交内/);
});

test('resolveLinkedIssue：回退列表读取失败时不产生可关单结果', async () => {
  const api = async (path) => {
    if (path.includes('/timeline?')) return [];
    throw new Error('GitHub API unavailable');
  };
  await assert.rejects(resolveLinkedIssue({ ...discovery, api }), /GitHub API unavailable/);
});

test('checkHttpHealth：仅 200 视为健康', async () => {
  const ok = await checkHttpHealth({ url: 'https://x.example', fetchImpl: async () => ({ status: 200 }) });
  assert.equal(ok.ok, true);
  const bad = await checkHttpHealth({ url: 'https://x.example', fetchImpl: async () => ({ status: 503 }) });
  assert.equal(bad.ok, false);
  const failed = await checkHttpHealth({ url: 'https://x.example', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(failed.ok, false);
  const noUrl = await checkHttpHealth({ url: '' });
  assert.equal(noUrl.ok, false);
});

test('checkWorkerHealth：仅 systemctl active 视为健康', () => {
  const active = checkWorkerHealth({ target: 'u@h', execImpl: () => 'active\n' });
  assert.equal(active.ok, true);
  const inactive = checkWorkerHealth({ target: 'u@h', execImpl: () => 'inactive\n' });
  assert.equal(inactive.ok, false);
  const failed = checkWorkerHealth({
    target: 'u@h',
    execImpl: () => {
      const error = new Error('ssh failed');
      error.stderr = 'Permission denied';
      throw error;
    },
  });
  assert.equal(failed.ok, false);
  const noTarget = checkWorkerHealth({ target: '' });
  assert.equal(noTarget.ok, false);
});
