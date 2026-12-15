import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

test('run-agent.sh：支持平铺与子目录控制布局及旧部署缺少会话桥接时安全回退', () => {
  const SESSION_SCRIPT = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  for (const layout of ['flat', 'nested', 'missing']) {
    const dir = mkdtempSync(join(tmpdir(), `tri-run-agent-${layout}-`));
    try {
      const binDir = join(dir, '.local', 'bin');
      const controlDir = join(dir, 'control');
      const workDir = join(dir, 'work');
      const prompt = join(dir, 'prompt.md');
      const out = join(dir, 'out.txt');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(controlDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      writeFileSync(prompt, 'implement feature');
      const fakeOpencode = join(binDir, 'opencode');
      writeFileSync(fakeOpencode, `#!/bin/sh
printf '%s\\n' "$OPENCODE_CONFIG_CONTENT" > "$PWD/captured-config.json"
printf '%s\\n' "$*" > "$PWD/captured-args.txt"
printf 'ok\\n'
`);
      chmodSync(fakeOpencode, 0o755);
      const runAgentCopy = join(controlDir, 'run-agent.sh');
      copyFileSync(SCRIPT, runAgentCopy);
      chmodSync(runAgentCopy, 0o755);
      if (layout === 'flat') {
        copyFileSync(SESSION_SCRIPT, join(controlDir, 'builder-test-session.py'));
      } else if (layout === 'nested') {
        mkdirSync(join(controlDir, 'scripts/ci'), { recursive: true });
        copyFileSync(SESSION_SCRIPT, join(controlDir, 'scripts/ci/builder-test-session.py'));
      }

      const result = spawnSync('bash', [
        runAgentCopy, 'opencode', 'builder', prompt, workDir, out,
        '--builder-test-stage', 'build',
        '--builder-test-phase', 'code',
        '--builder-test-run-id', '1234',
        '--builder-test-run-attempt', '1',
      ], {
        env: { HOME: dir, PATH: '/usr/bin:/bin', LANG: 'C', TRI_AGENT_TIMEOUT_SECONDS: '10' },
        encoding: 'utf8',
        timeout: 20000,
      });
      assert.equal(result.status, 0, `${layout}: ${result.stderr}`);
      const cfg = JSON.parse(readFileSync(join(workDir, 'captured-config.json'), 'utf8'));
      assert.equal(cfg.mcp, undefined);
      assert.ok(cfg.permissions.some((p) => p.action === 'shell' && p.effect === 'deny'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 非法自测参数与未知参数返回退出码 2
  const fixture = setupAgent('exit 0', 'opencode');
  try {
    const badArg = spawnSync('bash', [SCRIPT, 'opencode', 'builder', fixture.prompt, fixture.work, fixture.out, '--unknown-flag'], {
      env: { HOME: fixture.dir, PATH: '/usr/bin:/bin', LANG: 'C' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(badArg.status, 2);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('builder-test-session.py：真实 Unix 套接字握手、权限合入、令牌拦截、转发与退出清理及故障降级', () => {
  const SESSION_SCRIPT = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  const sessionSource = readFileSync(SESSION_SCRIPT, 'utf8');
  assert.doesNotMatch(sessionSource, /os\.environ\.get\(\s*["']AI_SOTA_TEST_CONTROL/);
  assert.doesNotMatch(sessionSource, /os\.environ\.get\(\s*["']AI_SOTA_TEST_MCP/);

  const pyTest = `
import importlib.util
import json
import os
import socket
import stat
import sys
import tempfile
import threading

spec = importlib.util.spec_from_file_location("bts", sys.argv[1])
bts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bts)

# 同一 request_id 两个并发请求，先回取消再回执行结果。
from concurrent.futures import ThreadPoolExecutor
local, remote = socket.socketpair()
remote.settimeout(3)
client = bts._ControlClient(local)
with remote, remote.makefile("rb") as stream, ThreadPoolExecutor(2) as pool:
    pending = {}
    for kind in ("run", "cancel"):
        payload = {"type":kind, "request_id":"same"}
        pending[kind] = pool.submit(client.request, payload, timeout=3)
        assert json.loads(stream.readline()) == payload
    for kind in ("cancel", "run"):
        remote.sendall(json.dumps({"type":kind, "request_id":"same", "ok":True}).encode()+bytes([10]))
    for kind, future in pending.items():
        assert future.result(timeout=4)["type"] == kind
client.close()

with tempfile.TemporaryDirectory() as tmp:
    work = os.path.join(tmp, "work")
    runner_temp = os.path.join(tmp, "rtemp")
    os.makedirs(work)
    os.makedirs(runner_temp)
    ctrl_sock_path = os.path.join(tmp, "control.sock")
    fake_mcp = os.path.join(tmp, "fake_mcp.py")
    with open(fake_mcp, "w", encoding="utf-8") as fh:
        fh.write("print('mcp')\\n")

    fake_oc = os.path.join(tmp, "fake_opencode.py")
    bridge_seen = {}
    with open(fake_oc, "w", encoding="utf-8") as fh:
        fh.write('''#!/usr/bin/env python3
import json, os, socket, sys

mode = os.environ.get("TEST_OC_MODE", "ok")
if mode == "quota":
    sys.stderr.write("429 too many requests\\\\n")
    sys.exit(1)

cfg = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])

def eval_perm(rules, action, resource="*"):
    import re
    def wc(val, pat):
        # 复刻 OpenCode Wildcard.match（* 匹配任意串，? 匹配单字符，末尾 " *" 可匹配无参情况）
        if pat.endswith(" *"):
            prefix = pat[:-2]
            regex = "^" + re.escape(prefix).replace(r"\\*", ".*").replace(r"\\?", ".") + "( .*)?$"
        else:
            regex = "^" + re.escape(pat).replace(r"\\*", ".*").replace(r"\\?", ".") + "$"
        return re.match(regex, val, re.S) is not None
    matched = None
    for rule in rules:
        if wc(action, rule["action"]) and wc(resource, rule["resource"]):
            matched = rule["effect"]
    return matched

rules = cfg["permissions"]
assert eval_perm(rules, "shell", "*") == "deny"
assert eval_perm(rules, "shell", "npm test") == "deny"
assert eval_perm(rules, "external_directory", "/etc/passwd") == "deny"
assert eval_perm(rules, "webfetch", "https://example.com") == "deny"
assert eval_perm(rules, "websearch", "query") == "deny"
assert eval_perm(rules, "execute", "*") == "deny"
assert eval_perm(rules, "ai-sota-test_builder_test", "*") == "allow"
assert eval_perm(rules, "ai-sota-test_other_tool", "*") == "deny"
assert eval_perm(rules, "other-mcp_builder_test", "*") == "deny"
assert eval_perm(rules, "opencode_list_mcp_resources", "ai-sota-test") == "deny"
assert eval_perm(rules, "opencode_read_mcp_resource", "ai-sota-test:file:///a") == "deny"
assert eval_perm(rules, "read", "src/app.js") is None
assert eval_perm(rules, "edit", "src/app.js") is None
assert eval_perm(rules, "glob", "**/*.js") is None
assert eval_perm(rules, "grep", "foo") is None
assert not any(p["action"] == "shell" and p["effect"] == "allow" for p in rules)

assert cfg["policies"] == [
    {"action": "mcp.use", "resource": "*", "effect": "deny"},
    {"action": "mcp.use", "resource": "ai-sota-test", "effect": "allow"},
]
assert "servers" in cfg["mcp"] and "ai-sota-test" not in cfg["mcp"]
mcp_entry = cfg["mcp"]["servers"]["ai-sota-test"]
assert mcp_entry["type"] == "local"
assert mcp_entry["disabled"] is False
assert mcp_entry["codemode"] is False
assert "enabled" not in mcp_entry
bridge = mcp_entry["environment"]["AI_SOTA_TEST_BRIDGE"]
tok_file = mcp_entry["environment"]["AI_SOTA_TEST_TOKEN_FILE"]
assert not os.path.realpath(bridge).startswith(os.path.realpath(os.getcwd()) + os.sep)

with open(tok_file, encoding="utf-8") as tf:
    tok = tf.read().strip()

def rpc(payload):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.connect(bridge)
        s.sendall((json.dumps(payload) + "\\\\n").encode("utf-8"))
        return json.loads(s.makefile("r", encoding="utf-8").readline())

if mode == "mismatch":
    res = rpc({"type": "run", "token": tok, "request_id": "m1", "op": "test-file", "path": "test/app.test.js"})
    assert res["ok"] is True and res["exit_code"] == 0 and res["snapshot_sha256"] == "a" * 64
    sys.stdout.write(json.dumps({"bridge_dir": os.path.dirname(bridge), "mode": mode}))
    sys.exit(0)

if mode == "not_started_after_pass":
    res1 = rpc({"type": "run", "token": tok, "request_id": "n1", "op": "test-file", "path": "test/app.test.js"})
    assert res1["ok"] is True and res1["exit_code"] == 0 and res1["snapshot_sha256"] == "a" * 64
    res2 = rpc({"type": "run", "token": tok, "request_id": "n2", "op": "test-all"})
    assert res2["ok"] is False and res2["category"] == "BUSY"
    assert "snapshot_sha256" not in res2
    sys.stdout.write(json.dumps({"bridge_dir": os.path.dirname(bridge), "mode": mode}))
    sys.exit(0)

bad_tok = rpc({"type": "run", "token": "wrong", "request_id": "r0", "op": "test-all"})
assert bad_tok["category"] == "UNAUTHORIZED"

bad_type = rpc({"type": "handshake", "token": tok, "request_id": "r1"})
assert bad_type["category"] == "INVALID_REQUEST"

ok_run = rpc({"type": "run", "token": tok, "request_id": "r2", "op": "test-file", "path": "test/app.test.js", "extra_evil": "drop"})
assert ok_run["ok"] is True
assert ok_run["exit_code"] == 1

ok_cancel = rpc({"type": "cancel", "token": tok, "request_id": "r2", "extra_evil": "drop"})
assert ok_cancel["ok"] is True

sys.stdout.write(json.dumps({"bridge_dir": os.path.dirname(bridge), "status": "done"}))
''')
    os.chmod(fake_oc, 0o755)

    recorded = []
    srv_mode = {"value": "ok"}
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(ctrl_sock_path)
    srv.listen(4)
    stop_srv = threading.Event()

    def serve():
        srv.settimeout(0.2)
        while not stop_srv.is_set():
            try:
                conn, _ = srv.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            with conn:
                f = conn.makefile("r", encoding="utf-8")
                while True:
                    line = f.readline()
                    if not line:
                        break
                    msg = json.loads(line)
                    recorded.append(msg)
                    t = msg.get("type")
                    if t == "handshake":
                        if msg.get("run_id") == 999:
                            resp = {"ok": False, "category": "ADMISSION_DENIED"}
                        else:
                            resp = {"ok": True}
                        resp["type"] = t
                        conn.sendall((json.dumps(resp) + "\\n").encode("utf-8"))
                        if not resp["ok"]:
                            break
                    elif t == "run":
                        if srv_mode["value"] == "mismatch":
                            resp = {
                                "ok": True,
                                "request_id": msg["request_id"],
                                "exit_code": 0,
                                "category": "PASS",
                                "snapshot_sha256": "a" * 64,
                            }
                        elif srv_mode["value"] == "not_started_after_pass":
                            if msg["op"] == "test-file":
                                resp = {
                                    "ok": True,
                                    "request_id": msg["request_id"],
                                    "exit_code": 0,
                                    "category": "PASS",
                                    "snapshot_sha256": "a" * 64,
                                }
                            else:
                                resp = {
                                    "ok": False,
                                    "request_id": msg["request_id"],
                                    "category": "BUSY",
                                }
                        else:
                            assert set(msg.keys()) == {"type", "request_id", "op", "path"}
                            resp = {
                                "ok": True,
                                "request_id": msg["request_id"],
                                "exit_code": 1,
                                "category": "TEST_FAILED",
                                "snapshot_sha256": "a" * 64,
                            }
                        resp["type"] = t
                        conn.sendall((json.dumps(resp) + "\\n").encode("utf-8"))
                    elif t == "cancel":
                        assert set(msg.keys()) == {"type", "request_id"}
                        resp = {"ok": True, "request_id": msg["request_id"], "category": "CANCELLED"}
                        resp["type"] = t
                        conn.sendall((json.dumps(resp) + "\\n").encode("utf-8"))
                    elif t == "verify_snapshot":
                        if srv_mode["value"] == "mismatch":
                            vresp = {"status": "MISMATCH", "snapshot_sha256": "b" * 64}
                        else:
                            vresp = {"status": "MATCH", "snapshot_sha256": "a" * 64}
                        vresp["type"] = t
                        conn.sendall((json.dumps(vresp) + "\\n").encode("utf-8"))

    t = threading.Thread(target=serve, daemon=True)
    t.start()

    out_f = os.path.join(tmp, "oc.out")
    log_f = os.path.join(tmp, "oc.log")
    rc = bts.run_opencode_with_session(
        stage="build",
        phase="code",
        run_id=888,
        run_attempt=1,
        workdir=work,
        out_file=out_f,
        log_file=log_f,
        opencode_cmd=[sys.executable, fake_oc],
        runner_temp=runner_temp,
        control_socket=ctrl_sock_path,
        mcp_script=fake_mcp,
        python_bin=sys.executable,
    )
    assert rc == 0, open(log_f).read()
    oc_res = json.loads(open(out_f, encoding="utf-8").read())
    assert not os.path.exists(oc_res["bridge_dir"]), "bridge 临时目录退出后必须回收"
    assert recorded[0] == {"type": "handshake", "run_id": 888, "run_attempt": 1}
    assert recorded[-1] == {"type": "verify_snapshot"}

    # 回归 1：检查 A 通过 -> 修改为 B -> 退出复核 MISMATCH，必须保留 last_test_snapshot_sha256=a*64 且单列 final_snapshot_sha256=b*64
    srv_mode["value"] = "mismatch"
    os.environ["TEST_OC_MODE"] = "mismatch"
    rc_m = bts.run_opencode_with_session(
        stage="revise",
        phase="code",
        run_id=889,
        run_attempt=1,
        workdir=work,
        out_file=out_f,
        log_file=log_f,
        opencode_cmd=[sys.executable, fake_oc],
        runner_temp=runner_temp,
        control_socket=ctrl_sock_path,
        mcp_script=fake_mcp,
        python_bin=sys.executable,
    )
    assert rc_m == 0, open(log_f).read()

    # 回归 2：检查 A 通过 -> 下一次 BUSY/未启动且无哈希/退出码 -> 不得沿用上次哈希与 exit_code=0
    srv_mode["value"] = "not_started_after_pass"
    os.environ["TEST_OC_MODE"] = "not_started_after_pass"
    rc_b = bts.run_opencode_with_session(
        stage="revise",
        phase="code",
        run_id=890,
        run_attempt=1,
        workdir=work,
        out_file=out_f,
        log_file=log_f,
        opencode_cmd=[sys.executable, fake_oc],
        runner_temp=runner_temp,
        control_socket=ctrl_sock_path,
        mcp_script=fake_mcp,
        python_bin=sys.executable,
    )
    assert rc_b == 0, open(log_f).read()
    os.environ.pop("TEST_OC_MODE", None)
    srv_mode["value"] = "ok"

    # 握手被拒时安全回退无 mcp 原配置，不阻塞执行
    recorded.clear()
    fake_plain_oc = os.path.join(tmp, "fake_plain_oc.py")
    with open(fake_plain_oc, "w", encoding="utf-8") as fh:
        fh.write('''#!/usr/bin/env python3
import json, os, sys
cfg = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])
assert "mcp" not in cfg
assert any(p["action"] == "shell" and p["effect"] == "deny" for p in cfg["permissions"])
sys.stdout.write("fallback-ok")
''')
    os.chmod(fake_plain_oc, 0o755)
    rc2 = bts.run_opencode_with_session(
        stage="revise",
        phase="code",
        run_id=999,
        run_attempt=2,
        workdir=work,
        out_file=out_f,
        log_file=log_f,
        opencode_cmd=[sys.executable, fake_plain_oc],
        runner_temp=runner_temp,
        control_socket=ctrl_sock_path,
        mcp_script=fake_mcp,
        python_bin=sys.executable,
    )
    assert rc2 == 0
    assert open(out_f, encoding="utf-8").read() == "fallback-ok"

    stop_srv.set()
    srv.close()
`;

  const pyRes = spawnSync('python3', ['-I', '-c', pyTest, SESSION_SCRIPT], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(pyRes.status, 0, pyRes.stderr);
  assert.match(
    pyRes.stderr,
    new RegExp(
      `\\[builder-test\\] session stage=build calls=1 last_op=test-file last_category=TEST_FAILED last_exit=1 last_test_snapshot_sha256=${'a'.repeat(64)} verify_snapshot=MATCH final_snapshot_sha256=${'a'.repeat(64)}`,
    ),
  );
  assert.match(
    pyRes.stderr,
    new RegExp(
      `\\[builder-test\\] session stage=revise calls=1 last_op=test-file last_category=PASS last_exit=0 last_test_snapshot_sha256=${'a'.repeat(64)} verify_snapshot=MISMATCH final_snapshot_sha256=${'b'.repeat(64)}`,
    ),
  );
  assert.match(
    pyRes.stderr,
    new RegExp(
      `\\[builder-test\\] session stage=revise calls=2 last_op=test-all last_category=BUSY last_exit=- last_test_snapshot_sha256=- verify_snapshot=MATCH final_snapshot_sha256=${'a'.repeat(64)}`,
    ),
  );
  assert.match(pyRes.stderr, /category=ADMISSION_DENIED.*降级/);
});
