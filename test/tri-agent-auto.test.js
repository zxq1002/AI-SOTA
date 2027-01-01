import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { load as loadYaml } from 'js-yaml';

import { handleAutomation, mergeApprovedDesign, mergeApprovedPull, verifyDeployRange } from '../scripts/ci/tri-agent-auto.mjs';
import { classifyPull, codeAutoMergeScope, deployRules, isEnvCommentOnlyChange } from '../scripts/ci/tri-agent-delivery.mjs';
import { GitHubApi, GitHubApiError, renderManagedMarker } from '../scripts/ci/tri-agent-lib.mjs';

import { checkRunnerQueue } from '../scripts/ci/tri-agent-runner-queue.mjs';
import { notifyAutomation } from '../scripts/ci/tri-agent-notify.mjs';

const repo = 'zxq1002/AI-SOTA';
const repository = { full_name: repo };
const number = 131;
const prNumber = 135;
const branch = (kind) => `${kind}/issue-${number}-demo`;
const headSha = 'a'.repeat(40);
const mergeSha = 'b'.repeat(40);
const baseSha = 'c'.repeat(40);
const start = { action: 'opened', repository, issue: { number } };
const close = { action: 'closed', repository, pull_request: { number: prNumber, merged: true, base: { ref: 'main' } } };
const label = { name: 'tri-agent:start' };
const liteLabel = { name: 'tri-agent:lite' };
// 测试镜像构建时主干尚未换锁，派发用例应显式控制预检状态。
const matchedLock = () => ({ status: 0, stdout: '{"status":"MATCH"}' });

function testConfig() {
  return {
    require_design_paths: ['.github/', 'scripts/ci/', 'discuss/', 'deploy/', 'src/db/', 'src/db.js'],
    automation: {
      issue_to_design: { enabled: false, allowed_authors: ['zxq1002'], trigger_label: label.name },
      design_merge_to_code: { enabled: true, allowed_mergers: ['zxq1002'] },
      design_auto_merge: { enabled: false, allowed_approvers: ['zxq1002'] },
      code_merge_to_no_deploy_close: { enabled: false, allowed_mergers: ['zxq1002'] },
      code_merge_to_deploy: {
        enabled: false, allowed_mergers: ['zxq1002'],
        no_deploy_paths: ['docs/**', 'test/**', '.github/**', 'scripts/ci/**', 'README.md', 'CHANGELOG.md'],
        version_only_paths: ['package.json', 'package-lock.json'],
      },
    },
  };
}

function pull(phase, overrides = {}) {
  const ref = branch(phase === 'design' ? 'design' : 'feat');
  return {
    number: prNumber,
    merged: true,
    merged_by: { login: 'ZXQ1002' },
    merge_commit_sha: mergeSha,
    base: { ref: 'main', sha: baseSha, repo: repository },
    head: { ref, sha: headSha, repo: repository },
    changed_files: 1,
    body: renderManagedMarker({
      schema: 1, pr_number: prNumber, issue_number: number, phase, builder: 'opencode', branch: ref,
      plan_path: `docs/plans/issue-${number}-demo.md`,
    }),
    ...overrides,
  };
}

function fixture() {
  const config = testConfig();
  const calls = [];
  const comments = new Map();
  let commentId = 1000;
  const scenario = {
    config,
    calls,
    comments,
    closed: [],
    contents: new Map(),
    compareRequests: [],
    mergeBase: baseSha,
    mainSha: baseSha,
    issue: { number, state: 'open', user: { login: 'zxq1002' }, labels: [label] },
    pr: pull('code'),
    open: [],
    history: [],
    historyScans: 0,
    files: [{ filename: 'src/views/example.js' }],
    plan: null,
    statuses: [{ context: 'ci', state: 'success' }, { context: 'tri-agent-gate', state: 'success' }],
  };
  const api = {
    repo,
    async listIssueComments(id) {
      return comments.get(id) || [];
    },
    async getIssue(id) {
      assert.equal(id, number);
      return scenario.issue;
    },
    async getPull(id) {
      if (id === prNumber) return scenario.pr;
      return scenario.history.find((pr) => pr.number === id);
    },
    async getBranchHead(branch) {
      assert.equal(branch, 'main');
      if (scenario.mainReadFailed) throw new Error('模拟读取 main 失败');
      return scenario.mainSha;
    },
    async getCombinedStatus(sha) {
      assert.equal(sha, headSha);
      return { statuses: scenario.statuses };
    },
    async getPullFiles(id) {
      if (id === prNumber) return scenario.files;
      return scenario.history.find((pr) => pr.number === id)?.files;
    },
    async request(method, path, options) {
      if (method === 'DELETE') {
        const id = Number(path.split('/').at(-1));
        comments.set(prNumber, comments.get(prNumber).filter((row) => row.id !== id));
        return;
      }
      assert.equal(method, 'GET');
      const url = new URL(path, 'https://api.github.com');
      const page = Number(url.searchParams.get('page'));
      if (url.pathname === `/repos/${repo}/pulls`) {
        assert.equal(url.searchParams.get('base'), 'main');
        const state = url.searchParams.get('state');
        if (state === 'open') return scenario.open.slice((page - 1) * 100, page * 100);
        assert.equal(state, 'all');
        if (page === 1) {
          scenario.historyScans++;
          scenario.onHistoryScan?.();
        }
        return [...scenario.open.map((pr) => ({ ...pr, state: 'open' })), ...scenario.history].slice((page - 1) * 100, page * 100);
      }
      if (url.pathname.startsWith(`/repos/${repo}/compare/`)) {
        scenario.compareRequests.push(url.pathname);
        if (scenario.compareFailed) throw new Error('模拟无法查询共同祖先');
        return { merge_base_commit: { sha: scenario.mergeBase } };
      }
      if (url.pathname.startsWith(`/repos/${repo}/git/commits/`)) {
        if (scenario.treeError) throw new Error('模拟无法读取提交');
        const sha = url.pathname.slice(`/repos/${repo}/git/commits/`.length);
        return { tree: { sha } };
      }
      if (url.pathname.startsWith(`/repos/${repo}/git/trees/`)) {
        if (scenario.treeError) throw new Error('模拟无法读取树');
        const sha = url.pathname.slice(`/repos/${repo}/git/trees/`.length);
        if (scenario.treeTruncated) return { truncated: true, tree: [] };
        const mode = typeof scenario.treeMode === 'function' ? scenario.treeMode(sha) : (scenario.treeMode || '100644');
        return {
          truncated: false,
          tree: mode === null ? [] : [{ path: 'deploy/deploy.env.example', type: 'blob', mode }],
        };
      }
      if (url.pathname.startsWith(`/repos/${repo}/contents/`)) {
        assert.equal(options.accept, 'application/vnd.github.raw+json');
        const relPath = url.pathname.slice(`/repos/${repo}/contents/`.length);
        if (relPath === 'deploy/deploy.env.example') assert.equal(options.rawText, true);
        else assert.equal(options.rawText, undefined);
        const ref = url.searchParams.get('ref');
        const value = scenario.contents.has(`${ref}:${relPath}`)
          ? scenario.contents.get(`${ref}:${relPath}`)
          : scenario.contents.get(`${ref}:${url.pathname.split('/').at(-1)}`);
        if (value === undefined) throw new Error('模拟文件无法读取');
        return value;
      }
      const match = /^\/repos\/zxq1002\/AI-SOTA\/issues\/(\d+)\/comments$/.exec(url.pathname);
      assert.ok(match, path);
      return (comments.get(Number(match[1])) || []).slice((page - 1) * 100, page * 100);
    },
    async commentIssue(id, body) {
      const row = { id: ++commentId, body, user: { login: 'github-actions[bot]', type: 'Bot' } };
      comments.set(id, [...(comments.get(id) || []), row]);
      scenario.onComment?.(body);
      return row;
    },
    async closeIssue(id) {
      assert.equal(id, number);
      if (scenario.closeFailed) throw new Error('模拟关单失败');
      scenario.closed.push(id);
      scenario.issue.state = 'closed';
    },
    async dispatchWorkflow(workflow, ref, inputs) {
      calls.push({ workflow, ref, inputs });
      if (scenario.dispatchFailed) throw scenario.dispatchFailed instanceof Error ? scenario.dispatchFailed : new Error('模拟派发响应丢失');
    },
  };
  scenario.run = (event = start, eventName = event.issue ? 'issues' : 'pull_request_target', options = {}) => handleAutomation({
    api, config, eventName, event, findPlan: () => scenario.plan, runLockCheck: matchedLock, ...options,
  });
  scenario.api = api;
  scenario.enable = (step) => { config.automation[step].enabled = true; };
  return scenario;
}

test('关闭节点与总闸均不产生写操作', async () => {
  const f = fixture();
  assert.match((await f.run()).message, /未启用/);
  assert.match((await f.run(close)).message, /未启用/);
  f.config.automation.design_merge_to_code.enabled = false;
  f.pr = pull('design');
  assert.match((await f.run(close)).message, /未启用/);

  for (const step of Object.keys(f.config.automation)) f.enable(step);
  for (const [phase, event] of [['code', start], ['design', close], ['code', close]]) {
    f.pr = pull(phase);
    assert.match((await f.run(event, undefined, { paused: true })).message, /TRI_AGENT_AUTO_PAUSED=true/);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.comments.size, 0);
});

test('Issue 接力核对当前作者、标签和已有 PR，分页覆盖所有流水线分支前缀', async () => {
  const f = fixture();
  f.enable('issue_to_design');
  f.issue.user.login = 'outsider';
  assert.match((await f.run()).message, /作者/);
  f.issue.user.login = 'ZXQ1002';
  f.issue.labels = [];
  assert.match((await f.run()).message, /没有启动标签/);
  f.issue.labels = [label];
  const unrelated = { ...start, action: 'labeled', label: { name: 'other-label' } };
  assert.match((await f.run(unrelated)).message, /未命中/);
  for (const kind of ['design', 'feat', 'fix']) {
    f.open = [
      ...Array.from({ length: 100 }, (_, i) => ({ head: { ref: `feat/issue-${i + 200}-other`, repo: repository } })),
      { head: { ref: branch(kind), repo: repository }, body: '' },
    ];
    assert.match((await f.run()).message, /已有方案或打开/);
  }
  f.open = [{ head: { ref: branch('feat'), repo: { full_name: 'external/fork' } } }];
  f.plan = 'docs/plans/issue-131-demo.md';
  assert.match((await f.run()).message, /已有方案/);
  f.plan = null;
  assert.equal(f.calls.length, 0);
  assert.equal((await f.run(start)).outcome, 'dispatched');
  assert.deepEqual(f.calls, [{ workflow: 'tri-agent-dev.yml', ref: 'main', inputs: { issue_number: '131', action: 'draft_design' } }]);
  assert.match((await f.run({ ...start, action: 'labeled', label })).message, /已登记/);
  assert.equal(f.calls.length, 1);
});

test('轻量通道由 tri-agent:lite 标签决定，正文提示与旧开关不生效', async () => {
  // 仅 tri-agent:start：即使正文含旧提示、配置残留旧开关，仍走标准方案。
  {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.body = '### 建议起始阶段\r\n\r\n需求已明确，可直接开发\r\n';
    f.config.automation.issue_to_design.respect_skip_design_hint = true;
    assert.equal((await f.run()).outcome, 'dispatched');
    assert.deepEqual(f.calls[0].inputs, { issue_number: '131', action: 'draft_design' });
  }
  // tri-agent:start + tri-agent:lite：轻量开发。
  {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels = [label, liteLabel];
    assert.equal((await f.run()).outcome, 'dispatched');
    assert.deepEqual(f.calls[0].inputs, { issue_number: '131', action: 'implement_code', skip_design: 'true' });
  }
  // 仅 tri-agent:lite（opened）：不派发、不登记。
  {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels = [liteLabel];
    const result = await f.run();
    assert.equal(result.outcome, 'skipped');
    assert.match(result.message, /没有启动标签/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.size, 0);
  }
  // 仅 tri-agent:lite（labeled）：事件预筛即跳过。
  {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels = [liteLabel];
    const result = await f.run({ ...start, action: 'labeled', label: liteLabel });
    assert.equal(result.outcome, 'skipped');
    assert.match(result.message, /仅 tri-agent:lite/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.size, 0);
  }
  // 大小写变体不命中轻量。
  {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels = [label, { name: 'Tri-Agent:Lite' }];
    await f.run();
    assert.equal(f.calls[0].inputs.action, 'draft_design');
  }
  // 事件载荷过期：getIssue 实时标签为双标签时按实时状态走轻量。
  {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels = [label, liteLabel];
    await f.run({ ...start, issue: { number, labels: [label] } });
    assert.deepEqual(f.calls[0].inputs, { issue_number: '131', action: 'implement_code', skip_design: 'true' });
  }
  // 登记后补打 lite 不改道、不重派。
  {
    const f = fixture();
    f.enable('issue_to_design');
    await f.run();
    assert.equal(f.calls[0].inputs.action, 'draft_design');
    f.issue.labels = [label, liteLabel];
    assert.match((await f.run({ ...start, action: 'labeled', label: liteLabel })).message, /仅 tri-agent:lite/);
    assert.match((await f.run({ ...start, action: 'labeled', label })).message, /已登记/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].inputs.action, 'draft_design');
  }
});

