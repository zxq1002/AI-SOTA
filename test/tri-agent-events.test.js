import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { load as loadYaml } from 'js-yaml';

import {
  EVENT_FIELDS,
  EVENT_SCHEMA,
  appendEventBestEffort,
  appendEventsStepSummaryBestEffort,
  buildEvent,
  buildSelftestEventFromFile,
  formatEventSummaryMarkdown,
  sanitizeEventString,
  validateEvent,
} from '../scripts/ci/tri-agent-lib.mjs';
import { archive, dispatchReview, prepare } from '../scripts/ci/tri-agent-control.mjs';
import { waitForCodeCi } from '../scripts/ci/tri-agent-ci-gate.mjs';
import { handleAutomation } from '../scripts/ci/tri-agent-auto.mjs';
import { runDeployPrecheck } from '../scripts/ci/deploy-precheck.mjs';
import { emitDeployVerifyEvents } from '../scripts/ci/verify-deploy-issues.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function readJsonl(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function makeReceipt({ pr, issue, phase, sha, builder, reviewer, verdict, blocking = [], runId = 101, runAttempt = 1 }) {
  return {
    schema: 2,
    pr_number: pr,
    issue_number: issue,
    phase,
    checked_out_sha: sha,
    builder,
    reviewer,
    verdict,
    summary: 'ok',
    blocking,
    suggestions: [],
    run_id: runId,
    run_attempt: runAttempt,
  };
}

test('schema: 1 事件构建与严格白名单校验：包含关联字段并拒绝/剥离禁用字段', () => {
  const ev = buildEvent({
    ts_utc: '2026-12-23T08:00:00.000Z',
    event: 'review_archived',
    issue: 304,
    pr: 306,
    head_sha: SHA_A,
    phase: 'code',
    stage: 'archive',
    actor_type: 'bot',
    builder: 'opencode',
    reviewer: 'codex',
    trigger_type: 'auto_revision',
    run_id: 9001,
    run_attempt: 2,
    ci_run_id: 8801,
    duration_ms: 12345,
    outcome: 'approved',
    source: 'SHOULD_BE_DROPPED',
    prompt: 'SECRET_PROMPT',
    detail: {
      round: 2,
      verdict: 'APPROVE',
      receipt_source: '本轮',
      blocking_count: 0,
      source: 'FORBIDDEN_SOURCE',
      diff: 'FORBIDDEN_DIFF',
      patch: 'FORBIDDEN_PATCH',
      prompt: 'FORBIDDEN_PROMPT',
      token: 'FORBIDDEN_TOKEN',
      secret: 'FORBIDDEN_SECRET',
      stdout: 'FORBIDDEN_STDOUT',
    },
  });

  assert.deepEqual(Object.keys(ev), EVENT_FIELDS);
  assert.equal(ev.schema, EVENT_SCHEMA);
  assert.equal(ev.reviewer, 'codex');
  assert.equal(ev.trigger_type, 'auto_revision');
  assert.equal(ev.ci_run_id, 8801);
  assert.equal(ev.detail.receipt_source, '本轮');
  assert.equal('source' in ev.detail, false);
  assert.equal('diff' in ev.detail, false);
  assert.equal('patch' in ev.detail, false);
  assert.equal('prompt' in ev.detail, false);
  assert.equal('token' in ev.detail, false);
  assert.equal('secret' in ev.detail, false);
  assert.equal('stdout' in ev.detail, false);

  const valid = validateEvent(ev);
  assert.equal(valid.ok, true, valid.errors.join('; '));

  // validateEvent 必须显式拒绝未在白名单内的顶层与 detail 字段。
  const badTop = validateEvent({ ...ev, extra_code: 'const x = 1' });
  assert.equal(badTop.ok, false);
  assert.match(badTop.errors.join('; '), /extra_code/);

  const badDetail = validateEvent({ ...ev, detail: { ...ev.detail, source: 'raw code' } });
  assert.equal(badDetail.ok, false);
  assert.match(badDetail.errors.join('; '), /source/);
});

