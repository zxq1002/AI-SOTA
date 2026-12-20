import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { load as loadYaml } from 'js-yaml';

import { parseManualVerification } from '../scripts/ci/tri-agent-lib.mjs';
import {
  findPreviousAcceptedSha,
  locateAssociatedIssues,
  normalizeSkipReason,
  runDeployPrecheck,
} from '../scripts/ci/deploy-precheck.mjs';

const PENDING_ISSUE = {
  number: 261,
  state: 'open',
  body: [
    '### 验收条件',
    '- [ ] 普通验收项不应参与人工核验判定',
    '',
    '### 维护者预核验（仅无法由 CI 完成的项目）',
    '- [ ] 在 320px/720px 视口核对页脚',
    '- [x] 已完成的另一项',
  ].join('\n'),
};

const CONFIRMED_ISSUE = {
  number: 262,
  state: 'open',
  body: [
    '### 维护者预核验（仅无法由 CI 完成的项目）',
    '- [x] 在 320px/720px 视口核对页脚',
    '- [X] 在真实生产环境核对执行器心跳',
  ].join('\n'),
};

const FREE_TEXT_ISSUE = {
  number: 263,
  state: 'open',
  body: '### 维护者预核验（仅无法由 CI 完成的项目）\n\n无\n',
};

function mockApi({
  runs = [], jobsByRun = {}, issues = {}, pulls = [], comments = new Map(),
} = {}) {
  const calls = [];
  const posted = [];
  const api = {
    calls,
    posted,
    async request(method, path, options) {
      calls.push({ method, path, options });
      if (method !== 'GET') throw new Error(`mock 不支持 ${method} ${path}`);
      const url = new URL(path, 'https://api.github.com');
      if (url.pathname.includes('/actions/workflows/') && url.pathname.endsWith('/runs')) {
        return { workflow_runs: runs };
      }
      const jobMatch = /\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname);
      if (jobMatch) return { jobs: jobsByRun[Number(jobMatch[1])] || [] };
      if (url.pathname === '/repos/o/r/pulls') return pulls;
      throw new Error(`mock 未覆盖路径 ${path}`);
    },
    async getIssue(number) {
      const issue = issues[number];
      if (!issue) throw new Error(`Issue #${number} 不存在`);
      return issue;
    },
    async listIssueComments(number) {
      return comments.get(number) || [];
    },
    async commentIssue(number, body) {
      const row = { id: posted.length + 1, body, user: { type: 'Bot', login: 'github-actions[bot]' } };
      posted.push({ number, body });
      comments.set(number, [...(comments.get(number) || []), row]);
      return row;
    },
  };
  return api;
}

function gitFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-precheck-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'commit.gpgsign', 'false');
  const commit = (name) => {
    writeFileSync(join(dir, 'file.txt'), name);
    git('add', 'file.txt');
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const previous = commit('previous');
  const target = commit('target');
  return { dir, previous, target };
}

function baseEnv(overrides = {}) {
  return {
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'test-token',
    GITHUB_ACTOR: 'zxq1002',
    GITHUB_RUN_ID: '700',
    GITHUB_RUN_ATTEMPT: '1',
    RUN_URL: 'https://github.com/o/r/actions/runs/700',
    ...overrides,
  };
}

function listedPr(number, mergeSha, issueNumber, body = `Relates to #${issueNumber}`) {
  return {
    id: number,
    number,
    merged_at: '2026-12-18T00:00:00Z',
    merge_commit_sha: mergeSha,
    base: { ref: 'main', repo: { full_name: 'o/r' } },
    head: { ref: `feat/issue-${issueNumber}-demo`, repo: { full_name: 'o/r' } },
    body,
  };
}

