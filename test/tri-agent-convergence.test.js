import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderManagedMarker, validateReceipt } from '../scripts/ci/tri-agent-lib.mjs';
import {
  BOT_COMMIT_EMAIL,
  BOT_COMMIT_NAME,
  classifyCiFailure,
  commentOnce,
  countConsecutiveCiFixes,
  extractCiFailureSummary,
  formatCiStatusSummary,
  isBotCommit,
  isCiFixCommit,
  sanitizeUntrustedText,
  validateCiFixAntiCheat,
  waitForCodeCi,
} from '../scripts/ci/tri-agent-ci-gate.mjs';
import {
  handleAutomation,
  parseBuilderCommand,
  resolveIssueBuilder,
} from '../scripts/ci/tri-agent-auto.mjs';
import {
  buildIncrementalDiffSummary,
  publish,
  renderPrompt,
} from '../scripts/ci/tri-agent-control.mjs';

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const SHA3 = 'c'.repeat(40);

function makeBotCommit(sha, message = 'feat(#181): init', parents = []) {
  return {
    sha,
    parents: parents.map((p) => ({ sha: p })),
    commit: {
      message,
      author: { name: BOT_COMMIT_NAME, email: BOT_COMMIT_EMAIL },
      committer: { name: BOT_COMMIT_NAME, email: BOT_COMMIT_EMAIL },
    },
  };
}

function makeHumanCommit(sha, message = 'fix: manual patch', parents = []) {
  return {
    sha,
    parents: parents.map((p) => ({ sha: p })),
    commit: {
      message,
      author: { name: 'maintainer', email: 'maintainer@users.noreply.github.com' },
      committer: { name: 'maintainer', email: 'maintainer@users.noreply.github.com' },
    },
  };
}

test('P0 机器人提交身份与按轮次独立连续 CI 自修计数', () => {
  const botInit = makeBotCommit(SHA1, 'feat(#181): init\n\nRelates to #181\n\nTri-Agent-Phase: code');
  const botFix1 = makeBotCommit(SHA2, 'fix(#181): ci fix 1\n\nTri-Agent-Action: ci-fix', [SHA1]);
  const botFix2 = makeBotCommit(SHA3, 'fix(#181): ci fix 2\n\nTri-Agent-Action: ci-fix', [SHA2]);
  const humanWithTrailer = makeHumanCommit('d'.repeat(40), 'fix: manual\n\nTri-Agent-Action: ci-fix', [SHA3]);
  const botRev1 = makeBotCommit('e'.repeat(40), 'feat(#181): rev1\n\nTri-Agent-Revision: 1', [SHA3]);

  assert.equal(isBotCommit(botInit), true);
  assert.equal(isBotCommit(humanWithTrailer), false);
  assert.equal(isCiFixCommit(botInit), false);
  assert.equal(isCiFixCommit(botFix1), true);
  assert.equal(isCiFixCommit(humanWithTrailer), false);

  assert.equal(countConsecutiveCiFixes([botFix2, botFix1, botInit]), 2);
  assert.equal(countConsecutiveCiFixes([botRev1, botFix2, botFix1, botInit]), 0);
  assert.equal(countConsecutiveCiFixes([humanWithTrailer, botFix2, botFix1]), 0);
});