test('sanitizeEventString 覆盖 13 类内置敏感信息规则与认证头脱敏', () => {
  const samples = [
    ['PEM 私钥', '-----BEGIN PRIVATE KEY-----\nMIIBVQ==\n-----END PRIVATE KEY-----', 'MIIBVQ=='],
    ['AWS AccessKey', 'key=AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['GitHub Token', 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234', '1234567890abcdefghijklmnopqrstuvwxyz1234'],
    ['LLM API Key', 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'],
    ['Slack Token', 'xoxb-1234567890-abcdef', '1234567890-abcdef'],
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature_part_123', 'eyJzdWIiOiIxMjM0NTYifQ'],
    ['URL 内嵌密码', 'https://admin:supersecret@example.com/db', 'supersecret'],
    ['密码赋值', 'password=S3cur3P@ss99!', 'S3cur3P@ss99!'],
    ['Bearer 头', 'Authorization: Bearer my-bearer-secret-token', 'my-bearer-secret-token'],
    ['手机号', '13812345678', '13812345678'],
    ['电子邮箱', 'alice.smith@company.cn', 'alice.smith@company.cn'],
    ['IPv4', '10.20.30.40', '10.20.30.40'],
  ];
  for (const [label, raw, secret] of samples) {
    const cleaned = sanitizeEventString(raw, 200);
    assert.ok(cleaned && !cleaned.includes(secret), `${label} 未被脱敏：${cleaned}`);
  }
});

test('写入失败 best-effort 降级：不抛异常且输出告警，CLI record-event --best-effort 退出 0', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-events-degrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 将已有目录路径当作文件路径传入，必然触发 EISDIR。
  const unwritablePath = dir;
  const warnings = [];
  const res = appendEventBestEffort(unwritablePath, {
    event: 'stage_completed',
    phase: 'code',
    stage: 'build',
    outcome: 'ok',
  }, { warn: (msg) => warnings.push(msg) });
  assert.equal(res.ok, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /降级忽略/);

  const cli = spawnSync(process.execPath, [
    join(REPO_ROOT, 'scripts/ci/tri-agent-lib.mjs'),
    'record-event',
    '--file', unwritablePath,
    '--event', 'stage_completed',
    '--phase', 'code',
    '--stage', 'build',
    '--outcome', 'ok',
    '--best-effort',
  ], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /降级忽略/);

  const summaryRes = appendEventsStepSummaryBestEffort(unwritablePath, {
    summaryFile: unwritablePath,
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(summaryRes.ok, false);
});

test('控制面节点事件：archive（双批准/缺回执/HEAD 漂移/修订/升级）与 dispatchReview', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-events-ctrl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventsFile = join(dir, 'events.jsonl');
  const rawDir = join(dir, 'raw');
  const existingDir = join(dir, 'existing');
  const outDir = join(dir, 'out');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(existingDir, { recursive: true });

  const prevRunId = process.env.GITHUB_RUN_ID;
  const prevAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const prevOut = process.env.GITHUB_OUTPUT;
  process.env.GITHUB_RUN_ID = '101';
  process.env.GITHUB_RUN_ATTEMPT = '1';
  process.env.GITHUB_OUTPUT = join(dir, 'gh.out');
  t.after(() => {
    if (prevRunId === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = prevRunId;
    if (prevAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT; else process.env.GITHUB_RUN_ATTEMPT = prevAttempt;
    if (prevOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = prevOut;
  });

  // 1) 双批准
  writeFileSync(join(rawDir, 'review-codex.json'), JSON.stringify(makeReceipt({
    pr: 306, issue: 304, phase: 'code', sha: SHA_A, builder: 'opencode', reviewer: 'codex', verdict: 'APPROVE',
  })));
  writeFileSync(join(rawDir, 'review-antigravity.json'), JSON.stringify(makeReceipt({
    pr: 306, issue: 304, phase: 'code', sha: SHA_A, builder: 'opencode', reviewer: 'antigravity', verdict: 'APPROVE',
  })));
  archive({
    action: 'review_pr', phase: 'code', builder: 'opencode', pr: '306', sha: SHA_A, issue: '304',
    'raw-dir': rawDir, 'existing-dir': existingDir, 'out-dir': outDir,
    'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
    'revision-out': join(dir, 'rev.json'), 'max-revisions': '2', 'revisions-used': '0',
    'trigger-type': 'auto_publish', 'events-out': eventsFile,
  });

  // 2) 缺回执（partial_receipt）
  const rawDir2 = join(dir, 'raw2');
  mkdirSync(rawDir2, { recursive: true });
  writeFileSync(join(rawDir2, 'review-codex.json'), JSON.stringify(makeReceipt({
    pr: 306, issue: 304, phase: 'code', sha: SHA_A, builder: 'opencode', reviewer: 'codex', verdict: 'APPROVE',
  })));
  archive({
    action: 'review_pr', phase: 'code', builder: 'opencode', pr: '306', sha: SHA_A, issue: '304',
    'raw-dir': rawDir2, 'existing-dir': existingDir, 'out-dir': join(dir, 'out2'),
    'comment-out': join(dir, 'comment2.md'), 'summary-out': join(dir, 'summary2.json'),
    'revision-out': join(dir, 'rev2.json'), 'max-revisions': '2', 'revisions-used': '0',
    'events-out': eventsFile,
  });

  // 3) dispatchReview（ci-fix）
  await dispatchReview({
    pr: '306', sha: SHA_B, issue: '304', phase: 'code', 'run-id': '202', 'run-attempt': '1',
    'ci-fix': true, 'ci-recheck': true, 'events-out': eventsFile,
  }, {
    api: {
      commentIssue: async () => ({ id: 999 }),
      dispatchWorkflow: async () => {},
    },
  });

  const events = readJsonl(eventsFile);
  assert.ok(events.every((ev) => validateEvent(ev).ok));
  assert.ok(events.some((ev) => ev.event === 'review_archived' && ev.reviewer === 'codex' && ev.outcome === 'approved'));
  assert.ok(events.some((ev) => ev.event === 'review_archived' && ev.reviewer === null && ev.outcome === 'approved'));
  assert.ok(events.some((ev) => ev.event === 'review_paused' && ev.outcome === 'partial_receipt' && ev.detail.missing_reviewers.includes('antigravity')));
  assert.ok(events.some((ev) => ev.event === 'ci_fix_dispatched' && ev.stage === 'ci_fix' && ev.head_sha === SHA_B));
});

test('控制面节点事件：waitForCodeCi 记录 ci_run_id 与 duration_ms，tri-agent-auto 记录人工合入与免部署关单', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-events-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventsFile = join(dir, 'events.jsonl');

  let tick = 1000;
  const ciRes = await waitForCodeCi({
    api: {
      getPull: async () => ({ head: { sha: SHA_A } }),
      getLatestCommitStatus: async () => ({ state: 'success', target_url: 'https://github.com/zxq1002/AI-SOTA/actions/runs/555123' }),
    },
    prNumber: 306,
    sha: SHA_A,
    now: () => { tick += 500; return tick; },
  });
  assert.equal(ciRes.decision, 'proceed_review');
  assert.equal(ciRes.ci_run_id, 555123);
  assert.equal(ciRes.ci_status.ci_run_id, 555123);
  assert.ok(ciRes.duration_ms >= 500);

  const marker = '<!-- tri-agent-managed\n' + JSON.stringify({
    schema: 1, pr_number: 306, issue_number: 304, phase: 'code', builder: 'opencode', branch: 'feat/issue-304-demo', plan_path: null,
  }) + '\n-->\nRelates to #304';
  const api = {
    repo: 'zxq1002/AI-SOTA',
    getPull: async () => ({
      number: 306, state: 'closed', merged: true, merged_at: '2026-12-23T09:00:00Z',
      changed_files: 1,
      merged_by: { type: 'User', login: 'zxq1002' },
      merge_commit_sha: SHA_B,
      base: { ref: 'main', repo: { full_name: 'zxq1002/AI-SOTA' } },
      head: { sha: SHA_A, ref: 'feat/issue-304-demo', repo: { full_name: 'zxq1002/AI-SOTA' } },
      body: marker,
    }),
    getIssue: async () => ({ number: 304, state: 'open', labels: [], body: '### 维护者预核验\n无' }),
    getCombinedStatus: async () => ({ statuses: [{ context: 'ci', state: 'success' }, { context: 'tri-agent-gate', state: 'success' }] }),
    getPullFiles: async () => [{ filename: 'docs/tri-agent-dev-workflow.md', status: 'modified' }],
    request: async (method, path) => {
      if (path.includes('/pulls?state=all')) return [];
      if (path.includes('/comments')) return [];
      return [];
    },
    commentIssue: async () => ({ id: 1 }),
    closeIssue: async () => {},
  };
  const config = {
    require_design_paths: ['.github/', 'scripts/ci/'],
    automation: {
      code_merge_to_no_deploy_close: { enabled: true, allowed_mergers: ['zxq1002'] },
      code_merge_to_deploy: { enabled: false, allowed_mergers: ['zxq1002'], no_deploy_paths: ['docs/**'], version_only_paths: ['package.json', 'package-lock.json'] },
    },
  };
  const autoRes = await handleAutomation({
    api,
    config,
    eventName: 'pull_request_target',
    event: {
      repository: { full_name: 'zxq1002/AI-SOTA' },
      action: 'closed',
      pull_request: { number: 306, merged: true, base: { ref: 'main' } },
    },
    eventsFile,
  });
  assert.equal(autoRes.outcome, 'closed');
  const events = readJsonl(eventsFile);
  assert.ok(events.every((ev) => validateEvent(ev).ok));
  assert.ok(events.some((ev) => ev.event === 'pr_merged' && ev.detail.merge_mode === 'human'));
  assert.ok(events.some((ev) => ev.event === 'human_intervention' && ev.detail.intervention_kind === 'manual_merge'));
  assert.ok(events.some((ev) => ev.event === 'issue_closed' && ev.detail.close_mode === 'no_deploy'));
});

test('控制面节点事件：deploy-precheck 强制跳过与 verify-deploy-issues 一单部署多 PR', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-events-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventsFile = join(dir, 'events.jsonl');

  const preRes = await runDeployPrecheck({
    api: {
      getIssue: async () => ({ number: 304, state: 'open', body: '### 维护者预核验\n- [ ] 待核验' }),
      listIssueComments: async () => [],
      commentIssue: async () => ({ id: 1 }),
    },
    repo: 'zxq1002/AI-SOTA',
    eventsFile,
    env: {
      GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
      GITHUB_SHA: SHA_A,
      TARGET_SHA: SHA_A,
      ISSUE_NUMBERS: '304',
      GITHUB_ACTOR: 'zxq1002',
      GITHUB_RUN_ID: '777',
      RUN_URL: 'https://github.com/zxq1002/AI-SOTA/actions/runs/777',
      SKIP_MANUAL_VERIFICATION: 'true',
      SKIP_MANUAL_VERIFICATION_REASON: '测试强制跳过',
    },
  });
  assert.equal(preRes.outcome, 'forced-skip');

  emitDeployVerifyEvents({
    eventsFile,
    deployedSha: SHA_B,
    previousSha: SHA_A,
    version: '1.77.0',
    health: { http: { ok: true }, worker: { ok: true } },
    issueNumbers: [291, 293],
    closedEntries: [
      { issueNumber: 291, closed: true, pr: { number: 292, head: { sha: SHA_A }, merge_commit_sha: SHA_B }, includedPrs: [{ number: 292, head: { sha: SHA_A }, merge_commit_sha: SHA_B }] },
      { issueNumber: 293, closed: true, pr: { number: 294, head: { sha: SHA_A }, merge_commit_sha: SHA_B }, includedPrs: [{ number: 294, head: { sha: SHA_A }, merge_commit_sha: SHA_B }] },
    ],
  });

  const events = readJsonl(eventsFile);
  assert.ok(events.every((ev) => validateEvent(ev).ok));
  assert.ok(events.some((ev) => ev.event === 'deploy_precheck' && ev.outcome === 'forced-skip'));
  assert.ok(events.some((ev) => ev.event === 'human_intervention' && ev.detail.intervention_kind === 'manual_force_skip'));
  assert.equal(events.filter((ev) => ev.event === 'deploy_accepted' && ev.outcome === 'ok').length, 2);
  assert.equal(events.filter((ev) => ev.event === 'issue_closed' && ev.detail.close_mode === 'deploy_verified').length, 2);
});

test('builder-test-session.py 统计边界：多 op 含 queue_wait_ms / 0 次调用 / 回退 / 采集失败 / 写入失败降级', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-selftest-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statsOk = join(dir, 'stats-ok.json');
  const statsZero = join(dir, 'stats-zero.json');
  const statsFallback = join(dir, 'stats-fallback.json');
  const mcpPath = join(dir, 'fake-mcp.py');
  writeFileSync(mcpPath, '# stub\n');

  const pyCode = `
import importlib.util, json, os, socket, threading, time
spec = importlib.util.spec_from_file_location("bts", ${JSON.stringify(join(REPO_ROOT, 'scripts/ci/builder-test-session.py'))})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.BRIDGE_CALL_TIMEOUT_SEC == 1680
assert mod.TEST_LIMIT_SEC == {"test-file": 180, "test-all": 1500}
summary = os.path.join(${JSON.stringify(dir)}, "step.md")
os.environ["GITHUB_STEP_SUMMARY"] = summary

def serve(sock_path, deny=False):
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    srv.listen(2)
    def loop():
        conn, _ = srv.accept()
        buf = b""
        while True:
            chunk = conn.recv(4096)
            if not chunk:
                break
            buf += chunk
            while b"\\n" in buf:
                line, buf = buf.split(b"\\n", 1)
                msg = json.loads(line.decode())
                if msg["type"] == "handshake":
                    if deny:
                        conn.sendall((json.dumps({"type": "handshake", "ok": False, "category": "ADMISSION_DENIED", "error": "GitHub Actions REST 返回 HTTP 503 token=ghp_1234567890abcdefghij"}) + "\\n").encode())
                        conn.close()
                        srv.close()
                        return
                    conn.sendall((json.dumps({"type": "handshake", "ok": True}) + "\\n").encode())
                elif msg["type"] == "run":
                    op = msg["op"]
                    if msg["request_id"] == "bad":
                        resp = {"type": "run", "ok": False, "category": "INVALID_REQUEST", "started": False}
                    elif msg["request_id"] in ("slow", "below", "full"):
                        ms = {"slow": 144000, "below": 143999, "full": 1200000}[msg["request_id"]]
                        resp = {"type": "run", "ok": True, "category": "PASS", "started": True, "duration_ms": ms, "summary": "private-output"}
                    elif msg["request_id"] in ("r4", "r5"):
                        passed = msg["request_id"] == "r5"
                        resp = {"type": "run", "ok": passed, "category": "PASS" if passed else "TIMEOUT", "duration_ms": 10}
                    elif op == "js-check":
                        resp = {"type": "run", "ok": True, "category": "PASS", "exit_code": 0, "duration_ms": 120, "queue_wait_ms": 40, "snapshot_sha256": "a"*64}
                    elif op == "test-file" and msg.get("path") == "test/worker.test.js":
                        resp = {"type": "run", "ok": False, "category": "TIMEOUT", "duration_ms": 1000}
                    elif op == "test-file":
                        resp = {"type": "run", "ok": False, "category": "TEST_FAILED", "exit_code": 1, "duration_ms": 300, "queue_wait_ms": 20, "snapshot_sha256": "a"*64}
                    else:
                        resp = {"type": "run", "ok": False, "category": "BUSY", "exit_code": None, "duration_ms": 5}
                    resp["request_id"] = msg["request_id"]
                    conn.sendall((json.dumps(resp) + "\\n").encode())
                elif msg["type"] == "verify_snapshot":
                    conn.sendall((json.dumps({"type": "verify_snapshot", "status": "MATCH", "snapshot_sha256": "a"*64}) + "\\n").encode())
                    conn.close()
                    srv.close()
                    return
    threading.Thread(target=loop, daemon=True).start()

# 1. 多 op 调用 + queue_wait_ms
s1 = os.path.join(${JSON.stringify(dir)}, "s1.sock")
serve(s1)
def run_multi(bsock, tok_file, py_exec, set_proc):
    tok = open(tok_file).read().strip()
    for i, op in enumerate(["test-file", "test-all", "test-file", "js-check", "test-file", "test-file"]):
        c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        c.connect(bsock)
        c.sendall((json.dumps({"token": tok, "type": "run", "request_id": f"r{i}", "op": op, "path": "test/retry.test.js" if i >= 4 else "test/worker.test.js" if i >= 2 else None}) + "\\n").encode())
        c.recv(4096)
        c.close()
    return 0
rc1 = mod._run_with_session(stage="build", phase="code", run_id=10, run_attempt=1, workdir=${JSON.stringify(dir)}, out_file=os.path.join(${JSON.stringify(dir)}, "o1"), log_file=os.path.join(${JSON.stringify(dir)}, "l1"), runner_temp=None, control_socket=s1, mcp_script=${JSON.stringify(mcpPath)}, python_bin=None, plain_run=lambda: 9, custom_run=run_multi, stats_out=${JSON.stringify(statsOk)})
assert rc1 == 0
with open(summary) as f:
    initial = f.read()
assert "test-file test/worker.test.js (TIMEOUT) 1.000s / 180s (0.5%)" in initial
assert "慢测试" not in initial and "test-all" not in initial

def run_budget(bsock, tok_file, *_):
    tok = open(tok_file).read().strip()
    for rid, path in [("slow", "discuss/test_worker.py"), ("below", "test/other.test.js"), ("full", None)]:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
            c.connect(bsock)
            payload = {"token": tok, "type": "run", "request_id": rid, "op": "test-file" if path else "test-all", "path": path}
            c.sendall((json.dumps(payload) + "\\n").encode())
            assert json.loads(c.recv(4096))["ok"]
    return 0

# 2. 零调用
s2 = os.path.join(${JSON.stringify(dir)}, "s2.sock")
serve(s2)
rc2 = mod._run_with_session(stage="revise", phase="code", run_id=11, run_attempt=1, workdir=${JSON.stringify(dir)}, out_file=os.path.join(${JSON.stringify(dir)}, "o2"), log_file=os.path.join(${JSON.stringify(dir)}, "l2"), runner_temp=None, control_socket=s2, mcp_script=${JSON.stringify(mcpPath)}, python_bin=None, plain_run=lambda: 9, custom_run=lambda *_: 0, stats_out=${JSON.stringify(statsZero)})
assert rc2 == 0

# 3. 握手被拒回退
s3 = os.path.join(${JSON.stringify(dir)}, "s3.sock")
serve(s3, deny=True)
rc3 = mod._run_with_session(stage="build", phase="code", run_id=12, run_attempt=1, workdir=${JSON.stringify(dir)}, out_file=os.path.join(${JSON.stringify(dir)}, "o3"), log_file=os.path.join(${JSON.stringify(dir)}, "l3"), runner_temp=None, control_socket=s3, mcp_script=${JSON.stringify(mcpPath)}, python_bin=None, plain_run=lambda: 0, custom_run=lambda *_: 9, stats_out=${JSON.stringify(statsFallback)})
assert rc3 == 0

# 4. 不可写 stats_out 降级不影响退出码
s4 = os.path.join(${JSON.stringify(dir)}, "s4.sock")
serve(s4)
rc4 = mod._run_with_session(stage="build", phase="code", run_id=13, run_attempt=1, workdir=${JSON.stringify(dir)}, out_file=os.path.join(${JSON.stringify(dir)}, "o4"), log_file=os.path.join(${JSON.stringify(dir)}, "l4"), runner_temp=None, control_socket=s4, mcp_script=${JSON.stringify(mcpPath)}, python_bin=None, plain_run=lambda: 9, custom_run=run_budget, stats_out=${JSON.stringify(dir)})
assert rc4 == 0
mod._report_slowest_tests({"test-file": (143999, "/private/secret.test.js", "secret-category")})
with open(summary) as f:
    report = f.read()
assert report.startswith(initial) and report.count("慢测试") == 2, report
assert "test-file discuss/test_worker.py (PASS) 144.000s / 180s (80.0%)" in report
assert "test-all (PASS) 1200.000s / 1500s (80.0%)" in report
assert "143.999s / 180s (79.9%)" in report
assert all(x not in report for x in ("private", "secret", "other.test.js"))
os.environ["GITHUB_STEP_SUMMARY"] = ${JSON.stringify(dir)}

# 5. 校正无效路径后只保留真实超时。异常退出也必须输出对应注解。
s5 = os.path.join(${JSON.stringify(dir)}, "s5.sock")
serve(s5)
stats5 = s5 + ".json"
def abort_session(bsock, tok_file, *_):
    tok = open(tok_file).read().strip()
    for rid, path in [("bad", "test/worker.js"), ("r5", "test/worker.test.js"), ("timeout", "test/worker.test.js")]:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
            c.connect(bsock)
            c.sendall((json.dumps({"token": tok, "type": "run", "request_id": rid, "op": "test-file", "path": path}) + "\\n").encode())
            assert c.recv(4096)
    raise RuntimeError("session interrupted")
try:
    mod._run_with_session(stage="revise", phase="code", run_id=14, run_attempt=1,
        workdir=os.path.dirname(s5), out_file=s5+".out", log_file=s5+".log", runner_temp=None,
        control_socket=s5, mcp_script=${JSON.stringify(mcpPath)}, python_bin=None,
        plain_run=lambda: 9, custom_run=abort_session, stats_out=stats5)
    assert False, "expected session failure"
except RuntimeError as e:
    assert str(e) == "session interrupted"
stats = json.load(open(stats5))
assert stats["pending_count"] == 1 and stats["calls"] == 3 and stats["verify_snapshot"] == "SKIPPED", stats
`;
  const run = spawnSync('python3', ['-B', '-c', pyCode], { encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /慢测试.*test-all .*80[.]0%/);
  assert.doesNotMatch(run.stderr, /secret-category|private-output|secret[.]test[.]js/);
  assert.match(run.stderr, /无法写入自测耗时摘要/);
  assert.match(run.stderr, /自测统计写入失败（已降级忽略）/);

  const evOk = buildSelftestEventFromFile(statsOk, { stage: 'build', issue: 304, builder: 'opencode', run_id: 10, run_attempt: 1 }, { expected: true });
  assert.equal(validateEvent(evOk).ok, true);
  assert.equal(evOk.detail.stats_status, 'ok');
  assert.equal(evOk.detail.calls, 6);
  assert.equal(evOk.detail.timeout_count, 2);
  assert.equal(evOk.detail.pending_count, 3);
  assert.equal(run.stderr.match(/待复核 test-file test\/worker[.]test[.]js \(TIMEOUT\)/g)?.length, 2);
  assert.match(run.stderr, /待复核 test-all \(BUSY\)/);
  assert.doesNotMatch(run.stderr, /retry[.]test[.]js/);
  assert.doesNotMatch(JSON.stringify(evOk), /worker[.]test[.]js/);
  assert.match(formatEventSummaryMarkdown([evOk]), /超时 2 次.*待复核 3 项.*末次快照=匹配/);
  assert.equal(evOk.detail.pass_count, 2);
  assert.equal(evOk.detail.test_failed_count, 1);
  assert.equal(evOk.detail.busy_count, 1);
  assert.equal(evOk.detail.total_duration_ms, 1445);
  assert.equal(evOk.detail.queue_wait_ms, 60);
  assert.equal(evOk.detail.by_op['js-check'].pass, 1);
  assert.equal(evOk.detail.by_op['test-file'].test_failed, 1);
  assert.equal(evOk.detail.by_op['test-all'].busy, 1);

  const evZero = buildSelftestEventFromFile(statsZero, { stage: 'revise', issue: 304, builder: 'opencode', run_id: 11, run_attempt: 1 }, { expected: true });
  assert.equal(evZero.outcome, 'ok');
  assert.equal(evZero.detail.stats_status, 'no_calls');
  assert.equal(evZero.detail.calls, 0);
  assert.equal(evZero.detail.queue_wait_ms, null);

  const evFallback = buildSelftestEventFromFile(statsFallback, { stage: 'build', issue: 304, builder: 'opencode', run_id: 12, run_attempt: 1 }, { expected: true });
  assert.equal(evFallback.outcome, 'skipped');
  assert.equal(evFallback.detail.stats_status, 'fallback_plain');
  assert.equal(evFallback.detail.calls, null);
  assert.match(evFallback.detail.admission_error, /GitHub Actions REST 返回 HTTP 503/);
  assert.ok(evFallback.detail.admission_error.includes('[已脱敏]'), evFallback.detail.admission_error);
  assert.ok(!JSON.stringify(evFallback).includes('ghp_1234567890abcdefghij'));
  assert.match(formatEventSummaryMarkdown([evFallback]), /宿主诊断=GitHub Actions REST 返回 HTTP 503/);

  const evMissing = buildSelftestEventFromFile(join(dir, 'missing.json'), { stage: 'build', issue: 304, builder: 'opencode', run_id: 14, run_attempt: 1 }, { expected: true });
  assert.equal(evMissing.outcome, 'collection_failed');
  assert.equal(evMissing.detail.stats_status, 'collection_failed');
  assert.equal(evMissing.detail.calls, null);

  const corruptFile = join(dir, 'corrupt.json');
  writeFileSync(corruptFile, '{bad-json');
  const evCorrupt = buildSelftestEventFromFile(corruptFile, { stage: 'build', issue: 304, builder: 'opencode', run_id: 15, run_attempt: 1 }, { expected: true });
  assert.equal(evCorrupt.outcome, 'collection_failed');
  assert.equal(evCorrupt.detail.fallback_reason, 'invalid_stats_file');
});

test('工作流 YAML 契约：构建/自修/修订失败时上传 Builder 诊断日志 Artifact', () => {
  const wf = loadYaml(readFileSync(join(REPO_ROOT, '.github/workflows/tri-agent-dev.yml'), 'utf8'));
  const cases = [
    ['build', 'tri-agent-builder-diagnostics', ['builder.out.log', 'builder.out', 'prompt.md']],
    ['ci-fix', 'tri-agent-ci-fix-diagnostics', ['cifix.out.log', 'cifix.out', 'prompt.md']],
    ['revise', 'tri-agent-revision-diagnostics', ['revise.out.log', 'revise.out', 'prompt.md']],
  ];
  for (const [jobName, artifactStem, files] of cases) {
    const job = wf.jobs[jobName];
    assert.ok(job, `缺少 Job ${jobName}`);
    const expectedName = `${artifactStem}-\${{ github.run_attempt }}`;
    const upload = job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === expectedName);
    assert.ok(upload, `${jobName} 缺少失败诊断日志上传步骤 ${expectedName}`);
    assert.equal(upload.if, 'failure()');
    assert.equal(upload['continue-on-error'], true);
    assert.equal(upload.with['if-no-files-found'], 'ignore');
    assert.equal(upload.with['include-hidden-files'], true);
    assert.equal(upload.with['retention-days'], 30);
    for (const file of files) {
      assert.ok(upload.with.path.includes(`.tri-agent/${file}`), `${jobName} 诊断日志应包含 ${file}`);
    }
  }
});

test('工作流 YAML 契约：按 Job 独立上传轻量事件 Artifact、隔离于 runner.temp 且降级不阻断', () => {
  const checks = [
    ['.github/workflows/tri-agent-dev.yml', ['prepare', 'build', 'publish', 'wait-ci', 'ci-fix', 'publish-ci-fix', 'review', 'archive', 'revise', 'publish-revision', 'dispatch-review']],
    ['.github/workflows/tri-agent-auto.yml', ['dispatch', 'authorization', 'merge-approved']],
    ['.github/workflows/deploy.yml', ['precheck', 'deploy', 'verify-issues']],
  ];
  for (const [relPath, jobNames] of checks) {
    const wf = loadYaml(readFileSync(join(REPO_ROOT, relPath), 'utf8'));
    for (const jobName of jobNames) {
      const job = wf.jobs[jobName];
      assert.ok(job, `${relPath} 缺少 Job ${jobName}`);
      const expectedName = `tri-agent-events-\${{ github.run_id }}-\${{ github.run_attempt }}-${jobName}`;
      const upload = job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === expectedName);
      assert.ok(upload, `${relPath}#${jobName} 缺少事件上传步骤 ${expectedName}`);
      assert.equal(upload.if, 'always()');
      assert.equal(upload['continue-on-error'], true);
      assert.equal(upload.with.path, '${{ runner.temp }}/tri-agent-events.jsonl');
      assert.equal(upload.with['if-no-files-found'], 'ignore');
      assert.equal(upload.with['retention-days'], 90);
    }
  }
  const devText = readFileSync(join(REPO_ROOT, '.github/workflows/tri-agent-dev.yml'), 'utf8');
  assert.match(devText, /--builder-test-stats-out "\$\{RUNNER_TEMP\}\/builder-selftest-stats\.json"/);
  assert.match(devText, /record-agent-events/);
  assert.doesNotMatch(devText, /timing\.env/);
  const devWf = loadYaml(devText);
  for (const [jobName, stepName] of [
    ['build', '记录构建与自测运行事件'],
    ['ci-fix', '记录 CI 自修运行事件'],
    ['revise', '记录修订与自测运行事件'],
  ]) {
    const step = devWf.jobs[jobName].steps.find((s) => s.name === stepName);
    assert.ok(step, `${jobName} 缺少 ${stepName}`);
    assert.equal(step['working-directory'], '${{ runner.temp }}');
    assert.doesNotMatch(step.run, /node -e/);
  }
  const deployWf = loadYaml(readFileSync(join(REPO_ROOT, '.github/workflows/deploy.yml'), 'utf8'));
  const deployEventStep = deployWf.jobs.deploy.steps.find((s) => s.name === '记录部署执行事件');
  assert.ok(deployEventStep);
  assert.match(deployEventStep.run, /record-agent-events/);
  assert.match(deployEventStep.run, /--stage deploy/);
  assert.doesNotMatch(deployEventStep.run, /deploy_accepted/);
});