test('parseManualVerification：仅识别维护者预核验段的 Markdown 复选框，未勾选才待核验', () => {
  const pending = parseManualVerification(PENDING_ISSUE.body);
  assert.equal(pending.sectionFound, true);
  assert.equal(pending.pending, true);
  assert.deepEqual(pending.pendingItems, ['在 320px/720px 视口核对页脚']);
  assert.deepEqual(pending.confirmedItems, ['已完成的另一项']);

  assert.equal(parseManualVerification(CONFIRMED_ISSUE.body).pending, false);
  assert.equal(parseManualVerification(FREE_TEXT_ISSUE.body).pending, false);
  assert.equal(parseManualVerification('### 验收条件\n- [ ] 普通验收项\n').pending, false);
  assert.equal(parseManualVerification('### 维护者预核验结果\n- [ ] 非目标标题\n').pending, false);
  assert.equal(parseManualVerification('### 维护者预核验\n正文\n### 其他段落\n- [ ] 其他\n').pending, false);
  assert.equal(parseManualVerification(null).pending, false);

  const examples = parseManualVerification([
    '### 维护者预核验',
    '```md',
    '- [ ] 代码块中的示例',
    '```',
    '',
    '    - [ ] 四空格缩进代码块示例',
    '<!-- - [ ] 注释中的示例',
    '- [ ] 注释第二行 -->',
    '- [X] 已确认项',
  ].join('\n'));
  assert.equal(examples.pending, false);
  assert.deepEqual(examples.confirmedItems, ['已确认项']);

  const mixed = parseManualVerification('### 维护者预核验\n* [x] 已完成\n+ [ ] 待确认\n- [ ]\n');
  assert.equal(mixed.pending, true);
  assert.deepEqual(mixed.pendingItems, ['待确认', '']);

  const divided = parseManualVerification('### 维护者预核验\n- [x] 第一组\n---\n- [ ] 第二组\n');
  assert.equal(divided.pending, true, '段内水平分割线不得让后续清单漏报');
  assert.deepEqual(divided.pendingItems, ['第二组']);
  const nested = parseManualVerification([
    '### 维护者预核验',
    '1. 页面',
    '    - [ ] 四空格子项',
    '- 父项',
    '\t- [ ] Tab 子项',
  ].join('\n'));
  assert.deepEqual(nested.pendingItems, ['四空格子项', 'Tab 子项'], '列表子项任意缩进与 Tab 均应计数');
  const bold = parseManualVerification('**维护者预核验 （仅无法由 CI 完成的项目）**\n- [ ] 加粗标题下的待确认项\n');
  assert.equal(bold.sectionFound, true);
  assert.equal(bold.pending, true);
  assert.deepEqual(bold.pendingItems, ['加粗标题下的待确认项']);
  const indentedMixed = parseManualVerification('### 维护者预核验\n\n    - [ ] 代码示例\n- [ ] 真实待确认项\n');
  assert.deepEqual(indentedMixed.pendingItems, ['真实待确认项']);
  const unclosedComment = parseManualVerification('### 维护者预核验\n<!-- 未闭合注释\n- [ ] 后续仍应识别的待确认项\n');
  assert.equal(unclosedComment.pending, true);
  assert.deepEqual(unclosedComment.pendingItems, ['后续仍应识别的待确认项']);
});