test('启动标签配置、Issue 标签结构与 require_design_paths 异常时 Fail-Safe', async () => {
  for (const value of [undefined, '', ' enhancement ', 'enhancement', 'Tri-Agent:Start', 'tri-agent:lite']) {
    const f = fixture();
    f.enable('issue_to_design');
    if (value === undefined) delete f.config.automation.issue_to_design.trigger_label;
    else f.config.automation.issue_to_design.trigger_label = value;
    const result = await f.run();
    assert.equal(result.outcome, 'skipped');
    assert.match(result.message, /启动标签配置缺失或无效/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.size, 0);
  }

  for (const labels of [[null], [{ name: 1 }], 'tri-agent:start']) {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels = labels;
    const result = await f.run();
    assert.match(result.message, /标签列表无效/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.size, 0);
  }

  const invalidRules = [undefined, [], ['src/db..js'], ['../discuss/'], ['src/db/**'], ['discuss/**'], ['deploy/*'],
    ['discuss'], ['deploy'], ['src/db'], ['.github'], ['src/db.js/'], ['/discuss/'], ['discuss\\']];
  for (const rules of invalidRules) {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels = [label, liteLabel];
    if (rules === undefined) delete f.config.require_design_paths;
    else f.config.require_design_paths = rules;
    const result = await f.run();
    assert.equal(result.outcome, 'skipped');
    assert.match(result.message, /require_design_paths/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.size, 0);
  }
});

test('代码派发前预检：手动合并、自动合并与轻量通道按来源和锁状态去重，修锁后可重新接力', async () => {
  for (const mode of ['manual', 'auto', 'lite']) {
    const f = mode === 'auto' ? designFixture() : fixture();
    const lite = mode === 'lite';
    const source = lite ? number : prNumber;
    if (lite) {
      f.enable('issue_to_design');
      f.issue.labels.push(liteLabel);
    } else if (mode === 'manual') {
      f.pr = pull('design');
      f.plan = 'docs/plans/issue-131-demo.md';
    }
    const notices = [];
    let runId = 100;
    const alert = (kind, pr, sha, issue, options) => notifyAutomation({
      api: f.api, kind, pr, sha, issue, ...options, runId: ++runId,
      notifier: { send: async ({ content }) => notices.push(content) },
    });
    const run = (runLockCheck) => mode === 'auto'
      ? f.merge({ runLockCheck, alert })
      : f.run(lite ? start : close, undefined, { runLockCheck, alert });
    const stale = (main, lock) => () => ({
      status: 2,
      stdout: JSON.stringify({ status: 'DEPENDENCY_MISMATCH', reason: 'lock_behind_main',
        main_deps_hash: main.repeat(64), lock_deps_hash: lock.repeat(64) }),
    });
    for (const [main, lock] of [['a', 'b'], ['a', 'b'], ['c', 'b'], ['c', 'd']]) {
      const result = await run(stale(main, lock));
      assert.equal(result.outcome, 'skipped');
      assert.match(result.message, /lock_behind_main/);
    }
    assert.equal(f.calls.length, 0);
    const comments = f.comments.get(source).map((row) => row.body);
    assert.ok(!comments.some((body) => body.startsWith('<!-- tri-agent-auto:design_merge_to_code')
      || body.startsWith('<!-- tri-agent-auto:issue_to_design')));
    const warnings = comments.filter((body) => body.startsWith('<!-- tri-agent-alert:builder_deps_lock_blocked:'));
    assert.equal(warnings.length, 3);
    assert.equal(notices.length, 3);
    for (const text of [warnings[0], notices[0]]) {
      assert.match(text, /lock_behind_main/);
      assert.match(text, /test-image\.lock.*独立 PR/);
      assert.match(text, /gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=131/);
      assert.equal(text.includes('-f skip_design=true'), lite);
    }
    let argv;
    const ok = await run((...args) => { argv = args; return matchedLock(); });
    assert.equal(ok.outcome, 'dispatched');
    assert.deepEqual(argv.slice(0, 2), ['python3', ['scripts/ci/check-builder-test-lock.py', '--workdir', '.',
      '--main-ref', 'HEAD', '--fingerprint-script', 'scripts/builder-test/fingerprint.py']]);
    assert.match((await run(stale('a', 'b'))).message, /已登记/);
    assert.equal(f.calls.length, 1);
    if (mode === 'auto') assert.equal(f.merges.length, 1);
  }
});

test('锁缺失、损坏、脚本异常或退出码与 MATCH 不一致时不登记、不派发，不泄露诊断正文', async () => {
  for (const [runLockCheck, expected] of [
    [() => ({ status: 3, stdout: '', stderr: '/private/secret' }), 'lock_unavailable'],
    [() => ({ status: 3, stdout: '{"status":"LOCK_UNAVAILABLE","reason":"invalid_lockfile: /private/secret"}' }), 'invalid_lockfile'],
    [() => ({ status: 0, stdout: '{"status":"DEPENDENCY_MISMATCH","main_deps_hash":"/private/secret"}' }), 'dependency_mismatch'],
    [() => ({ status: 0, stdout: 'not JSON' }), 'preflight_error'],
    [() => ({ status: 0, stdout: '{}' }), 'preflight_error'],
    [() => ({ ...matchedLock(), status: 1 }), 'preflight_error'],
    [() => ({ ...matchedLock(), error: new Error('/private/secret') }), 'preflight_error'],
    [() => { throw new Error('/private/secret'); }, 'preflight_error'],
  ]) {
    const f = fixture();
    f.enable('issue_to_design');
    f.issue.labels.push(liteLabel);
    const alert = (kind, pr, sha, issue, options) => notifyAutomation({
      api: f.api, kind, pr, sha, issue, ...options, notifier: null,
    });
    const result = await f.run(start, 'issues', { runLockCheck, alert });
    assert.equal(result.outcome, 'skipped');
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.get(number).length, 1);
    const body = f.comments.get(number)[0].body;
    assert.ok(body.includes('原因：`' + expected + '`'));
    assert.doesNotMatch(result.message + body, /private|secret|tri-agent-auto:/);
  }
});

test('普通设计派发不读取自测依赖锁', async () => {
  const f = fixture();
  f.enable('issue_to_design');
  const runLockCheck = () => { throw new Error('设计阶段不应执行预检'); };
  assert.equal((await f.run(start, 'issues', { runLockCheck })).outcome, 'dispatched');
  assert.equal(f.calls[0].inputs.action, 'draft_design');
});

test('Design → Code 核对已合并方案、实际合并者及 head 双绿，已有代码 PR 或重放时跳过', async () => {
  const f = fixture();
  f.pr = pull('design');
  f.pr.merged_by.login = 'outsider';
  assert.match((await f.run(close)).message, /白名单/);
  f.pr.merged_by.login = 'zxq1002';
  f.statuses[1].state = 'pending';
  assert.match((await f.run(close)).message, /双审门禁/);
  f.statuses[1].state = 'success';
  assert.match((await f.run(close)).message, /尚无对应方案/);
  f.plan = 'docs/plans/issue-131-demo.md';
  f.open = [{ head: { ref: branch('fix'), repo: repository } }];
  assert.match((await f.run(close)).message, /已有打开的代码 PR/);
  f.open = [];
  // 人工评论无法伪造自动接力登记，真实登记后重放跳过。
  f.comments.set(prNumber, [{
    body: '<!-- tri-agent-auto:design_merge_to_code -->\n模拟人工留言', user: { login: 'zxq1002', type: 'User' },
  }]);
  assert.equal((await f.run(close)).outcome, 'dispatched');
  assert.deepEqual(f.calls, [{ workflow: 'tri-agent-dev.yml', ref: 'main', inputs: { issue_number: '131', action: 'implement_code' } }]);
  assert.match((await f.run(close)).message, /已登记/);
  assert.equal(f.calls.length, 1);
});

test('派发响应不明时保留登记，重复事件不会再创建运行', async () => {
  const f = fixture();
  f.pr = pull('design');
  f.plan = 'docs/plans/issue-131-demo.md';
  f.dispatchFailed = true;
  await assert.rejects(() => f.run(close), /模拟派发响应丢失/);
  f.dispatchFailed = false;
  assert.match((await f.run(close)).message, /已登记/);
  assert.equal(f.calls.length, 1);
});

test('只处理本仓合并到 main 的有效纳管 PR，不采信事件中的合并者或标记作为授权', async () => {
  const f = fixture();
  f.enable('code_merge_to_deploy');
  for (const pr of [
    pull('code', { body: '', head: { ref: 'codex/normal', sha: headSha, repo: repository } }),
    pull('code', { body: '<!-- tri-agent-managed\n{bad} -->' }),
    pull('code', { merged: false }),
    pull('code', { base: { ref: 'dev', repo: repository } }),
    pull('code', { merged_by: { login: 'outsider' } }),
    pull('code', { head: { ref: branch('feat'), sha: headSha, repo: { full_name: 'user/fork' } } }),
  ]) {
    f.pr = pr;
    assert.equal((await f.run({ ...close, sender: { login: 'zxq1002' } })).outcome, 'skipped');
  }
  f.pr = pull('code');
  assert.equal((await f.run(close, 'pull_request')).outcome, 'skipped');
  assert.equal((await f.run({ ...close, pull_request: { ...close.pull_request, merged: false } })).outcome, 'skipped');
  assert.deepEqual(f.calls, []);
  assert.equal(f.comments.size, 0);
});

test('即使误启用 code_merge_to_deploy 也不向 deploy.yml 派发 auto_merge_sha，仅写一次人工部署提示', async () => {
  const f = fixture();
  f.enable('code_merge_to_deploy');
  const first = await f.run(close);
  assert.equal(first.outcome, 'skipped');
  assert.match(first.message, /已停用自动部署.*人工部署/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.comments.get(number).length, 1);
  assert.match(f.comments.get(number)[0].body, /已跳过自动部署/);
  assert.match(f.comments.get(number)[0].body, /择机手动部署/);

  const replay = await f.run(close);
  assert.equal(replay.outcome, 'skipped');
  assert.equal(f.calls.length, 0);
  assert.equal(f.comments.get(number).length, 1);
});

test('自动部署拦截高风险路径、改名与不完整的文件清单，人工提示只写一次', async () => {
  for (const path of ['discuss/worker.py', 'deploy', 'deploy/deploy.sh', 'src/db/migration.js', 'src/db.js', 'scripts/ci/check-deploy-maintenance.mjs']) {
    const f = fixture();
    f.enable('code_merge_to_deploy');
    f.files = [{ filename: path }];
    assert.match((await f.run(close)).message, /高风险路径/);
    f.files = [{ filename: 'moved.js', previous_filename: path }];
    assert.match((await f.run(close)).message, /高风险路径/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.get(number).length, 1);
    assert.match(f.comments.get(number)[0].body, /择机手动部署/);
  }
  const f = fixture();
  f.enable('code_merge_to_deploy');
  f.pr.changed_files = 2;
  await assert.rejects(() => f.run(close), /完整 PR 文件清单/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.comments.size, 0);
});

test('部署分类按新旧路径及 PR 全部文件取最高优先级（运行时变更保留人工部署不派发）', async () => {
  for (const [files, expected] of [
    [[{ previous_filename: 'docs/x', filename: 'src/x' }], 'skipped'],
    [[{ previous_filename: 'src/db/x', filename: 'docs/x' }], 'skipped'],
    [[{ previous_filename: 'src/db/x', filename: 'src/y' }], 'skipped'],
    [[{ previous_filename: 'docs/x', filename: 'docs/y' }], 'closed'],
    [[{ filename: '.github/workflows/x.yml' }, { filename: 'scripts/ci/x.mjs' }, { filename: 'test/x.js' }], 'closed'],
    [[{ filename: 'docs/x' }, { filename: 'public/x' }, { filename: 'discuss/x' }], 'skipped'],
    [[{ filename: 'public/x' }, { filename: 'README.md' }], 'skipped'],
    [[{ filename: 'new/place.js' }], 'skipped'],
    [[{ filename: 'Dockerfile' }], 'skipped'],
    [[{ filename: 'scripts/check-claude-hook.py' }], 'skipped'],
    [[{ filename: 'scripts/check-public-url.mjs' }], 'skipped'],
    [[{ filename: 'scripts/ci/x.mjs' }, { filename: 'scripts/ci/check-deploy-maintenance.mjs' }], 'skipped'],
  ]) {
    const f = fixture();
    f.enable('code_merge_to_deploy');
    f.enable('code_merge_to_no_deploy_close');
    f.files = files;
    f.pr.changed_files = files.length;
    assert.equal((await f.run(close)).outcome, expected, JSON.stringify(files));
    assert.deepEqual(f.calls, []);
    assert.equal(f.closed.length, Number(expected === 'closed'));
  }
});

test('仅两个包清单的自身版本变化免部署，依赖、脚本、改名和读取失败保留人工部署', async () => {
  const old = { version: '1.49.2', scripts: { start: 'node src/server.js' }, dependencies: { fastify: '^5' } };
  const next = { ...old, version: '1.49.3' };
  const lock = { version: old.version, packages: { '': { ...old }, 'node_modules/fastify': { version: '5.0.0' } } };
  const newLock = { ...lock, version: next.version, packages: { ...lock.packages, '': next } };
  for (const [path, before, after, status, outcome] of [
    ['package.json', old, next, 'modified', 'closed'],
    ['package-lock.json', lock, newLock, 'modified', 'closed'],
    ['package.json', old, { ...next, dependencies: { fastify: '^6' } }, 'modified', 'skipped'],
    ['package.json', old, { ...next, scripts: {} }, 'modified', 'skipped'],
    ['package.json', old, undefined, 'modified', 'skipped'],
    ['package.json', old, '{', 'modified', 'skipped'],
    ['package.json', old, { ...next, version: null }, 'modified', 'skipped'],
    ['package.json', old, next, 'removed', 'skipped'],
    ['package.json', old, next, 'renamed', 'skipped'],
    ['package-lock.json', lock, { ...newLock, packages: { ...newLock.packages, '': {} } }, 'modified', 'skipped'],
  ]) {
    const f = fixture();
    f.enable('code_merge_to_deploy');
    f.enable('code_merge_to_no_deploy_close');
    f.files = [{ filename: 'docs/x' }, { filename: path, status, ...(status === 'renamed' ? { previous_filename: 'docs/old' } : {}) }];
    f.pr.changed_files = f.files.length;
    f.contents.set(`${baseSha}:${path}`, before);
    f.contents.set(`${headSha}:${path}`, after);
    assert.equal((await f.run(close)).outcome, outcome, `${path} ${status} ${JSON.stringify(after)}`);
    assert.deepEqual(f.calls, []);
    assert.equal(f.closed.length, Number(outcome === 'closed'));
  }
});

