import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  archive,
  dispatchReview,
  prepare,
  publish,
  renderPrompt,
} from '../scripts/ci/tri-agent-control.mjs';
import {
  GitHubApi,
  parseUpstreamDispatchMarkers,
  renderManagedMarker,
  renderUpstreamDispatchMarker,
} from '../scripts/ci/tri-agent-lib.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const BASE_SHA = '0'.repeat(40);
const REPO = 'zxq1002/AI-SOTA';

function setupWorkspace(t, { withPlan = true, planIssue = 233, planPath = 'docs/plans/issue-233-demo.md' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tri-admission-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github'), { recursive: true });
  mkdirSync(join(dir, 'discuss'), { recursive: true });
  mkdirSync(join(dir, 'deploy'), { recursive: true });
  mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
  mkdirSync(join(dir, 'src/db'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.65.1' }));
  writeFileSync(join(dir, 'CHANGELOG.md'), '| v1.65.1 | 2026-12-15 | init |\n');
  writeFileSync(join(dir, 'src/db.js'), '// db\n');
  writeFileSync(join(dir, 'src/db/init.js'), '// init\n');
  if (withPlan) {
    mkdirSync(join(dir, 'docs/plans'), { recursive: true });
    writeFileSync(join(dir, planPath), `# Plan ${planIssue}\n`);
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.invalid'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base commit'], { cwd: dir });
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, baseCommit, contextOut: join(dir, '.tri-agent/context.json'), existingDir: join(dir, '.tri-agent/existing') };
}

function withEnv(t, overrides) {
  const keys = Object.keys(overrides);
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makePull({
  number = 244,
  state = 'open',
  phase = 'code',
  builder = 'opencode',
  issueNumber = 233,
  branch = 'feat/issue-233-demo',
  planPath = 'docs/plans/issue-233-demo.md',
  sha = SHA_A,
  baseSha = BASE_SHA,
  headRepo = REPO,
  baseRepo = REPO,
  baseRef = 'main',
  mergedAt = null,
  mergedBy = null,
  mergeCommitSha = null,
} = {}) {
  return {
    number,
    state,
    merged_at: mergedAt,
    merged_by: mergedBy,
    merge_commit_sha: mergeCommitSha,
    base: { ref: baseRef, sha: baseSha, repo: { full_name: baseRepo } },
    head: { ref: branch, sha, repo: { full_name: headRepo } },
    body: renderManagedMarker({
      schema: 1,
      pr_number: number,
      issue_number: issueNumber,
      phase,
      builder,
      branch,
      plan_path: planPath,
      revision_base_sha: SHA_A,
    }),
  };
}

test('§4.2 派发身份准入：拦截非 main、非 workflow_dispatch、非法 actor 与非法重跑 triggering_actor', async (t) => {
  const { dir, contextOut, existingDir } = setupWorkspace(t);
  const api = {
    async getPull() {
      return makePull({ number: 244 });
    },
    async getIssue() {
      return { number: 233, title: 'Demo', state: 'open', body: 'ok', user: { login: 'zxq1002' }, labels: [{ name: 'tri-agent:start' }] };
    },
    async listPullCommits() { return []; },
    async listPullsForCommit() { return []; },
    async listClosedPulls() { return []; },
    async findReceipt() { return { ok: false }; },
    async dispatchWorkflow() { throw new Error('准入失败前不应派发'); },
  };

  const baseEnv = {
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'zxq1002',
    GITHUB_TRIGGERING_ACTOR: 'zxq1002',
    GITHUB_RUN_ID: '100',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_OUTPUT: undefined,
  };

  for (const [badEnv, pattern] of [
    [{ ...baseEnv, GITHUB_EVENT_NAME: 'pull_request' }, /workflow_dispatch/],
    [{ ...baseEnv, GITHUB_REF: 'refs/heads/feat/evil' }, /main 分支/],
    [{ ...baseEnv, GITHUB_ACTOR: 'outsider' }, /白名单维护者/],
    [{ ...baseEnv, GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'outsider' }, /白名单维护者/],
    [{ ...baseEnv, GITHUB_ACTOR: 'github-actions[bot]', GITHUB_TRIGGERING_ACTOR: 'outsider' }, /未授权的重跑触发身份/],
    [{ ...baseEnv, GITHUB_ACTOR: '', GITHUB_TRIGGERING_ACTOR: 'zxq1002' }, /缺少触发身份/],
  ]) {
    withEnv(t, badEnv);
    await assert.rejects(
      () => prepare({ action: 'review_pr', pr: '244', 'full-review': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, { api }),
      pattern,
    );
  }

  // Fork PR 或错 base PR 在派发 full_review 前即被拦截（零 dispatchWorkflow 调用）
  withEnv(t, baseEnv);
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '244', 'full-review': 'true', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: { ...api, async getPull() { return makePull({ headRepo: 'evil/AI-SOTA' }); } } },
    ),
    /同仓 PR/,
  );
  await assert.rejects(
    () => prepare(
      { action: 'review_pr', pr: '244', 'full-review': 'true', 'context-out': contextOut, 'existing-dir': existingDir },
      { api: { ...api, async getPull() { return makePull({ baseRef: 'dev' }); } } },
    ),
    /main 为目标/,
  );
});