test('findPreviousAcceptedSha：只读选择最近一次 deploy Job 成功的 main 部署运行', async () => {
  const runs = [
    { id: 500, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: '1'.repeat(40) },
    { id: 501, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: '2'.repeat(40) },
    { id: 502, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: '3'.repeat(40) },
    { id: 503, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'in_progress', head_sha: '4'.repeat(40) },
    { id: 504, path: '.github/workflows/ci.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: '5'.repeat(40) },
  ];
  const api = mockApi({
    runs,
    jobsByRun: {
      500: [{ name: 'precheck', conclusion: 'failure' }, { name: 'deploy', conclusion: 'skipped' }],
      501: [{ name: 'precheck', conclusion: 'success' }, { name: 'deploy', conclusion: 'failure' }],
      502: [
        { name: 'precheck', conclusion: 'success' },
        { name: 'deploy', conclusion: 'success' },
        { name: 'verify-issues', conclusion: 'failure' },
      ],
    },
  });
  const sha = await findPreviousAcceptedSha({ api, repo: 'o/r', currentRunId: 500 });
  assert.equal(sha, '3'.repeat(40), 'verify-issues 失败但 deploy 成功仍代表该提交已验收');
  assert.ok(api.calls.every((call) => call.method === 'GET'), '基线定位必须全部只读');
  assert.ok(api.calls.some((call) => call.path.includes('/actions/workflows/')));
});

test('findPreviousAcceptedSha：无成功部署记录返回 null，响应不完整时拒绝推断', async () => {
  const none = mockApi({ runs: [{ id: 1, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: 'a'.repeat(40) }], jobsByRun: { 1: [{ name: 'deploy', conclusion: 'failure' }] } });
  assert.equal(await findPreviousAcceptedSha({ api: none, repo: 'o/r' }), null);
  const broken = mockApi({ runs: [{ id: 2, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: 'wrong' }] });
  await assert.rejects(() => findPreviousAcceptedSha({ api: broken, repo: 'o/r' }), /head_sha/);

  const many = {
    async request() {
      return {
        workflow_runs: Array.from({ length: 100 }, (_, index) => ({
          id: index + 1, path: '.github/workflows/ci.yml', event: 'workflow_dispatch', head_branch: 'main',
          status: 'completed', head_sha: 'a'.repeat(40),
        })),
      };
    },
  };
  await assert.rejects(() => findPreviousAcceptedSha({ api: many, repo: 'o/r', maxPages: 1 }), /超过 1 页/);

  const partialJobs = {
    async request(_method, path) {
      if (path.includes('/actions/workflows/')) {
        return {
          workflow_runs: [{
            id: 9, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main',
            status: 'completed', head_sha: 'a'.repeat(40),
          }],
        };
      }
      if (path.includes('/jobs?')) return { jobs: [{ name: 'deploy', conclusion: 'success' }], total_count: 2 };
      throw new Error(`unexpected ${path}`);
    },
  };
  await assert.rejects(() => findPreviousAcceptedSha({ api: partialJobs, repo: 'o/r' }), /Job 列表不完整/);
  const malformedJobs = {
    async request(_method, path) {
      if (path.includes('/actions/workflows/')) return partialJobs.request(_method, path);
      if (path.includes('/jobs?')) return { jobs: 'invalid' };
      throw new Error(`unexpected ${path}`);
    },
  };
  await assert.rejects(() => findPreviousAcceptedSha({ api: malformedJobs, repo: 'o/r' }), /Job 列表响应不完整/);
});

test('locateAssociatedIssues：手工 issue_numbers 优先，自动范围依赖只读历史基线', async (t) => {
  const { dir, previous, target } = gitFixture(t);
  const api = mockApi({
    runs: [{ id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: previous }],
    jobsByRun: { 600: [{ name: 'deploy', conclusion: 'success' }] },
    pulls: [listedPr(300, target, 261)],
    issues: { 261: PENDING_ISSUE },
  });

  const manual = await locateAssociatedIssues({ api, repo: 'o/r', targetSha: target, issueInput: '261', cwd: dir, currentRunId: 700 });
  assert.equal(manual.mode, 'manual');
  assert.deepEqual(manual.issueNumbers, [261]);
  assert.equal(manual.issues[0].number, 261);
  assert.ok(!api.calls.some((call) => call.path.includes('/actions/runs')), '手工指定无需查历史部署');

  const second = mockApi({
    runs: [{ id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: previous }],
    jobsByRun: { 600: [{ name: 'deploy', conclusion: 'success' }] },
    pulls: [listedPr(300, target, 261)],
    issues: { 261: PENDING_ISSUE },
  });
  const auto = await locateAssociatedIssues({ api: second, repo: 'o/r', targetSha: target, cwd: dir, currentRunId: 700 });
  assert.equal(auto.mode, 'discover');
  assert.deepEqual(auto.issueNumbers, [261]);
  assert.equal(auto.previousSha, previous);
});

test('部署范围独立于 Issue，四目录和两个精确文件新增及移出均需显式确认，确认仍受待办约束', async (t) => {
  const { dir, previous } = gitFixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const check = (base, target, extra = {}) => runDeployPrecheck({
    api: mockApi({
      runs: [{ id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: base }],
      jobsByRun: { 600: [{ name: 'deploy', conclusion: 'success' }] },
      issues: { 261: PENDING_ISSUE, 263: FREE_TEXT_ISSUE, 264: { number: 264, state: 'closed' } },
    }),
    cwd: dir, env: baseEnv({ GITHUB_SHA: target, ...extra }),
  });
  assert.equal((await check(previous, git('rev-parse', 'HEAD'))).ok, true);
  mkdirSync(join(dir, 'src/lib'), { recursive: true });
  writeFileSync(join(dir, 'src/app.js.extra'), 'extra');
  writeFileSync(join(dir, 'src/lib/http-cache.js.bak'), 'backup');
  git('add', '.');
  git('commit', '-qm', 'similar names');
  assert.equal((await check(previous, git('rev-parse', 'HEAD'))).ok, true);
  for (const path of ['src/routes', 'src/services', 'src/views', 'public/js', 'src/app.js', 'src/lib/http-cache.js']) {
    const start = git('rev-parse', 'HEAD');
    const file = path.endsWith('.js') ? path : path + '/a.js';
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), path);
    git('add', '.');
    git('commit', '-qm', 'business change');
    const head = git('rev-parse', 'HEAD');
    for (const extra of [{}, { ISSUE_NUMBERS: '263' }, { ISSUE_NUMBERS: '264' }, { SKIP_MANUAL_VERIFICATION: 'true' }]) {
      await assert.rejects(check(start, head, extra), (e) => e.message.includes(path) && e.message.includes('target_sha=' + head));
    }
    const confirmed = await check(start, head, { TARGET_SHA: head, ISSUE_NUMBERS: '263' });
    assert.ok(confirmed.ok && confirmed.summary.includes(path));
    assert.equal((await check(start, head, { TARGET_SHA: head, ISSUE_NUMBERS: '261' })).outcome, 'blocked');
    git('mv', file, head + '.js');
    git('commit', '-qm', 'move outside');
    const end = git('rev-parse', 'HEAD');
    await assert.rejects(check(head, end), /target_sha/);
    assert.equal((await check(start, end)).ok, true, '按净差异判断，不累加已撤回的变化');
  }
});