test('包清单以 PR 共同祖先为基准，分叉后两侧独立升级同一依赖仍保留人工部署', async () => {
  const commonSha = 'd'.repeat(40);
  const original = { version: '1.49.1', dependencies: { fastify: '^5' } };
  const upgraded = { version: '1.49.2', dependencies: { fastify: '^6' } };
  for (const [mergeBase, failure] of [[commonSha, false], [undefined, false], [headSha, false], [commonSha, true]]) {
    const f = fixture();
    f.enable('code_merge_to_deploy');
    f.files = [{ filename: 'docs/x.md' }, { filename: 'package.json', status: 'modified' }];
    f.pr.changed_files = f.files.length;
    f.mergeBase = mergeBase;
    f.compareFailed = failure;
    f.contents.set(`${commonSha}:package.json`, original);
    f.contents.set(`${baseSha}:package.json`, upgraded);
    f.contents.set(`${headSha}:package.json`, { ...upgraded, version: '1.49.3' });
    assert.equal((await f.run(close)).outcome, 'skipped');
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.compareRequests, [`/repos/${repo}/compare/${baseSha}...${headSha}`]);
    assert.deepEqual(f.closed, []);
  }
});

test('免部署关单保留双绿与其他打开 PR 检查，失败重投不重复评论', async () => {
  const f = fixture();
  f.enable('code_merge_to_no_deploy_close');
  f.files = [{ filename: 'docs/x' }];
  f.statuses[1].state = 'failure';
  assert.match((await f.run(close)).message, /缺少 CI 或双审/);
  assert.equal(f.comments.size, 0);
  f.statuses[1].state = 'success';
  f.open = [f.pr, pull('design', { number: prNumber + 1 })];
  assert.match((await f.run(close)).message, /其他打开/);
  f.open = [f.pr, pull('code', { number: prNumber + 2, body: `Relates to: #${number}`, head: { ref: 'codex/manual', repo: repository } })];
  assert.match((await f.run(close)).message, /其他打开/);
  assert.equal(f.comments.get(number).length, 1);
  assert.deepEqual(f.closed, []);
  f.open = [f.pr];
  f.closeFailed = true;
  await assert.rejects(() => f.run(close), /模拟关单失败/);
  assert.equal(f.comments.get(number).length, 2);
  f.closeFailed = false;
  assert.equal((await f.run(close)).outcome, 'closed');
  assert.equal((await f.run(close)).outcome, 'skipped');
  assert.equal(f.comments.get(number).length, 2);
  assert.deepEqual(f.closed, [number]);
  assert.deepEqual(f.calls, []);
});

test('require-deploy 标签仅将免部署变更转为人工部署', async () => {
  const f = fixture();
  f.enable('code_merge_to_deploy');
  f.enable('code_merge_to_no_deploy_close');
  f.issue.labels.push({ name: 'tri-agent:require-deploy' });
  f.files = [{ filename: 'scripts/ci/verify-deploy-issues.mjs' }];
  assert.match((await f.run(close)).message, /tri-agent:require-deploy/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.closed, []);
  assert.equal(f.comments.get(number).length, 1);
  f.files = [{ filename: 'src/views/example.js' }];
  assert.equal((await f.run(close)).outcome, 'skipped');
  assert.deepEqual(f.calls, []);
});

function sibling({ fork = false, files = ['src/app.js'], related = number } = {}) {
  return pull('code', {
    number: prNumber + 1, state: 'closed', merged_at: '2026-12-03T00:00:00Z',
    body: `Relates to: #${related}`,
    head: { ref: 'codex/runtime', sha: headSha, repo: fork ? { full_name: 'other/fork' } : repository },
    changed_files: files.length, files: files.map((filename) => ({ filename })),
  });
}

test('免部署关单复查已合并兄弟 PR，按正文关联保留 fork 的运行时义务', async () => {
  for (const [prior, expected] of [
    [sibling(), 'skipped'], [sibling({ fork: true }), 'skipped'],
    [sibling({ files: ['docs/notes.md'] }), 'closed'],
    [sibling({ related: number * 10 }), 'closed'],
    [{ ...sibling(), merged_at: null }, 'closed'],
    [{ ...sibling(), changed_files: 2 }, 'skipped'],
  ]) {
    const f = fixture();
    f.enable('code_merge_to_no_deploy_close');
    f.files = [{ filename: 'docs/new.md' }];
    f.history = [prior];
    assert.equal((await f.run(close)).outcome, expected);
    assert.equal(f.closed.length, Number(expected === 'closed'));
    assert.equal(f.historyScans, expected === 'closed' ? 2 : 1);
  }
});

test('免部署关单的最终复核拦截运行中新增的标签、打开 PR 与刚合并的 fork PR', async () => {
  for (const [change, expectedMarker] of [
    [(f) => f.issue.labels.push({ name: 'tri-agent:require-deploy' }), 'manual-deploy'],
    [(f) => f.open.push(sibling()), 'no-deploy-deferred'],
    [(f) => f.history.push(sibling({ fork: true })), 'no-deploy-deferred'],
  ]) {
    const f = fixture();
    f.enable('code_merge_to_no_deploy_close');
    f.files = [{ filename: 'docs/new.md' }];
    f.onComment = (body) => { if (body.includes('no-deploy-close')) change(f); };
    assert.equal((await f.run(close)).outcome, 'skipped');
    assert.equal(f.historyScans, 2);
    assert.equal(f.closed.length, 0);
    assert.match(f.comments.get(number).at(-1).body, new RegExp(expectedMarker));
  }
});

test('免部署关单：维护者预核验段存在未勾选项时保持打开并回写提示，无标记/已勾选/其他段复选框不阻断', async () => {
  const pending = fixture();
  pending.enable('code_merge_to_no_deploy_close');
  pending.files = [{ filename: 'docs/new.md' }];
  pending.issue.body = [
    '## 验收条件',
    '- [ ] 普通验收项（非人工核验段）',
    '',
    '### 维护者预核验（仅无法由 CI 完成的项目）',
    '- [ ] 在生产环境核对 320px 页脚',
    '- [x] 已完成项',
  ].join('\n');
  const held = await pending.run(close);
  assert.equal(held.outcome, 'skipped');
  assert.match(held.message, /未确认人工核验项/);
  assert.deepEqual(pending.closed, []);
  const holdComment = pending.comments.get(number);
  assert.equal(holdComment.length, 1);
  assert.match(holdComment[0].body, /manual-verification-pending/);
  assert.match(holdComment[0].body, /在生产环境核对 320px 页脚/);
  assert.ok(!holdComment[0].body.includes('no-deploy-close'));

  for (const body of [
    '### 维护者预核验（仅无法由 CI 完成的项目）\n- [x] 在生产环境核对 320px 页脚\n',
    '### 维护者预核验（仅无法由 CI 完成的项目）\n无\n',
    '## 验收条件\n- [ ] 普通验收项\n',
  ]) {
    const f = fixture();
    f.enable('code_merge_to_no_deploy_close');
    f.files = [{ filename: 'docs/new.md' }];
    f.issue.body = body;
    assert.equal((await f.run(close)).outcome, 'closed', body);
    assert.deepEqual(f.closed, [number]);
  }
});

test('免部署关单：首次评论后新增未确认人工核验项时最终复核保持打开', async () => {
  const f = fixture();
  f.enable('code_merge_to_no_deploy_close');
  f.files = [{ filename: 'docs/new.md' }];
  f.onComment = (body) => {
    if (body.includes('no-deploy-close')) {
      f.issue.body = '### 维护者预核验（仅无法由 CI 完成的项目）\n- [ ] 后补人工核验项\n';
    }
  };
  const result = await f.run(close);
  assert.equal(result.outcome, 'skipped');
  assert.deepEqual(f.closed, []);
  assert.match(f.comments.get(number).at(-1).body, /manual-verification-pending/);
  assert.match(f.comments.get(number).at(-1).body, /后补人工核验项/);
});

test('免部署关单评论前复核覆盖标签，重复分页响应不会关单', async () => {
  const f = fixture();
  f.enable('code_merge_to_no_deploy_close');
  f.files = [{ filename: 'docs/new.md' }];
  f.onHistoryScan = () => { f.issue.labels.push({ name: 'tri-agent:require-deploy' }); };
  assert.equal((await f.run(close)).outcome, 'skipped');
  assert.equal(f.closed.length, 0);
  assert.match(f.comments.get(number)[0].body, /manual-deploy/);
  const duplicate = fixture();
  duplicate.enable('code_merge_to_no_deploy_close');
  duplicate.files = f.files;
  duplicate.history = [sibling(), sibling()];
  await assert.rejects(() => duplicate.run(close), /重复条目/);
  assert.equal(duplicate.closed.length, 0);
  assert.equal(duplicate.comments.size, 0);
});

test('免部署和自动部署分别受各自开关控制，关单前再核对目标和门禁', async () => {
  const f = fixture();
  // 默认双关闭时直接快速跳过，零写评论、零派发
  const bothDisabled = await f.run(close);
  assert.equal(bothDisabled.outcome, 'skipped');
  assert.match(bothDisabled.message, /未启用/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.comments.size, 0);

  f.enable('code_merge_to_deploy');
  f.files = [{ filename: 'docs/notes.md' }];
  assert.match((await f.run(close)).message, /免部署关单未启用/);
  f.config.automation.code_merge_to_deploy.enabled = false;
  f.enable('code_merge_to_no_deploy_close');
  f.files = [{ filename: 'src/server.js' }];
  assert.match((await f.run(close)).message, /仅支持人工触发/);
  assert.deepEqual(f.calls, []);
  f.files = [{ filename: 'docs/notes.md' }];
  f.onComment = () => { f.statuses[1].state = 'pending'; };
  assert.match((await f.run(close)).message, /门禁已变化/);
  assert.deepEqual(f.closed, []);
  f.statuses[1].state = 'success';
  assert.equal((await f.run(close)).outcome, 'closed');
  assert.equal(f.comments.get(number).length, 1);
});

function designFixture() {
  const f = fixture();
  f.enable('design_auto_merge');
  f.pr = pull('design', { state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean' });
  const plan = `docs/plans/issue-${number}-demo.md`;
  f.files = [{ filename: plan, status: 'added' }];
  f.approvals = [{ id: 1, body: '/tri-agent auto-merge-design', user: { type: 'User', login: 'ZXQ1002' } }];
  f.comments.set(number, f.approvals);
  f.merges = [];
  f.alerts = [];
  f.api.hasNormalFile = async (path, sha) => path === plan && [headSha, mergeSha].includes(sha) && !f.invalidFile;
  f.api.findReceipt = async ({ reviewer, minRunId, minRunAttempt }) => {
    f.onReceipt?.({ reviewer, minRunId, minRunAttempt });
    if (f.missing === reviewer) return { ok: false, reason: '回执缺失' };
    return { ok: true,
      receipt: { verdict: f.blocked === reviewer ? 'REVISE' : 'APPROVE', blocking: f.blocked === reviewer ? [{}] : [] },
      artifact: { created_at: '2026-12-03T00:00:00Z' } };
  };
  f.api.squashPull = async (pr, sha, issue) => {
    f.merges.push({ pr, sha, issue });
    f.pr = { ...f.pr, merged: true, state: 'closed', merged_by: { type: 'Bot', login: 'github-actions[bot]' } };
    return { merged: true, sha: mergeSha };
  };
  f.merge = (overrides = {}) => mergeApprovedDesign({
    runLockCheck: matchedLock, api: f.api, config: f.config, prNumber, sha: headSha, alert: async (...args) => f.alerts.push(args), ...overrides,
  });
  return f;
}

test('设计合并接受任一双绿完成顺序，也支持晚授权，并按实际记录只接力一次', async () => {
  for (const firstCheck of [0, 1, null]) {
    const f = designFixture();
    if (firstCheck === null) {
      f.comments.set(number, []);
      assert.match((await f.merge()).message, /缺少维护者授权/);
      f.comments.set(number, f.approvals);
    } else {
      f.statuses[firstCheck].state = 'pending';
      assert.match((await f.merge()).message, /尚未取得双绿/);
      f.statuses[firstCheck].state = 'success';
    }
    assert.equal((await f.merge()).outcome, 'dispatched');
    assert.deepEqual(f.merges, [{ pr: prNumber, sha: headSha, issue: number }]);
    assert.match((await f.merge()).message, /已登记/);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].inputs, { action: 'implement_code', issue_number: String(number) });
  }
});

test('设计合并拒绝伪造授权、改名、草稿、丢失回执、例外放行和冲突', async () => {
  for (const change of [
    (f) => f.approvals[0].user.type = 'Bot',
    (f) => f.approvals.push({ ...f.approvals[0], id: 2, body: '/tri-agent hold-design' }),
    (f) => f.pr.draft = true,
    (f) => f.pr.changed_files = 2,
    (f) => f.files[0].previous_filename = 'src/server.js',
    (f) => f.invalidFile = true,
    (f) => f.missing = 'codex',
    (f) => {
      f.blocked = 'codex';
      f.config.gate = { design_maintainer_override: { enabled: true, allowed_approvers: ['zxq1002'] } };
      f.comments.set(prNumber, [{
        id: 2, user: { login: 'zxq1002', type: 'User' },
        body: `/tri-agent converge ${headSha} 有风险已记录`, created_at: '2026-12-03T00:00:02Z',
      }]);
    },
    (f) => { f.pr.mergeable_state = 'dirty'; },
  ]) {
    const f = designFixture();
    change(f);
    assert.equal((await f.merge()).outcome, 'skipped');
    assert.deepEqual(f.merges, []);
    assert.deepEqual(f.calls, []);
    if (f.pr.mergeable_state === 'dirty') assert.equal(f.alerts[0][0], 'merge_conflict');
  }
});