test('prepare() review_pr 事件：记录 manual_review_pr 与本地人工提交 manual_push（零额外 API）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-events-prepare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github'), { recursive: true });
  writeFileSync(join(dir, '.github/tri-agent.json'), readFileSync(join(REPO_ROOT, '.github/tri-agent.json')));
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Human Maintainer');
  git('config', 'user.email', 'human@example.com');
  writeFileSync(join(dir, 'README.md'), 'demo\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'manual push');
  const headSha = git('rev-parse', 'HEAD').stdout.trim();

  const saved = {
    GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    GITHUB_TRIGGERING_ACTOR: process.env.GITHUB_TRIGGERING_ACTOR,
    GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
    GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT,
  };
  Object.assign(process.env, {
    GITHUB_WORKSPACE: dir,
    GITHUB_OUTPUT: join(dir, 'gh.out'),
    GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR: 'zxq1002',
    GITHUB_TRIGGERING_ACTOR: 'zxq1002',
    GITHUB_RUN_ID: '321',
    GITHUB_RUN_ATTEMPT: '1',
  });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const eventsFile = join(dir, 'events.jsonl');
  const marker = '<!-- tri-agent-managed\n' + JSON.stringify({
    schema: 1, pr_number: 306, issue_number: 304, phase: 'code', builder: 'opencode',
    branch: 'feat/issue-304-demo', plan_path: null, revision_base_sha: headSha,
  }) + '\n-->\nRelates to #304';
  let listCalls = 0;
  await prepare({
    action: 'review_pr',
    pr: '306',
    'context-out': join(dir, 'context.json'),
    'existing-dir': join(dir, 'existing'),
    'events-out': eventsFile,
  }, {
    api: {
      repo: 'zxq1002/AI-SOTA',
      getPull: async () => ({
        number: 306, state: 'open', draft: false,
        base: { ref: 'main', sha: SHA_A, repo: { full_name: 'zxq1002/AI-SOTA' } },
        head: { ref: 'feat/issue-304-demo', sha: headSha, repo: { full_name: 'zxq1002/AI-SOTA' } },
        body: marker,
      }),
      getIssue: async () => ({ number: 304, title: 'Demo', body: 'Body' }),
      getPullFiles: async () => [],
      listPullCommits: async () => { listCalls += 1; return []; },
      findReceipt: async () => ({ ok: false }),
    },
  });
  assert.equal(listCalls, 0);
  const events = readJsonl(eventsFile);
  assert.ok(events.every((ev) => validateEvent(ev).ok));
  assert.ok(events.some((ev) => ev.event === 'run_prepared' && ev.trigger_type === 'manual_review_pr'));
  assert.ok(events.some((ev) => ev.event === 'human_intervention' && ev.detail.intervention_kind === 'manual_review_pr'));
  assert.ok(events.some((ev) => ev.event === 'human_intervention' && ev.detail.intervention_kind === 'manual_push'));
});