test('手填 Issue 遇到 API 故障、缺失提交或非祖先基线时要求显式确认，空白无效', async (t) => {
  const { dir, previous, target } = gitFixture(t);
  for (const base of [null, 'f'.repeat(40), target]) {
    const api = mockApi({
      issues: { 263: FREE_TEXT_ISSUE },
      runs: [{ id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: base }],
      jobsByRun: { 600: [{ name: 'deploy', conclusion: 'success' }] },
    });
    if (!base) api.request = async () => { throw new Error('API unavailable'); };
    const check = (TARGET_SHA) => runDeployPrecheck({
      api, cwd: dir, env: baseEnv({ GITHUB_SHA: previous, TARGET_SHA, ISSUE_NUMBERS: '263' }),
    });
    await assert.rejects(check(''), /target_sha/);
    await assert.rejects(check('   '), /缺少有效的部署目标/);
    const result = await check(previous);
    assert.equal(result.ok, true);
    assert.match(result.summary, /业务范围：(?:基线未知|无法核实部署历史)/);
  }
});

test('部署脚本在维护前核对隐式发布基线，已确认目标不受此限制', () => {
  const script = readFileSync(new URL('../deploy/deploy.sh', import.meta.url), 'utf8');
  const guard = script.match(/    if \[ -n "\$\{EXPECTED_RUNNING_SHA[^]*?\n    fi/);
  assert.ok(guard);
  const run = (expected, actual) => execFileSync('bash', ['-ec', 'die() { exit 17; }\n' + guard[0]], {
    env: { ...process.env, EXPECTED_RUNNING_SHA: expected, previous_revision: actual },
  });
  const sha = 'a'.repeat(40);
  run(sha, sha);
  run('', 'b'.repeat(40));
  for (const actual of ['', 'b'.repeat(40)]) assert.throws(() => run(sha, actual), { status: 17 });
});

test('未知基线不能通过指定 Issue 或强制跳过来省略 target_sha', async () => {
  for (const extra of [{ ISSUE_NUMBERS: '263' }, { SKIP_MANUAL_VERIFICATION: 'true' }]) {
    await assert.rejects(runDeployPrecheck({
      api: mockApi({ issues: { 263: FREE_TEXT_ISSUE } }),
      env: baseEnv({ GITHUB_SHA: 'a'.repeat(40), ...extra }),
    }), /target_sha/);
  }
});

test('部署前置检查：未确认项默认阻断并在摘要列出关联 Issue 与待核验内容', async () => {
  const api = mockApi({ issues: { 261: PENDING_ISSUE } });
  const result = await runDeployPrecheck({
    api,
    env: baseEnv({ ISSUE_NUMBERS: '261', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40) }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'blocked');
  assert.deepEqual(result.pendingIssues.map((entry) => entry.number), [261]);
  assert.match(result.summary, /阻断部署/);
  assert.match(result.summary, /#261/);
  assert.match(result.summary, /在 320px\/720px 视口核对页脚/);
  assert.match(result.summary, /不触发生产部署故障告警/);
  assert.equal(api.posted.length, 0, '默认阻断不写入 Issue 评论');
});

test('部署前置检查：已勾选或自由文本写“无”时放行，自动发现同样生效', async (t) => {
  const { dir, previous, target } = gitFixture(t);
  for (const issue of [CONFIRMED_ISSUE, FREE_TEXT_ISSUE]) {
    const api = mockApi({ issues: { [issue.number]: issue } });
    const result = await runDeployPrecheck({
      api,
      env: baseEnv({ ISSUE_NUMBERS: String(issue.number), TARGET_SHA: target, GITHUB_SHA: target }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.outcome, 'pass');
    assert.match(result.summary, /通过/);
  }
  const autoApi = mockApi({
    runs: [{ id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: previous }],
    jobsByRun: { 600: [{ name: 'deploy', conclusion: 'success' }] },
    pulls: [listedPr(301, target, 262)],
    issues: { 262: CONFIRMED_ISSUE },
  });
  const auto = await runDeployPrecheck({
    api: autoApi,
    repo: 'o/r',
    cwd: dir,
    env: baseEnv({ TARGET_SHA: target, GITHUB_SHA: target }),
  });
  assert.equal(auto.ok, true);
  assert.equal(auto.mode, 'discover');
  assert.deepEqual(auto.issueNumbers, [262]);
  assert.match(auto.summary, new RegExp(`${previous.slice(0, 7)}..${target.slice(0, 7)}`));
});

test('部署前置检查：基线不明或手工编号无效时 Fail-Closed，强制跳过仅容忍自动基线定位失败', async () => {
  const missing = mockApi({ runs: [] });
  await assert.rejects(() => runDeployPrecheck({
    api: missing,
    env: baseEnv({ TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40) }),
  }), /未找到上次成功的 deploy 工作流记录.*issue_numbers/);
  await assert.rejects(() => runDeployPrecheck({
    api: mockApi(),
    env: baseEnv({ ISSUE_NUMBERS: 'invalid', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40) }),
  }), /手工指定的 Issue 编号无效/);
  await assert.rejects(() => runDeployPrecheck({
    api: mockApi(),
    env: baseEnv({ ISSUE_NUMBERS: '261', TARGET_SHA: 'b'.repeat(40), GITHUB_SHA: 'a'.repeat(40) }),
  }), /与本次触发提交不一致/);

  const forcedAuto = await runDeployPrecheck({
    api: mockApi({ runs: [] }),
    env: baseEnv({
      TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
      SKIP_MANUAL_VERIFICATION: 'true', SKIP_MANUAL_VERIFICATION_REASON: '紧急窗口',
    }),
  });
  assert.equal(forcedAuto.ok, true);
  assert.equal(forcedAuto.outcome, 'forced-skip');
  assert.match(forcedAuto.summary, /关联 Issue 定位未完成/);
  assert.match(forcedAuto.summary, /紧急窗口/);

  await assert.rejects(() => runDeployPrecheck({
    api: mockApi({ runs: [] }),
    env: baseEnv({
      ISSUE_NUMBERS: 'invalid', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
      SKIP_MANUAL_VERIFICATION: 'true',
    }),
  }), /手工指定的 Issue 编号无效/, '手工编号写错时强制跳过仍须 Fail-Closed');
  await assert.rejects(() => runDeployPrecheck({
    api: mockApi({ issues: { 261: { ...PENDING_ISSUE, pull_request: { url: 'https://api.github.com/repos/o/r/pulls/261' } } } }),
    env: baseEnv({
      ISSUE_NUMBERS: '261', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
      SKIP_MANUAL_VERIFICATION: 'true',
    }),
  }), /是 PR，不是需求 Issue/, '手工编号指向 PR 时强制跳过仍须 Fail-Closed');
});

test('强制跳过仅容忍自动基线定位失败，基线确定后的 Issue 读取或范围确认失败仍阻断', async (t) => {
  const { dir, previous, target } = gitFixture(t);
  const api = mockApi({
    runs: [{ id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: previous }],
    jobsByRun: { 600: [{ name: 'deploy', conclusion: 'success' }] },
    pulls: [listedPr(300, target, 261), listedPr(301, target, 262)],
    issues: { 261: PENDING_ISSUE },
  });
  await assert.rejects(() => runDeployPrecheck({
    api, repo: 'o/r', cwd: dir,
    env: baseEnv({
      TARGET_SHA: target, GITHUB_SHA: target, SKIP_MANUAL_VERIFICATION: 'true',
    }),
  }), /读取 Issue #262 失败/, '基线确定后单个 Issue 读取失败必须阻断，不得清空已识别项或报告为无');
  assert.equal(api.posted.length, 0, 'Issue 读取失败时不得写出部分审计评论');

  const badRangeApi = mockApi({
    runs: [{ id: 601, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: 'f'.repeat(40) }],
    jobsByRun: { 601: [{ name: 'deploy', conclusion: 'success' }] },
  });
  await assert.rejects(() => runDeployPrecheck({
    api: badRangeApi, repo: 'o/r', cwd: dir,
    env: baseEnv({
      TARGET_SHA: target, GITHUB_SHA: target, SKIP_MANUAL_VERIFICATION: 'true',
    }),
  }), /无法确认部署提交范围/, '基线确定后提交范围无法确认仍须阻断');
});

test('强制跳过默认关闭；显式启用时在摘要与关联 Issue 留下完整审计并按 run_id 去重', async () => {
  const comments = new Map([[261, [{
    id: 1, user: { type: 'User', login: 'forger' },
    body: '<!-- tri-agent-deploy:manual-verification-skip:700 -->\n伪造记录',
  }]]]);
  const api = mockApi({ issues: { 261: PENDING_ISSUE }, comments });
  const env = baseEnv({
    ISSUE_NUMBERS: '261', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
    SKIP_MANUAL_VERIFICATION: 'true', SKIP_MANUAL_VERIFICATION_REASON: '  生产回滚\n窗口  ',
  });
  const result = await runDeployPrecheck({ api, env, now: () => '2026-12-18T01:02:03.000Z' });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'forced-skip');
  assert.equal(result.reason, '生产回滚 窗口');
  assert.equal(api.posted.length, 1);
  const body = api.posted[0].body;
  assert.match(body, /^<!-- tri-agent-deploy:manual-verification-skip:700 -->/);
  assert.match(body, /触发者：`zxq1002`/);
  assert.match(body, /时间：`2026-12-18T01:02:03.000Z`/);
  assert.match(body, /https:\/\/github\.com\/o\/r\/actions\/runs\/700/);
  assert.match(body, /跳过原因：生产回滚 窗口/);
  assert.match(body, /在 320px\/720px 视口核对页脚/);
  assert.match(body, /目标提交核对、测试、健康检查/);
  assert.match(result.summary, /强制跳过/);
  assert.match(result.summary, /触发者：`zxq1002`/);
  assert.match(result.summary, /生产回滚 窗口/);
  assert.match(result.summary, /#261/);

  const second = await runDeployPrecheck({ api, env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, now: () => '2026-12-18T01:02:04.000Z' });
  assert.equal(second.outcome, 'forced-skip');
  assert.equal(api.posted.length, 1, '同一 run 的新尝试重跑按 run_id 去重，不重复写审计评论');

  const disabled = await runDeployPrecheck({
    api,
    env: baseEnv({
      ISSUE_NUMBERS: '261', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
      SKIP_MANUAL_VERIFICATION: 'false',
    }),
  });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.outcome, 'blocked');
  assert.equal(api.posted.length, 1);
  assert.equal(normalizeSkipReason(' a\nb\t'.repeat(200)).length, 500);
});

test('强制跳过仅向待核验 Issue 评论，摘要列出全部关联 Issue，并校验触发者与运行链接', async () => {
  const api = mockApi({ issues: { 261: PENDING_ISSUE, 262: CONFIRMED_ISSUE } });
  const env = baseEnv({
    ISSUE_NUMBERS: '261,262', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
    SKIP_MANUAL_VERIFICATION: 'true',
  });
  const result = await runDeployPrecheck({ api, env });
  assert.equal(result.outcome, 'forced-skip');
  assert.deepEqual(result.issueNumbers, [261, 262]);
  assert.deepEqual(api.posted.map((entry) => entry.number), [261], '无待核验项的 Issue 不写跳过评论');
  assert.match(result.summary, /关联 Issue：#261、#262/);
  assert.match(result.summary, /已回写审计评论的待核验关联 Issue：#261/);
  assert.match(result.summary, /被跳过的未确认项：\n  - Issue #261/);

  const noneApi = mockApi({ issues: { 262: CONFIRMED_ISSUE } });
  const none = await runDeployPrecheck({
    api: noneApi,
    env: baseEnv({
      ISSUE_NUMBERS: '262', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
      SKIP_MANUAL_VERIFICATION: 'true',
    }),
  });
  assert.equal(none.outcome, 'forced-skip');
  assert.equal(noneApi.posted.length, 0, '关联 Issue 均无待核验项时不写 Issue 评论');
  assert.match(none.summary, /无待核验项，不写入 Issue 评论/);

  const baseSkip = baseEnv({
    ISSUE_NUMBERS: '261', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
    SKIP_MANUAL_VERIFICATION: 'true',
  });
  const noRunApi = mockApi({ issues: { 261: PENDING_ISSUE } });
  await assert.rejects(() => runDeployPrecheck({
    api: noRunApi,
    env: { ...baseSkip, RUN_URL: '', GITHUB_RUN_ID: '' },
  }), /缺少运行链接/);
  await assert.rejects(() => runDeployPrecheck({
    api: noRunApi,
    env: { ...baseSkip, GITHUB_ACTOR: '' },
  }), /缺少触发者/);
  const failingComment = mockApi({ issues: { 261: PENDING_ISSUE } });
  failingComment.commentIssue = async () => { throw new Error('评论写入失败'); };
  await assert.rejects(() => runDeployPrecheck({ api: failingComment, env: baseSkip }), /评论写入失败/);
});

test('阻断与强制跳过摘要统一清洗 Issue 正文中的 Markdown 特殊字符', async () => {
  const malicious = {
    number: 261,
    state: 'open',
    body: '### 维护者预核验\n- [ ] 通知 @someone 查看 <img src=x onerror=alert(1)> `x`\n',
  };
  const blocked = await runDeployPrecheck({
    api: mockApi({ issues: { 261: malicious } }),
    env: baseEnv({ ISSUE_NUMBERS: '261', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40) }),
  });
  assert.equal(blocked.outcome, 'blocked');
  assert.ok(!blocked.summary.includes('@someone'));
  assert.ok(!blocked.summary.includes('<img'));
  assert.match(blocked.summary, /通知/);

  const forcedApi = mockApi({ issues: { 261: malicious } });
  const forced = await runDeployPrecheck({
    api: forcedApi,
    env: baseEnv({
      ISSUE_NUMBERS: '261', TARGET_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40),
      SKIP_MANUAL_VERIFICATION: 'true',
    }),
  });
  assert.equal(forced.outcome, 'forced-skip');
  assert.ok(!forced.summary.includes('@someone'));
  assert.ok(!forced.summary.includes('<img'));
  assert.ok(!forcedApi.posted[0].body.includes('@someone'));
  assert.ok(!forcedApi.posted[0].body.includes('<img'));
});

test('部署前置检查：自动发现跳过已关闭 Issue 与 PR 身份条目，手工模式无效编号 Fail-Closed', async (t) => {
  const { dir, previous, target } = gitFixture(t);
  const closed = { number: 264, state: 'closed', body: '### 维护者预核验\n- [ ] 已关闭 Issue 的未勾选项\n' };
  const prIdentity = { number: 265, state: 'open', pull_request: { url: 'https://api.github.com/repos/o/r/pulls/265' }, body: '### 维护者预核验\n- [ ] PR 关联文本\n' };
  const api = mockApi({
    runs: [{ id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: previous }],
    jobsByRun: { 600: [{ name: 'deploy', conclusion: 'success' }] },
    pulls: [
      listedPr(300, target, 261),
      listedPr(301, target, 264),
      listedPr(302, target, 265),
    ],
    issues: { 261: PENDING_ISSUE, 264: closed, 265: prIdentity },
  });
  const result = await runDeployPrecheck({
    api, repo: 'o/r', cwd: dir,
    env: baseEnv({ TARGET_SHA: target, GITHUB_SHA: target }),
  });
  assert.equal(result.outcome, 'blocked');
  assert.deepEqual(result.issueNumbers, [261]);
  assert.deepEqual(result.skipped.map((entry) => entry.number).sort((a, b) => a - b), [264, 265]);
  assert.match(result.summary, /#261/);
  assert.ok(!result.summary.includes('#264'), '已关闭 Issue 不进入待核验列表');
  assert.ok(!result.summary.includes('#265'), 'PR 身份条目不进入待核验列表');
});

test('deploy.yml：独立 precheck 位于 npm ci/构建之前，权限隔离且正常拦截不触发故障告警', () => {
  const workflow = loadYaml(readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8'));
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.equal(inputs.skip_manual_verification.type, 'boolean');
  assert.equal(inputs.skip_manual_verification.default, false);
  assert.equal(inputs.skip_manual_verification_reason.type, 'string');
  assert.equal(inputs.skip_manual_verification_reason.default, '');
  const precheck = workflow.jobs.precheck;
  assert.equal(precheck['runs-on'], 'ubuntu-latest');
  assert.equal(precheck['timeout-minutes'], 10);
  assert.deepEqual(precheck.permissions, {
    contents: 'read', issues: 'write', 'pull-requests': 'read', actions: 'read',
  });
  assert.equal(workflow.jobs.deploy.needs, 'precheck');
  assert.deepEqual(workflow.jobs.deploy.permissions, { contents: 'read' });
  assert.equal(workflow.jobs['verify-issues'].needs, 'deploy');
  const checkout = precheck.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0);
  assert.equal(checkout.with['persist-credentials'], false);
  const check = precheck.steps.find((step) => step.run?.includes('scripts/ci/deploy-precheck.mjs'));
  assert.ok(check, 'precheck 必须实际运行 deploy-precheck.mjs');
  assert.equal(check.env.TARGET_SHA, '${{ inputs.target_sha }}');
  assert.equal(precheck.outputs.previous_sha, '${{ steps.scope.outputs.previous_sha }}');
  assert.equal(check.id, 'scope');
  const release = workflow.jobs.deploy.steps.find((step) => step.id === 'release');
  assert.equal(release.env.CONFIRMED_SHA, '${{ inputs.target_sha }}');
  assert.equal(release.env.PRECHECK_BASE_SHA, '${{ needs.precheck.outputs.previous_sha }}');
  assert.match(release.run, /export EXPECTED_RUNNING_SHA="\$PRECHECK_BASE_SHA"/);
  const script = readFileSync('deploy/deploy.sh', 'utf8');
  assert.match(script, /"\$previous_revision" != "\$EXPECTED_RUNNING_SHA"[\s\S]*?die .+[\s\S]*?begin_owned_release "\$previous_accepted_candidate"/);
  assert.equal(check.env.ISSUE_NUMBERS, '${{ inputs.issue_numbers }}');
  assert.equal(check.env.SKIP_MANUAL_VERIFICATION, '${{ inputs.skip_manual_verification }}');
  assert.equal(check.env.SKIP_MANUAL_VERIFICATION_REASON, '${{ inputs.skip_manual_verification_reason }}');
  const precheckRuns = precheck.steps.map((step) => step.run || '').join('\n');
  assert.doesNotMatch(precheckRuns, /npm ci|docker build|docker buildx/);
  assert.match(precheckRuns, /refs\/heads\/main/);
  const failure = workflow.jobs['report-deploy-failure'];
  assert.match(failure.if, /needs\.deploy\.result == 'failure'/);
  assert.match(failure.if, /needs\.verify-issues\.result == 'failure'/);
  assert.doesNotMatch(failure.if, /precheck/, 'precheck 正常拦截不得触发生产部署故障告警');
  assert.deepEqual(failure.needs, ['deploy', 'verify-issues']);
});

test('旧人工核验阻塞分流与提示词文案已清理', () => {
  const root = new URL('..', import.meta.url);
  for (const file of ['scripts/ci/tri-agent-control.mjs', 'scripts/ci/tri-agent-notify.mjs', '.github/workflows/tri-agent-dev.yml']) {
    const text = readFileSync(new URL(file, root), 'utf8');
    for (const token of ['MANUAL_VERIFICATION_PREFIX', 'isManualVerificationBlocking', 'manual_only', 'MANUAL_ONLY', 'manual_verification_pending']) {
      assert.ok(!text.includes(token), `${file} 仍残留旧人工核验分流标识 ${token}`);
    }
  }
  for (const file of ['.github/prompts/review-code.md', '.github/prompts/review-design.md', '.github/prompts/design.md']) {
    const text = readFileSync(new URL(file, root), 'utf8');
    assert.ok(!text.includes('【人工核验】'), `${file} 仍残留旧人工核验前缀规则`);
    assert.match(text, /维护者预核验/);
  }
  for (const file of ['.github/prompts/review-code.md', '.github/prompts/review-design.md']) {
    const text = readFileSync(new URL(file, root), 'utf8');
    assert.match(text, /suggestions/);
    assert.match(text, /不得写入 `blocking`|不得把该类实机证据缺失写入 `blocking`/);
    assert.match(text, /在途方案中沿用的旧称「合并前人工实机核验项」一律按部署前人工核验项处理/);
  }
  const template = loadYaml(readFileSync(new URL('.github/ISSUE_TEMPLATE/feature-request.yml', root), 'utf8'));
  const field = template.body.find((item) => item.id === 'manual_verification');
  assert.ok(field);
  assert.match(field.attributes.label, /^维护者预核验/);
  assert.match(field.attributes.description, /- \[ \]/);
  assert.match(field.attributes.description, /- \[x\]/);
  assert.match(field.attributes.description, /无/);
  assert.equal(field.validations.required, false);
});

test('CLI 真实入口：阻断退出非零且不写评论，强制跳过退出零并写入审计评论', async (t) => {
  const { dir, previous, target } = gitFixture(t);
  const comments = [];
  let lastPost = null;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const send = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname.endsWith('/runs')) return send(200, { workflow_runs: [
        { id: 600, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', head_sha: previous },
      ] });
      if (pathname.endsWith('/600/jobs')) return send(200, { jobs: [{ name: 'deploy', conclusion: 'success' }] });
      if (req.method === 'GET' && pathname === '/repos/o/r/issues/261') return send(200, PENDING_ISSUE);
      if (req.method === 'GET' && pathname === '/repos/o/r/issues/261/comments') return send(200, comments);
      if (req.method === 'POST' && pathname === '/repos/o/r/issues/261/comments') {
        lastPost = JSON.parse(body).body;
        comments.push({ id: comments.length + 1, body: lastPost, user: { type: 'Bot', login: 'github-actions[bot]' } });
        return send(201, { id: comments.length });
      }
      send(404, { message: `unexpected ${req.method} ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const summary = join(dir, 'summary.md');
  const base = {
    ...process.env,
    GITHUB_API_URL: apiBase,
    GITHUB_TOKEN: 'cli-token',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_SHA: target,
    TARGET_SHA: '',
    GITHUB_OUTPUT: output,
    ISSUE_NUMBERS: '261',
    GITHUB_ACTOR: 'zxq1002',
    GITHUB_RUN_ID: '900',
    GITHUB_RUN_ATTEMPT: '1',
    RUN_URL: 'https://github.com/o/r/actions/runs/900',
    GITHUB_STEP_SUMMARY: summary,
  };
  const script = new URL('../scripts/ci/deploy-precheck.mjs', import.meta.url).pathname;
  const runCli = (env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env, cwd: dir });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  const blocked = await runCli({ ...base, SKIP_MANUAL_VERIFICATION: 'false' });
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  assert.match(blocked.stderr, /存在未确认的人工核验项/);
  assert.match(readFileSync(summary, 'utf8'), /阻断部署/);
  assert.match(readFileSync(summary, 'utf8'), /在 320px\/720px 视口核对页脚/);
  assert.equal(lastPost, null);
  assert.equal(readFileSync(output, 'utf8'), '');

  writeFileSync(summary, '');
  const forced = await runCli({
    ...base,
    SKIP_MANUAL_VERIFICATION: 'true',
    SKIP_MANUAL_VERIFICATION_REASON: '受控窗口',
  });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(readFileSync(output, 'utf8'), `previous_sha=${previous}\n`);
  assert.match(forced.stdout, /跳过部署前人工核验检查点/);
  assert.match(readFileSync(summary, 'utf8'), /强制跳过/);
  assert.match(readFileSync(summary, 'utf8'), /受控窗口/);
  assert.match(lastPost, /触发者：`zxq1002`/);
  assert.match(lastPost, /https:\/\/github\.com\/o\/r\/actions\/runs\/900/);
  assert.match(lastPost, /受控窗口/);
  assert.match(lastPost, /在 320px\/720px 视口核对页脚/);
});
