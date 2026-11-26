import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateGate } from '../scripts/ci/check-tri-agent-gate.mjs';
import { checkDesignDoc } from '../scripts/ci/check-design-docs.mjs';
import { validateChangedPaths } from '../scripts/ci/tri-agent-control.mjs';
import {
  GitHubApi,
  classifyManagement,
  extractJsonObject,
  readZipEntry,
  renderManagedMarker,
  validateReceipt,
} from '../scripts/ci/tri-agent-lib.mjs';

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

test('extractJsonObject：支持日志包裹与 json 代码块', () => {
  const parsed = extractJsonObject('前置日志\n```json\n{"ok":true}\n```\n后置日志');
  assert.deepEqual(parsed, { ok: true });
  assert.deepEqual(extractJsonObject('前缀 {"a":{"b":1}} 后缀'), { a: { b: 1 } });
});

test('readZipEntry：读取 stored ZIP 中的 receipt.json', () => {
  const zip = makeStoredZip('receipt.json', JSON.stringify({ schema: 2 }));
  const entry = readZipEntry(zip, 'receipt.json');
  assert.equal(entry.name, 'receipt.json');
  assert.deepEqual(JSON.parse(entry.data.toString('utf8')), { schema: 2 });
});

test('GitHubApi.findReceipt：读取并获得最新有效归档回执', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [
    { id: 8, expired: false, workflow_run: { id: 123, head_branch: 'main', path: '.github/workflows/tri-agent-dev.yml' } },
  ];
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity')));
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, true);
  assert.equal(found.receipt.run_id, 123);
});

test('GitHubApi.findReceipt：Artifact 过期时阻塞', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [
    { id: 8, expired: true, workflow_run: { id: 123, head_branch: 'main', path: '.github/workflows/tri-agent-dev.yml' } },
  ];
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, false);
  assert.match(found.reason, /过期/);
});

test('GitHubApi.findReceipt：run_id 与来源运行不一致时拒绝', async () => {
  const api = new GitHubApi({ repo: 'o/r', token: 't', fetchImpl: async () => { throw new Error('不应联网'); } });
  api.listArtifacts = async () => [
    { id: 8, expired: false, workflow_run: { id: 999, head_branch: 'main', path: '.github/workflows/tri-agent-dev.yml' } },
  ];
  api.downloadArtifactZip = async () => makeStoredZip('receipt.json', JSON.stringify(receipt('antigravity')));
  const found = await api.findReceipt({ prNumber: 112, sha: SHA, phase: 'code', builder: 'codex', reviewer: 'antigravity', issueNumber: 88 });
  assert.equal(found.ok, false);
  assert.match(found.reason, /run_id/);
});

test('validateChangedPaths：方案阶段只允许 docs/plans/issue-<N>-*.md', () => {
  assert.deepEqual(validateChangedPaths('design', ['docs/plans/issue-88-demo.md']), []);
  assert.ok(validateChangedPaths('design', ['src/app.js']).length > 0);
  assert.ok(validateChangedPaths('design', ['docs/plans/other.md']).length > 0);
});

test('validateChangedPaths：代码阶段拒绝控制面与敏感路径', () => {
  assert.deepEqual(validateChangedPaths('code', ['src/app.js', 'test/a.test.js', 'docs/usage.md']), []);
  for (const file of ['.github/workflows/deploy.yml', '.github/tri-agent.json', 'scripts/ci/tri-agent-lib.mjs', 'deploy/deploy.env', 'data/site.db']) {
    assert.ok(validateChangedPaths('code', [file]).length > 0, `${file} 应被拒绝`);
  }
});

test('checkDesignDoc：校验头部版本/日期与占位符', () => {
  const good = '# 方案\n\n> 版本 v1.45.0 · 更新日期 2026-11-26 · 状态：待实施\n\n## 目标\n\n内容。\n';
  assert.deepEqual(checkDesignDoc('docs/plans/issue-88-demo.md', good, { version: '1.45.0', date: '2026-11-26' }), []);
  assert.ok(checkDesignDoc('docs/plans/issue-88-demo.md', good.replace('1.45.0', '1.44.2'), { version: '1.45.0', date: '2026-11-26' }).length > 0);
  assert.ok(checkDesignDoc('docs/plans/issue-88-demo.md', `${good}\nTBD\n`, { version: '1.45.0', date: '2026-11-26' }).length > 0);
  assert.ok(checkDesignDoc('docs/other.md', good, { version: '1.45.0', date: '2026-11-26' }).length > 0);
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