test('控制面降级：archive 与 runDeployPrecheck 在 eventsFile 不可写时仍正常完成', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-events-ctrl-degrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rawDir = join(dir, 'raw');
  const existingDir = join(dir, 'existing');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(existingDir, { recursive: true });
  writeFileSync(join(rawDir, 'review-codex.json'), JSON.stringify(makeReceipt({
    pr: 306, issue: 304, phase: 'code', sha: SHA_A, builder: 'opencode', reviewer: 'codex', verdict: 'APPROVE',
  })));
  writeFileSync(join(rawDir, 'review-antigravity.json'), JSON.stringify(makeReceipt({
    pr: 306, issue: 304, phase: 'code', sha: SHA_A, builder: 'opencode', reviewer: 'antigravity', verdict: 'APPROVE',
  })));
  const prevOut = process.env.GITHUB_OUTPUT;
  const prevRun = process.env.GITHUB_RUN_ID;
  const prevAtt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_OUTPUT = join(dir, 'gh.out');
  process.env.GITHUB_RUN_ID = '101';
  process.env.GITHUB_RUN_ATTEMPT = '1';
  t.after(() => {
    if (prevOut === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = prevOut;
    if (prevRun === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = prevRun;
    if (prevAtt === undefined) delete process.env.GITHUB_RUN_ATTEMPT; else process.env.GITHUB_RUN_ATTEMPT = prevAtt;
  });

  // 传入已有目录路径作为 events-out，触发 EISDIR 但主流程必须正常完成。
  archive({
    action: 'review_pr', phase: 'code', builder: 'opencode', pr: '306', sha: SHA_A, issue: '304',
    'raw-dir': rawDir, 'existing-dir': existingDir, 'out-dir': join(dir, 'out'),
    'comment-out': join(dir, 'comment.md'), 'summary-out': join(dir, 'summary.json'),
    'revision-out': join(dir, 'rev.json'), 'max-revisions': '2', 'revisions-used': '0',
    'events-out': dir,
  });
  const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
  assert.equal(summary.approved, true);

  const pre = await runDeployPrecheck({
    api: { getIssue: async () => ({ number: 304, state: 'open', body: '### 维护者预核验\n无' }) },
    repo: 'zxq1002/AI-SOTA',
    eventsFile: dir,
    env: {
      GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
      GITHUB_SHA: SHA_A,
      TARGET_SHA: SHA_A,
      ISSUE_NUMBERS: '304',
      GITHUB_ACTOR: 'zxq1002',
      GITHUB_RUN_ID: '778',
    },
  });
  assert.equal(pre.ok, true);
  assert.equal(pre.outcome, 'pass');
});

test('工作流脚本级回归：计时文件不可写时保留 build/ci-fix/revise 与 deploy 原始退出码及 login/quota 标记', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-timing-degrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const control = join(dir, 'control');
  const work = join(dir, 'work');
  const deployDir = join(work, 'deploy');
  mkdirSync(control, { recursive: true });
  mkdirSync(deployDir, { recursive: true });
  writeFileSync(join(control, 'run-agent.sh'), '#!/usr/bin/env bash\nexit "${AGENT_EXIT:-0}"\n', { mode: 0o755 });
  writeFileSync(join(deployDir, 'deploy.sh'), '#!/usr/bin/env bash\nexit "${DEPLOY_EXIT:-0}"\n');
  spawnSync('chmod', ['+x', join(control, 'run-agent.sh'), join(deployDir, 'deploy.sh')]);

  const devWf = loadYaml(readFileSync(join(REPO_ROOT, '.github/workflows/tri-agent-dev.yml'), 'utf8'));
  const deployWf = loadYaml(readFileSync(join(REPO_ROOT, '.github/workflows/deploy.yml'), 'utf8'));

  // 1) build / ci-fix / revise：把 *-timing.json 预先建为目录以触发写入失败（EISDIR），并验证退出码 10/11/12 保留（普通 12 不误报准入失败）
  for (const [jobName, timingName, stepPrefix, cases] of [
    ['build', 'build-timing.json', '运行 Builder（', [[0, ''], [10, 'login=true\n'], [11, 'quota=true\n'], [12, '']]],
    ['ci-fix', 'cifix-timing.json', '运行 Builder 执行 CI 自修', [[0, ''], [11, 'quota=true\n'], [12, '']]],
    ['revise', 'revise-timing.json', '运行 Builder 原地修订', [[0, ''], [11, 'quota=true\n'], [12, '']]],
  ]) {
    const step = devWf.jobs[jobName].steps.find((s) => s.name?.startsWith(stepPrefix));
    assert.ok(step, jobName);
    const runnerTemp = join(dir, `rt-${jobName}`);
    mkdirSync(join(runnerTemp, timingName), { recursive: true });
    mkdirSync(join(runnerTemp, 'control'), { recursive: true });
    writeFileSync(join(runnerTemp, 'control/run-agent.sh'), '#!/usr/bin/env bash\nexit "${AGENT_EXIT:-0}"\n', { mode: 0o755 });
    for (const [exitCode, expectedOutput] of cases) {
      const ghOut = join(dir, `out-${jobName}-${exitCode}`);
      writeFileSync(ghOut, '');
      const finalRun = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: runnerTemp,
          GITHUB_WORKSPACE: work,
          GITHUB_OUTPUT: ghOut,
          GITHUB_RUN_ID: '100',
          GITHUB_RUN_ATTEMPT: '1',
          BUILDER: 'opencode',
          PHASE: 'code',
          AGENT_EXIT: String(exitCode),
        },
      });
      assert.equal(finalRun.status, exitCode, `${jobName} exit=${exitCode} stderr=${finalRun.stderr}`);
      assert.equal(readFileSync(ghOut, 'utf8'), expectedOutput, `${jobName} GITHUB_OUTPUT`);
      assert.match(finalRun.stderr, /计时文件失败（已降级忽略）/);
    }
    // 1.1) 握手成功后 CLI 自身退出 12（stats.status=ok）也不得误报 admission_failed
    const statsFile = join(runnerTemp, 'builder-selftest-stats.json');
    const postHandshakeStep = step.run.replace(/rm -f "\$\{RUNNER_TEMP\}\/builder-selftest-stats\.json".*\n/, '');
    writeFileSync(statsFile, JSON.stringify({ status: 'ok', calls: 1 }));
    const ghOutPostHandshake = join(dir, `out-${jobName}-12-post-handshake`);
    writeFileSync(ghOutPostHandshake, '');
    const postHandshakeRun = spawnSync('bash', ['-eo', 'pipefail', '-c', postHandshakeStep], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        GITHUB_WORKSPACE: work,
        GITHUB_OUTPUT: ghOutPostHandshake,
        GITHUB_RUN_ID: '100',
        GITHUB_RUN_ATTEMPT: '1',
        BUILDER: 'opencode',
        PHASE: 'code',
        AGENT_EXIT: '12',
      },
    });
    assert.equal(postHandshakeRun.status, 12, postHandshakeRun.stderr);
    assert.equal(readFileSync(ghOutPostHandshake, 'utf8'), '');

    // 1.2) 仅当 stats 文件确认 admission_aborted=true 时才写入 admission_failed 与受限 admission_reason
    writeFileSync(statsFile, JSON.stringify({
      phase: 'code',
      status: 'fallback_plain',
      fallback_reason: 'WORKFLOW_DIGEST_MISMATCH',
      admission_aborted: true,
    }));
    const ghOutReason = join(dir, `out-${jobName}-12-reason`);
    writeFileSync(ghOutReason, '');
    const reasonRun = spawnSync('bash', ['-eo', 'pipefail', '-c', postHandshakeStep], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        GITHUB_WORKSPACE: work,
        GITHUB_OUTPUT: ghOutReason,
        GITHUB_RUN_ID: '100',
        GITHUB_RUN_ATTEMPT: '1',
        BUILDER: 'opencode',
        PHASE: 'code',
        AGENT_EXIT: '12',
      },
    });
    assert.equal(reasonRun.status, 12, reasonRun.stderr);
    assert.equal(readFileSync(ghOutReason, 'utf8'), 'admission_failed=true\nadmission_reason=WORKFLOW_DIGEST_MISMATCH\n');
  }

  // 2) deploy.yml release：deploy-timing.json 不可写时保留原退出码 0 与 7
  const releaseStep = deployWf.jobs.deploy.steps.find((s) => s.id === 'release');
  assert.ok(releaseStep);
  const deployRunnerTemp = join(dir, 'rt-deploy');
  mkdirSync(join(deployRunnerTemp, 'deploy-timing.json'), { recursive: true });
  for (const deployExit of [0, 7]) {
    const ghOut = join(dir, `out-deploy-${deployExit}`);
    writeFileSync(ghOut, '');
    const res = spawnSync('bash', ['-eo', 'pipefail', '-c', releaseStep.run], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: deployRunnerTemp,
        GITHUB_WORKSPACE: work,
        GITHUB_OUTPUT: ghOut,
        GITHUB_RUN_ID: '200',
        GITHUB_RUN_ATTEMPT: '1',
        CONFIRMED_SHA: SHA_A,
        PRECHECK_BASE_SHA: SHA_A,
        TARGET_SHA: SHA_A,
        HAS_DISCUSS_KEY: 'false',
        SKIP_TESTS: 'false',
        SKIP_AGENTS: 'false',
        SITE_URL: '',
        DEPLOY_EXIT: String(deployExit),
      },
    });
    assert.equal(res.status, deployExit, `deploy exit=${deployExit} stderr=${res.stderr}`);
    assert.equal(readFileSync(ghOut, 'utf8'), '');
    assert.match(res.stderr, /写入 deploy 计时文件失败（已降级忽略）/);
  }
});

