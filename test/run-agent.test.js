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

function agyResult(response = 'ready') {
  return JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } });
}

test('run-agent.sh：antigravity 映射到 agy，并补入 ~/.local/bin', () => {
  const fixture = setupAgent(`cat >/dev/null\nprintf '%s\\n' '${agyResult('{"ok":true}')}'`);
  try {
    const result = run(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(fixture.out, 'utf8'), /"ok":true/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：macOS Bash 3.2 UTF-8 成功日志不因全角括号触发 unbound variable', () => {
  const fixture = setupAgent(`cat >/dev/null\nprintf '%s\\n' '${agyResult('{"ok":true}')}'`);
  try {
    const result = run(fixture, { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：Antigravity 提示词经 stream-json stdin 传入，不受单参数长度上限', () => {
  const fixture = setupAgent(`printf '%s\\n' "$@" > "$PWD/captured-args.txt"\ncat > "$PWD/captured-stdin.txt"\nprintf '%s\\n' '${agyResult('ok')}'`);
  try {
    const big = '翻译解读'.repeat(50000);
    writeFileSync(fixture.prompt, big);
    const result = run(fixture);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(join(fixture.work, 'captured-args.txt'), 'utf8');
    assert.ok(Buffer.byteLength(args) < 8192, '提示词不应出现在命令行参数');
    assert.ok(!args.includes(big.slice(0, 100)));
    const argLines = args.split('\n');
    assert.ok(argLines.includes('--print='));
    const inputIndex = argLines.indexOf('--input-format');
    assert.ok(inputIndex >= 0);
    assert.equal(argLines[inputIndex + 1], 'stream-json');
    const stdin = readFileSync(join(fixture.work, 'captured-stdin.txt'), 'utf8');
    assert.match(stdin, /"event": "user"/);
    assert.ok(stdin.includes(big));
    assert.equal(readFileSync(fixture.out, 'utf8'), 'ok');
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：Antigravity 大提示词与大量前置输出不死锁，且忽略非对象 JSON 行', () => {
  // 先输出 > 128 KiB 噪声与非对象 JSON（0/true/null/[]）再读 stdin，验证无双管道死锁且不崩溃
  const body = `python3 -c '
import json, sys
for _ in range(2000):
    print(json.dumps({"event": "log", "text": "x" * 80}), flush=True)
for raw in ("0", "true", "null", "[1, 2]", "{\\"event\\":\\"result\\",\\"result\\":\\"bad\\"}"):
    print(raw, flush=True)
data = sys.stdin.read()
assert len(data.encode("utf-8")) > 500000
print(json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": "done"}}), flush=True)
'`;
  const fixture = setupAgent(body);
  try {
    writeFileSync(fixture.prompt, '翻译解读'.repeat(50000));
    const result = run(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(fixture.out, 'utf8'), 'done');
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：Antigravity 失败分类忽略 stream-json 工具输出中的 401/429，仅看错误事件与非 JSON 诊断', async (t) => {
  const cases = [
    {
      name: '工具流含 401/429 但 result.error 为普通错误，保留原退出码',
      lines: [
        JSON.stringify({ event: 'tool', output: 'src/app.js: return reply.code(401); 429 quota' }),
        JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'sandbox crashed' } }),
      ],
      status: 7,
      diagnostic: /退出码 7/,
    },
    {
      name: '工具流含 401，但真正 result.error 为额度耗尽，返回 11',
      lines: [
        JSON.stringify({ event: 'tool', output: 'return reply.code(401); unauthorized' }),
        JSON.stringify({ event: 'result', result: { status: 'ERROR', error: '429 rate limit exceeded' } }),
      ],
      status: 11,
      diagnostic: /QUOTA_EXHAUSTED/,
    },
    {
      name: '工具流含 429，但真正 error 事件为登录失效，返回 10',
      lines: [
        JSON.stringify({ event: 'tool', output: '429 too many requests' }),
        JSON.stringify({ event: 'error', message: '401 Unauthorized' }),
      ],
      status: 10,
      diagnostic: /AUTH_EXPIRED/,
    },
  ];
  for (const { name, lines, status, diagnostic } of cases) {
    await t.test(name, (subtest) => {
      const fixture = setupAgent(`cat >/dev/null\ncat <<'LOG'\n${lines.join('\n')}\nLOG\nexit 7`);
      subtest.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
      const result = run(fixture);
      assert.equal(result.status, status, result.stderr);
      assert.match(result.stderr, diagnostic);
    });
  }
});

test('run-agent.sh：Builder 和 Reviewer 传递三家模型并使用专用 CLI', (t) => {
  const body = `
printf '%s\\n' "$@" > "$PWD/captured-args.txt"
if [ "\${0##*/}" = codex ]; then
  while [ "$1" != -o ]; do shift; done
  printf 'ready\\n' > "$2"
elif [ "\${0##*/}" = agy ]; then
  cat >/dev/null
  printf '%s\\n' '${agyResult()}'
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
      if (agent === 'codex') {
        assert.ok(!args.includes('-c'));
        const configured = run(fixture, { ...env, TRI_AGENT_CODEX_EFFORT: 'high' }, { agent, role });
        assert.equal(configured.status, 0, configured.stderr);
        const configuredArgs = readFileSync(join(fixture.work, 'captured-args.txt'), 'utf8').split('\n');
        assert.ok(configuredArgs.includes('-c'));
        assert.equal(configuredArgs[configuredArgs.indexOf('-c') + 1], 'model_reasoning_effort="high"');
        const invalid = run(fixture, { ...env, TRI_AGENT_CODEX_EFFORT: 'high"' }, { agent, role });
        assert.equal(invalid.status, 2, invalid.stderr);
        assert.match(invalid.stderr, /Codex 思考等级配置无效/);
      }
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

test('run-agent.sh：Codex 按末条 CLI 错误分类，忽略工具输出中的状态码', async (t) => {
  const cases = [
    {
      name: '工具输出含 401，真正的订阅额度耗尽返回 11',
      log: 'src/app.js:755: return reply.code(401);\nERROR: You’ve hit your usage limit. Try again at 12:26 PM.\ntokens used\n35,219',
      status: 11,
      diagnostic: /QUOTA_EXHAUSTED/,
    },
    {
      name: '工具输出含 429，真正的登录失效返回 10',
      log: 'src/app.js:748: return reply.code(429);\nERROR: unexpected status 401 Unauthorized',
      status: 10,
      diagnostic: /AUTH_EXPIRED/,
    },
    {
      name: 'Codex 未登录的直接错误仍返回 10',
      log: 'Not logged in',
      status: 10,
      diagnostic: /AUTH_EXPIRED/,
    },
    {
      name: '只有工具输出含 401 和 429，无可信订阅错误时保留原退出码',
      log: 'src/app.js:755: return reply.code(401);\nsrc/app.js:748: return reply.code(429);\nERROR: failed to start subprocess',
      status: 7,
      diagnostic: /退出码 7/,
    },
  ];
  for (const { name, log, status, diagnostic } of cases) {
    await t.test(name, (subtest) => {
      const fixture = setupAgent(`cat >&2 <<'LOG'\n${log}\nLOG\nexit 7`, 'codex');
      subtest.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
      const result = run(fixture, {}, { agent: 'codex' });
      assert.equal(result.status, status, result.stderr);
      assert.match(result.stderr, diagnostic);
    });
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

test('run-agent.sh：antigravity reviewer 注入只读命令白名单，builder 不注入', () => {
  const body = `printf '%s\\n' "$@" > "$PWD/captured-args.txt"\ncat >/dev/null\nprintf '%s\\n' '${agyResult()}'`;
  for (const role of ['reviewer', 'builder']) {
    const fixture = setupAgent(body);
    try {
      const result = run(fixture, {}, { role });
      assert.equal(result.status, 0, result.stderr);
      const args = readFileSync(join(fixture.work, 'captured-args.txt'), 'utf8').trim().split('\n');
      if (role === 'builder') {
        assert.equal(args.includes('--settings'), false, 'Builder 不应获得命令白名单');
        continue;
      }
      const index = args.indexOf('--settings');
      assert.ok(index >= 0, 'Reviewer 必须注入 --settings');
      const settings = JSON.parse(args[index + 1]);
      assert.deepEqual(settings.permissions.allow, [
        'command(git diff)', 'command(git status)', 'command(git log)',
        'command(git show)', 'command(git rev-parse)', 'command(rg)',
      ]);
      assert.equal(args[args.indexOf('--mode') + 1], 'plan');
      assert.ok(args.includes('--sandbox'));
      assert.equal(args.includes('--dangerously-skip-permissions'), false);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }
});