test('§4.2 轻量通道与 draft_design 准入：核对开放需求、作者白名单、双标签、路径契约与机器人登记', async (t) => {
  const { dir, baseCommit, contextOut, existingDir } = setupWorkspace(t, { withPlan: false });
  withEnv(t, {
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_TRIGGERING_ACTOR: 'zxq1002',
    GITHUB_OUTPUT: undefined,
  });

  let issueState = {
    number: 233,
    title: 'Lite Fix',
    state: 'open',
    body: 'lite',
    user: { login: 'zxq1002' },
    labels: [{ name: 'tri-agent:start' }, { name: 'tri-agent:lite' }],
  };
  let issueComments = [{ id: 1, user: { type: 'Bot', login: 'github-actions[bot]' }, body: '<!-- tri-agent-auto:issue_to_design -->\n已登记' }];

  const api = {
    async getIssue() { return issueState; },
    async findOpenPullByHead() { return null; },
    async listIssueComments() { return issueComments; },
  };

  // 合法轻量机器人派发通过，并输出 expected_start_sha
  const outFile = join(dir, 'gha.out');
  process.env.GITHUB_OUTPUT = outFile;
  await prepare({ action: 'implement_code', issue: '233', 'skip-design': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, { api });
  const ctx = JSON.parse(readFileSync(contextOut, 'utf8'));
  assert.equal(ctx.expected_start_sha, baseCommit);
  assert.match(readFileSync(outFile, 'utf8'), new RegExp(`expected_start_sha<<[^\\n]+\\n${baseCommit}\\n`));

  // 缺 tri-agent:lite 标签拒绝
  issueState = { ...issueState, labels: [{ name: 'tri-agent:start' }] };
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'skip-design': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, { api }),
    /tri-agent:lite/,
  );

  // draft_design 带有 tri-agent:lite 标签拒绝
  await assert.rejects(
    () => prepare({ action: 'draft_design', issue: '233', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: { ...api, async getIssue() { return { ...issueState, labels: [{ name: 'tri-agent:start' }, { name: 'tri-agent:lite' }] }; } },
    }),
    /禁止进入标准方案接力/,
  );

  // 非白名单作者拒绝
  issueState = { ...issueState, user: { login: 'stranger' }, labels: [{ name: 'tri-agent:start' }, { name: 'tri-agent:lite' }] };
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'skip-design': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, { api }),
    /allowed_authors 白名单/,
  );

  // 机器人派发缺少登记拒绝
  issueState = { ...issueState, user: { login: 'zxq1002' }, labels: [{ name: 'tri-agent:start' }, { name: 'tri-agent:lite' }] };
  issueComments = [];
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'skip-design': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, { api }),
    /缺少机器人自动接力登记/,
  );
});

test('§4.2 机器人标准 implement_code 接力：白名单人工合并与授权自动 squash 合并分流核验', async (t) => {
  const planPath = 'docs/plans/issue-233-demo.md';
  const { dir, baseCommit, contextOut, existingDir } = setupWorkspace(t, { withPlan: true, planPath });
  withEnv(t, {
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]',
    GITHUB_OUTPUT: undefined,
  });

  const designSha = SHA_B;
  const issueNumber = 233;
  const designPrNumber = 238;

  const buildApi = ({
    mergedBy = { type: 'User', login: 'zxq1002' },
    designComments = [{ id: 10, user: { type: 'Bot', login: 'github-actions[bot]' }, body: '<!-- tri-agent-auto:design_merge_to_code -->\nrelayed' }],
    issueComments = [],
    statuses = [{ context: 'ci', state: 'success' }, { context: 'tri-agent-gate', state: 'success' }],
    hasNormalFile = true,
    requireCompleteFail = false,
  } = {}) => {
    const dPr = makePull({
      number: designPrNumber,
      state: 'closed',
      phase: 'design',
      builder: 'antigravity',
      issueNumber,
      branch: 'design/issue-233-demo',
      planPath,
      sha: designSha,
      mergedAt: '2026-12-15T01:00:00Z',
      mergedBy,
      mergeCommitSha: baseCommit,
    });
    return {
      async getIssue() {
        return { number: issueNumber, title: 'Demo', state: 'open', body: 'ok', user: { login: 'zxq1002' }, labels: [{ name: 'tri-agent:start' }] };
      },
      async findOpenPullByHead() { return null; },
      async listPullsForCommit() { return [dPr]; },
      async listClosedPulls() { return [dPr]; },
      async getPull(n) { return n === designPrNumber ? dPr : null; },
      async hasNormalFile(path, sha) { return path === planPath && sha === baseCommit && hasNormalFile; },
      async getCombinedStatus(sha) { return { sha, statuses }; },
      async listIssueComments(num, opts) {
        if (requireCompleteFail && opts?.requireComplete && num === issueNumber) {
          throw new Error('无法在分页上限内确认当前授权');
        }
        return num === designPrNumber ? designComments : issueComments;
      },
      async findReceipt({ reviewer }) {
        return {
          ok: true,
          receipt: {
            schema: 2, pr_number: designPrNumber, issue_number: issueNumber, phase: 'design',
            checked_out_sha: designSha, builder: 'antigravity', reviewer, verdict: 'APPROVE',
            blocking: [], suggestions: [], run_id: 1,
          },
          artifact: { id: 1, created_at: '2026-12-15T00:30:00Z' },
        };
      },
    };
  };

  // 1) 白名单人工合并通过
  await prepare({ action: 'implement_code', issue: String(issueNumber), 'context-out': contextOut, 'existing-dir': existingDir }, { api: buildApi() });

  // 2) 非授权人工合并拒绝
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: String(issueNumber), 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: buildApi({ mergedBy: { type: 'User', login: 'outsider' } }),
    }),
    /合并者未获授权/,
  );

  // 3) 机器人 auto-merge 合并 + 正确 head 标记 + 最新 /tri-agent auto-merge-design 通过
  const botMergeApi = buildApi({
    mergedBy: { type: 'Bot', login: 'github-actions[bot]' },
    designComments: [
      { id: 10, user: { type: 'Bot', login: 'github-actions[bot]' }, body: '<!-- tri-agent-auto:design_merge_to_code -->\nrelayed' },
      { id: 11, user: { type: 'Bot', login: 'github-actions[bot]' }, body: `<!-- tri-agent-auto:design_auto_merge:${designSha} -->\nmerged` },
    ],
    issueComments: [
      { id: 20, user: { type: 'User', login: 'zxq1002' }, body: '/tri-agent hold-design' },
      { id: 21, user: { type: 'User', login: 'zxq1002' }, body: '/tri-agent auto-merge-design' },
    ],
  });
  await prepare({ action: 'implement_code', issue: String(issueNumber), 'context-out': contextOut, 'existing-dir': existingDir }, { api: botMergeApi });

  // 4) 后续 hold-design 撤回、错 SHA 标记、伪 bot 或不完整分页均拒绝
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: String(issueNumber), 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: buildApi({
        mergedBy: { type: 'Bot', login: 'github-actions[bot]' },
        designComments: [
          { id: 10, user: { type: 'Bot', login: 'github-actions[bot]' }, body: '<!-- tri-agent-auto:design_merge_to_code -->\nrelayed' },
          { id: 11, user: { type: 'Bot', login: 'github-actions[bot]' }, body: `<!-- tri-agent-auto:design_auto_merge:${designSha} -->\nmerged` },
        ],
        issueComments: [
          { id: 21, user: { type: 'User', login: 'zxq1002' }, body: '/tri-agent auto-merge-design' },
          { id: 22, user: { type: 'User', login: 'zxq1002' }, body: '/tri-agent hold-design' },
        ],
      }),
    }),
    /hold-design/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: String(issueNumber), 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: buildApi({
        mergedBy: { type: 'Bot', login: 'github-actions[bot]' },
        designComments: [
          { id: 10, user: { type: 'Bot', login: 'github-actions[bot]' }, body: '<!-- tri-agent-auto:design_merge_to_code -->\nrelayed' },
          { id: 11, user: { type: 'Bot', login: 'github-actions[bot]' }, body: `<!-- tri-agent-auto:design_auto_merge:${SHA_C} -->\nwrong` },
        ],
        issueComments: [{ id: 21, user: { type: 'User', login: 'zxq1002' }, body: '/tri-agent auto-merge-design' }],
      }),
    }),
    /缺少与原 head 匹配的机器人合并登记/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: String(issueNumber), 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: buildApi({
        mergedBy: { type: 'User', login: 'github-actions[bot]' }, // 伪装 type: User 的同名用户
      }),
    }),
    /合并者未获授权/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: String(issueNumber), 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: buildApi({
        mergedBy: { type: 'Bot', login: 'github-actions[bot]' },
        designComments: [
          { id: 10, user: { type: 'Bot', login: 'github-actions[bot]' }, body: '<!-- tri-agent-auto:design_merge_to_code -->\nrelayed' },
          { id: 11, user: { type: 'Bot', login: 'github-actions[bot]' }, body: `<!-- tri-agent-auto:design_auto_merge:${designSha} -->\nmerged` },
        ],
        requireCompleteFail: true,
      }),
    }),
    /无法在分页上限内确认当前授权/,
  );
});