test('P0 等待 CI 状态机：通过、head 前进静默中止、取消/瞬态耗尽/超时统一 Fail-Closed', async () => {
  const okRes = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    timeoutMs: 1000,
    pollIntervalMs: 0,
    api: {
      getPull: async () => ({ head: { sha: SHA1 } }),
      getLatestCommitStatus: async () => ({
        state: 'success',
        target_url: 'https://example.invalid/runs/9001',
        description: 'CI 通过',
      }),
    },
  });
  assert.equal(okRes.decision, 'proceed_review');
  assert.equal(okRes.ci_status.sha, SHA1);
  assert.match(formatCiStatusSummary(okRes.ci_status), new RegExp(SHA1));

  const supersededRes = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    timeoutMs: 1000,
    pollIntervalMs: 0,
    api: {
      getPull: async () => ({ head: { sha: SHA2 } }),
    },
  });
  assert.equal(supersededRes.decision, 'superseded');
  assert.equal(supersededRes.new_sha, SHA2);

  const cancelledRes = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    timeoutMs: 1000,
    pollIntervalMs: 0,
    api: {
      getPull: async () => ({ head: { sha: SHA1 } }),
      getLatestCommitStatus: async () => null,
      listWorkflowRunsForSha: async () => [{ id: 9002, status: 'completed', conclusion: 'cancelled', html_url: 'https://example.invalid/runs/9002' }],
    },
  });
  assert.equal(cancelledRes.decision, 'blocked');
  assert.equal(cancelledRes.alert_kind, 'ci_wait_failed');

  let calls = 0;
  const transientErr = Object.assign(new Error('503 Service Unavailable'), { status: 503 });
  const transientRes = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    timeoutMs: 5000,
    pollIntervalMs: 0,
    maxTransientErrors: 3,
    api: {
      getPull: async () => {
        calls += 1;
        throw transientErr;
      },
    },
  });
  assert.equal(calls, 3);
  assert.equal(transientRes.decision, 'blocked');
  assert.equal(transientRes.alert_kind, 'ci_wait_failed');

  let clock = 0;
  const timeoutRes = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    timeoutMs: 100,
    pollIntervalMs: 0,
    now: () => {
      clock += 60;
      return clock;
    },
    api: {
      getPull: async () => ({ head: { sha: SHA1 } }),
      getLatestCommitStatus: async () => ({ state: 'pending' }),
      listWorkflowRunsForSha: async () => [{ id: 9003, status: 'in_progress', conclusion: null }],
    },
  });
  assert.equal(timeoutRes.decision, 'blocked');
  assert.equal(timeoutRes.alert_kind, 'ci_wait_failed');
});

test('P0 红 CI 判定矩阵：自动链可自修、手动拦截、人工提交不改分支、敏感/基建硬停、连续2次耗尽', async () => {
  const fixableJobs = [{
    id: 101,
    name: 'test',
    conclusion: 'failure',
    steps: [{ name: '单元测试与回归', conclusion: 'failure' }],
  }];
  const sensitiveJobs = [{
    id: 102,
    name: 'test',
    conclusion: 'failure',
    steps: [{ name: '敏感信息扫描', conclusion: 'failure' }],
  }];
  const infraJobs = [{
    id: 103,
    name: 'test',
    conclusion: 'failure',
    steps: [{ name: '安装依赖', conclusion: 'failure' }],
  }];
  const logs = { 101: '✖ 导出测试失败\nAssertionError: expected 1 to equal 2' };

  const makeApi = ({ jobs, commits }) => ({
    getPull: async () => ({ head: { sha: commits[0].sha } }),
    getLatestCommitStatus: async () => ({
      state: 'failure',
      target_url: 'https://example.invalid/actions/runs/9100',
    }),
    listWorkflowRunJobs: async () => jobs,
    downloadJobLogs: async (id) => logs[id] || '',
    listPullCommits: async () => commits,
  });

  const fix1 = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    api: makeApi({ jobs: fixableJobs, commits: [makeBotCommit(SHA1, 'feat(#181): init')] }),
  });
  assert.equal(fix1.decision, 'ci_fix');
  assert.equal(fix1.ci_fix_number, 1);
  assert.match(fix1.summary, /单元测试与回归/);
  assert.match(fix1.summary, /AssertionError/);

  const manualBlocked = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'manual_review',
    api: makeApi({ jobs: fixableJobs, commits: [makeBotCommit(SHA1, 'feat(#181): init')] }),
  });
  assert.equal(manualBlocked.decision, 'blocked');
  assert.equal(manualBlocked.post_hint, true);
  assert.equal(manualBlocked.alert_kind, null);

  const humanBlocked = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    api: makeApi({ jobs: fixableJobs, commits: [makeHumanCommit(SHA1)] }),
  });
  assert.equal(humanBlocked.decision, 'blocked');
  assert.equal(humanBlocked.is_bot_commit, false);
  assert.equal(humanBlocked.post_hint, true);

  const sensitiveBlocked = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    api: makeApi({ jobs: sensitiveJobs, commits: [makeBotCommit(SHA1)] }),
  });
  assert.equal(sensitiveBlocked.decision, 'blocked');
  assert.equal(sensitiveBlocked.alert_kind, 'ci_sensitive_failed');

  const infraBlocked = await waitForCodeCi({
    prNumber: 181,
    sha: SHA1,
    entry: 'auto_publish',
    api: makeApi({ jobs: infraJobs, commits: [makeBotCommit(SHA1)] }),
  });
  assert.equal(infraBlocked.decision, 'blocked');
  assert.equal(infraBlocked.alert_kind, 'ci_non_fixable_failed');

  const botInit = makeBotCommit(SHA1, 'feat(#181): init');
  const botFix1 = makeBotCommit(SHA2, 'fix(#181): ci fix 1\n\nTri-Agent-Action: ci-fix', [SHA1]);
  const botFix2 = makeBotCommit(SHA3, 'fix(#181): ci fix 2\n\nTri-Agent-Action: ci-fix', [SHA2]);
  const exhausted = await waitForCodeCi({
    prNumber: 181,
    sha: SHA3,
    entry: 'auto_publish',
    api: makeApi({ jobs: fixableJobs, commits: [botFix2, botFix1, botInit] }),
  });
  assert.equal(exhausted.decision, 'blocked');
  assert.equal(exhausted.alert_kind, 'ci_fix_exhausted');
});

