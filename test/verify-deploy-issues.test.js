import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';

import {
  checkHttpHealth,
  checkWorkerHealth,
  closeVerifiedIssue,
  discoverReleaseIssues,
  evaluateIssue,
  issueCloseMode,
  parseDeployEnv,
  parseIssueNumbers,
  referencesIssue,
  releaseCommits,
  resolveLinkedIssue,
  resolveSiteUrl,
  selectLinkedCodePrs,
  timelineSourceMatchesRepo,
} from '../scripts/ci/verify-deploy-issues.mjs';
import { GitHubApi } from '../scripts/ci/tri-agent-lib.mjs';

const DEPLOYED = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);

function pr(number, overrides = {}) {
  return {
    number,
    merged: true,
    merge_commit_sha: MERGED,
    base: { ref: 'main', repo: { full_name: 'o/r' } },
    head: { ref: 'codex/ordinary', repo: { full_name: 'o/r' } },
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

test('resolveSiteUrl：override > CHECK_URL > PUBLIC_URL > DOMAIN，且拒绝含注入符号/凭据/查询/片段的 URL', () => {
  assert.deepEqual(resolveSiteUrl({ override: 'https://a.example/', deployEnv: { CHECK_URL: 'https://b.example' } }).url, 'https://a.example');
  assert.equal(resolveSiteUrl({ deployEnv: { CHECK_URL: 'https://b.example' } }).url, 'https://b.example');
  assert.equal(resolveSiteUrl({ deployEnv: { PUBLIC_URL: 'https://c.example' } }).url, 'https://c.example');
  assert.equal(resolveSiteUrl({ deployEnv: { DOMAIN: 'd.example' } }).url, 'https://d.example');
  assert.equal(resolveSiteUrl({ deployEnv: { DOMAIN: ':80' } }).url, null);
  assert.equal(resolveSiteUrl({ deployEnv: {} }).url, null);
  for (const unsafe of [
    'https://a.example/$(id)',
    'https://a.example/`id`',
    'https://a.example/"x"',
    'https://a.example/{1,2}',
    'https://user:pass@a.example',
    'https://a.example?x=1',
    'https://a.example#frag',
    'https://a.example/path with space',
  ]) {
    const res = resolveSiteUrl({ override: unsafe });
    assert.equal(res.url, null, unsafe);
    assert.ok(res.error, unsafe);
  }
});

test('parseIssueNumbers：去重并忽略无效值', () => {
  assert.deepEqual(parseIssueNumbers('#12, 13，14 14 abc 0 -1 1e2 0xff 9007199254740999'), [12, 13, 14]);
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
      pr(9, { body: designMarker, head: { ref: 'design/issue-88-demo' } }),
      pr(10, { body: codeMarker, head: { ref: 'feat/issue-88-demo' } }),
    ],
  });
  assert.deepEqual(selected.map((row) => row.number), [1, 10]);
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
  config: JSON.parse(readFileSync(new URL('../.github/tri-agent.json', import.meta.url), 'utf8')),
  getPullFiles: async () => [{ filename: 'src/app.js' }],
  isAncestor: (mergeSha, deployedSha) => mergeSha === MERGED && deployedSha === DEPLOYED,
};

test('关单入口优先级为跳过、手工清单、部署差异；无效手填不会回退到自动', () => {
  assert.equal(issueCloseMode('1,2', true), 'skip');
  assert.equal(issueCloseMode('2', false), 'manual');
  assert.equal(issueCloseMode('  ', false), 'discover');
  assert.equal(issueCloseMode('invalid', false), 'manual');
  const run = (value, skip = 'false') => spawnSync(process.execPath, ['scripts/ci/verify-deploy-issues.mjs'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'o/r', DEPLOYED_SHA: DEPLOYED,
      ISSUE_NUMBERS: value, SKIP_ISSUE_CLOSE: skip },
  });
  assert.match(run('invalid').stderr, /手工指定的 Issue 编号无效/);
  assert.match(run('2', 'true').stdout, /跳过关单/);
  assert.match(run('').stdout, /缺少可信.*跳过自动识别/);
});