test('§4.2 上游发布接力：dispatchReview 先写评论后派发、ci-fix 进行中步绿放行、滞后重试与伪标记拒绝', async (t) => {
  const planPath = 'docs/plans/issue-233-demo.md';
  const { dir, contextOut, existingDir } = setupWorkspace(t, { withPlan: true, planPath });
  const prNumber = 244;
  const headSha = SHA_A;

  // 1) dispatchReview: 评论失败零派发；成功后写唯一结构化标记并传 upstream_comment_id
  const postedComments = [];
  const dispatched = [];
  const failingApi = {
    async commentIssue() { throw new Error('GitHub 评论失败'); },
    async dispatchWorkflow() { throw new Error('评论失败后不应触发 review_pr'); },
  };
  await assert.rejects(
    () => dispatchReview({ pr: String(prNumber), sha: headSha, issue: '233', 'run-id': '701', 'run-attempt': '1', 'ci-fix': true, 'ci-recheck': true }, { api: failingApi }),
    /GitHub 评论失败/,
  );

  const okDispatchApi = {
    async commentIssue(target, body) {
      const id = 888001 + postedComments.length;
      postedComments.push({ id, target, body });
      return { id };
    },
    async dispatchWorkflow(wf, ref, inputs) {
      dispatched.push({ wf, ref, inputs });
    },
  };
  await dispatchReview({ pr: String(prNumber), sha: headSha, issue: '233', 'run-id': '701', 'run-attempt': '2', 'ci-fix': true, 'ci-recheck': true }, { api: okDispatchApi });
  assert.equal(postedComments.length, 1);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0].inputs, {
    action: 'review_pr',
    pr_number: String(prNumber),
    upstream_comment_id: '888001',
    ci_recheck: 'true',
  });
  const parsedMarker = parseUpstreamDispatchMarkers(postedComments[0].body);
  assert.equal(parsedMarker.invalidCount, 0);
  assert.deepEqual(parsedMarker.markers, [{
    upstream_run_id: 701,
    upstream_run_attempt: 2,
    source: 'ci-fix',
    pr_number: prNumber,
    head_sha: headSha,
  }]);

  // 2) prepare(review_pr) 核验上游状态（含 ci-fix Job 仍 in_progress、步骤传播短暂滞后与各种伪造/漂移拒绝）
  withEnv(t, {
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]',
    GITHUB_OUTPUT: undefined,
  });

  let jobPolls = 0;
  const designPr = makePull({
    number: 238,
    state: 'closed',
    phase: 'design',
    builder: 'antigravity',
    issueNumber: 233,
    branch: 'design/issue-233-demo',
    planPath,
    sha: SHA_B,
    mergedAt: '2026-12-15T00:00:00Z',
    mergeCommitSha: SHA_C,
  });
  const makeUpstreamApi = ({
    commentUser = { type: 'Bot', login: 'github-actions[bot]' },
    commentIssueUrl = `https://api.github.com/repos/${REPO}/issues/${prNumber}`,
    commentCreatedAt = '2026-12-15T02:01:00Z',
    commentBody = postedComments[0].body,
    commitAuthor = { name: 'tri-agent[bot]', email: 'tri-agent[bot]@users.noreply.github.com' },
    runAttempt = 2,
    runPath = '.github/workflows/tri-agent-dev.yml',
    runCreatedAt = '2026-12-15T02:00:00Z',
    runConclusion = null,
    jobsFn = null,
  } = {}) => ({
    async getPull(n) { return n === 238 ? designPr : makePull({ number: prNumber, sha: headSha, planPath }); },
    async getIssue() { return { number: 233, title: 'Demo', state: 'open', body: 'ok' }; },
    async getIssueComment() {
      return { id: 888001, user: commentUser, issue_url: commentIssueUrl, created_at: commentCreatedAt, body: commentBody };
    },
    async getCommit() { return { sha: headSha, commit: { author: commitAuthor } }; },
    async getWorkflowRunFresh() {
      return {
        id: 701,
        run_attempt: runAttempt,
        path: runPath,
        event: 'workflow_dispatch',
        head_branch: 'main',
        repository: { full_name: REPO },
        actor: { login: 'zxq1002' },
        triggering_actor: { login: 'zxq1002' },
        conclusion: runConclusion,
        created_at: runCreatedAt,
      };
    },
    async listWorkflowRunAttemptJobs() {
      if (jobsFn) return jobsFn();
      jobPolls += 1;
      if (jobPolls === 1) {
        // 模拟首次读取时步骤状态尚在 propagation 中
        return [
          { name: 'prepare', status: 'completed', conclusion: 'success' },
          { name: 'publish CI fix', status: 'in_progress', conclusion: null, steps: [{ name: '校验反作弊红线、推送 CI 自修并刷新 CI', status: 'in_progress', conclusion: null }] },
        ];
      }
      return [
        { name: 'prepare', status: 'completed', conclusion: 'success' },
        {
          name: 'publish CI fix',
          status: 'in_progress', // 允许在后续派发步骤仍为 in_progress
          conclusion: null,
          steps: [{ name: '校验反作弊红线、推送 CI 自修并刷新 CI', status: 'completed', conclusion: 'success' }],
        },
      ];
    },
    async listPullCommits() { return []; },
    async listPullsForCommit() { return [designPr]; },
    async listClosedPulls() { return [designPr]; },
    async findReceipt({ phase, reviewer }) {
      if (phase === 'design') {
        return {
          ok: true,
          receipt: {
            schema: 2, pr_number: 238, issue_number: 233, phase: 'design',
            checked_out_sha: SHA_B, builder: 'antigravity', reviewer, verdict: 'APPROVE',
            blocking: [], suggestions: [], run_id: 1,
          },
          artifact: { id: 1, created_at: '2026-12-15T00:00:00Z' },
        };
      }
      return { ok: false };
    },
  });

  // ci-fix：第 1 次查步骤未落盘，第 2 次步绿 + Job in_progress 放行
  await prepare(
    { action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir },
    { api: makeUpstreamApi(), upstreamRetryAttempts: 3, upstreamRetryMs: 0 },
  );
  assert.equal(jobPolls, 2);

  // revision：publish revision completed + success 放行（code 需带 ci_recheck=true）
  const revMarkerBody = `rev\n\n${renderUpstreamDispatchMarker({ upstream_run_id: 701, upstream_run_attempt: 2, source: 'revision', pr_number: prNumber, head_sha: headSha })}`;
  await prepare(
    { action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir },
    {
      api: makeUpstreamApi({
        commentBody: revMarkerBody,
        jobsFn: () => [
          { name: 'prepare', status: 'completed', conclusion: 'success' },
          { name: 'publish revision', status: 'completed', conclusion: 'success' },
        ],
      }),
    },
  );

  // 负向用例逐一拒绝
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'context-out': contextOut, 'existing-dir': existingDir }, { api: makeUpstreamApi() }),
    /必须提供正整数 upstream_comment_id/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'full-review': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, { api: makeUpstreamApi() }),
    /禁止启用 full_review/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: makeUpstreamApi({ commentUser: { type: 'User', login: 'zxq1002' } }),
    }),
    /不是 github-actions\[bot\] 所写/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: makeUpstreamApi({ commentIssueUrl: `https://api.github.com/repos/${REPO}/issues/999` }),
    }),
    /不属于本仓 PR/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: makeUpstreamApi({ commentBody: `${postedComments[0].body}\n${renderUpstreamDispatchMarker({ upstream_run_id: 702, upstream_run_attempt: 1, source: 'ci-fix', pr_number: prNumber, head_sha: headSha })}` }),
    }),
    /唯一合法/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: makeUpstreamApi({ runAttempt: 3 }),
    }),
    /旧 attempt/,
  );
  for (const [label, override] of [
    ['repository.full_name', { repository: undefined }],
    ['run_attempt', { run_attempt: undefined }],
    ['actor.login', { actor: undefined }],
    ['triggering_actor.login', { triggering_actor: undefined }],
  ]) {
    await assert.rejects(
      () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
        api: {
          ...makeUpstreamApi(),
          async getWorkflowRunFresh() {
            const base = await makeUpstreamApi().getWorkflowRunFresh();
            return { ...base, ...override };
          },
        },
      }),
      /缺少/,
      `缺少 ${label} 时必须 Fail-Closed 拒绝`,
    );
  }
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: makeUpstreamApi({ commitAuthor: { name: 'someone', email: 'someone@example.invalid' } }),
    }),
    /tri-agent\[bot\]/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: makeUpstreamApi({ commentCreatedAt: '2026-12-15T01:59:59Z' }),
    }),
    /时间顺序不合法/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, {
      api: makeUpstreamApi({
        jobsFn: () => [
          { name: 'prepare', status: 'completed', conclusion: 'success' },
          { name: 'publish CI fix', status: 'completed', conclusion: 'failure', steps: [{ name: '校验反作弊红线、推送 CI 自修并刷新 CI', status: 'completed', conclusion: 'failure' }] },
        ],
      }),
    }),
    /conclusion|failure/i,
  );

  // 人工触发 review_pr 禁止传入 upstream_comment_id 或 ci_recheck
  withEnv(t, { GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002' });
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'upstream-comment-id': '888001', 'context-out': contextOut, 'existing-dir': existingDir }, { api: makeUpstreamApi() }),
    /禁止传入 upstream_comment_id/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: String(prNumber), 'ci-recheck': 'true', 'context-out': contextOut, 'existing-dir': existingDir }, { api: makeUpstreamApi() }),
    /禁止启用 ci_recheck/,
  );
});