test('P0 反作弊校验与历史失败样本（#171/#176/敏感扫描）及不可信日志脱敏', () => {
  // 1. 禁止删除已有测试文件
  const delErrors = validateCiFixAntiCheat([{ status: 'D', path: 'test/foo.test.js' }], '');
  assert.equal(delErrors.length, 1);
  assert.match(delErrors[0], /禁止删除已有测试文件/);

  // 2. 禁止在测试文件中新增跳过标记
  const skipDiff = [
    '+++ b/test/sample.test.js',
    '+test.skip("bypass", () => {});',
    '+test("case", { skip: true }, () => {});',
  ].join('\n');
  const skipErrors = validateCiFixAntiCheat([{ status: 'M', path: 'test/sample.test.js' }], skipDiff);
  assert.equal(skipErrors.length, 2);

  // 正常业务代码修改不误报
  const cleanErrors = validateCiFixAntiCheat(
    [{ status: 'M', path: 'src/lib/util.js' }],
    '+++ b/src/lib/util.js\n+export const ok = true;\n',
  );
  assert.equal(cleanErrors.length, 0);

  // 3. 历史样本 #171（bash 语法错误）与 #176（合并前自检失败）均归类为可自修，敏感扫描归类为硬停
  const sample171 = classifyCiFailure({
    jobs: [{ id: 1, name: 'test', conclusion: 'failure', steps: [{ name: '单元测试与回归', conclusion: 'failure' }] }],
    logsByJob: { 1: 'deploy/backup-remote.sh: line 42: syntax error in conditional expression' },
  });
  assert.equal(sample171.category, 'fixable_code_failure');
  const sum171 = extractCiFailureSummary({
    runId: 1710,
    sha: SHA1,
    jobs: [{ id: 1, name: 'test', conclusion: 'failure', steps: [{ name: '单元测试与回归', conclusion: 'failure' }] }],
    logsByJob: { 1: 'deploy/backup-remote.sh: line 42: syntax error in conditional expression' },
    maxChars: 500,
  });
  assert.ok(sum171.length <= 500);
  assert.match(sum171, /line 42/);

  const sample176 = classifyCiFailure({
    jobs: [{ id: 2, name: 'test', conclusion: 'failure', steps: [{ name: '合并前三大自检', conclusion: 'failure' }] }],
    logsByJob: { 2: '合并前自检失败：CHANGELOG.md 与 package.json 版本不一致' },
  });
  assert.equal(sample176.category, 'fixable_code_failure');

  const sampleSensitive = classifyCiFailure({
    jobs: [{ id: 3, name: 'test', conclusion: 'failure', steps: [{ name: '敏感信息扫描', conclusion: 'failure' }] }],
    logsByJob: { 3: 'check:sensitive failed' },
  });
  assert.equal(sampleSensitive.category, 'sensitive_failed');

  // 4. 不可信日志脱敏与截断
  const sanitized = sanitizeUntrustedText('contact: user@example.com\n' + 'x'.repeat(300), 120);
  assert.ok(sanitized.length <= 120);
  assert.ok(!sanitized.includes('user@example.com'));
  assert.match(sanitized, /\[邮箱已脱敏\]/);
});

