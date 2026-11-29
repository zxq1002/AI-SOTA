import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const SCRIPT = new URL('../scripts/ci/run-agent.sh', import.meta.url).pathname;

function setupAgent(body, binName = 'agy') {
  const dir = mkdtempSync(join(tmpdir(), 'tri-run-agent-'));
  const bin = join(dir, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  const agent = join(bin, binName);
  writeFileSync(agent, `#!/bin/sh\n${body}\n`);
  chmodSync(agent, 0o755);
  const prompt = join(dir, 'prompt.md');
  const work = join(dir, 'work');
  const out = join(dir, 'out.txt');
  writeFileSync(prompt, 'review this');
  mkdirSync(work);
  return { dir, prompt, work, out };
}

function run(fixture, extraEnv = {}, { agent = 'antigravity', role = 'reviewer' } = {}) {
  return spawnSync('bash', [SCRIPT, agent, role, fixture.prompt, fixture.work, fixture.out], {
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

test('run-agent.sh：Builder 和 Reviewer 传递三家模型并使用专用 CLI', (t) => {
  const body = `
printf '%s\\n' "$@" > "$PWD/captured-args.txt"
if [ "\${0##*/}" = codex ]; then
  while [ "$1" != -o ]; do shift; done
  printf 'ready\\n' > "$2"
else
  printf 'ready\\n'
fi`;
  for (const [agent, bin, option, variable, model] of [
    ['codex', 'codex', '-m', 'TRI_AGENT_CODEX_MODEL', 'codex-test'],
    ['antigravity', 'agy', '--model', 'TRI_AGENT_AGY_MODEL', 'agy-test'],
    ['opencode', 'opencode', '--model', 'TRI_AGENT_OPENCODE_MODEL', 'opencode-go/deepseek-v4.1-flash#high'],
  ]) {
    const fixture = setupAgent(body, bin);
    t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
    const systemBin = join(fixture.dir, 'system-bin');
    const localBin = join(fixture.dir, '.local/bin', bin);
    mkdirSync(systemBin);
    writeFileSync(join(systemBin, bin), '#!/bin/sh\nexit 77\n', { mode: 0o755 });
    let installedBin = localBin;
    if (agent !== 'antigravity') {
      const managedBin = join(fixture.dir, '.local/tri-agent/agents/node_modules/.bin');
      mkdirSync(managedBin, { recursive: true });
      installedBin = join(managedBin, bin);
      renameSync(localBin, installedBin);
      writeFileSync(localBin, '#!/bin/sh\nexit 78\n', { mode: 0o755 });
    }
    const env = { TRI_AGENT_MANAGED_CLI: '1', PATH: `${systemBin}:/usr/bin:/bin`, [variable]: model };
    for (const role of ['builder', 'reviewer']) {
      const result = run(fixture, env, { agent, role });
      assert.equal(result.status, 0, result.stderr);
      const args = readFileSync(join(fixture.work, 'captured-args.txt'), 'utf8').split('\n');
      assert.ok(args.includes(option), `${agent}/${role} 未收到模型参数`);
      assert.equal(args[args.indexOf(option) + 1], model, `${agent}/${role}`);
    }
    rmSync(installedBin);
    const missing = run(fixture, env, { agent });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /未安装 CLI/);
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

test('run-agent.sh：opencode builder 彻底关闭 shell 并保留工作副本编辑权限', () => {
  const fixture = setupAgent(
    'printf "%s\\n" "$OPENCODE_CONFIG_CONTENT" > "${PWD}/captured-config.json"\nprintf "%s\\n" "$*" > "${PWD}/captured-args.txt"\nprintf "{\\"ok\\":true}\\n"',
    'opencode',
  );
  try {
    const result = run(fixture, {}, { agent: 'opencode', role: 'builder' });
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(join(fixture.work, 'captured-args.txt'), 'utf8');
    assert.match(args, /--agent build/);
    assert.match(args, /--auto/);
    const config = JSON.parse(readFileSync(join(fixture.work, 'captured-config.json'), 'utf8'));
    const denyActions = config.permissions.filter((p) => p.effect === 'deny').map((p) => p.action);
    assert.ok(denyActions.includes('shell'));
    assert.ok(denyActions.includes('external_directory'));
    assert.ok(denyActions.includes('webfetch'));
    assert.ok(denyActions.includes('websearch'));
    assert.equal(config.permissions.some((p) => p.action === 'shell' && p.effect === 'allow'), false);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：opencode reviewer 禁止编辑与外部目录且仅保留只读 git/rg shell', () => {
  const fixture = setupAgent(
    'printf "%s\\n" "$OPENCODE_CONFIG_CONTENT" > "${PWD}/captured-config.json"\nprintf "%s\\n" "$*" > "${PWD}/captured-args.txt"\nprintf "{\\"ok\\":true}\\n"',
    'opencode',
  );
  try {
    const result = run(fixture, {}, { agent: 'opencode', role: 'reviewer' });
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(join(fixture.work, 'captured-args.txt'), 'utf8');
    assert.match(args, /--agent plan/);
    assert.doesNotMatch(args, /--auto/);
    const config = JSON.parse(readFileSync(join(fixture.work, 'captured-config.json'), 'utf8'));
    assert.ok(config.permissions.some((p) => p.action === 'edit' && p.effect === 'deny'));
    assert.ok(config.permissions.some((p) => p.action === 'external_directory' && p.effect === 'deny'));
    const shellAllows = config.permissions.filter((p) => p.action === 'shell' && p.effect === 'allow').map((p) => p.resource);
    assert.deepEqual(shellAllows, ['git diff *', 'git status *', 'git log *', 'git show *', 'rg *']);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