test('部署范围使用实际 Git 历史并拒绝相同、回退、分叉和基线缺失', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'deployment-issue-range-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (name) => {
    writeFileSync(join(cwd, 'file'), name);
    git('add', 'file');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgSign=false', 'commit', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  const previous = commit('prior');
  const first = commit('first');
  const target = commit('target');
  assert.deepEqual(releaseCommits(previous, target, cwd), new Set([target, first]));
  assert.equal(releaseCommits(target, target, cwd).size, 0);
  assert.throws(() => releaseCommits('', target, cwd), /缺少可信/);
  assert.throws(() => releaseCommits(target, previous, cwd), /完整历史/);
  git('switch', '-c', 'diverged', previous);
  assert.throws(() => releaseCommits(target, commit('diverged'), cwd), /完整历史/);
});

test('部署差异只发现范围内的已合并代码 PR，完整分页后才返回候选', async () => {
  const page = [
    listedPr(110, { body: 'Relates to #123\nRelates to: #124\nCloses #125' }),
    listedPr(111, { body: 'Relates to #123', head: { ref: 'feat/issue-126-extra' } }),
    listedPr(112, { body: 'Relates to #127', head: { ref: 'design/issue-127-example' } }),
    listedPr(113, { body: 'Relates to #128', merge_commit_sha: 'c'.repeat(40) }),
    listedPr(114, { body: 'Relates to #129', merged: false }),
  ];
  const params = { repo: discovery.repo, commits: new Set([MERGED]) };
  const result = await discoverReleaseIssues({ ...params, api: async () => page });
  assert.deepEqual([...result].map(([number, pulls]) => [number, [...pulls.keys()]]), [[123, [110, 111]], [124, [110]], [126, [111]]]);
  const fullPage = [...page, ...Array.from({ length: 95 }, (_, i) => listedPr(200 + i, { body: '' }))];
  await assert.rejects(() => discoverReleaseIssues({ ...params, api: async (path) => {
    if (path.endsWith('&page=1')) return fullPage;
    throw new Error('第二页不完整');
  } }), /第二页不完整/);
});

test('自动候选复核要求本轮来源仍关联，纯免部署变更须有明确上线标签', async () => {
  const merged = pr(125, { body: 'Relates to #123', changed_files: 1 });
  const api = async (path) => {
    if (path.includes('/timeline?')) return [];
    if (path === '/repos/o/r/pulls/125') return merged;
    return [listedPr(125, merged)];
  };
  const valid = { ...discovery, api, releaseSources: new Map([[125, MERGED]]) };
  assert.equal((await resolveLinkedIssue(valid)).close, true);
  assert.match((await resolveLinkedIssue({ ...valid, releaseSources: new Map([[126, MERGED]]) })).reason, /已无可确认/);
  const docs = await resolveLinkedIssue({ ...valid, getPullFiles: async () => [{ filename: 'docs/example.md' }] });
  assert.equal(docs.needsDeploymentLabel, true);
  let closed = false;
  const write = async (_path, { method } = {}) => {
    if (method === 'PATCH') { closed = true; return; }
    return { number: 123, state: 'open', labels: [] };
  };
  const blocked = await closeVerifiedIssue({ ...discovery, api: write, resolve: async () => docs });
  assert.match(blocked.reason, /独立免部署关单/);
  assert.equal(closed, false);
});

function crossReference(number) {
  return { event: 'cross-referenced', source: { issue: {
    number,
    repository_url: 'https://api.github.com/repos/o/r',
    pull_request: {},
  } } };
}