test('设计合并在合并前再次核对 HEAD、重新 pending 的同一 SHA 和授权', async () => {
  for (const change of [
    (f) => f.pr.head = { ...f.pr.head, sha: mergeSha },
    (f) => f.statuses[1].state = 'pending',
    (f) => f.comments.set(number, []),
  ]) {
    const f = designFixture();
    f.onComment = () => change(f);
    assert.match((await f.merge()).message, /已变化/);
    assert.deepEqual(f.merges, []);
  }
});

test('设计自动合并保持开发接力开关依赖，任一关闭都不写入', async () => {
  for (const setting of ['design_auto_merge', 'design_merge_to_code']) {
    const f = designFixture();
    f.config.automation[setting].enabled = false;
    assert.match((await f.merge()).message, /自动合并/);
    assert.equal(f.merges.length, 0);
    assert.equal(f.calls.length, 0);
    assert.equal(f.comments.has(prNumber), false);
  }
});

test('两次合并性检查均有界等待，未知到可合并后按原 SHA 接力', async () => {
  for (const when of ['initial', 'final']) {
    const f = designFixture();
    const unknown = () => {
      f.pr = { ...f.pr, mergeable: null, mergeable_state: 'unknown' };
    };
    if (when === 'initial') unknown();
    else f.onComment = unknown;

    const waits = [];
    const result = await f.merge({ waitForRetry: async (ms) => {
      waits.push(ms);
      if (waits.length === 2) f.pr = { ...f.pr, mergeable: true, mergeable_state: 'clean' };
    } });
    assert.deepEqual(waits, [2000, 2000]);
    assert.equal(result.outcome, 'dispatched');
    assert.deepEqual(f.merges, [{ pr: prNumber, sha: headSha, issue: number }]);
  }
});

test('合并性超时保留 PR，等待中 HEAD、base 或门禁变化阻止合并', async () => {
  for (const change of [
    null,
    (f) => { f.pr.head = { ...f.pr.head, sha: mergeSha }; },
    (f) => { f.pr.base = { ...f.pr.base, sha: mergeSha }; },
    (f) => { f.statuses[1].state = 'pending'; },
  ]) {
    const f = designFixture();
    f.onComment = () => { f.pr = { ...f.pr, mergeable: null, mergeable_state: 'unknown' }; };
    let waits = 0;
    const result = await f.merge({ waitForRetry: async () => {
      waits++;
      if (change) {
        f.pr = { ...f.pr, mergeable: true, mergeable_state: 'clean' };
        change(f);
      }
    } });
    assert.equal(result.outcome, 'skipped');
    assert.match(result.message, change ? /已变化/ : /尚未算出/);
    assert.equal(waits, change ? 1 : 3);
    assert.deepEqual(f.merges, []);
    assert.deepEqual(f.calls, []);
  }
});

test('GitHub 未确认合并或合并提交缺失时告警并停止派发', async () => {
  for (const response of [{ merged: false }, { merged: true }]) {
    const f = designFixture();
    f.api.squashPull = async () => response;
    await assert.rejects(f.merge(), /GitHub 未确认设计 PR 已合并/);
    assert.deepEqual(f.alerts, [['merge_failed', prNumber, headSha, number]]);
    assert.deepEqual(f.calls, []);
  }
});

test('自动合并后的明确派发拒绝可重跑，未知响应和缺少可信登记不重复派发', async () => {
  for (const error of [new GitHubApiError(403, '模拟明确拒绝'), new Error('模拟响应中断')]) {
    const f = designFixture();
    f.dispatchFailed = error;
    await assert.rejects(f.merge(), error);
    assert.equal(f.merges.length, 1);
    assert.equal(f.alerts[0][0], 'handoff_failed');
    f.dispatchFailed = false;
    const accepted = error instanceof GitHubApiError;
    assert.equal((await f.merge()).outcome, accepted ? 'dispatched' : 'skipped');
    assert.equal(f.calls.length, accepted ? 2 : 1);
    assert.equal(f.merges.length, 1);
  }
  const f = designFixture();
  f.pr.merged = true;
  f.pr.merged_by = { type: 'Bot', login: 'github-actions[bot]' };
  f.comments.set(prNumber, [{ user: { login: 'zxq1002', type: 'User' },
    body: `<!-- tri-agent-auto:design_auto_merge:${headSha} -->\n模拟不可信合并登记` }]);
  assert.match((await f.merge()).message, /缺少本流程的可信合并登记/);
  assert.deepEqual(f.calls, []);
});