test('archive：head 漂移或 published-sha 不符时停止自动修订并拒绝生成 revision-request.json', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-archive-drift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  withEnv(t, { GITHUB_RUN_ID: '12345', GITHUB_OUTPUT: join(dir, 'gha.out') });
  const raw = join(dir, 'raw');
  const existing = join(dir, 'existing');
  mkdirSync(raw, { recursive: true });
  mkdirSync(existing, { recursive: true });
  const base = { schema: 2, pr_number: 244, issue_number: 233, phase: 'code', checked_out_sha: SHA_A, builder: 'opencode', run_id: 12345, run_attempt: 1, suggestions: [] };
  writeFileSync(join(raw, 'review-codex.json'), JSON.stringify({ ...base, reviewer: 'codex', verdict: 'REQUEST_CHANGES', blocking: [{ location: 'src/a.js:1', detail: 'fix' }] }));
  writeFileSync(join(raw, 'review-antigravity.json'), JSON.stringify({ ...base, reviewer: 'antigravity', verdict: 'APPROVE', blocking: [] }));

  const args = {
    action: 'implement_code', phase: 'code', builder: 'opencode', pr: '244', sha: SHA_A, issue: '233', round: '1',
    'review-run-attempt': '1', 'raw-dir': raw, 'existing-dir': existing, 'out-dir': join(dir, 'out'),
    'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
    'revision-out': join(dir, 'revision.json'), 'max-revisions': '2', 'revisions-used': '0', 'run-url': 'https://x',
  };

  archive({ ...args, 'published-sha': SHA_B }, { livePr: { state: 'open', head: { sha: SHA_A } } });
  let summary = JSON.parse(readFileSync(args['summary-out'], 'utf8'));
  assert.equal(summary.revise, false);
  assert.equal(summary.head_drifted, true);
  assert.equal(existsSync(args['revision-out']), false);
  assert.match(readFileSync(args['comment-out'], 'utf8'), /HEAD 漂移/);

  archive(args, { livePr: { state: 'open', head: { sha: SHA_C } } });
  summary = JSON.parse(readFileSync(args['summary-out'], 'utf8'));
  assert.equal(summary.revise, false);
  assert.equal(summary.head_drifted, true);
  assert.equal(existsSync(args['revision-out']), false);
});