test('时间线中的 A 已包含仍须查完后续页，未包含的 fork 运行时 PR 阻止关单', async () => {
  const paths = [];
  const a = pr(125, { body: 'Relates to #123' });
  const b = pr(127, { body: 'Relates to: #123', changed_files: 1, merge_commit_sha: 'c'.repeat(40),
    head: { ref: 'fork/runtime', repo: { full_name: 'other/fork' } } });
  const api = async (path) => {
    paths.push(path);
    if (path.includes('/timeline?')) return [crossReference(125)];
    if (path === '/repos/o/r/pulls/125') return a;
    if (path === '/repos/o/r/pulls/127') return b;
    if (path.endsWith('&page=1')) return Array.from({ length: 100 }, (_, i) => listedPr(200 + i));
    if (path.endsWith('&page=2')) return [listedPr(127, b)];
    assert.fail(path);
  };
  const result = await resolveLinkedIssue({ ...discovery, api });
  assert.equal(result.close, false);
  assert.match(result.reason, /#127/);
  assert.ok(paths.some((path) => path.endsWith('&page=2')));
  const exempt = await resolveLinkedIssue({ ...discovery, api, getPullFiles: async () => [{ filename: 'docs/later.md' }] });
  assert.equal(exempt.close, true);
  assert.equal(exempt.pr.number, 125);
  assert.deepEqual(exempt.exempt, [127]);
});

test('resolveLinkedIssue：时间线只有普通引用时，按页查找已合并代码 PR', async () => {
  const pages = [];
  const api = async (path) => {
    if (path.includes('/timeline?')) return [{ event: 'referenced', commit_id: MERGED }];
    const url = new URL(path, 'https://api.github.com');
    assert.equal(url.pathname, '/repos/o/r/pulls');
    assert.equal(url.searchParams.get('state'), 'all');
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
  const newer = pr(127, { body: 'Relates to #123', changed_files: 1, merge_commit_sha: 'c'.repeat(40) });
  const api = async (path) => {
    if (path.includes('/timeline?')) return [crossReference(127)];
    if (path === '/repos/o/r/pulls/127') return newer;
    return [listedPr(127, newer), listedPr(125, { body: 'Relates to #123' })];
  };
  const included = await resolveLinkedIssue({ ...discovery, api, getPullFiles: async () => [{ filename: 'docs/new.md' }] });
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

test('唯一关联 PR 未包含时不允许以免部署豁免关单', async () => {
  const api = async (path) => path.includes('/timeline?') ? [] : [
    listedPr(127, { body: 'Relates to: #123', merge_commit_sha: 'c'.repeat(40), changed_files: 1 }),
  ];
  const result = await resolveLinkedIssue({ ...discovery, api, getPullFiles: async () => assert.fail('无已包含 PR 不应查询豁免') });
  assert.equal(result.close, false);
  assert.match(result.reason, /均不在本次部署提交内/);
});

test('部署评论写入期间新合并的运行时关联 PR 阻止自动或手动关单', async () => {
  for (const automatic of [true, false]) {
    const included = listedPr(125, { body: 'Relates to #123' });
    const late = pr(127, { body: 'Relates to: #123', changed_files: 1, merge_commit_sha: 'c'.repeat(40) });
    const writes = [];
    let commentPosted = false;
    let scans = 0;
    const api = async (path, { method = 'GET' } = {}) => {
      if (method === 'POST') {
        writes.push(method);
        commentPosted = true;
        return;
      }
      if (method === 'PATCH') {
        writes.push(method);
        return;
      }
      if (path.includes('/timeline?')) return [];
      if (path.includes('/pulls?state=all')) {
        scans++;
        return commentPosted ? [included, listedPr(127, late)] : [included];
      }
      if (path.endsWith('/pulls/127')) return late;
      if (path.endsWith('/issues/123')) return { number: 123, state: 'open', labels: [] };
      assert.fail(path);
    };
    const resolve = () => resolveLinkedIssue({ ...discovery, api });
    const initial = await resolve();
    assert.equal(initial.close, true);
    await api('/repos/o/r/issues/123/comments', { method: 'POST' });
    const result = await closeVerifiedIssue({ ...discovery, api, automatic, resolve });
    assert.equal(result.close, false);
    assert.match(result.reason, /#127/);
    assert.equal(scans, 2);
    assert.deepEqual(writes, ['POST']);
  }
});

test('部署关单按模式与最后读取的标签决定是否写入关闭', async () => {
  for (const [automatic, tagged, exempt, expected] of [
    [true, true, [], false], [true, true, [127], false], [true, false, [127], true],
    [false, true, [127], false], [false, true, [], true], [false, false, [127], true],
  ]) {
    const calls = [];
    const api = async (_path, options) => {
      calls.push(options?.method ?? 'GET');
      return { number: 123, state: 'open', labels: tagged ? [{ name: 'tri-agent:require-deploy' }] : [] };
    };
    const result = await closeVerifiedIssue({ ...discovery, api, automatic, resolve: async () => ({ close: true, exempt }) });
    assert.equal(result.close, expected);
    assert.deepEqual(calls, expected ? ['GET', 'PATCH'] : ['GET']);
  }
  for (const automatic of [true, false]) {
    const result = { close: true, exempt: [127] };
    await assert.rejects(() => closeVerifiedIssue({ ...discovery, automatic, resolve: async () => result, api: async (_path, options) => {
      assert.equal(options, undefined);
      return { number: 123, state: 'open', labels: [null] };
    } }), /标签列表无效/);
    await assert.rejects(() => closeVerifiedIssue({ ...discovery, automatic, resolve: async () => result, api: async (_path, options) => {
      assert.equal(options, undefined);
      throw new Error('标签读取失败');
    } }), /标签读取失败/);
  }
});

test('部署核验只接受本次人工发布的实际验收提交和归属', () => {
  const workflow = loadYaml(readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs['verify-issues'];
  assert.equal(job.steps[0].with.ref, '${{ github.sha }}');
  const step = job.steps.find((item) => item.name === '独立健康核验与精准关单');
  assert.equal(step.env.DEPLOYED_SHA, '${{ needs.deploy.outputs.accepted_sha }}');
  assert.equal(step.env.PREVIOUS_ACCEPTED_SHA, '${{ needs.deploy.outputs.previous_accepted_sha }}');
  assert.equal(step.env.RELEASE_OWNER, 'gha-${{ github.run_id }}-${{ github.run_attempt }}');
  assert.match(job.if, /accepted_sha == github.sha/);
  assert.match(job.if, /!inputs.skip_issue_close/);
  assert.doesNotMatch(job.if, /inputs.issue_numbers/);
  assert.equal(workflow.on.workflow_dispatch.inputs.skip_issue_close.default, false);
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

test('仍有通过正文关联的打开代码 PR 时不能关单', async () => {
  const api = async (path) => path.includes('/timeline?') ? [] : [
    listedPr(125, { body: 'Relates to #123' }),
    pr(126, { state: 'open', merged: false, merged_at: null, body: 'Relates to #123' }),
  ];
  const result = await resolveLinkedIssue({ ...discovery, api });
  assert.equal(result.close, false);
  assert.match(result.reason, /打开的关联 Code PR/);
});

test('确认关联完整后重新核验线上验收记录，旧运行不能写关单', async () => {
  let updated = false;
  await assert.rejects(() => closeVerifiedIssue({ ...discovery, automatic: false,
    resolve: async () => ({ close: true, exempt: [] }),
    verifyRelease: () => { throw new Error('本次验收记录失效'); },
    api: async (_path, { method } = {}) => {
      updated = method === 'PATCH';
      return { number: 123, state: 'open', labels: [] };
    },
  }), /验收记录失效/);
  assert.equal(updated, false);
});

test('resolveLinkedIssue 经真实 GitHubApi 适配器核验 deploy/deploy.env.example 双端模式、状态与起始 BOM', async () => {
  const envPath = 'deploy/deploy.env.example';
  const baseSha = 'd'.repeat(40);
  const headSha = 'e'.repeat(40);
  const commonSha = 'f'.repeat(40);
  const baseEnv = '# 说明\nPORT=3000\n# TOKEN=\n';
  const commentOnlyEnv = '# 更新说明\n\nPORT=3000\n# TOKEN=\n';
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const siblingA = pr(125, { body: 'Relates to #123' });
  const siblingB = pr(127, {
    body: 'Relates to #123',
    changed_files: 1,
    merge_commit_sha: 'c'.repeat(40),
    base: { ref: 'main', sha: baseSha, repo: { full_name: 'o/r' } },
    head: { ref: 'codex/env-comment', sha: headSha, repo: { full_name: 'o/r' } },
  });

  const runCase = async ({
    file = { filename: envPath, status: 'modified' },
    baseBytes = Buffer.from(baseEnv),
    headBytes = Buffer.from(commentOnlyEnv),
    modes = { [commonSha]: '100644', [headSha]: '100644' },
    treeTruncated = false,
    treeError = false,
  } = {}) => {
    const github = new GitHubApi({
      repo: 'o/r',
      token: 'fixture',
      async fetchImpl(urlString) {
        const url = new URL(urlString);
        if (url.pathname.includes('/timeline')) return new Response(JSON.stringify([crossReference(125)]), { status: 200 });
        if (url.pathname === '/repos/o/r/pulls/125') return new Response(JSON.stringify(siblingA), { status: 200 });
        if (url.pathname === '/repos/o/r/pulls/127') return new Response(JSON.stringify(siblingB), { status: 200 });
        if (url.pathname === '/repos/o/r/pulls') return new Response(JSON.stringify([listedPr(127, siblingB)]), { status: 200 });
        if (url.pathname.startsWith('/repos/o/r/compare/')) {
          return new Response(JSON.stringify({ merge_base_commit: { sha: commonSha } }), { status: 200 });
        }
        if (url.pathname.startsWith('/repos/o/r/git/commits/')) {
          if (treeError) return new Response(JSON.stringify({ message: 'commit fail' }), { status: 500 });
          const sha = url.pathname.slice('/repos/o/r/git/commits/'.length);
          return new Response(JSON.stringify({ tree: { sha } }), { status: 200 });
        }
        if (url.pathname.startsWith('/repos/o/r/git/trees/')) {
          if (treeError) return new Response(JSON.stringify({ message: 'tree fail' }), { status: 500 });
          if (treeTruncated) return new Response(JSON.stringify({ truncated: true, tree: [] }), { status: 200 });
          const sha = url.pathname.slice('/repos/o/r/git/trees/'.length);
          return new Response(JSON.stringify({
            truncated: false,
            tree: [{ path: envPath, type: 'blob', mode: modes[sha] || '100644' }],
          }), { status: 200 });
        }
        if (url.pathname === `/repos/o/r/contents/${envPath}`) {
          const ref = url.searchParams.get('ref');
          return new Response(ref === commonSha ? baseBytes : headBytes, { status: 200 });
        }
        return new Response(JSON.stringify({ message: `unexpected ${url.pathname}` }), { status: 404 });
      },
    });
    const api = (path, { method = 'GET', ...options } = {}) => github.request(method, path, options);
    return resolveLinkedIssue({
      ...discovery,
      api,
      getPullFiles: async () => [file],
    });
  };

  const allowed = await runCase();
  assert.equal(allowed.close, true);
  assert.deepEqual(allowed.exempt, [127]);

  for (const [label, opts] of [
    ['正向权限翻转 100644->100755', { headBytes: Buffer.from(baseEnv), modes: { [commonSha]: '100644', [headSha]: '100755' } }],
    ['反向权限翻转 100755->100644', { headBytes: Buffer.from(baseEnv), modes: { [commonSha]: '100755', [headSha]: '100644' } }],
    ['缺失 status', { file: { filename: envPath } }],
    ['树截断', { treeTruncated: true }],
    ['树读取失败', { treeError: true }],
    ['head 起始 BOM', { headBytes: Buffer.concat([bom, Buffer.from(commentOnlyEnv)]) }],
  ]) {
    const blocked = await runCase(opts);
    assert.equal(blocked.close, false, label);
    assert.match(blocked.reason, /#127/, label);
  }
});
