import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const SCRIPT = new URL('../scripts/ci/run-agent.sh', import.meta.url).pathname;

function setupAgent(body) {
  const dir = mkdtempSync(join(tmpdir(), 'tri-run-agent-'));
  const bin = join(dir, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  const agent = join(bin, 'agy');
  writeFileSync(agent, `#!/bin/sh\n${body}\n`);
  chmodSync(agent, 0o755);
  const prompt = join(dir, 'prompt.md');
  const work = join(dir, 'work');
  const out = join(dir, 'out.txt');
  writeFileSync(prompt, 'review this');
  mkdirSync(work);
  return { dir, prompt, work, out };
}

function run(fixture, extraEnv = {}) {
  return spawnSync('bash', [SCRIPT, 'antigravity', 'reviewer', fixture.prompt, fixture.work, fixture.out], {
    env: { HOME: fixture.dir, PATH: '/usr/bin:/bin', LANG: 'C', ...extraEnv },
    encoding: 'utf8',
    timeout: 20000,
  });
}

test('run-agent.sh：antigravity 映射到 agy，并补入 ~/.local/bin', () => {
  const fixture = setupAgent("printf '{\"ok\":true}\\n'");
  try {
    const result = run(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(fixture.out, 'utf8'), /"ok":true/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：macOS Bash 3.2 UTF-8 成功日志不因全角括号触发 unbound variable', () => {
  const fixture = setupAgent("printf '{\"ok\":true}\\n'");
  try {
    const result = run(fixture, { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：stdout 中的登录失效输出归类为退出码 10', () => {
  const fixture = setupAgent("printf 'not logged in\\n'; exit 1");
  try {
    const result = run(fixture);
    assert.equal(result.status, 10, result.stderr);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：stdout 中的限流输出归类为退出码 11', () => {
  const fixture = setupAgent("printf '429 too many requests\\n'; exit 1");
  try {
    const result = run(fixture);
    assert.equal(result.status, 11, result.stderr);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：单次调用超时返回 124，不阻塞后续任务', () => {
  const fixture = setupAgent("sleep 10; printf 'late\\n'");
  try {
    const result = run(fixture, { TRI_AGENT_TIMEOUT_SECONDS: '1' });
    assert.equal(result.status, 124, result.stderr);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