test('P1a Issue 评论指定 Builder 解析、权限白名单、覆盖/回退与自动接力派发回显', async () => {
  assert.equal(parseBuilderCommand('/tri-agent code-builder codex', 'code'), 'codex');
  assert.equal(parseBuilderCommand('/tri-agent design-builder antigravity', 'design'), 'antigravity');
  assert.equal(parseBuilderCommand('/tri-agent code-builder default', 'code'), 'default');
  assert.equal(parseBuilderCommand('/tri-agent code-builder unknown', 'code'), null);
  assert.equal(parseBuilderCommand('/tri-agent design-builder codex', 'code'), null);

  const commentsDefault = [
    { id: 1, user: { login: 'outsider', type: 'User' }, body: '/tri-agent code-builder antigravity' },
    { id: 2, user: { login: 'bot', type: 'Bot' }, body: '/tri-agent code-builder codex' },
    { id: 3, user: { login: 'zxq1002', type: 'User' }, body: '/tri-agent code-builder codex' },
    { id: 4, user: { login: 'zxq1002', type: 'User' }, body: '/tri-agent code-builder default' },
  ];
  assert.equal(
    await resolveIssueBuilder({ listIssueComments: async () => commentsDefault }, 181, ['zxq1002'], 'code'),
    null,
  );

  const commentsOverride = [
    { id: 10, user: { login: 'zxq1002', type: 'User' }, body: '/tri-agent code-builder codex' },
    { id: 11, user: { login: 'zxq1002', type: 'User' }, body: '/tri-agent code-builder antigravity' },
  ];
  assert.equal(
    await resolveIssueBuilder({ listIssueComments: async () => commentsOverride }, 181, ['zxq1002'], 'code'),
    'antigravity',
  );

  // 端到端 handleAutomation：issue_to_design 读取 design-builder 并透传 builder + 回显
  const dispatched = [];
  const postedComments = [];
  const res = await handleAutomation({
    eventName: 'issues',
    event: {
      action: 'labeled',
      repository: { full_name: 'zxq1002/AI-SOTA' },
      label: { name: 'tri-agent:start' },
      issue: { number: 181 },
    },
    config: {
      defaults: { design_builder: 'antigravity', code_builder: 'opencode' },
      automation: {
        issue_to_design: {
          enabled: true,
          trigger_label: 'tri-agent:start',
          allowed_authors: ['zxq1002'],
        },
      },
    },
    findPlan: () => null,
    api: {
      repo: 'zxq1002/AI-SOTA',
      request: async () => [],
      getIssue: async () => ({
        number: 181,
        state: 'open',
        user: { login: 'zxq1002', type: 'User' },
        labels: [{ name: 'tri-agent:start' }],
      }),
      listIssueComments: async () => [
        { id: 21, user: { login: 'zxq1002', type: 'User' }, body: '/tri-agent design-builder codex' },
      ],
      commentIssue: async (_num, body) => {
        postedComments.push(body);
        return { id: 99 };
      },
      dispatchWorkflow: async (wf, ref, inputs) => { dispatched.push({ wf, ref, inputs }); },
    },
  });
  assert.equal(res.outcome, 'dispatched');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].inputs.action, 'draft_design');
  assert.equal(dispatched[0].inputs.builder, 'codex');
  assert.equal(postedComments.length, 1);
  assert.match(postedComments[0], /builder=codex/);
});