function codeFixture() {
  const f = designFixture();
  const initial = JSON.parse(readFileSync(new URL('../.github/tri-agent.json', import.meta.url), 'utf8'));
  f.config.automation.code_auto_merge = { ...initial.automation.code_auto_merge, enabled: true };
  f.pr = pull('code', { state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean' });
  f.approvals[0].body = '/tri-agent auto-merge-code';
  f.api.hasClosingIssueLinks = async () => Boolean(f.closingLink);
  f.api.nonNormalFiles = async (paths) => f.invalidFile ? paths.slice(0, 1) : [];
  f.files = [{ filename: 'docs/example.md', status: 'added' }];
  f.merge = (overrides = {}) => mergeApprovedPull({
    api: f.api, config: f.config, prNumber, sha: headSha, alert: async (...args) => f.alerts.push(args), ...overrides,
  });
  return f;
}

function authorizationFixture(phase) {
  const f = phase === 'design' ? designFixture() : codeFixture();
  f.open = [f.pr];
  const event = { repository, action: 'created', issue: { number }, comment: structuredClone(f.approvals[0]) };
  f.authorize = (overrides = {}, options) => f.run({ ...event, ...overrides }, 'issue_comment', options);
  return f;
}

test('双绿后的两类 Issue 授权均派发实际 PR 和当前 SHA，并复用合并门槛', async () => {
  for (const phase of ['design', 'code']) {
    const f = authorizationFixture(phase);
    f.open.unshift(...Array.from({ length: 100 }, (_, i) => ({ number: 200 + i })));
    const wake = await f.authorize();
    const inputs = { pr_number: String(prNumber), head_sha: headSha, authorization_comment_id: '1' };
    assert.equal(wake.outcome, 'dispatched');
    assert.deepEqual(f.calls, [{ workflow: 'tri-agent-auto.yml', ref: 'main', inputs }]);
    assert.equal(f.comments.has(prNumber), false);
    f.statuses[1].state = 'pending';
    assert.match((await f.merge({ authorizationCommentId: 1 })).message, /尚未取得双绿/);
    f.statuses[1].state = 'success';
    f.missing = 'codex';
    assert.match((await f.merge({ authorizationCommentId: 1 })).message, /两份真实批准/);
    f.missing = null;
    const files = f.files;
    f.files = [{ filename: 'src/db.js', status: 'modified' }];
    assert.equal((await f.merge({ authorizationCommentId: 1 })).outcome, 'skipped');
    f.files = files;
    assert.deepEqual(f.merges, []);
    await f.merge({ authorizationCommentId: 1 });
    assert.deepEqual(f.merges, [{ pr: prNumber, sha: headSha, issue: number }]);
  }
});

test('授权派发拒绝暂停、旧评论、非白名单、PR 评论、无唯一目标和非主仓 PR', async () => {
  const denied = [
    (f) => f.authorize({}, { paused: true }),
    (f) => f.authorize({ action: 'edited' }),
    (f) => f.authorize({ issue: { number, pull_request: {} } }),
    (f) => f.authorize({ comment: { ...f.approvals[0], user: { type: 'User', login: 'outsider' } } }),
    (f) => f.authorize({ comment: { ...f.approvals[0], user: { type: 'Bot', login: 'zxq1002' } } }),
    (f) => f.authorize({ comment: { ...f.approvals[0], body: '/tri-agent hold-design' } }),
    (f) => f.authorize({ comment: { ...f.approvals[0], body: '示例 /tri-agent auto-merge-design' } }),
    (f) => { f.approvals.push({ ...f.approvals[0], id: 2, body: '/tri-agent hold-design' }); return f.authorize(); },
    (f) => { f.comments.delete(number); return f.authorize(); },
    (f) => { f.open.length = 0; return f.authorize(); },
    (f) => { f.open[0].head.repo = { full_name: 'other/fork' }; return f.authorize(); },
    (f) => { f.open[0].draft = true; return f.authorize(); },
    (f) => { f.open[0].body = '仅有分支，没有可信纳管标记'; return f.authorize(); },
    (f) => { f.pr = { ...f.pr, state: 'closed' }; return f.authorize(); },
    (f) => { f.config.automation.design_merge_to_code.enabled = false; return f.authorize(); },
    (f) => {
      const other = 136;
      f.open.push({ ...f.pr, number: other, body: f.pr.body.replace('"pr_number": 135', '"pr_number": 136') });
      return f.authorize();
    },
  ];
  for (const attempt of denied) {
    const f = authorizationFixture('design');
    assert.equal((await attempt(f)).outcome, 'skipped');
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.merges, []);
  }
});

test('绑定授权编号阻止撤回后的旧检查和中途变动的 HEAD，重新授权只由新检查采纳', async () => {
  for (const phase of ['design', 'code']) {
    const f = authorizationFixture(phase);
    const auth = f.approvals[0];
    assert.equal((await f.authorize()).outcome, 'dispatched');
    f.approvals.push({ ...auth, body: `/tri-agent hold-${phase}`, id: 2 });
    assert.match((await f.merge({ authorizationCommentId: 1 })).message, /缺少当前有效/);
    const next = { ...auth, id: 3 };
    f.approvals.push(next);
    assert.match((await f.merge({ authorizationCommentId: 1 })).message, /缺少当前有效/);
    f.pr = { ...f.pr, head: { ...f.pr.head, sha: mergeSha } };
    assert.match((await f.merge({ authorizationCommentId: 3 })).message, /当前 HEAD/);
    f.pr.head.sha = headSha;
    assert.deepEqual(f.merges, []);
    assert.equal((await f.authorize({ comment: next })).outcome, 'dispatched');
    await f.merge({ authorizationCommentId: 3 });
    assert.equal(f.merges.length, 1);
  }
});

test('最后一次主分支核验期间撤回授权，合并请求仍被拦截', async () => {
  const f = authorizationFixture('design');
  let checks = 0;
  f.api.getBranchHead = async () => {
    if (++checks === 2) f.approvals.push({ ...f.approvals[0], id: 2, body: '/tri-agent hold-design' });
    return baseSha;
  };
  assert.match((await f.merge({ authorizationCommentId: 1 })).message, /授权已变化/);
  assert.deepEqual(f.merges, []);
});

test('无法确认 Issue 留言已读完时拒绝依赖旧授权', async () => {
  const api = new GitHubApi({ repo, token: 'fixture' });
  let id = 0;
  api.request = async () => Array.from({ length: 100 }, () => ({ id: ++id }));
  await assert.rejects(() => api.listIssueComments(number, { requireComplete: true }), /分页上限/);
  api.request = async () => Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
  await assert.rejects(() => api.listIssueComments(number, { requireComplete: true }), /重复记录/);
});

test('低风险代码复用双绿与回执，免部署关单与待部署提醒分别接力', async () => {
  const docs = codeFixture();
  docs.enable('code_merge_to_no_deploy_close');
  assert.equal((await docs.merge()).outcome, 'closed');
  assert.deepEqual(docs.closed, [number]);
  assert.equal(docs.merges.length, 1);
  assert.deepEqual(docs.calls, []);

  const code = codeFixture();
  code.enable('code_merge_to_deploy');
  code.files = [{ filename: 'src/lib/report-length.js', status: 'modified' }, { filename: 'package.json', status: 'modified' }];
  code.pr.changed_files = code.files.length;
  code.contents.set(`${baseSha}:package.json`, { version: '1.0.0', scripts: {} });
  code.contents.set(`${headSha}:package.json`, { version: '1.0.1', scripts: {} });
  assert.equal((await code.merge()).outcome, 'awaits-deploy');
  assert.deepEqual(code.closed, []);
  assert.deepEqual(code.calls, []);
  assert.deepEqual(code.alerts, [['deployment_required', prNumber, headSha, number, { mergeSha }]]);
  assert.match(code.comments.get(prNumber).at(-1).body, new RegExp(mergeSha));
});

test('自动关单覆盖标签和 GitHub 原生关单关联各自生效', async () => {
  const f = codeFixture();
  f.enable('code_merge_to_no_deploy_close');
  f.closingLink = true;
  assert.match((await f.merge()).message, /GitHub 自动关单/);
  assert.equal(f.merges.length, 0);
  f.closingLink = false;
  f.issue.labels.push({ name: 'tri-agent:require-deploy' });
  assert.equal((await f.merge()).outcome, 'awaits-deploy');
  assert.deepEqual(f.closed, []);
  assert.deepEqual(f.calls, []);
});

test('代码自动合并拒绝未知、红线和改名前的红线；不跟随新 HEAD 或旧门禁', async () => {
  for (const change of [
    (f) => { f.files[0].filename = '.github/workflows/ci.yml'; },
    (f) => { f.files[0].filename = 'src/lib/auth.js'; },
    (f) => { f.files[0].filename = 'src/services/oauth-core.js'; },
    (f) => { f.files[0].filename = 'public/json/site.js'; },
    (f) => { f.files[0].filename = 'scripts/unknown.js'; },
    (f) => { f.files[0].filename = 'src/internal-unknown.js'; },
    (f) => { f.files[0].filename = 'src/lib/mailer.js'; },
    (f) => { f.files[0].filename = 'src/routes-extra/unknown.js'; },
    (f) => { f.files[0].filename = 'src/services-extra/unknown.js'; },
    (f) => { f.files[0].status = 'renamed'; f.files[0].previous_filename = 'src/db.js'; },
    (f) => { f.files[0].status = 'renamed'; },
    (f) => { f.invalidFile = true; },
    (f) => { f.pr.draft = true; },
    (f) => { f.statuses[1].state = 'pending'; },
    (f) => { f.statuses[1].state = 'failure'; },
    (f) => { f.comments.delete(number); },
    (f) => { f.pr.head.sha = mergeSha; },
    (f) => { f.missing = 'codex'; },
    (f) => { f.onComment = () => { f.closingLink = true; }; },
  ]) {
    const f = codeFixture();
    change(f);
    await f.merge().catch((error) => assert.match(error.message, /完整代码 PR 文件清单/));
    assert.equal(f.merges.length, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('文件类型检查定位链接和缺失路径，截断的树不能证明文件安全', async () => {
  const api = new GitHubApi({ repo, token: 'fixture' });
  const tree = { truncated: false, tree: [
    { path: 'src/app.js', type: 'blob', mode: '100644' },
    { path: 'src/lib/http-cache.js', type: 'blob', mode: '120000' },
  ] };
  api.request = async (_, url) => url.includes('/commits/') ? { tree: { sha: baseSha } } : tree;
  const paths = ['src/app.js', 'src/lib/http-cache.js', 'test/missing.js'];
  assert.deepEqual(await api.nonNormalFiles(paths, headSha), paths.slice(1));
  assert.equal(await api.hasNormalFile(paths[0], headSha), true);
  tree.truncated = true;
  assert.deepEqual(await api.nonNormalFiles(paths, headSha), paths);
  assert.equal(await api.hasNormalFile(paths[0], headSha), false);
});

test('自动合并汇总路径、改名、包清单、文件类型及关单关联，同一 HEAD 只留言一次', async () => {
  const f = codeFixture();
  f.files = [
    { filename: 'src/app.js.extra', status: 'renamed', previous_filename: 'src/lib/auth.js' },
    { filename: 'src/lib/http-cache.js.bak', status: 'added' },
    { filename: 'package.json', status: 'modified' },
    { filename: 'test/missing.js', status: 'renamed' },
    { filename: 'new/`x\n## fake', status: 'added' },
  ];
  f.pr.changed_files = f.files.length;
  f.invalidFile = f.closingLink = true;
  for (let i = 0; i < 2; i++) assert.equal((await f.merge()).outcome, 'skipped');
  const rows = f.comments.get(prNumber);
  assert.equal(rows.length, 1);
  const body = rows[0].body;
  for (const text of [headSha, '人工合并红线', 'src/lib/auth.js', '白名单', 'src/app.js.extra',
    'src/lib/http-cache.js.bak', '非普通文件', '改名信息异常', 'test/missing.js', '包清单', 'package.json',
    'GitHub 自动关单', 'new/%60x%0A## fake']) assert.ok(body.includes(text), body);
  assert.equal(f.merges.length, 0);
});

test('等待双绿不消耗留言机会，通过后长清单只摘要一次并附运行链接', async (t) => {
  const old = process.env.GITHUB_RUN_ID;
  t.after(() => {
    if (old === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = old;
  });
  process.env.GITHUB_RUN_ID = '123456';
  const f = codeFixture();
  f.files = Array.from({ length: 300 }, (_, i) => ({ filename: `other/${i}-${'a'.repeat(180)}`, status: 'added' }));
  f.pr.changed_files = f.files.length;
  f.statuses[0].state = 'pending';
  await f.merge();
  assert.ok(!f.comments.get(prNumber)?.length);
  f.statuses[0].state = 'success';
  const result = await f.merge();
  await f.merge();
  const rows = f.comments.get(prNumber);
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /另有 [1-9]\d* 项，请查看运行日志/);
  assert.ok(rows[0].body.includes(`https://github.com/${repo}/actions/runs/123456`));
  assert.ok(!rows[0].body.includes(f.files.at(-1).filename));
  assert.ok(result.message.includes(f.files.at(-1).filename));
  assert.equal(f.merges.length, 0);
});

test('阻塞留言失败不合并，旧提交、等待检查或未授权不发阻塞评论', async () => {
  const failed = codeFixture();
  failed.files[0].filename = 'src/lib/auth.js';
  failed.api.commentIssue = async () => { throw new Error('无法留言'); };
  await assert.rejects(failed.merge(), /无法留言/);
  assert.equal(failed.merges.length, 0);
  for (const change of [
    (f) => { f.comments.delete(number); f.closingLink = true; },
    (f) => { f.statuses[0].state = 'pending'; },
    (f) => { f.statuses[0].state = 'failure'; },
    (f) => { f.statuses[1].state = 'pending'; },
    (f) => { f.missing = 'codex'; },
    (f) => { f.api.hasClosingIssueLinks = async () => { f.pr.head.sha = mergeSha; return true; }; },
  ]) {
    const f = codeFixture();
    f.files[0].filename = 'src/lib/auth.js';
    f.closingLink = true;
    change(f);
    await f.merge();
    assert.equal(f.merges.length, 0);
    assert.ok(!f.comments.get(prNumber)?.some((row) => row.body.includes('code-blocked:')));
  }
});

test('业务改动混入 OAuth 核心或将其改名移出，仍需人工合并', async () => {
  const core = 'src/services/oauth-core.js';
  for (const file of [
    { filename: core, status: 'modified' },
    { filename: 'src/services/moved.js', previous_filename: core, status: 'renamed' },
    { filename: core, previous_filename: 'src/views/topics.js', status: 'renamed' },
  ]) {
    const f = codeFixture();
    f.files = [{ filename: 'src/views/admin-topics.js', status: 'modified' }, file];
    f.pr.changed_files = f.files.length;
    assert.match((await f.merge()).message, /人工合并红线/);
    assert.equal(f.merges.length, 0);
  }
});

test('四个业务目录允许授权合并，精确例外和其他核心路径仍受保护', async () => {
  for (const filename of [
    'src/app.js', 'src/lib/http-cache.js', 'src/routes/briefings.js', 'src/routes/topics.js', 'src/services/store.js',
    'src/services/oauth-core.test.js', 'src/services/new/file.js', 'public/js/site.js',
    'src/views/briefings.js', 'src/views/admin.js', 'src/views/topics.js', 'src/views/admin-topics.js',
    'src/views/report-type.js', 'src/lib/report-length.js',
    'src/lib/briefing-filters.js', 'src/content/briefing-format.js',
    'public/css/site.css', 'public/favicon.svg', 'CONTRIBUTING.md',
  ]) {
    const f = codeFixture();
    f.files = [{ filename, status: 'modified' }];
    await f.merge();
    assert.deepEqual(f.merges, [{ pr: prNumber, sha: headSha, issue: number }], filename);
  }

  for (const filename of [
    'src/services/oauth-core.js', 'src/lib/markdown.js', 'src/lib/mailer.js',
    'src/lib/site-url.js', 'src/lib/short-code.js', 'src/lib/briefing-citations.js',
    'src/lib/version-state.js', 'src/lib/robots.js', 'src/lib/negotiate.js',
    'src/db.js', 'src/lib/auth.js', 'scripts/ci/tri-agent-auto.mjs',
  ]) {
    const f = codeFixture();
    f.files = [{ filename, status: 'modified' }];
    const result = await f.merge();
    assert.equal(result.outcome, 'skipped', filename);
    assert.match(result.message, /人工合并红线/, filename);
    assert.equal(f.merges.length, 0, filename);
  }
});

test('包清单只允许自身版本递增，检查主干版本和锁文件根条目', async () => {
  const base = { version: '1.2.3', scripts: {}, dependencies: {} };
  for (const head of [
    { ...base }, { ...base, version: '1.2.2' }, { ...base, version: '2.0.0-rc' },
    { ...base, version: '1.2.4', dependencies: { demo: '1' } },
    { ...base, version: '1.2.4', scripts: { test: 'echo test' } },
  ]) {
    const f = codeFixture();
    f.files = [{ filename: 'package.json', status: 'modified' }];
    f.contents.set(`${baseSha}:package.json`, base);
    f.contents.set(`${headSha}:package.json`, head);
    assert.match((await f.merge()).message, /包清单/);
    assert.equal(f.merges.length, 0);
  }
  for (const rootVersion of ['1.2.3', '1.2.4']) {
    const f = codeFixture();
    f.files = [{ filename: 'package-lock.json', status: 'modified' }];
    const lock = { version: base.version, packages: { '': { version: base.version }, 'node_modules/demo': { version: '1' } } };
    f.contents.set(`${baseSha}:package-lock.json`, lock);
    f.contents.set(`${headSha}:package-lock.json`, { ...lock, version: '1.2.4', packages: { ...lock.packages, '': { version: rootVersion } } });
    const result = await f.merge();
    assert.equal(f.merges.length, Number(rootVersion === '1.2.4'), result.message);
  }
});

test('版本守卫使用实时 main，拒绝旧 base、降级和无法读取引用', async () => {
  const realMain = 'd'.repeat(40);
  const base = { version: '1.2.3', scripts: {}, dependencies: {} };
  const manifest = (fixture) => {
    fixture.files = [{ filename: 'package.json', status: 'modified' }];
    fixture.contents.set(`${baseSha}:package.json`, base);
    fixture.contents.set(`${realMain}:package.json`, { ...base, version: '1.2.5' });
    fixture.contents.set(`${headSha}:package.json`, { ...base, version: '1.2.4' });
  };
  for (const ancestor of [false, true]) {
    const f = codeFixture();
    manifest(f);
    f.mainSha = realMain;
    f.mergeBase = ancestor ? realMain : baseSha;
    assert.equal(f.pr.base.sha, baseSha);
    assert.match((await f.merge()).message, ancestor ? /版本回退/ : /未包含当前 main/);
    assert.deepEqual(f.compareRequests, [`/repos/${repo}/compare/${realMain}...${headSha}`]);
    assert.equal(f.merges.length, 0);
  }
  const missing = codeFixture();
  manifest(missing);
  missing.mainSha = null;
  assert.match((await missing.merge()).message, /无法核实当前 main/);
  missing.mainReadFailed = true;
  await assert.rejects(missing.merge(), /读取 main 失败/);
  assert.equal(missing.merges.length, 0);

  const valid = codeFixture();
  manifest(valid);
  valid.files.push({ filename: 'src/lib/report-length.js', status: 'modified' });
  valid.pr.changed_files = 2;
  valid.mainSha = realMain;
  valid.mergeBase = realMain;
  valid.contents.set(`${headSha}:package.json`, { ...base, version: '1.2.6' });
  assert.equal((await valid.merge()).outcome, 'awaits-deploy');
  assert.equal(valid.merges.length, 1);
});

test('PR base 字段不变时，真实 main 前进仍阻止设计和代码 squash', async () => {
  for (const f of [designFixture(), codeFixture()]) {
    const previousPrBase = f.pr.base.sha;
    f.onComment = () => { f.mainSha = 'e'.repeat(40); };
    assert.match((await f.merge()).message, /当前 main 已变化/);
    assert.equal(f.pr.base.sha, previousPrBase);
    assert.equal(f.merges.length, 0);
  }
});

test('独立关单关闭时写一次人工处理提示，重跑保持 Issue 打开', async () => {
  const f = codeFixture();
  assert.match((await f.merge()).message, /免部署关单未启用/);
  assert.match((await f.merge()).message, /免部署关单未启用/);
  assert.equal(f.comments.get(prNumber).filter((row) => row.body.includes('manual-close')).length, 1);
  assert.equal(f.issue.state, 'open');
  assert.deepEqual(f.closed, []);
});

test('人工开发选择跳过 Builder，保留纳管出口并允许维护者恢复接力', async () => {
  const f = fixture();
  f.pr = pull('design');
  f.plan = `docs/plans/issue-${number}-demo.md`;
  const user = { type: 'User', login: 'zxq1002' };
  f.comments.set(number, [
    { id: 1, user, body: '/tri-agent manual-code' },
    { id: 2, user: { ...user, login: 'other' }, body: '/tri-agent resume-auto-code' },
  ]);
  assert.match((await f.run(close)).message, /人工开发/);
  assert.match((await f.run(close)).message, /人工开发/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.comments.get(number).filter((row) => row.user.type === 'Bot').length, 1);
  f.comments.set(number, [...f.comments.get(number), { id: 2000, user, body: '/tri-agent resume-auto-code' }]);
  assert.equal((await f.run(close)).outcome, 'dispatched');
});

test('版本冲突只提示人工处理，自动修订标记和派发次数保持不变', async () => {
  const f = codeFixture();
  const before = f.pr.body;
  f.pr.mergeable_state = 'dirty';
  f.statuses[0].state = 'failure';
  assert.match((await f.merge()).message, /冲突/);
  assert.match((await f.merge()).message, /冲突/);
  assert.equal(f.pr.body, before);
  assert.deepEqual(f.calls, []);
  assert.equal(f.comments.get(prNumber).length, 1);
  assert.equal(f.alerts[0][0], 'code_merge_conflict');
});

test('Runner 巡检只按 Job 排队时钟计时，重读仍排队才告警，同一运行去重', async () => {
  const f = fixture();
  const now = Date.parse('2026-12-03T00:30:00Z');
  const run = { id: 1001, run_attempt: 1, path: '.github/workflows/tri-agent-dev.yml', head_branch: 'main',
    event: 'workflow_dispatch', created_at: '2026-12-03T00:00:00Z', display_title: `tri-agent:implement_code:issue=${number}:pr=0` };
  const queued = { id: 22, run_id: run.id, run_attempt: 1, status: 'queued',
    labels: ['self-hosted', 'ai-sota-agent'], created_at: '2026-12-03T00:10:00Z' };
  let current = { ...queued, status: 'in_progress' };
  let feed = [{ ...queued, created_at: '2026-12-03T00:29:00Z' }, { ...queued, id: 23, labels: ['ubuntu-latest'] }];
  let notifications = 0;
  const api = { ...f.api, async request(_method, path) {
    if (path.includes('/workflows/')) return { workflow_runs: [run] };
    if (path.includes('/attempts/')) return { jobs: feed };
    assert.match(path, /jobs\/22$/);
    return current;
  } };
  const config = { automation: { runner_queue_alert: { enabled: true, threshold_minutes: 15 } } };
  const opts = { api, config, now, notify: (params) => notifyAutomation({ ...params,
    notifier: { async send({ content }) { assert.match(content, /actions\/runs\/1001$/); notifications++; } },
  }) };
  assert.equal(await checkRunnerQueue(opts), 0);
  feed = [queued];
  assert.equal(await checkRunnerQueue(opts), 0);
  current = queued;
  assert.equal(await checkRunnerQueue(opts), 1);
  assert.equal(await checkRunnerQueue(opts), 0);
  assert.equal(await checkRunnerQueue({ ...opts, paused: true }), 0);
  assert.equal(notifications, 1);
  assert.match(f.comments.get(number)[0].body, /runner_queue_timeout:run-1001/);
});

test('Runner 双输入按实际阶段选定去重对象，默认阈值 15 分钟', async () => {
  const f = fixture();
  f.pr = pull('design', { state: 'open' });
  const now = Date.parse('2026-12-03T00:30:00Z');
  const run = { id: 1001, run_attempt: 1, path: '.github/workflows/tri-agent-dev.yml',
    head_branch: 'main', event: 'workflow_dispatch', created_at: '2026-12-03T00:00:00Z' };
  let createdAt = '2026-12-03T00:20:00Z';
  const received = [];
  const api = { ...f.api, async request(_method, path) {
    if (path.includes('/workflows/')) return { workflow_runs: [run] };
    const job = { id: 22, run_id: run.id, run_attempt: 1, status: 'queued',
      labels: ['self-hosted', 'ai-sota-agent'], created_at: createdAt };
    return path.includes('/attempts/') ? { jobs: [job] } : job;
  } };
  const opts = { api, config: { automation: { runner_queue_alert: { enabled: true } } }, now,
    notify: async ({ pr, issue }) => { received.push({ pr, issue }); return true; } };
  run.display_title = `tri-agent:implement_code:issue=${number}:pr=${prNumber}`;
  assert.equal(await checkRunnerQueue(opts), 0);
  createdAt = '2026-12-03T00:10:00Z';
  assert.equal(await checkRunnerQueue(opts), 1);
  run.display_title = `tri-agent:review_pr:issue=${number + 1}:pr=${prNumber}`;
  assert.equal(await checkRunnerQueue(opts), 1);
  run.display_title = `tri-agent:supplement_design:issue=0:pr=${prNumber}`;
  assert.equal(await checkRunnerQueue(opts), 1);
  assert.deepEqual(received, [
    { pr: undefined, issue: number },
    { pr: prNumber, issue: number },
    { pr: prNumber, issue: number },
  ]);
});

test('异常通知复用三次请求参数，送达未知后重跑去重并保持原状态', async () => {
  const f = fixture();
  const events = [];
  const notifier = { async send(message, options) {
    events.push({ message, options });
    throw Object.assign(new Error('模拟发送超时'), { category: 'timeout' });
  } };
  const opts = { api: f.api, notifier, kind: 'quota_exhausted', pr: prNumber, sha: headSha, runId: '123' };
  assert.equal(await notifyAutomation(opts), false);
  assert.equal(await notifyAutomation(opts), false);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].options.backoffMs, [3000, 9000]);
  assert.equal(events[0].options.maxAttempts, 3);
  assert.match(events[0].message.content, /额度恢复/);
  assert.match(events[0].message.content, /actions\/runs\/123/);
  assert.equal(f.issue.state, 'open');
});

test('空补丁在未配置 PushPlus 时仍交接 PR，理由脱敏且截断', async (t) => {
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'tri-no-changes-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reasonFile = join(dir, 'reason.txt');
  const secret = 'ghp_' + '0'.repeat(40);
  writeFileSync(reasonFile, `NO_CHANGES_REASON: 范围已确认 ${secret} @owner https://example.invalid/private ${'长'.repeat(250)}\n`);
  const params = { api: f.api, kind: 'no_changes', pr: prNumber, sha: headSha, runId: '123' };
  assert.equal(await notifyAutomation({ ...params, notifier: null, reasonFile }), true);
  assert.equal(await notifyAutomation({ ...params, notifier: null, reasonFile }), false);
  const [comment] = f.comments.get(prNumber);
  assert.match(comment.body, /待维护者裁定 · 无可发布变更/);
  assert.match(comment.body, /Builder 理由 · 范围已确认/);
  assert.match(comment.body, /已脱敏/);
  assert.match(comment.body, /actions\/runs\/123/);
  assert.doesNotMatch(comment.body, /ghp_0|@owner|example\.invalid|长{181}/);
  assert.equal(f.issue.state, 'open');

  const push = [];
  const second = fixture();
  const handoff = { ...params, api: second.api, reasonFile,
    notifier: { async send(message) { push.push(message); } } };
  assert.equal(await notifyAutomation(handoff), true);
  assert.equal(await notifyAutomation(handoff), false);
  writeFileSync(reasonFile, 'NO_CHANGES_REASON: 仍需维护者核对新范围\n');
  const nextRun = { ...handoff, runId: '124' };
  assert.equal(await notifyAutomation(nextRun), true);
  assert.equal(await notifyAutomation(nextRun), false);
  assert.deepEqual(second.comments.get(prNumber).map(({ body }) => body.split('\n')[0]), [
    '<!-- tri-agent-alert:no_changes:run-123 -->',
    '<!-- tri-agent-alert:no_changes:run-124 -->',
  ]);
  assert.match(second.comments.get(prNumber)[1].body, /仍需维护者核对新范围/);
  assert.deepEqual(push.map(({ content }) => content.split('\n').at(-1)), [
    'https://github.com/zxq1002/AI-SOTA/actions/runs/123',
    'https://github.com/zxq1002/AI-SOTA/actions/runs/124',
  ]);
  assert.doesNotMatch(push[0].content, /范围已确认|已脱敏/);
  assert.doesNotMatch(push[1].content, /仍需维护者核对新范围/);
  const missing = fixture();
  assert.equal(await notifyAutomation({ ...params, api: missing.api, notifier: null,
    reasonFile: join(dir, 'missing') }), true);
  assert.match(missing.comments.get(prNumber)[0].body, /未提供可显示的理由/);
});

test('未开 PR 的通知按设计和开发分开去重，未配置渠道凭据只写日志', async (t) => {
  const f = fixture();
  const transport = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    transport.push(JSON.parse(body).channel);
    return new Response('{"code":200,"data":"example"}');
  });
  const token = process.env.TRI_AGENT_PUSHPLUS_TOKEN;
  const channel = process.env.TRI_AGENT_PUSHPLUS_CHANNEL;
  t.after(() => {
    if (token === undefined) delete process.env.TRI_AGENT_PUSHPLUS_TOKEN;
    else process.env.TRI_AGENT_PUSHPLUS_TOKEN = token;
    if (channel === undefined) delete process.env.TRI_AGENT_PUSHPLUS_CHANNEL;
    else process.env.TRI_AGENT_PUSHPLUS_CHANNEL = channel;
  });
  const opts = { api: f.api, kind: 'quota_exhausted', issue: number, stage: 'build' };
  delete process.env.TRI_AGENT_PUSHPLUS_TOKEN;
  assert.equal(await notifyAutomation({ ...opts, phase: 'design' }), false);
  assert.equal(f.comments.has(number), false);

  process.env.TRI_AGENT_PUSHPLUS_TOKEN = 'test-value';
  delete process.env.TRI_AGENT_PUSHPLUS_CHANNEL;
  assert.equal(await notifyAutomation({ ...opts, phase: 'design' }), true);
  assert.equal(await notifyAutomation({ ...opts, phase: 'design', runId: '234' }), false);
  process.env.TRI_AGENT_PUSHPLUS_CHANNEL = 'wechat';
  assert.equal(await notifyAutomation({ ...opts, phase: 'code' }), true);
  assert.equal(await notifyAutomation({ ...opts, phase: 'code', runId: '345' }), false);
  assert.deepEqual(transport, ['cmcc', 'wechat']);
  assert.deepEqual(f.comments.get(number).map((row) => row.body.split('\n')[0]), [
    '<!-- tri-agent-alert:quota_exhausted:design:build -->',
    '<!-- tri-agent-alert:quota_exhausted:code:build -->',
  ]);
});

test('生产部署检查完整线上差异，后续低风险 PR 无法夹带先前合并的高风险改动', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-delivery-range-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (message) => {
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-qb', 'main');
  writeFileSync(join(dir, 'app.js'), '1\n');
  const base = commit('first deployed');
  mkdirSync(join(dir, '.github'));
  writeFileSync(join(dir, '.github/flow.yml'), 'workflow\n');
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs/readme.md'), 'doc\n');
  const noDeploy = commit('non runtime');
  assert.equal(verifyDeployRange(base, testConfig(), dir), 'forward');
  mkdirSync(join(dir, 'scripts', 'ci'), { recursive: true });
  writeFileSync(join(dir, 'scripts/ci/check-deploy-maintenance.mjs'), 'maintenance guard\n');
  const guard = commit('maintenance guard');
  assert.throws(() => verifyDeployRange(noDeploy, testConfig(), dir), /完整差异包含高风险路径/);
  mkdirSync(join(dir, 'discuss'));
  writeFileSync(join(dir, 'discuss/worker.py'), 'content\n');
  const risky = commit('risky merged');
  writeFileSync(join(dir, 'app.js'), '2\n');
  const head = commit('ordinary merged');
  const config = testConfig();
  assert.equal(verifyDeployRange(risky.slice(0, 7), config, dir), 'forward');
  assert.throws(() => verifyDeployRange(guard, config, dir), /完整差异包含高风险路径/);
  assert.throws(() => verifyDeployRange(base, config, dir), /完整差异包含高风险路径/);
  assert.equal(verifyDeployRange(head, config, dir), 'already-deployed');
  delete config.automation.code_merge_to_deploy.no_deploy_paths;
  assert.throws(() => verifyDeployRange(head, config, dir), /路径规则缺失或无效/);
  config.automation.code_merge_to_deploy.no_deploy_paths = testConfig().automation.code_merge_to_deploy.no_deploy_paths;
  assert.throws(() => verifyDeployRange('', config, dir), /无法识别/);

  git('checkout', '-qb', 'divergent', base);
  writeFileSync(join(dir, 'app.js'), '3\n');
  const divergent = commit('other branch');
  git('checkout', '-q', 'main');
  assert.throws(() => verifyDeployRange(divergent, config, dir), /没有可自动部署的前进关系/);
});

test('维护检查读取真实 SQLite：仅显式维护且无在途讨论时通过', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-delivery-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = new DatabaseSync(join(dir, 'site.db'));
  t.after(() => fixture.close());
  fixture.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE topics (status TEXT);');
  const setMeta = fixture.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  const mode = (value, payload = JSON.stringify({ mode: value, maintenanceGeneration: 2 })) => {
    setMeta.run('discussion_maintenance_mode', value);
    setMeta.run('discussion_maintenance_gate', payload);
    setMeta.run('discussion_maintenance_generation', '2');
  };
  const script = readFileSync(new URL('../scripts/ci/check-deploy-maintenance.mjs', import.meta.url), 'utf8');
  const check = (dataDir = dir) => spawnSync(process.execPath, ['--input-type=module', '-'], {
    input: script, env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8',
  });
  assert.match(check(join(dir, 'missing')).stderr, /自动部署维护检查未通过/);
  assert.match(check().stderr, /尚未确认管理员开启维护/);
  mode('normal');
  assert.equal(check().status, 1);
  mode('validation');
  assert.equal(check().status, 1);
  mode('maintenance', '{}');
  assert.equal(check().status, 1);
  mode('maintenance', '{bad');
  assert.match(check().stderr, /维护状态无法解析/);
  mode('maintenance', JSON.stringify({ mode: 'maintenance', maintenanceGeneration: 1 }));
  assert.match(check().stderr, /尚未确认管理员开启维护/);
  mode('maintenance');
  fixture.exec("INSERT INTO topics VALUES ('discussing')");
  assert.match(check().stderr, /仍有讨论中的议题/);
  fixture.exec("UPDATE topics SET status = 'queued'");
  assert.equal(check().status, 0);
});