test('CLI record-agent-events：正常写入自测/阶段/暂停事件，损坏计时或不可写路径安全降级', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-record-agent-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventsFile = join(dir, 'events.jsonl');
  const timingFile = join(dir, 'timing.json');
  const statsFile = join(dir, 'stats.json');
  const summaryFile = join(dir, 'summary.md');
  writeFileSync(timingFile, JSON.stringify({
    exit_code: 11,
    duration_ms: 12340,
    started_at_utc: '2026-12-23T08:00:00Z',
    completed_at_utc: '2026-12-23T08:00:12Z',
  }));
  writeFileSync(statsFile, JSON.stringify({
    schema: 1,
    status: 'ok',
    calls: 2,
    total_duration_ms: 400,
    queue_wait_ms: 50,
    pass_count: 1,
    test_failed_count: 1,
    busy_count: 0,
    other_count: 0,
    by_op: { 'js-check': { calls: 1, pass: 1, test_failed: 0, busy: 0, other: 0, duration_ms: 100, queue_wait_ms: 50 }, 'test-file': { calls: 1, pass: 0, test_failed: 1, busy: 0, other: 0, duration_ms: 300, queue_wait_ms: null } },
  }));

  const ok = spawnSync(process.execPath, [
    join(REPO_ROOT, 'scripts/ci/tri-agent-lib.mjs'),
    'record-agent-events',
    '--file', eventsFile,
    '--timing-file', timingFile,
    '--stats-file', statsFile,
    '--expected', 'enabled',
    '--phase', 'code',
    '--stage', 'build',
    '--job', 'build',
    '--issue', '304',
    '--pr', '307',
    '--sha', SHA_A,
    '--builder', 'opencode',
    '--trigger-type', 'auto_issue',
    '--summary-title', '测试构建摘要',
    '--best-effort',
  ], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile, GITHUB_RUN_ID: '888', GITHUB_RUN_ATTEMPT: '1' } });
  assert.equal(ok.status, 0, ok.stderr);
  const evs = readJsonl(eventsFile);
  assert.equal(evs.length, 3);
  assert.deepEqual(evs.map((e) => e.event), ['builder_selftest_summary', 'stage_completed', 'quota_paused']);
  assert.ok(evs.every((e) => validateEvent(e).ok));
  assert.equal(evs[1].duration_ms, 12340);
  assert.equal(evs[1].outcome, 'quota_exhausted');
  assert.match(readFileSync(summaryFile, 'utf8'), /测试构建摘要/);

  // 损坏计时文件 + 不可写事件路径（目录）：必须退出 0 并打印告警
  const badTiming = join(dir, 'bad-timing.json');
  writeFileSync(badTiming, '{not-json');
  const degraded = spawnSync(process.execPath, [
    join(REPO_ROOT, 'scripts/ci/tri-agent-lib.mjs'),
    'record-agent-events',
    '--file', dir,
    '--timing-file', badTiming,
    '--phase', 'deploy',
    '--stage', 'deploy',
    '--job', 'deploy',
    '--sha', SHA_A,
    '--outcome', 'ok',
    '--best-effort',
  ], { encoding: 'utf8' });
  assert.equal(degraded.status, 0, degraded.stderr);
  assert.match(degraded.stderr, /降级忽略/);
});