test('tri-agent-dev.yml 与 dev.md：条件工具提示词渲染及受控接入契约核验', (t) => {
  const workflow = readFileSync(new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url), 'utf8');
  assert.match(workflow, /upstream_comment_id:/);
  assert.match(workflow, /resume_head_sha:/);
  assert.match(workflow, /--resume-head-sha/);
  assert.match(workflow, /expected_start_sha: \$\{\{ steps\.prepare\.outputs\.expected_start_sha \}\}/);
  assert.match(workflow, /EXPECTED_START_SHA: \$\{\{ needs\.prepare\.outputs\.expected_start_sha \}\}/);
  assert.match(workflow, /运行 Builder 原地修订（\$\{\{ needs\.prepare\.outputs\.builder \}\}，\$\{\{ needs\.prepare\.outputs\.phase \}\}）/);
  assert.match(workflow, /scripts\/ci\/builder-test-session\.py/);
  assert.match(workflow, /scripts\/ci\/check-builder-test-lock\.py/);
  assert.match(workflow, /scripts\/builder-test\/fingerprint\.py/);
  assert.match(workflow, /git show "\$ref:scripts\/ci\/builder-test-session\.py" > "\$RUNNER_TEMP\/control\/builder-test-session\.py"/);
  assert.match(workflow, /--builder-test-stage build/);
  assert.match(workflow, /--builder-test-stage revise/);
  assert.match(workflow, /--verify-head/);

  // build / revise 在 code 阶段对三家 Builder 开启受控自测；入口未就绪或握手被拒时由 run-agent.sh 回退原路径
  const buildJob = workflow.slice(workflow.indexOf('\n  build:'), workflow.indexOf('\n  publish:'));
  const reviseJob = workflow.slice(workflow.indexOf('\n  revise:'), workflow.indexOf('\n  publish-revision:'));
  for (const [label, job, stage] of [['build', buildJob, 'build'], ['revise', reviseJob, 'revise']]) {
    assert.match(job, new RegExp(`--builder-test-stage ${stage}`), label);
    assert.match(job, /--builder-test-mode "\$test_mode"/, label);
    assert.match(job, /\[ "\$BUILDER" = "opencode" \] \|\| \[ "\$BUILDER" = "codex" \] \|\| \[ "\$BUILDER" = "antigravity" \]/, label);
  }

  // ci-fix 复用隔离自测，review 不得开启本地测试注入
  const ciFixJob = workflow.slice(workflow.indexOf('\n  ci-fix:'), workflow.indexOf('\n  publish-ci-fix:'));
  const reviewJob = workflow.slice(workflow.indexOf('\n  review:'), workflow.indexOf('\n  archive:'));
  const notifyJob = workflow.slice(workflow.indexOf('\n  notify-stalled:'));
  assert.match(ciFixJob, /--builder-test-stage ci-fix/);
  for (const [job, stage] of [[buildJob, 'build'], [reviseJob, 'revise'], [ciFixJob, 'ci-fix']]) {
    assert.match(job, new RegExp("git add -A\\s+python3 -I .*--check-required " + stage + " .*\\s+git diff --cached --binary"));
    assert.match(job, /\[ -S "\/run\/ai-sota-test\/control\.sock" \] \|\| \[ -f "\/usr\/local\/lib\/ai-sota-test\/mcp\.py" \]/, stage);
    assert.match(job, /--builder-test-require-admission/, stage);
    assert.match(job, /admission_aborted/, stage);
    assert.match(job, /admission_failed: \$\{\{ steps\.agent\.outputs\.admission_failed \}\}/, stage);
    assert.match(job, /selftest_blocked: \$\{\{ steps\.export\.outputs\.selftest_blocked \}\}/, stage);
    // 启动 Builder 前先做受控自测依赖锁三方预检，锁与主干不一致时快速失败
    const preflightIdx = job.indexOf('校验受控自测依赖锁与主干指纹');
    const agentIdx = job.indexOf('id: agent');
    assert.ok(preflightIdx > 0 && preflightIdx < agentIdx, `${stage} 依赖锁预检必须先于 Builder 执行`);
    assert.match(job, /if: steps\.render\.outputs\.test_mode == 'enabled'/, stage);
    assert.match(job, /check-builder-test-lock\.py/, stage);
    assert.match(job, /--fingerprint-script/, stage);
    assert.match(job, /deps_lock_blocked: \$\{\{ steps\.deps_lock\.outputs\.deps_lock_blocked \}\}/, stage);
    assert.match(job, /deps_lock_reason: \$\{\{ steps\.deps_lock\.outputs\.deps_lock_reason \}\}/, stage);
  }
  assert.match(notifyJob, /needs\.build\.outputs\.admission_failed == 'true'/);
  assert.match(notifyJob, /needs\.build\.outputs\.selftest_blocked == 'true'/);
  assert.match(notifyJob, /needs\.build\.outputs\.deps_lock_blocked == 'true'/);
  assert.match(notifyJob, /needs\.ci-fix\.outputs\.admission_failed == 'true'/);
  assert.match(notifyJob, /needs\.ci-fix\.outputs\.deps_lock_blocked == 'true'/);
  assert.match(notifyJob, /needs\.revise\.outputs\.admission_failed == 'true'/);
  assert.match(notifyJob, /needs\.revise\.outputs\.deps_lock_blocked == 'true'/);
  assert.match(notifyJob, /notify builder_test_admission_failed/);
  assert.match(notifyJob, /notify builder_selftest_blocked/);
  assert.match(notifyJob, /notify builder_deps_lock_blocked/);
  assert.doesNotMatch(reviewJob, /--builder-test-stage/);

  // 首期保留 build / revise / ci-fix 三处宿主依赖安装（跳过生命周期脚本），容器自测只复用镜像内依赖
  assert.equal((workflow.match(/run: npm ci --ignore-scripts/g) || []).length, 3);

  // 提示词渲染：disabled vs enabled 无残留占位符且规则互斥
  const dir = mkdtempSync(join(tmpdir(), 'tri-dev-prompt-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctxFile = join(dir, 'context.json');
  writeFileSync(ctxFile, JSON.stringify({
    repo: REPO,
    issue_number: 233,
    issue_title: 'Test Prompt',
    issue_body: 'body',
    phase: 'code',
    builder: 'opencode',
    branch: 'feat/issue-233-test',
    plan_path: null,
    project_version: '1.65.2',
    today: '2026-12-15',
  }));
  const tpl = new URL('../.github/prompts/dev.md', import.meta.url);
  const outDisabled = join(dir, 'disabled.md');
  const outEnabled = join(dir, 'enabled.md');
  renderPrompt({ template: tpl, context: ctxFile, out: outDisabled, 'builder-test-mode': 'disabled' });
  renderPrompt({ template: tpl, context: ctxFile, out: outEnabled, 'builder-test-mode': 'enabled' });

  const disabledText = readFileSync(outDisabled, 'utf8');
  const enabledText = readFileSync(outEnabled, 'utf8');
  assert.doesNotMatch(disabledText, /\{\{[A-Z0-9_]+\}\}/);
  assert.doesNotMatch(enabledText, /\{\{[A-Z0-9_]+\}\}/);
  assert.match(disabledText, /最终总结中说明“测试由 CI 执行”即可/);
  assert.match(disabledText, /无本地受控工具或入口未就绪时沿用 CI 路径/);
  assert.doesNotMatch(disabledText, /builder_test/);
  assert.match(enabledText, /builder_test/);
  assert.match(enabledText, /客户端可能显示 MCP 服务器前缀/);
  assert.match(enabledText, /首次实现、CI 自修与评审修订/);
  assert.match(enabledText, /先对相关改动运行检查/);
  assert.match(enabledText, /核心验收契约.*真实入口.*副作用/);
  assert.match(enabledText, /优先.*test-file.*1～5.*非上限/);
  assert.match(enabledText, /discuss\/` 直属 `test_\*\.py`/);
  assert.match(enabledText, /DISCUSSION_GROUP_DIR/);
  assert.match(enabledText, /评审修订.*阻塞项.*直接影响/);
  assert.match(enabledText, /npm test.*正式 CI.*全局.*本地.*test-all/);
  assert.match(enabledText, /停止.*外围.*扫测/);
  assert.match(enabledText, /同一快照.*已通过.*不重复/);
  assert.match(enabledText, /时序.*一次诊断性复跑/);
  assert.match(enabledText, /同一快照.*超时.*禁止.*重跑/);
  assert.match(enabledText, /串行.*避免在单轮中并行发起多个 `js-check`\/`py-check`.*BUSY.*未执行.*RUNNING.*续等/);
  assert.match(enabledText, /最终总结逐项列出执行项、当前快照、结果及仍待正式 CI 核验项/);
  assert.match(enabledText, /未实际挂载 .*严禁改在宿主直接运行仓库命令.*必测补丁.*阻塞/);
  assert.doesNotMatch(disabledText, /同一快照|test-all/);
  assert.match(enabledText, /严禁.*直接运行/);

  const devPromptRaw = readFileSync(tpl, 'utf8');
  assert.match(devPromptRaw, /避免在单轮中并行发起多个 `js-check`\/`py-check`/);
});

test('GitHubApi.getBranchHead 分段编码斜杠并恢复推送后未建 PR 的分支起点', async (t) => {
  // 1) GitHubApi.getBranchHead 保留分支斜杠，不得把 / 编成 %2F
  let requestedPath = '';
  const ghApi = new GitHubApi({
    repo: REPO,
    token: 'tok',
    fetchImpl: async (url) => {
      requestedPath = new URL(url).pathname;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async text() {
          return JSON.stringify({ ref: 'refs/heads/feat/issue-88-demo', object: { type: 'commit', sha: SHA_A } });
        },
      };
    },
  });
  const gotSha = await ghApi.getBranchHead('feat/issue-88-demo');
  assert.equal(gotSha, SHA_A);
  assert.equal(requestedPath, `/repos/${REPO}/git/ref/heads/feat/issue-88-demo`);

  // 2) publish 推分支后 createPull 失败 -> 重跑 prepare 固定 expected_start_sha -> 空补丁 publish 恢复建 PR
  const root = mkdtempSync(join(tmpdir(), 'tri-resume-branch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bareOrigin = join(root, 'origin.git');
  const work = join(root, 'work');
  const cloneBuild = join(root, 'build-checkout');
  execFileSync('git', ['init', '--bare', '-q', bareOrigin]);

  const planPath = 'docs/plans/issue-233-demo.md';
  mkdirSync(join(work, '.github'), { recursive: true });
  mkdirSync(join(work, 'docs/plans'), { recursive: true });
  mkdirSync(join(work, 'src'), { recursive: true });
  writeFileSync(join(work, '.github/tri-agent.json'), readFileSync(new URL('../.github/tri-agent.json', import.meta.url)));
  writeFileSync(join(work, planPath), '# Plan 233\n');
  writeFileSync(join(work, 'package.json'), JSON.stringify({ version: '1.65.2' }));
  writeFileSync(join(work, 'CHANGELOG.md'), '| v1.65.2 | 2026-12-15 | init |\n');
  writeFileSync(join(work, 'src/demo.js'), 'export const v = 1;\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: work });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: work });
  execFileSync('git', ['config', 'user.email', 'tester@example.invalid'], { cwd: work });
  execFileSync('git', ['add', '.'], { cwd: work });
  execFileSync('git', ['commit', '-qm', 'base commit'], { cwd: work });
  execFileSync('git', ['remote', 'add', 'origin', bareOrigin], { cwd: work });
  execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: work });
  const mainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();

  const branch = 'feat/issue-233-demo';
  const patchFile = join(root, 'fix.patch');
  writeFileSync(
    patchFile,
    [
      'diff --git a/src/demo.js b/src/demo.js',
      '--- a/src/demo.js',
      '+++ b/src/demo.js',
      '@@ -1 +1 @@',
      '-export const v = 1;',
      '+export const v = 2;',
      '',
    ].join('\n'),
  );
  const ctxFile = join(root, 'context.json');
  writeFileSync(ctxFile, JSON.stringify({
    phase: 'code',
    builder: 'opencode',
    issue_number: 233,
    issue_title: 'Demo',
    branch,
    plan_path: planPath,
  }));

  withEnv(t, {
    GITHUB_WORKSPACE: work,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'zxq1002',
    GITHUB_TRIGGERING_ACTOR: 'zxq1002',
    GITHUB_OUTPUT: join(root, 'gha.out'),
  });

  // 2a) publish 成功推分支但 createPull 失败
  await assert.rejects(
    () => publish({
      context: ctxFile,
      phase: 'code',
      issue: '233',
      builder: 'opencode',
      branch,
      patch: patchFile,
    }, {
      api: {
        async findOpenPullByHead() { return null; },
        async createPull() { throw new Error('simulated createPull outage'); },
      },
    }),
    /simulated createPull outage/,
  );

  const pushedSha = execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: bareOrigin, encoding: 'utf8' }).trim();
  assert.notEqual(pushedSha, mainSha);
  const pushedMessage = execFileSync('git', ['log', '-1', '--format=%B', pushedSha], { cwd: bareOrigin, encoding: 'utf8' });

  // 切回干净 main 模拟下一次托管 prepare
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: work });
  execFileSync('git', ['branch', '-D', branch], { cwd: work });

  const designPr = makePull({
    number: 238,
    state: 'closed',
    phase: 'design',
    builder: 'antigravity',
    issueNumber: 233,
    branch: 'design/issue-233-demo',
    planPath,
    sha: SHA_B,
    mergedAt: '2026-12-15T00:00:00Z',
    mergedBy: { type: 'User', login: 'zxq1002' },
    mergeCommitSha: mainSha,
  });

  const makeResumeApi = ({
    branchSha = pushedSha,
    branchErr = null,
    tipAuthor = { name: 'tri-agent[bot]', email: 'tri-agent[bot]@users.noreply.github.com' },
    tipCommitter = { name: 'tri-agent[bot]', email: 'tri-agent[bot]@users.noreply.github.com' },
    tipMessage = pushedMessage,
  } = {}) => ({
    async getIssue() { return { number: 233, title: 'Demo', state: 'open', body: 'ok', user: { login: 'zxq1002' }, labels: [{ name: 'tri-agent:start' }] }; },
    async findOpenPullByHead() { return null; },
    async getBranchHead() {
      if (branchErr) throw branchErr;
      return branchSha;
    },
    async getCommit() {
      return {
        sha: branchSha,
        commit: { author: tipAuthor, committer: tipCommitter, message: tipMessage },
      };
    },
    async listPullsForCommit() { return [designPr]; },
    async listClosedPulls() { return [designPr]; },
    async getPull(n) { return n === 238 ? designPr : null; },
    async hasNormalFile(p, sha) { return p === planPath && sha === mainSha; },
    async findReceipt({ reviewer }) {
      return {
        ok: true,
        receipt: {
          schema: 2, pr_number: 238, issue_number: 233, phase: 'design',
          checked_out_sha: SHA_B, builder: 'antigravity', reviewer, verdict: 'APPROVE',
          blocking: [], suggestions: [], run_id: 1,
        },
        artifact: { id: 1, created_at: '2026-12-15T00:00:00Z' },
      };
    },
  });

  // 2b) 负向用例：缺少或错误 resume-head-sha、机器人自动续做、非建 PR 入口传参、伪造作者、缺少 trailer、Builder 冲突、getBranchHead 500 均拒绝
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi(),
    }),
    /仅凭提交元数据不能证明推送来源/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': 'badsha', 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi(),
    }),
    /40 位完整小写十六进制/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': SHA_A, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi(),
    }),
    /不一致/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': SHA_A, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi({ branchSha: null }),
    }),
    /不存在或未领先 main/,
  );
  await assert.rejects(
    () => prepare({ action: 'review_pr', pr: '1', 'resume-head-sha': pushedSha, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi(),
    }),
    /禁止传入 resume_head_sha/,
  );
  withEnv(t, { GITHUB_ACTOR: 'github-actions[bot]', GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]' });
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi(),
    }),
    /机器人自动派发缺少独立托管发布凭据/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': pushedSha, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi(),
    }),
    /机器人自动派发禁止传入 resume_head_sha/,
  );
  withEnv(t, { GITHUB_ACTOR: 'zxq1002', GITHUB_TRIGGERING_ACTOR: 'zxq1002' });

  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': pushedSha, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi({ tipAuthor: { name: 'outsider', email: 'outsider@example.invalid' } }),
    }),
    /tri-agent\[bot\]/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': pushedSha, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi({ tipMessage: 'feat(#233): missing trailers' }),
    }),
    /缺少 Relates to #233/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', builder: 'codex', 'resume-head-sha': pushedSha, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi(),
    }),
    /Builder 为 opencode，与本次 codex 不一致/,
  );
  await assert.rejects(
    () => prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': pushedSha, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
      api: makeResumeApi({ branchErr: Object.assign(new Error('HTTP 500'), { status: 500 }) }),
    }),
    /HTTP 500/,
  );

  // 2c) 正向恢复：维护者传入完整 resume-head-sha 后，prepare 锁定原 Builder 与 expected_start_sha=pushedSha，build 检出校验通过
  await prepare({ action: 'implement_code', issue: '233', 'resume-head-sha': pushedSha, 'context-out': ctxFile, 'existing-dir': join(root, 'ex') }, {
    api: makeResumeApi(),
  });
  const recovered = JSON.parse(readFileSync(ctxFile, 'utf8'));
  assert.equal(recovered.expected_start_sha, pushedSha);
  assert.equal(recovered.resume_branch_sha, pushedSha);
  assert.equal(recovered.builder, 'opencode');
  assert.equal(recovered.retry_sha, undefined);

  // 模拟 build Job 检出 origin/$BRANCH 并在 npm ci 前做精确 SHA 断言
  execFileSync('git', ['clone', '-q', '--branch', 'main', bareOrigin, cloneBuild]);
  execFileSync('git', ['fetch', '-q', 'origin', branch], { cwd: cloneBuild });
  execFileSync('git', ['checkout', '-qB', branch, 'FETCH_HEAD'], { cwd: cloneBuild });
  const buildStartSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cloneBuild, encoding: 'utf8' }).trim();
  assert.equal(buildStartSha, recovered.expected_start_sha);

  // 2d) 模型空补丁退出后，头仍在 A 时 publish 复用已有推送提交成功创建 PR 并接力 CI
  const emptyPatch = join(root, 'empty.patch');
  writeFileSync(emptyPatch, '');
  let createdPrInput = null;
  const dispatchedWfs = [];
  await publish({
    context: ctxFile,
    phase: 'code',
    issue: '233',
    builder: 'opencode',
    branch,
    patch: emptyPatch,
  }, {
    api: {
      async findOpenPullByHead() { return null; },
      async createPull(payload) {
        createdPrInput = payload;
        return { number: 301, head: { sha: pushedSha } };
      },
      async updatePull() {},
      async dispatchWorkflow(wf, ref, inputs) { dispatchedWfs.push({ wf, ref, inputs }); },
    },
  });
  assert.equal(createdPrInput.head, branch);
  assert.deepEqual(dispatchedWfs, [{
    wf: 'ci.yml',
    ref: 'main',
    inputs: { pr_number: '301', head_sha: pushedSha },
  }]);

  // 2e) A 构建完成后远端分支推进到 B，publish 必须在应用补丁或创建 PR 前停止
  const driftWork = join(root, 'drift-pusher');
  execFileSync('git', ['clone', '-q', '--branch', branch, bareOrigin, driftWork]);
  execFileSync('git', ['config', 'user.name', 'tri-agent[bot]'], { cwd: driftWork });
  execFileSync('git', ['config', 'user.email', 'tri-agent[bot]@users.noreply.github.com'], { cwd: driftWork });
  writeFileSync(join(driftWork, 'src/demo.js'), 'export const v = 99;\n');
  execFileSync('git', ['add', 'src/demo.js'], { cwd: driftWork });
  execFileSync('git', ['commit', '-qm', 'advance branch to B'], { cwd: driftWork });
  execFileSync('git', ['push', '-q', 'origin', branch], { cwd: driftWork });
  const driftedShaB = execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: bareOrigin, encoding: 'utf8' }).trim();
  assert.notEqual(driftedShaB, pushedSha);

  const followPatch = join(root, 'follow.patch');
  writeFileSync(
    followPatch,
    [
      'diff --git a/src/demo.js b/src/demo.js',
      '--- a/src/demo.js',
      '+++ b/src/demo.js',
      '@@ -1 +1 @@',
      '-export const v = 2;',
      '+export const v = 3;',
      '',
    ].join('\n'),
  );
  let driftCreateCalls = 0;
  const driftApi = {
    async findOpenPullByHead() { return null; },
    async createPull() {
      driftCreateCalls += 1;
      return { number: 302, head: { sha: driftedShaB } };
    },
  };
  await assert.rejects(
    () => publish({ context: ctxFile, phase: 'code', issue: '233', builder: 'opencode', branch, patch: followPatch }, { api: driftApi }),
    /已偏离锁定基线/,
  );
  await assert.rejects(
    () => publish({ context: ctxFile, phase: 'code', issue: '233', builder: 'opencode', branch, patch: emptyPatch }, { api: driftApi }),
    /已偏离锁定基线/,
  );
  assert.equal(driftCreateCalls, 0);
  assert.equal(execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: bareOrigin, encoding: 'utf8' }).trim(), driftedShaB);
});