test('P1b 复审最小增量上下文：SELF_PREVIOUS_VERDICT、降级、full_review 冷启动与 schema:2 不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-agent-conv-'));
  try {
    const ctxFile = join(dir, 'context.json');
    const ciFile = join(dir, 'ci.json');
    const outCode = join(dir, 'code.md');
    const outFull = join(dir, 'code-full.md');
    const outDesign = join(dir, 'design.md');

    writeFileSync(ciFile, JSON.stringify({
      sha: SHA2,
      state: 'success',
      run_url: 'https://example.invalid/actions/runs/9200',
      description: 'CI 通过',
    }));
    const baseCtx = {
      action: 'review_pr',
      repo: 'zxq1002/AI-SOTA',
      project_version: '1.57.0',
      changelog_date: '2026-12-06',
      today: '2026-12-06',
      phase: 'code',
      builder: 'opencode',
      issue_number: 181,
      issue_title: '优化代码阶段收敛',
      issue_body: '目标：CI 先行自修与复审上下文',
      pr_number: 182,
      head_sha: SHA2,
      base_sha: SHA1,
      branch: 'feat/issue-181-code-convergence',
      plan_path: null,
      revisions_used: 1,
      max_auto_revisions: 2,
      full_review: false,
      previous_review: {
        sha: SHA1,
        sources: { codex: SHA1, antigravity: SHA1 },
        blocking: [{ reviewer: 'antigravity', location: 'src/a.js:10', detail: '缺少边界检查' }],
      },
      previous_review_verdicts: { codex: 'APPROVE', antigravity: 'REQUEST_CHANGES' },
    };
    writeFileSync(ctxFile, JSON.stringify(baseCtx));

    renderPrompt({
      template: join(process.cwd(), '.github/prompts/review-code.md'),
      context: ctxFile,
      out: outCode,
      reviewer: 'codex',
      'ci-status': ciFile,
    });
    const codePrompt = readFileSync(outCode, 'utf8');
    assert.match(codePrompt, /APPROVE/);
    assert.match(codePrompt, new RegExp(SHA2));
    assert.match(codePrompt, /https:\/\/example\.invalid\/actions\/runs\/9200/);
    assert.ok(!/\{\{[A-Z0-9_]+\}\}/.test(codePrompt));

    assert.equal(buildIncrementalDiffSummary(SHA1, SHA2, dir), '（无）');

    writeFileSync(ctxFile, JSON.stringify({ ...baseCtx, full_review: true }));
    renderPrompt({
      template: join(process.cwd(), '.github/prompts/review-code.md'),
      context: ctxFile,
      out: outFull,
      reviewer: 'codex',
      'ci-status': ciFile,
    });
    const fullPrompt = readFileSync(outFull, 'utf8');
    assert.match(fullPrompt, /首审（完整独立审核）|无（首审）/);
    assert.ok(!/\{\{[A-Z0-9_]+\}\}/.test(fullPrompt));

    writeFileSync(ctxFile, JSON.stringify({ ...baseCtx, phase: 'design', full_review: false }));
    renderPrompt({
      template: join(process.cwd(), '.github/prompts/review-design.md'),
      context: ctxFile,
      out: outDesign,
      reviewer: 'codex',
    });
    const designPrompt = readFileSync(outDesign, 'utf8');
    assert.match(designPrompt, /APPROVE/);
    assert.ok(!/\{\{[A-Z0-9_]+\}\}/.test(designPrompt));

    const receiptCheck = validateReceipt({
      schema: 2,
      pr_number: 182,
      issue_number: 181,
      phase: 'code',
      checked_out_sha: SHA2,
      builder: 'opencode',
      reviewer: 'codex',
      verdict: 'APPROVE',
      blocking: [],
      suggestions: [],
      run_id: 9200,
      run_attempt: 1,
    });
    assert.equal(receiptCheck.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B2 身份或提交链不可读时统一 Fail-Closed，阻塞提示评论同 SHA 去重', async () => {
  const fixableJobs = [{
    id: 201,
    name: 'test',
    conclusion: 'failure',
    steps: [{ name: '单元测试与回归', conclusion: 'failure' }],
  }];
  const baseApi = {
    getPull: async () => ({ head: { sha: SHA2 } }),
    getLatestCommitStatus: async () => ({
      state: 'failure',
      target_url: 'https://example.invalid/actions/runs/9201',
    }),
    listWorkflowRunsForSha: async () => [],
    listWorkflowRunJobs: async () => fixableJobs,
    downloadJobLogs: async () => 'AssertionError: boom',
  };

  // listPullCommits 抛错或缺失目标 SHA → 统一 Fail-Closed 告警（ci_wait_failed），不误报人工提交、不突破连续上限
  const unknownChainRes = await waitForCodeCi({
    prNumber: 182,
    sha: SHA2,
    entry: 'auto_publish',
    api: {
      ...baseApi,
      listPullCommits: async () => { throw new Error('502 bad gateway'); },
    },
  });
  assert.equal(unknownChainRes.decision, 'blocked');
  assert.equal(unknownChainRes.alert_kind, 'ci_wait_failed');
  assert.ok(!unknownChainRes.post_hint);

  // commentOnce 同一 marker 只发送一次，避免同一红灯 SHA 重复刷屏
  const posted = [];
  const commentApi = {
    listIssueComments: async () => posted.map((body, idx) => ({ id: idx + 1, body })),
    commentIssue: async (_num, body) => { posted.push(body); },
  };
  assert.equal(await commentOnce(commentApi, 182, `<!-- tri-agent-ci-blocked:${SHA2} -->`, 'CI 未通过'), true);
  assert.equal(await commentOnce(commentApi, 182, `<!-- tri-agent-ci-blocked:${SHA2} -->`, 'CI 未通过'), false);
  assert.equal(posted.length, 1);
});