test('自测摘要区分准入降级、零调用和超时后的末次成功，不回显任意降级原文', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'selftest-feedback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'stats.json');
  function render(stats) {
    writeFileSync(file, JSON.stringify(stats));
    return formatEventSummaryMarkdown([buildSelftestEventFromFile(file, { stage: 'revise' })]);
  }
  assert.match(render({ status: 'fallback_plain', fallback_reason: 'WORKFLOW_DIGEST_MISMATCH' }), /未执行自测.*工作流摘要不匹配/);
  assert.doesNotMatch(render({ status: 'fallback_plain', fallback_reason: 'untrusted_input' }), /untrusted_input/);
  assert.match(render({ status: 'fallback_plain', fallback_reason: 'ADMISSION_UNAVAILABLE', admission_error: 'GitHub Actions REST 返回 HTTP 503' }),
    /未执行自测.*宿主诊断=GitHub Actions REST 返回 HTTP 503/);
  assert.match(render({ status: 'no_calls' }), /未执行自测/);
  assert.match(render({ status: 'ok', calls: 8, pass_count: 7, timeout_count: 1, pending_count: 1,
    verify_snapshot: 'MATCH', last_category: 'PASS' }), /超时 1 次.*待复核 1 项.*末次快照=匹配.*pass=7/);
});