test('Actions 使用主分支分发代码；生产发布入口要求人工触发并拒绝目标漂移和强制选项', () => {
  const readWorkflow = (name) => loadYaml(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
  const auto = readWorkflow('tri-agent-auto');
  assert.deepEqual(auto.on.pull_request_target, { types: ['closed'], branches: ['main'] });
  assert.deepEqual(auto.on.issue_comment, { types: ['created'] });
  assert.equal(auto.on.workflow_dispatch.inputs.authorization_comment_id.required, false);
  const authorization = auto.jobs.authorization;
  assert.match(authorization.if, /!github\.event\.issue\.pull_request/);
  assert.deepEqual(authorization.permissions, { contents: 'read', issues: 'read', 'pull-requests': 'read', actions: 'write' });
  assert.equal(authorization.steps[0].with.ref, 'main');
  assert.equal(authorization.steps[0].with['persist-credentials'], false);
  assert.equal(auto.concurrency, undefined);
  const dispatch = auto.jobs.dispatch;
  assert.equal(dispatch['runs-on'], 'ubuntu-latest');
  assert.deepEqual(dispatch.concurrency, {
    group: 'tri-agent-auto-${{ github.event_name }}-${{ github.event.issue.number || github.event.pull_request.number }}',
    'cancel-in-progress': false,
  });
  assert.match(dispatch.if, /tri-agent:start/);
  assert.match(dispatch.if, /github\.event\.action == 'opened'/);
  assert.deepEqual(dispatch.permissions, {
    contents: 'read',
    issues: 'write',
    'pull-requests': 'write',
    actions: 'write',
    statuses: 'read',
  });
  const checkout = dispatch.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, 'main');
  assert.equal(checkout.with['persist-credentials'], false);

  // 轻量能力取自配置契约。实际受信任入口须继续暴露相应布尔参数。
  const mainConfig = JSON.parse(readFileSync(new URL('../.github/tri-agent.json', import.meta.url), 'utf8'));
  assert.ok(mainConfig.require_design_paths.length > 0);
  assert.equal(mainConfig.automation.issue_to_design.enabled, true);
  assert.equal(mainConfig.automation.issue_to_design.trigger_label, 'tri-agent:start');
  assert.equal('respect_skip_design_hint' in mainConfig.automation.issue_to_design, false);
  const template = readFileSync(new URL('../.github/ISSUE_TEMPLATE/feature-request.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(template, /phase_hint/);
  assert.doesNotMatch(template, /需求已明确，可直接开发/);
  const parsedTemplate = loadYaml(template);
  const requiredFields = parsedTemplate.body.filter((item) => item.validations?.required === true).map((item) => item.id);
  assert.deepEqual(requiredFields, ['background', 'scope', 'acceptance']);
  const background = parsedTemplate.body.find((item) => item.id === 'background');
  const scope = parsedTemplate.body.find((item) => item.id === 'scope');
  const nonGoals = parsedTemplate.body.find((item) => item.id === 'non_goals');
  const acceptance = parsedTemplate.body.find((item) => item.id === 'acceptance');
  const manualVerification = parsedTemplate.body.find((item) => item.id === 'manual_verification');
  assert.ok(nonGoals, 'feature-request.yml 应包含 non_goals 范围红线字段');
  assert.ok(manualVerification, 'feature-request.yml 应保留 manual_verification 字段');
  assert.equal(manualVerification.validations?.required, false);
  assert.match(background.attributes.description, /期望结果.*实现手段/);
  assert.match(scope.attributes.description, /硬边界.*语义质量目标/);
  assert.match(nonGoals.attributes.value, /非目标/);
  assert.match(nonGoals.attributes.value, /威胁模型/);
  assert.match(nonGoals.attributes.value, /程序负责确定性执行边界与必要安全底线/);
  assert.match(acceptance.attributes.description, /确定性验证.*代表性样例\/反例/);
  const contributing = readFileSync(new URL('../CONTRIBUTING.md', import.meta.url), 'utf8');
  assert.match(contributing, /程序负责确定性的执行边界和必要的安全底线/);
  assert.match(contributing, /\(docs\/tri-agent-dev-workflow\.md#职责边界与适度设计\)/);
  const workflowDoc = readFileSync(new URL('../docs/tri-agent-dev-workflow.md', import.meta.url), 'utf8');
  assert.match(workflowDoc, /^### 职责边界与适度设计$/m);
  const dev = readWorkflow('tri-agent-dev');
  const ci = readWorkflow('ci');
  const gate = readWorkflow('tri-agent-gate');
  assert.equal(ci.jobs['report-status'].permissions.actions, 'write');
  assert.ok(ci.jobs['report-status'].steps.every((step) => !step.uses));
  for (const job of ['test', 'cross-repo-test']) assert.deepEqual(ci.jobs[job].permissions, { contents: 'read' });
  assert.equal(gate.jobs['evaluate-gate'].concurrency.queue, 'max');
  assert.match(auto.jobs['merge-approved'].concurrency.group, /^tri-agent-gate-/);
  assert.equal(auto.jobs['merge-approved'].concurrency.queue, 'max');
  assert.equal(auto.jobs['merge-approved'].steps[0].with.ref, 'main');
  assert.equal(mainConfig.automation.design_auto_merge.enabled, true);
  assert.equal(mainConfig.automation.code_auto_merge.enabled, true);
  assert.equal(mainConfig.automation.runner_queue_alert.enabled, false);
  assert.equal(mainConfig.automation.code_merge_to_no_deploy_close.enabled, true);
  assert.equal(mainConfig.automation.code_merge_to_deploy.enabled, false);
  assert.equal('skip_agents' in mainConfig.automation.code_merge_to_deploy, false);
  for (const job of ['build', 'review', 'revise']) {
    assert.ok(dev.jobs[job].outputs.login && dev.jobs[job].outputs.quota);
    assert.deepEqual(dev.jobs[job].permissions, { contents: 'read' });
    assert.doesNotMatch(JSON.stringify(dev.jobs[job]), /TRI_AGENT_PUSHPLUS_TOKEN/);
  }
  const notification = dev.jobs['notify-stalled'];
  assert.equal(notification['runs-on'], 'ubuntu-latest');
  assert.match(notification.steps.at(-1).run, /--phase "\$PHASE"/);
  const manual = readFileSync(new URL('../docs/tri-agent-dev-workflow.md', import.meta.url), 'utf8');
  for (const [label, job] of [
    ['tri-agent-gate / evaluate-gate', gate.jobs['evaluate-gate']],
    ['ci / report-status', ci.jobs['report-status']],
    ['tri-agent-auto / merge-approved', auto.jobs['merge-approved']],
    ['tri-agent-auto / authorization', authorization],
    ['tri-agent-dev / notify-stalled', notification],
    ['tri-agent-runner-queue / check-queue', readWorkflow('tri-agent-runner-queue').jobs['check-queue']],
  ]) {
    const row = manual.split('\n').find((line) => line.startsWith(`| \`${label}\` |`));
    assert.ok(row, label);
    assert.deepEqual(Object.fromEntries([...row.matchAll(/`([a-z-]+): (read|write)`/g)]
      .map(([, permission, level]) => [permission, level])), job.permissions);
  }
  const input = dev.on.workflow_dispatch.inputs.skip_design;
  assert.equal(input.type, 'boolean');
  assert.equal(input.default, false);
  const deploy = readWorkflow('deploy');
  assert.equal(deploy.on.workflow_dispatch.inputs.auto_merge_sha.default, '');
  assert.equal(deploy.on.workflow_dispatch.inputs.restart_worker.default, false);
  assert.deepEqual(deploy.concurrency, { group: 'deploy-production', 'cancel-in-progress': false });
  assert.deepEqual(Object.keys(deploy.on), ['workflow_dispatch']);
  const step = deploy.jobs.deploy.steps.find((item) => item.name === '核对人工发布目标');
  assert.equal(deploy.jobs.deploy.outputs.accepted_sha, '${{ steps.release.outputs.accepted_sha }}');
  const check = (overrides = {}) => spawnSync('bash', ['-e', '-c', `
    git() { printf '%s\\n' "$GITHUB_SHA"; }
    gh() { printf '%s\\n' "$LIVE_MAIN"; }
    ${step.run}
  `], {
    encoding: 'utf8',
    env: {
      ...process.env, GITHUB_REPOSITORY: repo, TARGET_SHA: mergeSha, GITHUB_SHA: mergeSha, LIVE_MAIN: mergeSha,
      AUTO_MERGE_SHA: '', RESTART_WORKER: 'false', DISCUSS_REF_INPUT: '', ...overrides,
    },
  });
  assert.equal(check().status, 0);
  assert.match(check({ AUTO_MERGE_SHA: mergeSha }).stderr, /禁止自动接力/);
  assert.match(check({ RESTART_WORKER: 'true' }).stderr, /禁止.*强制重启/);
  assert.match(check({ LIVE_MAIN: headSha }).stderr, /实时 main/);
  assert.match(check({ GITHUB_SHA: headSha }).stderr, /本次检出/);
  assert.match(check({ DISCUSS_REF_INPUT: 'dev' }).stderr, /讨论组锁定提交/);
});

test('自动部署规则缺失或无效时拒绝派发', async () => {
  for (const paths of [undefined, [42], ['/deploy/**'], ['../deploy/**'], ['**'], ['*'], ['**/x'], ['docs/*'], ['package.json'],
    ['src/**'], ['public/**'], ['deploy/**'], ['discuss/**'], ['scripts/*.mjs'], ['scripts/check-*'],
    ['{docs,src}/**'], ['package*.json'], ['Dockerfile'], ['scripts/check-public-url.mjs'],
    ['scripts/ci/check-deploy-maintenance.mjs']]) {
    const f = fixture();
    f.enable('code_merge_to_deploy');
    f.config.automation.code_merge_to_deploy.no_deploy_paths = paths;
    await assert.rejects(() => f.run(close), /路径规则缺失或无效/);
    assert.deepEqual(f.calls, []);
    assert.equal(f.comments.size, 0);
  }
  const f = fixture();
  f.enable('code_merge_to_deploy');
  f.enable('code_merge_to_no_deploy_close');
  f.issue.labels = [null];
  await assert.rejects(() => f.run(close), /标签列表无效/);
  f.issue.labels = [];
  f.files = [{ filename: 'docs/new', status: 'renamed' }];
  await assert.rejects(() => f.run(close), /完整 PR 文件清单/);
  f.files = [{ filename: 'docs/new' }];
  f.config.automation.code_merge_to_deploy.version_only_paths = ['src/app.js'];
  await assert.rejects(() => f.run(close), /路径规则缺失或无效/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.comments.size, 0);
  assert.deepEqual(f.closed, []);
});

test('分发器入口识别带空白与大小写的暂停变量，直接退出', () => {
  const cli = new URL('../scripts/ci/tri-agent-auto.mjs', import.meta.url).pathname;
  const paused = spawnSync(process.execPath, [cli], {
    encoding: 'utf8', env: { ...process.env, TRI_AGENT_AUTO_PAUSED: '\u00a0\tTrUe \n', GITHUB_EVENT_PATH: '' },
  });
  assert.equal(paused.status, 0, paused.stderr);
  assert.match(paused.stdout, /自动接力已暂停/);
});

test('isEnvCommentOnlyChange：仅接受白名单路径且双端 100644 的纯注释 UTF-8 字节差异，BOM/非法字节/异常 Fail-Closed', async () => {
  const envPath = 'deploy/deploy.env.example';
  const baseEnv = '# old\nPORT=3000\n# TOKEN=\n';
  const commentOnlyEnv = '# new\n\nPORT=3000\n# TOKEN=\n';
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const makeRealApi = ({
    baseBytes = Buffer.from(baseEnv),
    headBytes = Buffer.from(commentOnlyEnv),
    modes = {},
    truncated = false,
    treeError = false,
    contentsError = false,
  } = {}) => new GitHubApi({
    repo,
    token: 'fixture',
    async fetchImpl(urlString) {
      const url = new URL(urlString);
      if (url.pathname.startsWith(`/repos/${repo}/git/commits/`)) {
        if (treeError) return new Response(JSON.stringify({ message: 'commit fail' }), { status: 500 });
        const sha = url.pathname.slice(`/repos/${repo}/git/commits/`.length);
        return new Response(JSON.stringify({ tree: { sha } }), { status: 200 });
      }
      if (url.pathname.startsWith(`/repos/${repo}/git/trees/`)) {
        if (treeError) return new Response(JSON.stringify({ message: 'tree fail' }), { status: 500 });
        const sha = url.pathname.slice(`/repos/${repo}/git/trees/`.length);
        if (truncated) return new Response(JSON.stringify({ truncated: true, tree: [] }), { status: 200 });
        const mode = modes[sha] || '100644';
        return new Response(JSON.stringify({
          truncated: false,
          tree: [{ path: envPath, type: 'blob', mode }],
        }), { status: 200 });
      }
      if (url.pathname.startsWith(`/repos/${repo}/contents/`)) {
        if (contentsError) return new Response(JSON.stringify({ message: 'read fail' }), { status: 500 });
        const ref = url.searchParams.get('ref');
        return new Response(ref === baseSha ? baseBytes : headBytes, { status: 200 });
      }
      if (url.pathname === `/repos/${repo}/bom-json`) {
        return new Response(Buffer.concat([bom, Buffer.from(JSON.stringify({ ok: true }))]), { status: 200 });
      }
      return new Response(JSON.stringify({ message: `unexpected ${url.pathname}` }), { status: 404 });
    },
  });

  // 正常纯注释 UTF-8 字节 + 双端 100644 -> true；普通 JSON 请求仍正常剥离 BOM 解析
  const okApi = makeRealApi();
  assert.equal(await isEnvCommentOnlyChange(okApi, envPath, baseSha, headSha), true);
  assert.deepEqual(await okApi.request('GET', `/repos/${repo}/bom-json`), { ok: true });

  // head 起始 BOM / 双端起始 BOM / 非法 UTF-8 / NUL 字节 -> false
  for (const [label, opts] of [
    ['head 起始 BOM', { headBytes: Buffer.concat([bom, Buffer.from(commentOnlyEnv)]) }],
    ['双端起始 BOM', { baseBytes: Buffer.concat([bom, Buffer.from(baseEnv)]), headBytes: Buffer.concat([bom, Buffer.from(commentOnlyEnv)]) }],
    ['非法 UTF-8 字节', { headBytes: Buffer.from([0x23, 0xff, 0x0a]) }],
    ['含 NUL 字节', { headBytes: Buffer.from('# ok\0\nPORT=3000\n# TOKEN=\n') }],
    ['非注释改动', { headBytes: Buffer.from('# new\nPORT=3001\n# TOKEN=\n') }],
    ['正向权限翻转 100644->100755', { headBytes: Buffer.from(baseEnv), modes: { [baseSha]: '100644', [headSha]: '100755' } }],
    ['反向权限翻转 100755->100644', { headBytes: Buffer.from(baseEnv), modes: { [baseSha]: '100755', [headSha]: '100644' } }],
    ['树截断', { truncated: true }],
    ['commit/tree 读取失败', { treeError: true }],
    ['contents 读取失败', { contentsError: true }],
  ]) {
    assert.equal(await isEnvCommentOnlyChange(makeRealApi(opts), envPath, baseSha, headSha), false, label);
  }

  // 非白名单路径 / 非法 SHA / 相同 SHA
  assert.equal(await isEnvCommentOnlyChange(okApi, 'deploy/deploy.sh', baseSha, headSha), false);
  assert.equal(await isEnvCommentOnlyChange(okApi, envPath, 'bad-sha', headSha), false);
  assert.equal(await isEnvCommentOnlyChange(okApi, envPath, baseSha, 'bad-sha'), false);
  assert.equal(await isEnvCommentOnlyChange(okApi, envPath, headSha, headSha), false);

  // 非字符串 JSON 响应（mock 适配器场景）同样 Fail-Closed
  const jsonApi = {
    repo,
    async request(_method, path) {
      if (path.includes('/git/commits/')) return { tree: { sha: baseSha } };
      if (path.includes('/git/trees/')) return { truncated: false, tree: [{ path: envPath, type: 'blob', mode: '100644' }] };
      return { PORT: 3000 };
    },
  };
  assert.equal(await isEnvCommentOnlyChange(jsonApi, envPath, baseSha, headSha), false);
});

test('codeAutoMergeScope 与自动合并：deploy/deploy.env.example 仅就地纯注释、双端 100644 且含实时 main 放行', async () => {
  const envPath = 'deploy/deploy.env.example';
  const baseEnv = '# 缓存配置\nPORT=3000\n# CLOUDFLARE_API_TOKEN=\n';
  const commentOnlyEnv = '# 缓存与分析配置\n\nPORT=3000\n# CLOUDFLARE_API_TOKEN=\n';
  const activeChangeEnv = '# 缓存配置\nPORT=3000\nCLOUDFLARE_API_TOKEN=\n';

  // 1. 与 src/ 和 package.json 正式三位版本递增同 PR，端到端允许自动合并
  const ok = codeFixture();
  ok.files = [
    { filename: 'src/lib/report-length.js', status: 'modified' },
    { filename: 'package.json', status: 'modified' },
    { filename: envPath, status: 'modified' },
  ];
  ok.pr.changed_files = ok.files.length;
  ok.contents.set(`${baseSha}:package.json`, { version: '1.82.2', scripts: {} });
  ok.contents.set(`${headSha}:package.json`, { version: '1.82.3', scripts: {} });
  ok.contents.set(`${baseSha}:${envPath}`, baseEnv);
  ok.contents.set(`${headSha}:${envPath}`, commentOnlyEnv);
  await ok.merge();
  assert.deepEqual(ok.merges, [{ pr: prNumber, sha: headSha, issue: number }]);

  // 2. 非注释改动拦截
  const nonComment = codeFixture();
  nonComment.files = [{ filename: envPath, status: 'modified' }];
  nonComment.contents.set(`${baseSha}:${envPath}`, baseEnv);
  nonComment.contents.set(`${headSha}:${envPath}`, activeChangeEnv);
  const nonCommentBlockers = await codeAutoMergeScope(nonComment.api, nonComment.pr, nonComment.files, nonComment.config, baseSha);
  assert.match(nonCommentBlockers.join('\n'), /部署配置模板存在非注释改动、文件模式异常或证据缺失/);
  assert.equal((await nonComment.merge()).outcome, 'skipped');
  assert.equal(nonComment.merges.length, 0);

  // 2b. 权限位双向变化（内容不变）、树截断或读取失败均拦截
  for (const [label, patch] of [
    ['100644->100755', (f) => { f.treeMode = (sha) => sha === headSha ? '100755' : '100644'; }],
    ['100755->100644', (f) => { f.treeMode = (sha) => sha === baseSha ? '100755' : '100644'; }],
    ['tree 截断', (f) => { f.treeTruncated = true; }],
    ['tree 读取失败', (f) => { f.treeError = true; }],
  ]) {
    const f = codeFixture();
    patch(f);
    f.files = [{ filename: envPath, status: 'modified' }];
    f.contents.set(`${baseSha}:${envPath}`, baseEnv);
    f.contents.set(`${headSha}:${envPath}`, baseEnv);
    const blockers = await codeAutoMergeScope(f.api, f.pr, f.files, f.config, baseSha);
    assert.match(blockers.join('\n'), /部署配置模板存在非注释改动、文件模式异常或证据缺失/, label);
  }

  // 3. 未包含当前 main 拦截
  const stale = codeFixture();
  stale.files = [{ filename: envPath, status: 'modified' }];
  stale.mergeBase = 'd'.repeat(40);
  stale.contents.set(`${baseSha}:${envPath}`, baseEnv);
  stale.contents.set(`${headSha}:${envPath}`, commentOnlyEnv);
  const staleBlockers = await codeAutoMergeScope(stale.api, stale.pr, stale.files, stale.config, baseSha);
  assert.match(staleBlockers.join('\n'), /未包含当前 main/);

  // 4. added / removed / renamed（新旧路径任一侧）均拦截
  for (const file of [
    { filename: envPath, status: 'added' },
    { filename: envPath, status: 'removed' },
    { filename: envPath, status: 'renamed', previous_filename: 'docs/old.md' },
    { filename: 'docs/new.md', status: 'renamed', previous_filename: envPath },
  ]) {
    const f = codeFixture();
    f.files = [file];
    f.contents.set(`${baseSha}:${envPath}`, baseEnv);
    f.contents.set(`${headSha}:${envPath}`, commentOnlyEnv);
    const blockers = await codeAutoMergeScope(f.api, f.pr, f.files, f.config, baseSha);
    assert.match(blockers.join('\n'), /部署配置模板仅允许就地修改注释/, JSON.stringify(file));
  }

  // 5. 权限非 100644（nonNormalFiles 返回）拦截
  const nonNormal = codeFixture();
  nonNormal.files = [{ filename: envPath, status: 'modified' }];
  nonNormal.invalidFile = true;
  nonNormal.contents.set(`${baseSha}:${envPath}`, baseEnv);
  nonNormal.contents.set(`${headSha}:${envPath}`, commentOnlyEnv);
  const nonNormalBlockers = await codeAutoMergeScope(nonNormal.api, nonNormal.pr, nonNormal.files, nonNormal.config, baseSha);
  assert.match(nonNormalBlockers.join('\n'), /非普通文件或文件类型无法核实/);

  // 6. 显式列入 manual_paths 或 require_design_paths 拦截
  for (const mutate of [
    (cfg) => { cfg.automation.code_auto_merge.manual_paths = [...cfg.automation.code_auto_merge.manual_paths, envPath]; },
    (cfg) => { cfg.require_design_paths = [...cfg.require_design_paths, envPath]; },
  ]) {
    const f = codeFixture();
    mutate(f.config);
    f.files = [{ filename: envPath, status: 'modified' }];
    f.contents.set(`${baseSha}:${envPath}`, baseEnv);
    f.contents.set(`${headSha}:${envPath}`, commentOnlyEnv);
    const blockers = await codeAutoMergeScope(f.api, f.pr, f.files, f.config, baseSha);
    assert.match(blockers.join('\n'), /代码 PR 命中人工合并红线/);
  }

  // 7. deploy/deploy.sh 仅改注释仍拦截
  const scriptPr = codeFixture();
  scriptPr.files = [{ filename: 'deploy/deploy.sh', status: 'modified' }];
  scriptPr.contents.set(`${baseSha}:deploy/deploy.sh`, '#!/usr/bin/env bash\necho 1\n');
  scriptPr.contents.set(`${headSha}:deploy/deploy.sh`, '#!/usr/bin/env bash\n# comment\necho 1\n');
  const scriptBlockers = await codeAutoMergeScope(scriptPr.api, scriptPr.pr, scriptPr.files, scriptPr.config, baseSha);
  assert.match(scriptBlockers.join('\n'), /代码 PR 命中人工合并红线/);
});

test('classifyPull：deploy/deploy.env.example 与免部署、业务代码、人工路径组合分流一致', async () => {
  const envPath = 'deploy/deploy.env.example';
  const baseEnv = '# 说明\nPORT=3000\n# TOKEN=\n';
  const commentOnlyEnv = '# 新说明\n\nPORT=3000\n# TOKEN=\n';
  const activeChangeEnv = '# 说明\nPORT=3001\n# TOKEN=\n';
  const commonSha = 'e'.repeat(40);
  const rules = deployRules(testConfig());

  const makeLightApi = ({ contents = new Map(), compareFailed = false, treeMode = '100644', treeTruncated = false, treeError = false } = {}) => {
    const requests = [];
    return {
      repo,
      requests,
      async request(method, path, options) {
        requests.push({ method, path });
        const url = new URL(path, 'https://api.github.com');
        if (url.pathname.startsWith(`/repos/${repo}/compare/`)) {
          if (compareFailed) throw new Error('模拟 compare 失败');
          return { merge_base_commit: { sha: commonSha } };
        }
        if (url.pathname.startsWith(`/repos/${repo}/git/commits/`)) {
          if (treeError) throw new Error('模拟 commit 失败');
          const sha = url.pathname.slice(`/repos/${repo}/git/commits/`.length);
          return { tree: { sha } };
        }
        if (url.pathname.startsWith(`/repos/${repo}/git/trees/`)) {
          if (treeError) throw new Error('模拟 tree 失败');
          const sha = url.pathname.slice(`/repos/${repo}/git/trees/`.length);
          if (treeTruncated) return { truncated: true, tree: [] };
          const mode = typeof treeMode === 'function' ? treeMode(sha) : treeMode;
          return {
            truncated: false,
            tree: [{ path: envPath, type: 'blob', mode }],
          };
        }
        if (url.pathname.startsWith(`/repos/${repo}/contents/`)) {
          assert.equal(options.accept, 'application/vnd.github.raw+json');
          const relPath = url.pathname.slice(`/repos/${repo}/contents/`.length);
          if (relPath === envPath) assert.equal(options.rawText, true);
          else assert.equal(options.rawText, undefined);
          const key = `${url.searchParams.get('ref')}:${relPath}`;
          if (!contents.has(key)) throw new Error('模拟读取失败');
          return contents.get(key);
        }
        throw new Error(`意外请求：${path}`);
      },
    };
  };

  const makePr = (files) => ({ ...pull('code'), changed_files: files.length });
  const envOk = new Map([[`${commonSha}:${envPath}`, baseEnv], [`${headSha}:${envPath}`, commentOnlyEnv]]);
  const envSame = new Map([[`${commonSha}:${envPath}`, baseEnv], [`${headSha}:${envPath}`, baseEnv]]);
  const envBad = new Map([[`${commonSha}:${envPath}`, baseEnv], [`${headSha}:${envPath}`, activeChangeEnv]]);

  // docs/ + 纯注释 -> no-deploy
  let files = [{ filename: 'docs/guide.md', status: 'modified' }, { filename: envPath, status: 'modified' }];
  assert.equal(await classifyPull(makeLightApi({ contents: envOk }), makePr(files), files, rules), 'no-deploy');

  // docs/ + 权限位双向变化（同内容）/ 缺失 status / 树截断 / 树读取失败 -> manual
  assert.equal(await classifyPull(makeLightApi({ contents: envSame, treeMode: (sha) => sha === headSha ? '100755' : '100644' }), makePr(files), files, rules), 'manual');
  assert.equal(await classifyPull(makeLightApi({ contents: envSame, treeMode: (sha) => sha === commonSha ? '100755' : '100644' }), makePr(files), files, rules), 'manual');
  assert.equal(await classifyPull(makeLightApi({ contents: envOk, treeTruncated: true }), makePr(files), files, rules), 'manual');
  assert.equal(await classifyPull(makeLightApi({ contents: envOk, treeError: true }), makePr(files), files, rules), 'manual');
  const missingStatus = [{ filename: 'docs/guide.md', status: 'modified' }, { filename: envPath }];
  assert.equal(await classifyPull(makeLightApi({ contents: envOk }), makePr(missingStatus), missingStatus, rules), 'manual');

  // docs/ + package.json(纯版本) + 纯注释 -> no-deploy
  const bothOk = new Map([
    ...envOk,
    [`${commonSha}:package.json`, { version: '1.82.2', name: 'ai-sota' }],
    [`${headSha}:package.json`, { version: '1.82.3', name: 'ai-sota' }],
  ]);
  files = [
    { filename: 'docs/guide.md', status: 'modified' },
    { filename: 'package.json', status: 'modified' },
    { filename: envPath, status: 'modified' },
  ];
  assert.equal(await classifyPull(makeLightApi({ contents: bothOk }), makePr(files), files, rules), 'no-deploy');

  // src/app.js + 纯注释 -> deploy
  files = [{ filename: 'src/app.js', status: 'modified' }, { filename: envPath, status: 'modified' }];
  assert.equal(await classifyPull(makeLightApi({ contents: envOk }), makePr(files), files, rules), 'deploy');

  // src/app.js + 非注释 / compare 失败 / 读取失败 -> manual
  assert.equal(await classifyPull(makeLightApi({ contents: envBad }), makePr(files), files, rules), 'manual');
  assert.equal(await classifyPull(makeLightApi({ contents: envOk, compareFailed: true }), makePr(files), files, rules), 'manual');
  assert.equal(await classifyPull(makeLightApi({ contents: new Map() }), makePr(files), files, rules), 'manual');

  // docs/ + 非注释 / 改名 / 删除 / 显式列入 rules.manual -> manual
  files = [{ filename: 'docs/guide.md', status: 'modified' }, { filename: envPath, status: 'modified' }];
  assert.equal(await classifyPull(makeLightApi({ contents: envBad }), makePr(files), files, rules), 'manual');
  for (const envFile of [
    { filename: envPath, status: 'renamed', previous_filename: 'docs/old.md' },
    { filename: envPath, status: 'removed' },
  ]) {
    const combo = [{ filename: 'docs/guide.md', status: 'modified' }, envFile];
    assert.equal(await classifyPull(makeLightApi({ contents: envOk }), makePr(combo), combo, rules), 'manual');
  }
  const explicitRules = { ...rules, manual: [...rules.manual, envPath] };
  assert.equal(await classifyPull(makeLightApi({ contents: envOk }), makePr(files), files, explicitRules), 'manual');

  // deploy/deploy.sh + 纯注释 -> manual 且不发起多余 compare/文件读取
  const shApi = makeLightApi({ contents: envOk });
  files = [{ filename: 'deploy/deploy.sh', status: 'modified' }, { filename: envPath, status: 'modified' }];
  assert.equal(await classifyPull(shApi, makePr(files), files, rules), 'manual');
  assert.deepEqual(shApi.requests, []);
});