test('B4 增量摘要成功路径：真实 git 仓库输出 log/stat、遵守长度预算并脱敏邮箱与敏感字段', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'tri-agent-inc-'));
  const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'tester']);
    git(['config', 'user.email', 'tester@example.com']);
    writeFileSync(join(repoDir, 'demo.js'), 'export const a = 1;\n');
    git(['add', 'demo.js']);
    git(['commit', '-m', 'init commit']);
    const sha1 = git(['rev-parse', 'HEAD']);

    writeFileSync(join(repoDir, 'demo.js'), 'export const a = 2;\nexport const b = 3;\n');
    git(['add', 'demo.js']);
    git(['commit', '-m', 'fix: handle edge case contact owner@example.com']);
    const sha2 = git(['rev-parse', 'HEAD']);

    const summary = buildIncrementalDiffSummary(sha1, sha2, repoDir, 240);
    assert.ok(summary.length <= 240);
    assert.match(summary, /fix: handle edge case/);
    assert.match(summary, /demo\.js/);
    assert.ok(!summary.includes('owner@example.com'));
    assert.match(summary, /\[邮箱已脱敏\]/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('B1 publish --ci-fix 真实仓库端到端：推送 CI 自修提交、不扣减修订次数并派发新 SHA 的 ci.yml', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tri-agent-cifix-pub-'));
  const bareDir = join(root, 'origin.git');
  const workDir = join(root, 'work');
  const outFile = join(root, 'gh-output.txt');
  const prevWorkspace = process.env.GITHUB_WORKSPACE;
  const prevOutput = process.env.GITHUB_OUTPUT;
  const git = (args, cwd = workDir) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  try {
    execFileSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' });
    execFileSync('git', ['clone', bareDir, workDir], { encoding: 'utf8' });
    git(['checkout', '-b', 'main']);
    git(['config', 'user.name', 'tester']);
    git(['config', 'user.email', 'tester@example.com']);
    writeFileSync(join(workDir, 'app.js'), 'export const val = 1;\n');
    git(['add', 'app.js']);
    git(['commit', '-m', 'init main']);
    git(['push', '-u', 'origin', 'main']);

    const branch = 'feat/issue-181-code-convergence';
    git(['checkout', '-b', branch]);
    writeFileSync(join(workDir, 'app.js'), 'export const val = 2;\n');
    git(['add', 'app.js']);
    git(['commit', '-m', 'feat(#181): init code\n\nRelates to #181\n\nTri-Agent-Phase: code']);
    git(['push', '-u', 'origin', branch]);
    const baseSha = git(['rev-parse', 'HEAD']);

    // 生成合法 CI 自修补丁（不删除测试、不加 skip）
    writeFileSync(join(workDir, 'app.js'), 'export const val = 3;\n');
    const patchContent = execFileSync('git', ['diff', '--binary'], { cwd: workDir, encoding: 'utf8' });
    git(['checkout', '--', 'app.js']);
    const patchFile = join(root, 'ci-fix.patch');
    writeFileSync(patchFile, patchContent);

    const ctxFile = join(root, 'context.json');
    writeFileSync(ctxFile, JSON.stringify({
      phase: 'code',
      issue_number: 181,
      issue_title: '优化代码阶段收敛',
      builder: 'opencode',
      branch,
      plan_path: null,
      max_auto_revisions: 2,
    }));
    writeFileSync(outFile, '');

    const markerBody = `${renderManagedMarker({
      schema: 1,
      pr_number: 182,
      issue_number: 181,
      phase: 'code',
      builder: 'opencode',
      branch,
      plan_path: null,
      revision_base_sha: baseSha,
    })}\n\nRelates to #181\n`;

    const dispatched = [];
    const api = {
      findOpenPullByHead: async () => ({
        number: 182,
        state: 'open',
        body: markerBody,
        head: { sha: baseSha, ref: branch },
        base: { ref: 'main' },
      }),
      dispatchWorkflow: async (wf, ref, inputs) => {
        dispatched.push({ wf, ref, inputs });
      },
    };

    process.env.GITHUB_WORKSPACE = workDir;
    process.env.GITHUB_OUTPUT = outFile;

    await publish({
      context: ctxFile,
      phase: 'code',
      issue: '181',
      builder: 'opencode',
      branch,
      'base-sha': baseSha,
      'ci-fix': true,
      patch: patchFile,
    }, { api });

    const newHeadSha = git(['rev-parse', 'HEAD']);
    assert.notEqual(newHeadSha, baseSha);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].wf, 'ci.yml');
    assert.equal(dispatched[0].ref, 'main');
    assert.deepEqual(dispatched[0].inputs, { pr_number: '182', head_sha: newHeadSha });

    const ghOut = readFileSync(outFile, 'utf8');
    assert.match(ghOut, /publish_result<<[^\n]+\npublished\n/);
    assert.match(ghOut, new RegExp(`head_sha<<[^\\n]+\\n${newHeadSha}\\n`));
    assert.match(ghOut, /revisions_used<<[^\n]+\n0\n/);

    const commitMsg = git(['log', '-1', '--format=%B', newHeadSha]);
    assert.match(commitMsg, /Tri-Agent-Action: ci-fix/);
    assert.equal(git(['log', '-1', '--format=%an <%ae>', newHeadSha]), `${BOT_COMMIT_NAME} <${BOT_COMMIT_EMAIL}>`);
  } finally {
    if (prevWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = prevWorkspace;
    if (prevOutput === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = prevOutput;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CI 失败摘要忽略成功噪声，保留 Node 与 Python 诊断并跨任务去重', () => {
  const noise = '2026-12-27T12:52:22.95Z ✔ Fail-Closed 发送 failed 消息\n'.repeat(25)
    + 'ok 12 - ERROR: 测试成功\n' + '- 模拟评审记录\n'.repeat(20);
  const logs = noise + [
    '✖ 宿主用量 (125.3ms)', 'test at test/worker.test.js:472:1',
    'AssertionError [ERR_ASSERTION]: expected frozen', "actual: '终审用量'", "expected: '议题冻结'",
    'FAIL: test_init (discuss.test_worker.HostRuntimeContract.test_init)',
    'File "discuss/test_worker.py", line 123, in test_init',
    "KeyError: 'model'", 'AssertionError: 1 != 0',
  ].join('\n');
  const summary = extractCiFailureSummary({
    jobs: ['test', 'cross-repo-test'].map((name) => ({ name, conclusion: 'failure' })),
    logsByJob: { test: logs, 'cross-repo-test': logs.replace('125.3ms', '230ms') + '\nERROR: test_compat' },
  });
  for (const detail of ['worker.test.js:472', 'actual:', 'expected:', 'test_init', 'line 123', 'KeyError', '1 != 0', 'cross-repo-test', 'test_compat']) {
    assert.ok(summary.includes(detail), summary);
  }
  assert.equal(summary.split('宿主用量').length, 2);
  assert.doesNotMatch(summary, /Fail-Closed|测试成功|模拟评审/);
});

test('CI 无明确失败标记时提供脱敏尾部，保留任务、链接和长度限制', () => {
  const summary = extractCiFailureSummary({
    jobs: [{ name: 'test', conclusion: 'failure', steps: [{ name: '回归', conclusion: 'failure' }] }],
    logsByJob: { test: '✔ failed\n联系 user@example.org\n异常退出\n' + 'x'.repeat(1000) },
    runUrl: 'https://example.org/run/123', maxChars: 200,
  });
  assert.match(summary, /run\/123.*回归.*日志尾部.*异常退出/s);
  assert.doesNotMatch(summary, /user@|✔/);
  assert.ok(summary.length <= 200);
});

test('CI 摘要为定位与断言保留空间，忽略 Node 内部帧', () => {
  const summary = extractCiFailureSummary({
    jobs: [{ name: 'test', conclusion: 'failure' }],
    logsByJob: { test: [
      ...Array.from({ length: 14 }, (_, i) => '✖ case ' + i),
      ...Array.from({ length: 8 }, (_, i) => 'at run (node:internal/test_runner/test:' + i + ':1)'),
      'at Test.runInAsyncScope (node:async_hooks:214:14)',
      ...Array.from({ length: 10 }, (_, i) => 'at helper (test/helpers.js:' + i + ':2)'),
      'test at test/first.test.js:42:1', 'actual: 1', 'expected: 2',
      'test at test/second.test.js:55:1', 'actual: 3', 'expected: 4',
    ].join('\n') },
  });
  assert.match(summary, /✖ case 0.*first.test.js:42.*actual: 1.*expected: 2.*second.test.js:55.*expected: 4/s);
  assert.doesNotMatch(summary, /node:internal|node:async_hooks|helpers.js/);
  assert.equal(summary.split('  > ').length - 1, 12);
});

test('CI 摘要优先保留合并自检与设计文档检查的真实报错', () => {
  const noise = Array.from({ length: 16 }, (_, i) => 'TypeError: simulated ENOENT ' + i).join('\n');
  for (const failure of ['❌ 合并前自检未通过：\n项目版本号未更新', 'Design PR 方案文档检查未通过：\n  ✗ 版本头缺失']) {
    const summary = extractCiFailureSummary({
      jobs: [{ name: 'test', conclusion: 'failure' }],
      logsByJob: { test: noise + '\n' + failure },
    });
    for (const line of failure.split('\n')) assert.ok(summary.includes(line.trim()), summary);
  }
});