test('工作流脚本级回归：依赖锁预检失败时写出 deps_lock_blocked/reason，三个 Builder Job 布局一致', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-deps-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const args of [
    ['init', '-q', '--template=', '-b', 'main'],
    ['config', 'user.name', 'Preflight Fixture'],
    ['config', 'user.email', 'fixture@example.invalid'],
    ['commit', '-q', '--no-verify', '--allow-empty', '-m', 'baseline'],
    ['update-ref', 'refs/remotes/origin/main', 'HEAD'],
  ]) {
    const res = spawnSync('git', ['-C', work, ...args], { encoding: 'utf8', env: gitEnv });
    assert.equal(res.status, 0, res.stderr);
  }

  const devWf = loadYaml(readFileSync(join(REPO_ROOT, '.github/workflows/tri-agent-dev.yml'), 'utf8'));
  const stub = `import json, sys
print(json.dumps({"status": "DEPENDENCY_MISMATCH", "reason": "lock_behind_main"}))
print("DEPENDENCY_LOCK_ERROR: lock_behind_main（Builder 未启动）", file=sys.stderr)
sys.exit(2)
`;
  for (const [jobName, scriptRel, fingerprintRel] of [
    ['build', 'control/scripts/ci/check-builder-test-lock.py', 'control/scripts/builder-test/fingerprint.py'],
    ['ci-fix', 'control/check-builder-test-lock.py', 'control/fingerprint.py'],
    ['revise', 'control/check-builder-test-lock.py', 'control/fingerprint.py'],
  ]) {
    const step = devWf.jobs[jobName].steps.find((s) => s.name === '校验受控自测依赖锁与主干指纹');
    assert.ok(step, `${jobName} 缺少依赖锁预检步骤`);
    const runnerTemp = join(dir, `rt-${jobName}`);
    mkdirSync(join(runnerTemp, 'control'), { recursive: true });
    const checkAbs = join(runnerTemp, scriptRel);
    const fingerprintAbs = join(runnerTemp, fingerprintRel);
    mkdirSync(join(checkAbs, '..'), { recursive: true });
    mkdirSync(join(fingerprintAbs, '..'), { recursive: true });
    writeFileSync(checkAbs, stub);
    writeFileSync(fingerprintAbs, '# stub\n');
    const outFile = join(dir, `out-${jobName}`);
    writeFileSync(outFile, '');
    const run = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        GITHUB_WORKSPACE: work,
        GITHUB_OUTPUT: outFile,
        GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
        GH_TOKEN: 'test-token',
      },
    });
    assert.equal(run.status, 1, `${jobName}: ${run.stderr}`);
    assert.match(run.stderr, /DEPENDENCY_LOCK_ERROR: lock_behind_main/);
    assert.match(run.stderr, /::error::受控自测依赖锁校验失败/);
    assert.equal(readFileSync(outFile, 'utf8'), 'deps_lock_blocked=true\ndeps_lock_reason=lock_behind_main\n');
  }
});
