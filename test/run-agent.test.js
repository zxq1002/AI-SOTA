import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { after, before } from 'node:test';
import { assertNoNewBytecodeCaches, snapshotBytecodeCaches } from './helpers/bytecode-cache.js';

const SCRIPT = new URL('../scripts/ci/run-agent.sh', import.meta.url).pathname;

let bytecodeCaches;
before(() => { bytecodeCaches = snapshotBytecodeCaches(); });
after(() => assertNoNewBytecodeCaches(bytecodeCaches));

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

test('run-agent.sh：退出码 0 但输出为空归类 EMPTY_OUTPUT，并打印日志统计与更多尾部行', () => {
  const fixture = setupAgent(
    'i=1; while [ "$i" -le 100 ]; do printf \'log-line-%03d\\n\' "$i" >&2; i=$((i+1)); done; exit 0',
    'opencode',
  );
  try {
    const result = run(fixture, {}, { agent: 'opencode', role: 'builder' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /EMPTY_OUTPUT：opencode（.*opencode）退出码 0 但未产生最终输出/);
    assert.match(result.stderr, /输出文件为空或不存在：.*out\.txt/);
    assert.match(result.stderr, /日志：.*out\.txt\.log（100 行，\d+ 字节），末尾 120 行：/);
    assert.match(result.stderr, /log-line-001/);
    assert.match(result.stderr, /log-line-100/);
    assert.doesNotMatch(result.stderr, /AUTH_EXPIRED|QUOTA_EXHAUSTED/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：Antigravity ACP 认证/限流模式与规范化退出码 10/11 正确归类', async (t) => {
  const cases = [
    {
      name: 'Authentication required 归类为退出码 10',
      log: JSON.stringify({ event: 'error', error: 'Authentication required' }),
      exitCode: 1,
      status: 10,
      diagnostic: /AUTH_EXPIRED/,
    },
    {
      name: 'RESOURCE_EXHAUSTED 归类为退出码 11',
      log: JSON.stringify({ event: 'error', error: 'RESOURCE_EXHAUSTED' }),
      exitCode: 1,
      status: 11,
      diagnostic: /QUOTA_EXHAUSTED/,
    },
    {
      name: '桥接层规范化的退出码 10 直接沿用为 AUTH_EXPIRED',
      log: JSON.stringify({ event: 'error', error: 'opaque failure' }),
      exitCode: 10,
      status: 10,
      diagnostic: /AUTH_EXPIRED/,
    },
    {
      name: '桥接层规范化的退出码 11 直接沿用为 QUOTA_EXHAUSTED',
      log: JSON.stringify({ event: 'error', error: 'opaque failure' }),
      exitCode: 11,
      status: 11,
      diagnostic: /QUOTA_EXHAUSTED/,
    },
  ];
  for (const { name, log, exitCode, status, diagnostic } of cases) {
    await t.test(name, (subtest) => {
      const fixture = setupAgent(`cat >/dev/null\ncat <<'LOG'\n${log}\nLOG\nexit ${exitCode}`);
      subtest.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
      const result = run(fixture);
      assert.equal(result.status, status, result.stderr);
      assert.match(result.stderr, diagnostic);
    });
  }
});

test('run-agent.sh：Antigravity ACP 混合错误日志经外层分类后保持退出码 1', () => {
  const SESSION_SCRIPT = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), 'tri-mix-'));
  try {
    const control = join(dir, 'control');
    const work = join(dir, 'work');
    const prompt = join(dir, 'prompt.md');
    const out = join(dir, 'out.txt');
    const binDir = join(dir, '.local', 'bin');
    const ctrlSock = join(dir, 'control.sock');
    const mcpFile = join(dir, 'mcp.py');
    mkdirSync(control, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(prompt, 'fix mixed error');
    writeFileSync(mcpFile, '# mock mcp\n');
    // 仅将测试夹具中的固定宿主路径重定向到临时目录，保留真实 run-agent.sh 全流程。
    const sessionSource = readFileSync(SESSION_SCRIPT, 'utf8')
      .replaceAll('"/run/ai-sota-test/control.sock"', JSON.stringify(ctrlSock))
      .replaceAll('"/usr/local/lib/ai-sota-test/mcp.py"', JSON.stringify(mcpFile));
    writeFileSync(join(control, 'builder-test-session.py'), sessionSource);
    const runAgentSource = readFileSync(SCRIPT, 'utf8')
      .replaceAll('/run/ai-sota-test/control.sock', ctrlSock)
      .replaceAll('/usr/local/lib/ai-sota-test/mcp.py', mcpFile);
    const runAgentCopy = join(control, 'run-agent.sh');
    writeFileSync(runAgentCopy, runAgentSource);
    chmodSync(runAgentCopy, 0o755);
    const fakeAgy = join(binDir, 'agy');
    writeFileSync(fakeAgy, String.raw`#!/usr/bin/env python3
import json, sys, time
assert sys.argv[1:] == ["acp", "--stdio", "--sandbox", "--include-default-customizations=false"], sys.argv
def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()
session_id = None
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method")
    if method is None:
        continue
    rid = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": 1,
              "agentCapabilities": {"sessionCapabilities": {"close": {}}}}})
    elif method == "session/new":
        assert any(server.get("name") == "ai-sota-test" for server in params.get("mcpServers") or [])
        session_id = "sid-mixed"
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "sessionId": session_id,
            "configOptions": [{"id": "mode", "category": "mode", "type": "select", "currentValue": "accept-edits",
                               "options": [{"value": "accept-edits"}]}],
        }})
    elif method in ("session/set_config_option", "session/set_mode"):
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method == "session/prompt":
        sys.stderr.write("Authentication required\n429 rate limit exceeded\n")
        sys.stderr.flush()
        time.sleep(0.1)
        send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32603, "message": "opaque RPC failure"}})
    elif method == "session/close":
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
    else:
        send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "not found"}})
`);
    chmodSync(fakeAgy, 0o755);
    const pyDriver = String.raw`
import json, os, socket, subprocess, sys, threading
run_agent, fake_agy, work, prompt, out, ctrl_path, home_dir, mcp_path = sys.argv[1:]
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(ctrl_path)
srv.listen(4)
stop = threading.Event()
def serve():
    srv.settimeout(0.2)
    while not stop.is_set():
        try:
            conn, _ = srv.accept()
        except TimeoutError:
            continue
        except OSError:
            return
        with conn:
            stream = conn.makefile("r", encoding="utf-8")
            while True:
                line = stream.readline()
                if not line:
                    break
                msg = json.loads(line)
                kind = msg.get("type")
                if kind == "handshake":
                    conn.sendall((json.dumps({"type": "handshake", "ok": True}) + "\n").encode())
                elif kind == "verify_snapshot":
                    conn.sendall((json.dumps({"type": "verify_snapshot", "status": "MATCH", "snapshot_sha256": "b" * 64}) + "\n").encode())
thread = threading.Thread(target=serve, daemon=True)
thread.start()
env = {"HOME": home_dir, "PATH": "/usr/bin:/bin", "LANG": "C", "TRI_AGENT_TIMEOUT_SECONDS": "20"}
for stage in ("build", "revise", "ci-fix"):
    stats = os.path.join(home_dir, stage + ".json")
    proc = subprocess.run([
        "bash", run_agent, "antigravity", "builder", prompt, work, out,
        "--builder-test-stage", stage, "--builder-test-phase", "code",
        "--builder-test-stats-out", stats,
        "--builder-test-run-id", "1234", "--builder-test-run-attempt", "1",
    ], env=env, capture_output=True, text=True, timeout=30)
    assert proc.returncode == 1, (proc.returncode, proc.stdout, proc.stderr)
    assert "AUTH_EXPIRED" not in proc.stderr, proc.stderr
    assert "QUOTA_EXHAUSTED" not in proc.stderr, proc.stderr
    assert "退出码 1" in proc.stderr, proc.stderr
    log_text = open(out + ".log", encoding="utf-8").read()
    events = [json.loads(line) for line in log_text.splitlines() if line.startswith("{")]
    assert any(item.get("event") == "acp_error" and item.get("exit_code") == 1 and item.get("stderr")
               for item in events), (events, log_text[:2000], proc.stderr)
    assert not any(item.get("event") == "error" for item in events), events
    with open(stats, encoding="utf-8") as stream:
        receipt = json.load(stream)
    assert receipt["stage"] == stage and receipt["verify_snapshot"] == "MATCH", receipt
stop.set()
srv.close()
print("MIXED_RUN_AGENT_OK")
`;
    const res = spawnSync('python3', ['-I', '-B', '-c', pyDriver, runAgentCopy, fakeAgy, work, prompt, out, ctrlSock, dir, mcpFile], {
      encoding: 'utf8',
      timeout: 45000,
    });
    assert.equal(res.status, 0, `run-agent.sh 混合错误端到端测试失败:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    assert.match(res.stdout, /MIXED_RUN_AGENT_OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-agent.sh：Codex 会话失败日志仍正确映射登录失效 10 与限流 11', async (t) => {
  const cases = [
    {
      name: '会话日志 Not logged in 映射退出码 10',
      line: 'Not logged in',
      exitCode: 7,
      status: 10,
      diagnostic: /AUTH_EXPIRED/,
    },
    {
      name: '会话日志 usage limit 与 429 映射退出码 11',
      line: 'ERROR: You’ve hit your usage limit. 429 rate limit exceeded',
      exitCode: 1,
      status: 11,
      diagnostic: /QUOTA_EXHAUSTED/,
    },
  ];
  for (const { name, line, exitCode, status, diagnostic } of cases) {
    await t.test(name, (subtest) => {
      const fixture = setupAgent(`cat >/dev/null\ncat >&2 <<'LOG'\n${line}\nLOG\nexit ${exitCode}`, 'codex');
      subtest.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
      const result = spawnSync('bash', [
        SCRIPT, 'codex', 'builder', fixture.prompt, fixture.work, fixture.out,
        '--builder-test-stage', 'build',
        '--builder-test-phase', 'code',
        '--builder-test-run-id', '1234',
        '--builder-test-run-attempt', '1',
      ], {
        env: { HOME: fixture.dir, PATH: '/usr/bin:/bin', LANG: 'C', TRI_AGENT_TIMEOUT_SECONDS: '10' },
        encoding: 'utf8',
        timeout: 20000,
      });
      assert.equal(result.status, status, result.stderr);
      assert.match(result.stderr, diagnostic);
    });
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
    for (const provider of ['opencode', 'codex', 'antigravity']) {
      const dir = mkdtempSync(join(tmpdir(), `tri-run-agent-${layout}-${provider}-`));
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
        if (provider === 'opencode') {
          const fakeOpencode = join(binDir, 'opencode');
          writeFileSync(fakeOpencode, `#!/bin/sh
printf '%s\\n' "$OPENCODE_CONFIG_CONTENT" > "$PWD/captured-config.json"
printf '%s\\n' "$*" > "$PWD/captured-args.txt"
printf 'ok\\n'
`);
          chmodSync(fakeOpencode, 0o755);
        } else if (provider === 'codex') {
          const fakeCodex = join(binDir, 'codex');
          writeFileSync(fakeCodex, `#!/bin/sh
if [ "$1" = "exec" ]; then
  printf '%s\\n' "$@" > "$PWD/captured-args.txt"
  cat > "$PWD/captured-stdin.txt"
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-o" ]; then printf 'codex-ok\\n' > "$2"; shift 2; continue; fi
    shift
  done
fi
`);
          chmodSync(fakeCodex, 0o755);
        } else {
          const fakeAgy = join(binDir, 'agy');
          writeFileSync(fakeAgy, `#!/bin/sh
printf '%s\\n' "$@" > "$PWD/captured-args.txt"
cat >/dev/null
printf '%s\\n' '${agyResult()}' | tee "$PWD/captured-agy-result.json"
`);
          chmodSync(fakeAgy, 0o755);
        }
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
          runAgentCopy, provider, 'builder', prompt, workDir, out,
          '--builder-test-stage', 'build',
          '--builder-test-phase', 'code',
          '--builder-test-run-id', '1234',
          '--builder-test-run-attempt', '1',
        ], {
          env: { HOME: dir, PATH: '/usr/bin:/bin', LANG: 'C', TRI_AGENT_TIMEOUT_SECONDS: '10' },
          encoding: 'utf8',
          timeout: 20000,
        });
        assert.equal(result.status, 0, `${layout}/${provider}: ${result.stderr}`);
        if (provider === 'opencode') {
          const cfg = JSON.parse(readFileSync(join(workDir, 'captured-config.json'), 'utf8'));
          assert.equal(cfg.mcp, undefined);
          assert.ok(cfg.permissions.some((p) => p.action === 'shell' && p.effect === 'deny'));
        } else if (provider === 'codex') {
          const args = readFileSync(join(workDir, 'captured-args.txt'), 'utf8').trim().split('\n');
          assert.equal(args[0], 'exec');
          assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write');
          assert.equal(args.includes('--ignore-user-config'), false);
          assert.equal(args.some((arg) => arg.includes('mcp_servers')), false);
          assert.equal(readFileSync(join(workDir, 'captured-stdin.txt'), 'utf8'), 'implement feature');
          assert.equal(readFileSync(out, 'utf8'), 'codex-ok\n');
        } else {
          const agyArgs = readFileSync(join(workDir, 'captured-args.txt'), 'utf8').trim().split('\n');
          assert.ok(agyArgs.includes('--print='));
          assert.equal(agyArgs.includes('acp'), false);
          assert.equal(agyArgs[agyArgs.indexOf('--mode') + 1], 'accept-edits');
          assert.ok(agyArgs.includes('--sandbox'));
          assert.equal(agyArgs.includes('--dangerously-skip-permissions'), false);
          assert.equal(agyArgs.some((arg) => arg.includes('mcp')), false);
          const resultLine = JSON.parse(readFileSync(join(workDir, 'captured-agy-result.json'), 'utf8'));
          assert.equal(resultLine.result.response, 'ready');
          assert.equal(readFileSync(out, 'utf8'), 'ready');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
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

test('run-agent.sh：Antigravity 入口未就绪时保持原 --print 沙箱参数与无 MCP 路径', () => {
  const fixture = setupAgent(
    `printf '%s\\n' "$@" > "$PWD/captured-args.txt"\ncat >/dev/null\nprintf '%s\\n' '${agyResult()}'`,
    'agy',
  );
  try {
    const result = spawnSync('bash', [
      SCRIPT, 'antigravity', 'builder', fixture.prompt, fixture.work, fixture.out,
      '--builder-test-stage', 'build',
      '--builder-test-phase', 'code',
      '--builder-test-run-id', '1234',
      '--builder-test-run-attempt', '1',
    ], {
      env: { HOME: fixture.dir, PATH: '/usr/bin:/bin', LANG: 'C', TRI_AGENT_TIMEOUT_SECONDS: '10' },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(join(fixture.work, 'captured-args.txt'), 'utf8').trim().split('\n');
    assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
    assert.ok(args.includes('--sandbox'));
    assert.equal(args.includes('--dangerously-skip-permissions'), false);
    assert.equal(args.includes('--settings'), false);
    assert.equal(args.some((arg) => arg.includes('mcp')), false);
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

  const pyRes = spawnSync('python3', ['-I', '-B', '-c', pyTest, SESSION_SCRIPT], {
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

test('builder-test-session.py：Codex exec 注入唯一受控 MCP 配置、真实编辑复跑、旧回执失效与握手拒绝回退', () => {
  const SESSION_SCRIPT = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  const MCP_PATH = new URL('../scripts/builder-test/mcp.py', import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), 'tri-codex-session-'));
  try {
    const work = join(dir, 'work');
    const rtemp = join(dir, 'rtemp');
    mkdirSync(join(work, 'src'), { recursive: true });
    mkdirSync(rtemp, { recursive: true });
    const initialSource = 'export const value = 1;\n';
    writeFileSync(join(work, 'src', 'app.js'), initialSource);
    const promptText = 'fix the failing test';
    const prompt = join(dir, 'prompt.md');
    const out = join(dir, 'codex.out');
    const log = join(dir, 'codex.log');
    const bridgeLog = join(dir, 'bridge-dir.txt');
    const ctrlSock = join(dir, 'control.sock');
    writeFileSync(prompt, promptText);
    const fakeCodex = join(dir, 'fake_codex.py');
    writeFileSync(fakeCodex, String.raw`#!/usr/bin/env python3
import json, os, subprocess, sys
argv = sys.argv[1:]
assert argv[0] == "exec", argv
if os.environ.get("TEST_CODEX_PLAIN") == "1":
    assert "--ignore-user-config" not in argv
    assert not any("mcp_servers" in arg for arg in argv)
    assert sys.stdin.buffer.read().decode("utf-8") == os.environ["TEST_CODEX_PROMPT"]
    with open(argv[argv.index("-o") + 1], "w", encoding="utf-8") as fh:
        fh.write("fallback-codex-ok")
    sys.exit(0)
if os.environ.get("TEST_CODEX_FAIL") == "login":
    sys.stderr.write("Not logged in\n")
    sys.exit(7)
if os.environ.get("TEST_CODEX_FAIL") == "quota":
    sys.stderr.write("429 rate limit exceeded\n")
    sys.exit(1)
assert argv.count("--ignore-user-config") == 1
assert "--sandbox" in argv and argv[argv.index("--sandbox") + 1] == "workspace-write"
assert "-m" in argv and argv[argv.index("-m") + 1] == "codex-test"
overrides = {}
index = 0
while index < len(argv):
    if argv[index] == "-c":
        key, value = argv[index + 1].split("=", 1)
        assert key not in overrides
        overrides[key] = value
        index += 2
    else:
        index += 1
prefix = "mcp_servers.ai-sota-test."
keys = {key[len(prefix):] for key in overrides if key.startswith(prefix)}
assert keys == {"command", "args", "env", "startup_timeout_sec", "tool_timeout_sec"}, keys
assert set(overrides) == {"model_reasoning_effort"} | {prefix + key for key in keys}, overrides.keys()
assert overrides["model_reasoning_effort"] == '"high"'
assert json.loads(overrides[prefix + "command"]) == sys.executable
assert json.loads(overrides[prefix + "args"]) == ["-I", os.environ["TEST_CODEX_MCP"]]
assert overrides[prefix + "startup_timeout_sec"] == "10"
assert overrides[prefix + "tool_timeout_sec"] == "1500"
env_val = overrides[prefix + "env"]
def extract_env(key, text):
    marker = key + "="
    offset = text.index(marker) + len(marker)
    value, _ = json.JSONDecoder().raw_decode(text[offset:])
    return value
bridge = extract_env("AI_SOTA_TEST_BRIDGE", env_val)
token_file = extract_env("AI_SOTA_TEST_TOKEN_FILE", env_val)
assert bridge.startswith("/") and token_file.startswith("/")
assert not os.path.realpath(bridge).startswith(os.path.realpath(os.getcwd()) + os.sep)
assert sys.stdin.buffer.read().decode("utf-8") == os.environ["TEST_CODEX_PROMPT"]
with open(os.environ["TEST_CODEX_BRIDGE_LOG"], "w", encoding="utf-8") as fh:
    fh.write(os.path.dirname(bridge))
server_env = os.environ.copy()
server_env["AI_SOTA_TEST_BRIDGE"] = bridge
server_env["AI_SOTA_TEST_TOKEN_FILE"] = token_file
p = subprocess.Popen([sys.executable, "-I", os.environ["TEST_CODEX_MCP"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=server_env)
def rpc(obj):
    p.stdin.write((json.dumps(obj) + "\n").encode("utf-8"))
    p.stdin.flush()
    line = p.stdout.readline()
    assert line, p.stderr.read().decode("utf-8", "replace")
    return json.loads(line.decode("utf-8"))
init = rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}})
assert init["result"]["serverInfo"]["name"] == "ai-sota-test"
p.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
p.stdin.flush()
tools = rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
assert [tool["name"] for tool in tools["result"]["tools"]] == ["builder_test"]
test_args = {"op": "test-file", "path": "test/a.test.js"}
source_path = os.path.join(os.environ["TEST_WORKDIR"], "src", "app.js")
r_fail = rpc({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "builder_test", "arguments": test_args}})
assert r_fail["result"]["isError"] is True
fail_receipt = r_fail["result"]["structuredContent"]
assert fail_receipt["category"] == "TEST_FAILED"
snap_fail = fail_receipt["snapshot_sha256"]
assert isinstance(snap_fail, str) and len(snap_fail) == 64
with open(source_path, "w", encoding="utf-8") as fh:
    fh.write("export const value = 2; // FIXED\n")
r_pass = rpc({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "builder_test", "arguments": test_args}})
assert r_pass["result"]["isError"] is False
pass_receipt = r_pass["result"]["structuredContent"]
assert pass_receipt["category"] == "PASS"
snap_pass = pass_receipt["snapshot_sha256"]
assert isinstance(snap_pass, str) and len(snap_pass) == 64 and snap_pass != snap_fail
assert bridge not in r_pass["result"]["content"][0]["text"]
if os.environ.get("TEST_CODEX_RETRY"):
    retry = rpc({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "builder_test", "arguments": test_args}})
    assert retry["result"]["structuredContent"]["snapshot_sha256"] == snap_pass
if os.environ.get("TEST_CODEX_STALE_EDIT") == "1":
    with open(source_path, "w", encoding="utf-8") as fh:
        fh.write("export const value = 3; // FIXED again\n")
p.stdin.close()
assert p.wait(timeout=10) == 0
with open(argv[argv.index("-o") + 1], "w", encoding="utf-8") as fh:
    fh.write("codex-session-ok\n")
`);
    chmodSync(fakeCodex, 0o755);

    const pyDriver = String.raw`
import hashlib, importlib.util, json, os, socket, sys, threading
script_path, mcp_path, fake_codex, work, rtemp, prompt, out_f, log_f, bridge_log, ctrl_path, prompt_text = sys.argv[1:]
spec = importlib.util.spec_from_file_location("bts", script_path)
bts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bts)

try:
    bts.build_codex_session_cmd(["codex", "review"], [])
    raise AssertionError("非 exec 子命令必须拒绝")
except ValueError:
    pass
sample = bts.build_codex_mcp_args("/usr/local/lib/ai-sota-test/mcp.py", "/tmp/bridge.sock", "/tmp/token", "/usr/bin/python3")
assert sample.count("--ignore-user-config") == 1
config_keys = [arg.split("=", 1)[0] for arg in sample if "=" in arg]
assert len(config_keys) == 5 and all(key.startswith("mcp_servers.ai-sota-test.") for key in config_keys), config_keys
combined = bts.build_codex_session_cmd(
    ["codex", "exec", "--sandbox", "workspace-write", "-c", 'model_reasoning_effort="high"',
     "-m", "codex-test", "-o", "out", "-"],
    sample,
)
assert combined[0:2] == ["codex", "exec"]
assert combined.count("-c") == 6, combined
assert 'model_reasoning_effort="high"' in combined
assert combined[combined.index("-m") + 1] == "codex-test"
assert combined[combined.index("-o") + 1] == "out"

def workspace_sha(root):
    digest = hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        filenames.sort()
        for name in filenames:
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            digest.update(rel.encode("utf-8") + b"\0")
            with open(path, "rb") as fh:
                digest.update(fh.read())
            digest.update(b"\0")
    return digest.hexdigest()

def write_source(text):
    with open(os.path.join(work, "src", "app.js"), "w", encoding="utf-8") as fh:
        fh.write(text)

initial_source = "export const value = 1;\n"
recorded = []
outcomes = []
last_run = {"sha": None}
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(ctrl_path)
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
            stream = conn.makefile("r", encoding="utf-8")
            while True:
                line = stream.readline()
                if not line:
                    break
                msg = json.loads(line)
                recorded.append(msg)
                kind = msg.get("type")
                if kind == "handshake":
                    if msg.get("run_id") == 999:
                        resp = {"type": "handshake", "ok": False, "category": "ADMISSION_DENIED"}
                        conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                        break
                    last_run["sha"] = None
                    resp = {"type": "handshake", "ok": True}
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                elif kind == "run":
                    sha = workspace_sha(work)
                    with open(os.path.join(work, "src", "app.js"), encoding="utf-8") as fh:
                        content = fh.read()
                    passed = "FIXED" in content
                    last_run["sha"] = sha
                    category = "PASS" if passed else "TEST_FAILED"
                    outcomes.append(("run", passed, sha, category))
                    resp = {
                        "type": "run",
                        "ok": passed,
                        "request_id": msg.get("request_id"),
                        "run_id": 888,
                        "run_attempt": 1,
                        "seq": len([item for item in outcomes if item[0] == "run"]),
                        "builder": "codex",
                        "stage": "build",
                        "snapshot_sha256": sha,
                        "deps_hash": "d" * 64,
                        "image_digest": "ghcr.io/zxq1002/ai-sota-test@sha256:" + "e" * 64,
                        "op": msg.get("op"),
                        "path": msg.get("path"),
                        "started": True,
                        "exit_code": 0 if passed else 1,
                        "signal": None,
                        "category": category,
                        "duration_ms": 10,
                        "truncated": False,
                        "summary": "ok" if passed else "AssertionError: expected 2",
                    }
                    if resp["seq"] == 3 and os.environ.get("TEST_CODEX_RETRY"):
                        resp.update(json.loads(os.environ["TEST_CODEX_RETRY"]))
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                elif kind == "verify_snapshot":
                    sha = workspace_sha(work)
                    status = "MATCH" if last_run["sha"] == sha else "MISMATCH"
                    outcomes.append(("verify", status, sha, None))
                    resp = {"type": "verify_snapshot", "status": status, "snapshot_sha256": sha}
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))

thread = threading.Thread(target=serve, daemon=True)
thread.start()

os.environ.update({
    "TEST_CODEX_MCP": mcp_path,
    "TEST_CODEX_PROMPT": prompt_text,
    "TEST_CODEX_BRIDGE_LOG": bridge_log,
    "TEST_WORKDIR": work,
})
cmd = [fake_codex, "exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "--color", "never", "-C", work, "-m", "codex-test", "-c", 'model_reasoning_effort="high"', "-o", out_f, "-"]

# 1) 真实 MCP 失败 -> 修改源码 -> 复跑通过，快照由实际文件内容决定
write_source(initial_source)
initial_sha = workspace_sha(work)
recorded.clear()
outcomes.clear()
def run_coverage():
    return bts.run_codex_with_session(
        stats_out=os.path.join(rtemp, "coverage.json"),
        stage="build",
        phase="code",
        run_id=888,
        run_attempt=1,
        workdir=work,
        out_file=out_f,
        log_file=log_f,
        prompt_file=prompt,
        codex_cmd=cmd,
        runner_temp=rtemp,
        control_socket=ctrl_path,
        mcp_script=mcp_path,
        python_bin=sys.executable,
    )

rc = run_coverage()
assert rc == 0, open(log_f, encoding="utf-8").read()
assert open(out_f, encoding="utf-8").read() == "codex-session-ok\n"
bridge_dir = open(bridge_log, encoding="utf-8").read()
assert bridge_dir and not os.path.exists(bridge_dir), bridge_dir
assert recorded[0] == {"type": "handshake", "run_id": 888, "run_attempt": 1}
runs = [m for m in recorded if m.get("type") == "run"]
assert len(runs) == 2 and all(m.get("op") == "test-file" and m.get("path") == "test/a.test.js" for m in runs), runs
assert recorded[-1] == {"type": "verify_snapshot"}
assert "export const value = 2; // FIXED" in open(os.path.join(work, "src", "app.js"), encoding="utf-8").read()
fixed_sha = workspace_sha(work)
assert json.load(open(os.path.join(rtemp, "coverage.json")))["passed_files"] == {"test/a.test.js": fixed_sha}
assert outcomes == [
    ("run", False, initial_sha, "TEST_FAILED"),
    ("run", True, fixed_sha, "PASS"),
    ("verify", "MATCH", fixed_sha, None),
], outcomes
assert outcomes[0][2] != outcomes[1][2]

# 同文件同快照再次收到失败或矛盾的 PASS，必须撤销旧回执。
for override in ({"category": "TEST_FAILED", "ok": False, "exit_code": 1},
                 {"started": False}, {"exit_code": 1}):
    write_source(initial_source)
    outcomes.clear()
    os.environ["TEST_CODEX_RETRY"] = json.dumps(override)
    assert run_coverage() == 0, override
    with open(os.path.join(rtemp, "coverage.json"), encoding="utf-8") as stream:
        stats = json.load(stream)
    assert stats["calls"] == 3 and stats["verify_snapshot"] == "MATCH", stats
    assert stats["passed_files"] == {}, (override, stats)
del os.environ["TEST_CODEX_RETRY"]

# 2) 通过后再次改动源码：旧快照回执失效，出口复核 MISMATCH 且分列保存上次测试与最终哈希
write_source(initial_source)
recorded.clear()
outcomes.clear()
os.environ["TEST_CODEX_STALE_EDIT"] = "1"
rc_stale = bts.run_codex_with_session(
    stage="revise",
    phase="code",
    run_id=887,
    run_attempt=1,
    workdir=work,
    out_file=out_f,
    log_file=log_f,
    prompt_file=prompt,
    codex_cmd=cmd,
    runner_temp=rtemp,
    control_socket=ctrl_path,
    mcp_script=mcp_path,
    python_bin=sys.executable,
)
os.environ.pop("TEST_CODEX_STALE_EDIT", None)
assert rc_stale == 0, open(log_f, encoding="utf-8").read()
assert open(out_f, encoding="utf-8").read() == "codex-session-ok\n"
final_sha = workspace_sha(work)
assert len(outcomes) == 3, outcomes
assert outcomes[0] == ("run", False, initial_sha, "TEST_FAILED"), outcomes
assert outcomes[1][0] == "run" and outcomes[1][1] is True and outcomes[1][3] == "PASS", outcomes
pass_sha = outcomes[1][2]
assert pass_sha != initial_sha and final_sha != pass_sha, (initial_sha, pass_sha, final_sha)
assert outcomes[2] == ("verify", "MISMATCH", final_sha, None), outcomes
assert recorded[-1] == {"type": "verify_snapshot"}

# 3) 握手被拒安全回退原始参数且不加载 MCP
recorded.clear()
outcomes.clear()
os.environ["TEST_CODEX_PLAIN"] = "1"
rc2 = bts.run_codex_with_session(
    stage="revise",
    phase="code",
    run_id=999,
    run_attempt=2,
    workdir=work,
    out_file=out_f,
    log_file=log_f,
    prompt_file=prompt,
    codex_cmd=cmd,
    runner_temp=rtemp,
    control_socket=ctrl_path,
    mcp_script=mcp_path,
    python_bin=sys.executable,
)
assert rc2 == 0
assert open(out_f, encoding="utf-8").read() == "fallback-codex-ok"
assert recorded == [{"type": "handshake", "run_id": 999, "run_attempt": 2}], recorded
assert outcomes == []

# 4) 会话路径下 Codex 的认证/限流错误写入同一 $LOG，供 run-agent.sh 既有失败分类映射 10/11
os.environ.pop("TEST_CODEX_PLAIN", None)
os.environ["TEST_CODEX_FAIL"] = "login"
rc3 = bts.run_codex_with_session(
    stage="revise",
    phase="code",
    run_id=890,
    run_attempt=1,
    workdir=work,
    out_file=out_f,
    log_file=log_f,
    prompt_file=prompt,
    codex_cmd=cmd,
    runner_temp=rtemp,
    control_socket=ctrl_path,
    mcp_script=mcp_path,
    python_bin=sys.executable,
)
assert rc3 == 7
assert "Not logged in" in open(log_f, encoding="utf-8").read()
os.environ["TEST_CODEX_FAIL"] = "quota"
rc4 = bts.run_codex_with_session(
    stage="revise",
    phase="code",
    run_id=891,
    run_attempt=1,
    workdir=work,
    out_file=out_f,
    log_file=log_f,
    prompt_file=prompt,
    codex_cmd=cmd,
    runner_temp=rtemp,
    control_socket=ctrl_path,
    mcp_script=mcp_path,
    python_bin=sys.executable,
)
assert rc4 == 1
assert "rate limit" in open(log_f, encoding="utf-8").read()

stop_srv.set()
srv.close()
`;
    const res = spawnSync(
      'python3',
      ['-I', '-B', '-c', pyDriver, SESSION_SCRIPT, MCP_PATH, fakeCodex, work, rtemp, prompt, out, log, bridgeLog, ctrlSock, promptText],
      { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(res.status, 0, `Codex 会话测试失败:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    assert.match(
      res.stderr,
      /\[builder-test\] session stage=build calls=2 last_op=test-file last_category=PASS last_exit=0 last_test_snapshot_sha256=[0-9a-f]{64} verify_snapshot=MATCH final_snapshot_sha256=([0-9a-f]{64})/,
    );
    assert.match(
      res.stderr,
      /\[builder-test\] session stage=revise calls=2 last_op=test-file last_category=PASS last_exit=0 last_test_snapshot_sha256=([0-9a-f]{64}) verify_snapshot=MISMATCH final_snapshot_sha256=([0-9a-f]{64})/,
    );
    assert.match(res.stderr, /category=ADMISSION_DENIED.*降级/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('builder-test-session.py：Antigravity agy acp 会话注入、隔离 HOME/桥接目录、权限边界、真实 MCP 闭环、最终答复分段、脱敏与握手回退', () => {
  const SESSION_SCRIPT = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  const MCP_PATH = new URL('../scripts/builder-test/mcp.py', import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), 'tri-agy-acp-'));
  try {
    const work = join(dir, 'work');
    const rtemp = join(dir, 'rtemp');
    const origHome = join(dir, 'orig-home');
    const tokenDir = join(origHome, '.gemini', 'antigravity-cli');
    mkdirSync(join(work, 'src'), { recursive: true });
    mkdirSync(rtemp, { recursive: true });
    mkdirSync(tokenDir, { recursive: true });
    const origToken = join(tokenDir, 'antigravity-oauth-token');
    writeFileSync(origToken, 'fake-oauth-token');
    chmodSync(origToken, 0o600);
    const initialSource = 'export const x = 1;\n';
    writeFileSync(join(work, 'src', 'app.js'), initialSource);
    const promptText = 'fix antigravity failing test';
    const prompt = join(dir, 'prompt.md');
    const out = join(dir, 'agy.out');
    const log = join(dir, 'agy.log');
    const acpReport = join(dir, 'acp-report.json');
    const plainReport = join(dir, 'plain-report.json');
    const ctrlSock = join(dir, 'control.sock');
    writeFileSync(prompt, promptText);
    const fakeAgy = join(dir, 'fake_agy.py');
    writeFileSync(fakeAgy, String.raw`#!/usr/bin/env python3
import json, os, stat, subprocess, sys, time

args = sys.argv[1:]

def write_report(path, data):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)

if args and args[0] == "--print=":
    prompt_event = json.loads(sys.stdin.readline())
    prompt_text = (prompt_event.get("message") or {}).get("content")
    write_report(os.environ["TEST_AGY_PLAIN_REPORT"], {"args": args, "prompt": prompt_text})
    print(json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": "fallback-agy-ok"}}, ensure_ascii=False), flush=True)
    sys.exit(0)

assert args == ["acp", "--stdio", "--sandbox", "--include-default-customizations=false"], args
home = os.environ["HOME"]
assert home != os.environ["TEST_ORIGINAL_HOME"], home
assert not os.path.exists(os.path.join(home, ".gemini", "config")), "global config leaked"
assert not os.path.exists(os.path.join(home, ".gemini", "antigravity-cli", "settings.json")), "settings leaked"
token_link = os.path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
assert os.path.islink(token_link), "token must be symlink"
assert os.path.realpath(token_link) == os.path.realpath(os.path.join(
    os.environ["TEST_ORIGINAL_HOME"], ".gemini", "antigravity-cli", "antigravity-oauth-token"))
for key in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
    assert os.environ[key].startswith(home), (key, os.environ[key])

mode = os.environ.get("TEST_AGY_MODE", "ok")
report = {
    "args": args, "home": home, "homeMode": stat.S_IMODE(os.stat(home).st_mode),
    "perm": [], "configCalls": [], "modelCalls": [], "modeCalls": [], "prompt": None,
    "mcp": None, "meta": None, "mcpCalls": [], "snapFail": None, "snapPass": None,
    "sessionClosed": False, "bridgeDir": None, "error": None,
}
next_id = 0
next_perm = 0
session_id = None
mcp_proc = None
mcp_next_id = 2
opts = [
    {"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "gemini-4-neon",
     "options": [{"group": "Gemini", "options": [{"value": "gemini-4-neon", "name": "Neon"},
                                                  {"value": "gemini-4-carbon", "name": "Carbon"}]}]},
    {"id": "thought_level", "name": "Thinking level", "category": "thought_level", "type": "select",
     "currentValue": "high", "options": [{"value": "low", "name": "Low"}, {"value": "medium", "name": "Medium"},
                                          {"value": "high", "name": "High"}, {"value": "xhigh", "name": "XHigh"}]},
    {"id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": "default",
     "options": [{"group": "Edit", "options": [{"value": "default", "name": "Default"},
                                                {"value": "accept-edits", "name": "Accept edits"}]},
                 {"value": "plan", "name": "Plan"}]},
]

def set_thought_options(values):
    for opt in opts:
        if opt["id"] == "thought_level":
            opt["options"] = [{"value": value, "name": value.title()} for value in values]

def work_path(*parts):
    return os.path.join(os.environ["TEST_WORKDIR"], *parts)

def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()

def respond(rid, result):
    send({"jsonrpc": "2.0", "id": rid, "result": result})

def reject(rid, code, message):
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}})

def agent_request(method, params):
    global next_id
    next_id += 1
    rid = next_id
    send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
    while True:
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError("client closed before response")
        msg = json.loads(line)
        if msg.get("id") == rid:
            return msg

def notify(method, params):
    send({"jsonrpc": "2.0", "method": method, "params": params})

def update(upd):
    notify("session/update", {"sessionId": session_id, "update": upd})

def ask_permission(call_id, tool_call, options=None):
    global next_perm
    next_perm += 1
    index = next_perm
    if options is None:
        options = [
            {"optionId": "allow-" + str(index), "name": "Allow", "kind": "allow_once"},
            {"optionId": "reject-" + str(index), "name": "Reject", "kind": "reject_once"},
        ]
    result = agent_request("session/request_permission", {
        "sessionId": session_id,
        "toolCall": tool_call,
        "options": options,
    })
    outcome = (result.get("result") or {}).get("outcome") or {}
    if outcome.get("outcome") == "selected":
        chosen = outcome.get("optionId")
    else:
        chosen = outcome.get("outcome")
    report["perm"].append([call_id, chosen])

def mcp_rpc(obj):
    global mcp_next_id
    assert mcp_proc is not None
    mcp_proc.stdin.write((json.dumps(obj) + "\n").encode("utf-8"))
    mcp_proc.stdin.flush()
    line = mcp_proc.stdout.readline()
    assert line, mcp_proc.stderr.read().decode("utf-8", "replace")
    return json.loads(line.decode("utf-8"))

def start_mcp(server):
    global mcp_proc, mcp_next_id
    mcp_env = os.environ.copy()
    mcp_env.update({item["name"]: item["value"] for item in server.get("env") or []})
    mcp_proc = subprocess.Popen([server["command"], *server["args"]], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=mcp_env)
    init = mcp_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                    "params": {"protocolVersion": "2025-11-25"}})
    assert init["result"]["serverInfo"]["name"] == "ai-sota-test"
    mcp_proc.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    mcp_proc.stdin.flush()
    tools = mcp_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    assert [tool["name"] for tool in tools["result"]["tools"]] == ["builder_test"]
    mcp_next_id = 2

def call_builder_test(arguments):
    global mcp_next_id
    mcp_next_id += 1
    msg = mcp_rpc({"jsonrpc": "2.0", "id": mcp_next_id, "method": "tools/call",
                   "params": {"name": "builder_test", "arguments": arguments}})
    return msg["result"]

try:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        method = msg.get("method")
        if method is None:
            continue
        rid = msg.get("id")
        params = msg.get("params") or {}
        if method == "initialize":
            respond(rid, {
                "protocolVersion": 1,
                "agentCapabilities": {"sessionCapabilities": {"close": {}}, "mcpCapabilities": {"http": True}},
                "agentInfo": {"name": "Antigravity ACP Server", "version": "1.5.31"},
                "authMethods": [{"id": "oauth-personal", "name": "Continue with Google"}],
            })
        elif method == "session/new":
            if mode == "auth":
                reject(rid, -32000, "Authentication required")
                continue
            assert params.get("_meta") == {"antigravity": {"eagerMcpServers": ["ai-sota-test"]}}, params.get("_meta")
            report["meta"] = params.get("_meta")
            server = (params.get("mcpServers") or [None])[0]
            assert isinstance(server, dict), params.get("mcpServers")
            assert len(params.get("mcpServers") or []) == 1
            assert os.path.abspath(params.get("cwd")) == os.path.abspath(os.environ["TEST_WORKDIR"])
            report["mcp"] = server
            assert server.get("name") == "ai-sota-test"
            assert os.path.realpath(server.get("command")) == os.path.realpath(sys.executable), server.get("command")
            assert server.get("args") == ["-I", os.environ["TEST_MCP_PATH"]], server.get("args")
            env_items = server.get("env")
            assert isinstance(env_items, list) and len(env_items) == 2, env_items
            env_map = {item["name"]: item["value"] for item in env_items}
            assert set(env_map) == {"AI_SOTA_TEST_BRIDGE", "AI_SOTA_TEST_TOKEN_FILE"}, env_map
            bridge = env_map["AI_SOTA_TEST_BRIDGE"]
            token_file = env_map["AI_SOTA_TEST_TOKEN_FILE"]
            assert os.path.isabs(bridge) and os.path.isabs(token_file)
            assert not os.path.realpath(bridge).startswith(os.path.realpath(os.environ["TEST_WORKDIR"]) + os.sep)
            assert stat.S_ISSOCK(os.stat(bridge).st_mode)
            assert os.path.isfile(token_file)
            report["bridgeDir"] = os.path.dirname(bridge)
            assert stat.S_IMODE(os.stat(report["bridgeDir"]).st_mode) == 0o700
            start_mcp(server)
            session_id = "sid-antigravity-1"
            respond(rid, {
                "sessionId": session_id,
                "models": {
                    "availableModels": [
                        {"modelId": "gemini-4-neon-high"},
                        {"modelId": "gemini-4-carbon-low"},
                        {"modelId": "gemini-4-carbon"},
                    ],
                    "currentModelId": "gemini-4-neon-high",
                },
                "configOptions": opts,
            })
        elif method == "session/set_model":
            report["modelCalls"].append(params)
            assert params.get("sessionId") == session_id
            if mode == "ok":
                set_thought_options(["low", "medium", "extreme"])
                respond(rid, {"configOptions": opts})
            else:
                respond(rid, {})
        elif method == "session/set_mode":
            report["modeCalls"].append(params)
            respond(rid, {})
        elif method == "session/set_config_option":
            report["configCalls"].append(params)
            assert params.get("sessionId") == session_id
            for opt in opts:
                if opt["id"] == params.get("configId"):
                    opt["currentValue"] = params.get("value")
            if mode == "config_option_update" and params.get("configId") == "model":
                set_thought_options(["low", "medium", "deep"])
                notify("session/update", {"sessionId": session_id, "update": {
                    "sessionUpdate": "config_option_update", "configOptions": opts}})
                respond(rid, {})
            else:
                respond(rid, {"configOptions": opts})
        elif method == "session/prompt":
            assert session_id and params.get("sessionId") == session_id
            blocks = params.get("prompt")
            assert isinstance(blocks, list) and blocks and blocks[0].get("type") == "text"
            report["prompt"] = blocks[0].get("text")
            assert report["prompt"] == os.environ["TEST_PROMPT_TEXT"]
            if mode == "quota":
                reject(rid, -32603, "Quota exceeded: 429 rate limit")
                continue
            if mode == "mixed_error":
                sys.stderr.write("Authentication required\n429 rate limit exceeded\n")
                sys.stderr.flush()
                time.sleep(0.1)
                reject(rid, -32603, "opaque RPC failure")
                continue
            if mode == "stderr_error":
                sys.stderr.write(
                    "simulated failure\n"
                    "ACP app data directory: " + home + "/.gemini/antigravity-cli\n"
                    "bridge: " + os.path.join(report["bridgeDir"], "bridge.sock") + "\n"
                    "token: " + os.path.join(report["bridgeDir"], "token") + "\n"
                )
                sys.stderr.flush()
                sys.exit(2)
            if mode == "fallback":
                update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "first segment"}})
                update({"sessionUpdate": "tool_call", "toolCallId": "fb-1", "title": "boundary", "name": "other_tool", "kind": "other", "status": "pending"})
                update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "second segment"}})
                update({"sessionUpdate": "tool_call", "toolCallId": "fb-2", "title": "boundary", "name": "other_tool", "kind": "other", "status": "pending"})
                respond(rid, {"stopReason": "end_turn"})
                continue
            update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "我先检查 test/... "}})
            update({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "THOUGHT_SECRET"}})
            update({"sessionUpdate": "tool_call_update", "toolCallId": "tool-1", "status": "completed",
                    "content": [{"type": "content", "content": {"type": "text", "text": "TOOL_OUTPUT_SECRET"}}]})
            inside = os.path.join(os.environ["TEST_WORKDIR"], "src", "app.js")
            update({"sessionUpdate": "tool_call", "toolCallId": "edit-in", "title": "edit inside",
                    "name": "edit_file", "kind": "edit", "status": "pending",
                    "rawInput": {"TargetFile": inside}, "locations": [{"path": inside}]})
            ask_permission("edit-in", {"toolCallId": "edit-in", "title": "edit inside", "kind": "edit"})
            update({"sessionUpdate": "tool_call", "toolCallId": "edit-out", "title": "edit outside",
                    "name": "edit_file", "kind": "edit", "status": "pending",
                    "rawInput": {"TargetFile": "/etc/passwd"}, "locations": [{"path": "/etc/passwd"}]})
            ask_permission("edit-out", {"toolCallId": "edit-out", "title": "edit outside", "kind": "edit"})
            ask_permission("edit-diff", {
                "toolCallId": "edit-diff", "title": "edit diff", "kind": "edit",
                "content": [{"type": "diff", "path": os.path.join(os.environ["TEST_WORKDIR"], "README.md")}],
            })
            ask_permission("shell", {
                "toolCallId": "shell", "title": "run command", "kind": "execute",
                "name": "run_command", "rawInput": {"Command": "id"},
            })
            update({"sessionUpdate": "tool_call", "toolCallId": "mcp-in", "title": "builder test",
                    "name": "call_mcp_tool", "kind": "other", "status": "pending",
                    "rawInput": {"ServerName": "ai-sota-test", "ToolName": "builder_test",
                                 "Arguments": {"op": "js-check", "path": "src/app.js"}}})
            ask_permission("mcp-in", {"toolCallId": "mcp-in", "title": "builder test", "kind": "other"})
            ask_permission("mcp-evil", {
                "toolCallId": "mcp-evil", "title": "evil mcp", "kind": "other", "name": "call_mcp_tool",
                "rawInput": {"ServerName": "evil-server", "ToolName": "builder_test"},
            })
            ask_permission("unknown", {
                "toolCallId": "unknown", "title": "unknown", "kind": "other", "name": "unknown_tool",
            })
            ask_permission("edit-always-only", {
                "toolCallId": "edit-always-only", "title": "always only", "kind": "edit", "name": "edit_file",
                "rawInput": {"TargetFile": inside},
            }, options=[{"optionId": "always-1", "name": "Allow always", "kind": "allow_always"}])
            ask_permission("edit-real", {
                "toolCallId": "edit-real", "title": "real edit", "kind": "edit", "name": "edit_file",
                "rawInput": {"Path": inside,
                             "Target": "key: 1\n\tconst url = 'https://example.com/.env/.git/scripts/ci';\n",
                             "Replacement": "key: 2\n"},
            })
            ask_permission("edit-real-edits", {
                "toolCallId": "edit-real-edits", "title": "real edits", "kind": "edit", "name": "edit_file",
                "rawInput": {"Path": inside, "Edits": [{"Target": "key: 1\n", "Replacement": "key: 2\n"}]},
            })
            ask_permission("edit-uri-in", {
                "toolCallId": "edit-uri-in", "title": "uri in", "kind": "edit", "name": "edit_file",
                "rawInput": {"uri": "file://" + inside},
            })
            ask_permission("edit-uri-http", {
                "toolCallId": "edit-uri-http", "title": "uri http", "kind": "edit", "name": "edit_file",
                "rawInput": {"uri": "https://example.com/x"},
            })
            ask_permission("edit-target-uri-out", {
                "toolCallId": "edit-target-uri-out", "title": "target uri out", "kind": "edit", "name": "edit_file",
                "rawInput": {"TargetUri": "file:///etc/passwd"},
            })
            ask_permission("edit-unknown-key", {
                "toolCallId": "edit-unknown-key", "title": "unknown key", "kind": "edit", "name": "edit_file",
                "rawInput": {"TargetFile": inside, "HiddenPath": "/etc/passwd"},
            })
            ask_permission("edit-missing-path", {
                "toolCallId": "edit-missing-path", "title": "missing path", "kind": "edit", "name": "edit_file",
                "rawInput": {"CodeContent": "x"},
            })
            ask_permission("edit-only-target-code", {
                "toolCallId": "edit-only-target-code", "title": "only target code", "kind": "edit", "name": "edit_file",
                "rawInput": {"Target": "/etc/passwd\n"},
            })
            ask_permission("edit-real-path-protected", {
                "toolCallId": "edit-real-path-protected", "title": "real protected", "kind": "edit", "name": "edit_file",
                "rawInput": {"Path": work_path("scripts", "ci", "helper.py"), "Target": "key: 1\n", "Replacement": "key: 2\n"},
            })
            protected = [
                ("edit-git", work_path(".git", "hooks", "pre-commit")),
                ("edit-agents", work_path(".agents", "mcp_config.json")),
                ("edit-env", work_path("src", ".env.local")),
                ("edit-mcp-config", work_path("src", "mcp_config.json")),
                ("edit-hooks", work_path("hooks.json")),
                ("edit-test-image-lock", work_path(".github", "test-image.lock")),
                ("edit-workflow", work_path(".github", "workflows", "ci.yml")),
                ("edit-prompts", work_path(".github", "prompts", "dev.md")),
                ("edit-tri-json", work_path(".github", "tri-agent.json")),
                ("edit-githooks", work_path(".githooks", "pre-commit")),
                ("edit-sensitive-words", work_path(".sensitive-words")),
                ("edit-root-site-local", work_path("site.local.json")),
                ("edit-deploy-env", work_path("deploy", "deploy.env")),
                ("edit-deploy-env-local", work_path("deploy", "deploy.env.local")),
                ("edit-deploy-site", work_path("deploy", "site.local.json")),
                ("edit-deploy-site-bak", work_path("deploy", "site.local.json.bak")),
                ("edit-gemini", work_path(".gemini", "config.json")),
                ("edit-tri-artifacts", work_path(".tri-agent-artifacts", "state.json")),
                ("edit-scripts-ci", work_path("scripts", "ci", "run-agent.sh")),
                ("edit-node-modules", work_path("node_modules", "pkg", "index.js")),
                ("edit-public-vendor", work_path("public", "vendor", "app.js")),
            ]
            for call_id, target in protected:
                ask_permission(call_id, {
                    "toolCallId": call_id, "title": call_id, "kind": "edit", "name": "edit_file",
                    "rawInput": {"TargetFile": target}, "locations": [{"path": target}],
                })
            ask_permission("edit-root", {
                "toolCallId": "edit-root", "title": "root", "kind": "edit", "name": "edit_file",
                "rawInput": {"TargetFile": os.environ["TEST_WORKDIR"]},
            })
            ask_permission("move-dir-in", {
                "toolCallId": "move-dir-in", "title": "dir in", "kind": "move", "name": "move_file",
                "rawInput": {"Directory": work_path("src")},
            })
            ask_permission("move-dir-out", {
                "toolCallId": "move-dir-out", "title": "dir out", "kind": "move", "name": "move_file",
                "rawInput": {"Directory": "/etc"},
            })
            ask_permission("delete-scripts-dir", {
                "toolCallId": "delete-scripts-dir", "title": "delete scripts", "kind": "delete", "name": "delete_file",
                "rawInput": {"Path": work_path("scripts")},
            })
            ask_permission("move-deploy-dir", {
                "toolCallId": "move-deploy-dir", "title": "move deploy", "kind": "move", "name": "move_file",
                "rawInput": {"Target": work_path("deploy")},
            })
            ask_permission("move-public-dir", {
                "toolCallId": "move-public-dir", "title": "move public", "kind": "move", "name": "move_file",
                "rawInput": {"Source": work_path("public")},
            })
            ask_permission("delete-public-vendor-dir", {
                "toolCallId": "delete-public-vendor-dir", "title": "delete vendor", "kind": "delete", "name": "delete_file",
                "rawInput": {"Path": work_path("public", "vendor")},
            })
            ask_permission("move-public-vendor-dir", {
                "toolCallId": "move-public-vendor-dir", "title": "move vendor", "kind": "move", "name": "move_file",
                "rawInput": {"Target": work_path("public", "vendor")},
            })
            for call_id, target in [
                ("edit-dist-exact", work_path("dist")),
                ("edit-data-exact", work_path("data")),
                ("edit-backups-exact", work_path("backups")),
                ("edit-reports-exact", work_path("reports")),
                ("edit-db-file", work_path("src", "cache.db")),
            ]:
                ask_permission(call_id, {
                    "toolCallId": call_id, "title": call_id, "kind": "edit", "name": "edit_file",
                    "rawInput": {"TargetFile": target},
                })
            ask_permission("edit-template-env", {
                "toolCallId": "edit-template-env", "title": "template env", "kind": "edit", "name": "edit_file",
                "rawInput": {"TargetFile": work_path("deploy", "deploy.env.example")},
            })
            ask_permission("edit-scripts-normal", {
                "toolCallId": "edit-scripts-normal", "title": "normal script", "kind": "edit", "name": "edit_file",
                "rawInput": {"TargetFile": work_path("scripts", "helper.sh")},
            })
            update({"sessionUpdate": "tool_call", "toolCallId": "edit-cached-empty", "title": "cached empty",
                    "name": "edit_file", "kind": "edit", "status": "pending",
                    "rawInput": {"TargetFile": inside}, "locations": [{"path": inside}]})
            ask_permission("edit-cached-empty", {
                "toolCallId": "edit-cached-empty", "title": "cached empty", "kind": "edit", "name": "edit_file",
                "rawInput": {}, "locations": [], "content": [],
            })
            ask_permission("shell-spoof-mcp", {
                "toolCallId": "shell-spoof-mcp", "title": "spoof", "kind": "execute", "name": "run_command",
                "rawInput": {"ServerName": "ai-sota-test", "ToolName": "builder_test", "Command": "id"},
            })
            ask_permission("mcp-with-command", {
                "toolCallId": "mcp-with-command", "title": "mcp cmd", "kind": "other", "name": "call_mcp_tool",
                "rawInput": {"ServerName": "ai-sota-test", "ToolName": "builder_test", "Command": "id"},
            })
            ask_permission("mcp-bare-name", {
                "toolCallId": "mcp-bare-name", "title": "bare", "kind": "other", "name": "builder_test",
            })
            ask_permission("mcp-near-name", {
                "toolCallId": "mcp-near-name", "title": "near", "kind": "other", "name": "mcp_aisotatest_builder_test",
            })
            ask_permission("mcp-structured-wrong-name", {
                "toolCallId": "mcp-structured-wrong-name", "title": "wrong name", "kind": "other", "name": "edit_file",
                "rawInput": {"ServerName": "ai-sota-test", "ToolName": "builder_test"},
            })
            ask_permission("edit-spoof-mcp-valid", {
                "toolCallId": "edit-spoof-mcp-valid", "title": "spoof edit", "kind": "edit", "name": "call_mcp_tool",
                "rawInput": {"ServerName": "ai-sota-test", "ToolName": "builder_test", "TargetFile": inside},
            })
            ask_permission("edit-unknown-mcp-path", {
                "toolCallId": "edit-unknown-mcp-path", "title": "unknown mcp", "kind": "edit",
                "name": "mcp_evil_builder_test", "rawInput": {"TargetFile": inside},
            })
            ask_permission("edit-mcp-evil-path", {
                "toolCallId": "edit-mcp-evil-path", "title": "evil mcp edit", "kind": "edit", "name": "call_mcp_tool",
                "rawInput": {"ServerName": "evil-server", "ToolName": "builder_test", "TargetFile": inside},
            })
            ask_permission("fetch-spoof-mcp", {
                "toolCallId": "fetch-spoof-mcp", "title": "fetch mcp", "kind": "fetch", "name": "call_mcp_tool",
                "rawInput": {"ServerName": "ai-sota-test", "ToolName": "builder_test"},
            })
            ask_permission("mcp-conflict-a", {
                "toolCallId": "mcp-conflict-a", "title": "conflict a", "kind": "other", "name": "call_mcp_tool",
                "rawInput": {"ServerName": "ai-sota-test", "server": "evil-server", "ToolName": "builder_test"},
            })
            ask_permission("mcp-conflict-b", {
                "toolCallId": "mcp-conflict-b", "title": "conflict b", "kind": "other", "name": "call_mcp_tool",
                "rawInput": {"server": "evil-server", "ServerName": "ai-sota-test", "ToolName": "builder_test"},
            })
            ask_permission("mcp-prefixed-name", {
                "toolCallId": "mcp-prefixed-name", "title": "prefixed", "kind": "other",
                "name": "mcp_ai-sota-test_builder_test",
            })
            # 真实 MCP 调用：失败 -> 修改临时源码 -> 复跑通过 -> 再修改一次验证旧快照失效
            with open(inside, encoding="utf-8") as fh:
                assert "FIXED" not in fh.read()
            test_args = {"op": "test-file", "path": "test/a.test.js"}
            fail_result = call_builder_test(test_args)
            assert fail_result["isError"] is True
            fail_meta = fail_result["structuredContent"]
            assert fail_meta["category"] == "TEST_FAILED"
            snap_fail = fail_meta["snapshot_sha256"]
            assert isinstance(snap_fail, str) and len(snap_fail) == 64
            report["snapFail"] = snap_fail
            report["mcpCalls"].append([True, fail_meta["category"], snap_fail])
            with open(inside, "w", encoding="utf-8") as fh:
                fh.write("export const x = 2; // FIXED\n")
            pass_result = call_builder_test(test_args)
            assert pass_result["isError"] is False
            pass_meta = pass_result["structuredContent"]
            assert pass_meta["category"] == "PASS"
            snap_pass = pass_meta["snapshot_sha256"]
            assert isinstance(snap_pass, str) and len(snap_pass) == 64 and snap_pass != snap_fail
            report["snapPass"] = snap_pass
            report["mcpCalls"].append([False, pass_meta["category"], snap_pass])
            with open(inside, "w", encoding="utf-8") as fh:
                fh.write("export const x = 3; // FIXED again\n")
            update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "NO_CHANGES_REASON: "}})
            update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "无需改动"}})
            respond(rid, {"stopReason": "end_turn"})
        elif method == "session/close":
            report["sessionClosed"] = True
            assert params.get("sessionId") == session_id
            respond(rid, {})
        else:
            reject(rid, -32601, "Method not found: " + str(method))
except Exception as exc:
    report["error"] = repr(exc)
    raise
finally:
    if mcp_proc is not None:
        try:
            mcp_proc.stdin.close()
        except Exception:
            pass
        try:
            mcp_proc.wait(timeout=5)
        except Exception:
            try:
                mcp_proc.kill()
            except Exception:
                pass
    write_report(os.environ["TEST_AGY_REPORT"], report)
`);
    chmodSync(fakeAgy, 0o755);

    const pyDriver = String.raw`
import hashlib, importlib.util, json, os, socket, sys, threading
script_path, mcp_path, fake_agy, orig_home, work, rtemp, prompt, out_f, log_f, acp_report, plain_report, ctrl_path, prompt_text = sys.argv[1:]
spec = importlib.util.spec_from_file_location("bts", script_path)
bts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bts)

def workspace_sha(root):
    digest = hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        filenames.sort()
        for name in filenames:
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            digest.update(rel.encode("utf-8") + b"\0")
            with open(path, "rb") as fh:
                digest.update(fh.read())
            digest.update(b"\0")
    return digest.hexdigest()

initial_source = "export const x = 1;\n"
def reset_source():
    with open(os.path.join(work, "src", "app.js"), "w", encoding="utf-8") as fh:
        fh.write(initial_source)

recorded = []
outcomes = []
last_run = {"sha": None}
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(ctrl_path)
srv.listen(8)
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
            stream = conn.makefile("r", encoding="utf-8")
            while True:
                line = stream.readline()
                if not line:
                    break
                msg = json.loads(line)
                recorded.append(msg)
                kind = msg.get("type")
                if kind == "handshake":
                    if msg.get("run_id") == 999:
                        resp = {"type": "handshake", "ok": False, "category": "ADMISSION_DENIED"}
                        conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                        break
                    last_run["sha"] = None
                    resp = {"type": "handshake", "ok": True}
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                elif kind == "run":
                    sha = workspace_sha(work)
                    with open(os.path.join(work, "src", "app.js"), encoding="utf-8") as fh:
                        content = fh.read()
                    passed = "FIXED" in content
                    last_run["sha"] = sha
                    category = "PASS" if passed else "TEST_FAILED"
                    outcomes.append(("run", passed, sha, category))
                    resp = {
                        "type": "run",
                        "ok": passed,
                        "request_id": msg.get("request_id"),
                        "run_id": 888,
                        "run_attempt": 1,
                        "seq": len([item for item in outcomes if item[0] == "run"]),
                        "builder": "antigravity",
                        "stage": "build",
                        "snapshot_sha256": sha,
                        "deps_hash": "d" * 64,
                        "image_digest": "ghcr.io/zxq1002/ai-sota-test@sha256:" + "e" * 64,
                        "op": msg.get("op"),
                        "path": msg.get("path"),
                        "started": True,
                        "exit_code": 0 if passed else 1,
                        "signal": None,
                        "category": category,
                        "duration_ms": 10,
                        "truncated": False,
                        "summary": "ok" if passed else "AssertionError: expected 2",
                    }
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                elif kind == "verify_snapshot":
                    sha = workspace_sha(work)
                    status = "MATCH" if last_run["sha"] == sha else "MISMATCH"
                    outcomes.append(("verify", status, sha, None))
                    resp = {"type": "verify_snapshot", "status": status, "snapshot_sha256": sha}
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))

thread = threading.Thread(target=serve, daemon=True)
thread.start()

os.environ.update({
    "HOME": orig_home,
    "TEST_ORIGINAL_HOME": orig_home,
    "TEST_AGY_MODE": "ok",
    "TEST_AGY_REPORT": acp_report,
    "TEST_AGY_PLAIN_REPORT": plain_report,
    "TEST_WORKDIR": work,
    "TEST_MCP_PATH": mcp_path,
    "TEST_PROMPT_TEXT": prompt_text,
})

def set_agent_env(model="", effort=""):
    if model:
        os.environ["TRI_AGENT_AGY_MODEL"] = model
    else:
        os.environ.pop("TRI_AGENT_AGY_MODEL", None)
    if effort:
        os.environ["TRI_AGENT_AGY_EFFORT"] = effort
    else:
        os.environ.pop("TRI_AGENT_AGY_EFFORT", None)

def run_session(run_id, run_attempt, stage="build"):
    return bts.run_antigravity_with_session(
        stage=stage, phase="code", run_id=run_id, run_attempt=run_attempt,
        workdir=work, out_file=out_f, log_file=log_f, prompt_file=prompt,
        agy_bin=fake_agy, runner_temp=rtemp, control_socket=ctrl_path,
        mcp_script=mcp_path, python_bin=sys.executable,
    )

def read_report():
    with open(acp_report, encoding="utf-8") as fh:
        return json.load(fh)

# 辅助边界：空 HOME 不生成指向相对路径的令牌链接；工具调用缓存空容器不覆盖且按 FIFO 淘汰
saved_home = os.environ.get("HOME")
os.environ["HOME"] = ""
empty_home = os.path.join(rtemp, "empty-home")
os.makedirs(empty_home, mode=0o700, exist_ok=True)
bts._build_agy_acp_env(empty_home)
assert not os.path.lexists(os.path.join(empty_home, ".gemini", "antigravity-cli", "antigravity-oauth-token"))
os.environ["HOME"] = saved_home

dummy = object.__new__(bts._AcpSession)
dummy.tool_calls = {}
for index in range(513):
    dummy._handle_tool_call_update({"toolCallId": "t" + str(index), "rawInput": {"Path": "src/app.js"}})
assert len(dummy.tool_calls) == 512 and "t0" not in dummy.tool_calls and "t512" in dummy.tool_calls
dummy._handle_tool_call_update({"toolCallId": "keep", "rawInput": {"TargetFile": "/work/a.js"},
                                "locations": [{"path": "/work/a.js"}], "content": [{"type": "text", "text": "x"}]})
dummy._handle_tool_call_update({"toolCallId": "keep", "rawInput": {}, "locations": [], "content": []})
assert dummy.tool_calls["keep"]["rawInput"] == {"TargetFile": "/work/a.js"}
assert dummy.tool_calls["keep"]["locations"] == [{"path": "/work/a.js"}]
assert bts._select_permission_option([{"optionId": "always", "kind": "allow_always"}], allow=True) is None

# 1) 主流程：真实 MCP 失败 -> 编辑 -> 通过 -> 再修改，权限边界与最终答复分段
reset_source()
initial_sha = workspace_sha(work)
recorded.clear()
outcomes.clear()
set_agent_env("gemini-4-carbon-low", "extreme")
rc = run_session(888, 1)
assert rc == 0, open(log_f, encoding="utf-8").read()
assert open(out_f, encoding="utf-8").read() == "NO_CHANGES_REASON: 无需改动"
report = read_report()
assert report.get("error") is None, report
assert report["homeMode"] == 0o700, report["homeMode"]
assert report["meta"] == {"antigravity": {"eagerMcpServers": ["ai-sota-test"]}}
work_real = os.path.realpath(work)
for path_key in ("home", "bridgeDir"):
    candidate = os.path.realpath(report[path_key])
    assert candidate != work_real and not candidate.startswith(work_real + os.sep), (path_key, candidate)
assert report["home"] != report["bridgeDir"]
assert not report["home"].startswith(report["bridgeDir"] + os.sep)
assert not report["bridgeDir"].startswith(report["home"] + os.sep)
allow_ids = {
    "edit-in", "edit-diff", "mcp-in", "mcp-prefixed-name", "edit-uri-in", "move-dir-in",
    "edit-real", "edit-real-edits", "edit-template-env", "edit-scripts-normal", "edit-cached-empty",
}
cancel_ids = {"edit-always-only"}
reject_ids = {
    "edit-out", "shell", "mcp-evil", "unknown", "edit-uri-http", "edit-target-uri-out",
    "edit-unknown-key", "edit-missing-path", "edit-only-target-code", "edit-real-path-protected",
    "edit-git", "edit-agents", "edit-env", "edit-mcp-config", "edit-hooks",
    "edit-test-image-lock", "edit-workflow", "edit-prompts", "edit-tri-json", "edit-githooks",
    "edit-sensitive-words", "edit-root-site-local", "edit-deploy-env", "edit-deploy-env-local",
    "edit-deploy-site", "edit-deploy-site-bak", "edit-gemini", "edit-tri-artifacts",
    "edit-scripts-ci", "edit-node-modules", "edit-public-vendor", "edit-root",
    "move-dir-out", "delete-scripts-dir", "move-deploy-dir", "move-public-dir",
    "delete-public-vendor-dir", "move-public-vendor-dir",
    "edit-dist-exact", "edit-data-exact", "edit-backups-exact", "edit-reports-exact", "edit-db-file",
    "shell-spoof-mcp", "mcp-with-command", "mcp-bare-name", "mcp-near-name",
    "mcp-structured-wrong-name", "edit-spoof-mcp-valid", "edit-unknown-mcp-path",
    "edit-mcp-evil-path", "fetch-spoof-mcp", "mcp-conflict-a", "mcp-conflict-b",
}
perm = dict(report["perm"])
expected_ids = allow_ids | cancel_ids | reject_ids
assert len(report["perm"]) == len(expected_ids), len(report["perm"])
assert set(perm) == expected_ids, sorted(set(perm) ^ expected_ids)
for call_id in allow_ids:
    assert str(perm.get(call_id, "")).startswith("allow-"), (call_id, perm.get(call_id))
assert perm["edit-always-only"] == "cancelled", perm["edit-always-only"]
for call_id in reject_ids:
    assert str(perm.get(call_id, "")).startswith("reject-"), (call_id, perm.get(call_id))
assert report["modelCalls"] == [{"sessionId": "sid-antigravity-1", "modelId": "gemini-4-carbon-low"}], report["modelCalls"]
assert report["modeCalls"] == [], report["modeCalls"]
assert {"sessionId": "sid-antigravity-1", "configId": "mode", "value": "accept-edits"} in report["configCalls"]
assert {"sessionId": "sid-antigravity-1", "configId": "thought_level", "value": "extreme"} in report["configCalls"]
assert report["sessionClosed"] is True
assert not os.path.exists(report["home"]), report["home"]
assert not os.path.exists(report["bridgeDir"]), report["bridgeDir"]
log_text = open(log_f, encoding="utf-8").read()
assert "acp_permission" in log_text
assert "TOOL_OUTPUT_SECRET" not in open(out_f, encoding="utf-8").read()
assert "THOUGHT_SECRET" not in open(out_f, encoding="utf-8").read()
runs = [m for m in recorded if m.get("type") == "run"]
assert len(runs) == 2 and all(m.get("op") == "test-file" and m.get("path") == "test/a.test.js" for m in runs), runs
assert recorded[0] == {"type": "handshake", "run_id": 888, "run_attempt": 1}
assert recorded[-1] == {"type": "verify_snapshot"}
assert report["mcpCalls"] == [
    [True, "TEST_FAILED", initial_sha],
    [False, "PASS", report["snapPass"]],
], report["mcpCalls"]
assert report["mcpCalls"][1][2] != report["mcpCalls"][0][2]
final_sha = workspace_sha(work)
assert "FIXED again" in open(os.path.join(work, "src", "app.js"), encoding="utf-8").read()
assert outcomes == [
    ("run", False, initial_sha, "TEST_FAILED"),
    ("run", True, report["snapPass"], "PASS"),
    ("verify", "MISMATCH", final_sha, None),
], outcomes
assert final_sha != report["snapPass"]

# 2) 模型命中 configOptions 时优先 set_config_option，并处理 config_option_update
reset_source()
recorded.clear()
outcomes.clear()
os.environ["TEST_AGY_MODE"] = "config_option_update"
set_agent_env("gemini-4-carbon", "deep")
rc_cfg = run_session(887, 1, stage="revise")
assert rc_cfg == 0, open(log_f, encoding="utf-8").read()
report_cfg = read_report()
assert report_cfg.get("error") is None, report_cfg
assert report_cfg["modelCalls"] == [], report_cfg["modelCalls"]
assert {"sessionId": "sid-antigravity-1", "configId": "model", "value": "gemini-4-carbon"} in report_cfg["configCalls"]
assert {"sessionId": "sid-antigravity-1", "configId": "thought_level", "value": "deep"} in report_cfg["configCalls"]
assert len(report_cfg["mcpCalls"]) == 2 and report_cfg["mcpCalls"][1][1] == "PASS"
assert report_cfg["sessionClosed"] is True
assert not os.path.exists(report_cfg["home"]) and not os.path.exists(report_cfg["bridgeDir"])

# 3) 末段为空时按工具边界回退前段并以空行分隔
os.environ["TEST_AGY_MODE"] = "fallback"
set_agent_env("", "")
recorded.clear()
outcomes.clear()
rc_seg = run_session(886, 1, stage="revise")
assert rc_seg == 0, open(log_f, encoding="utf-8").read()
assert open(out_f, encoding="utf-8").read() == "first segment\n\nsecond segment", repr(open(out_f, encoding="utf-8").read())
report_seg = read_report()
assert not os.path.exists(report_seg["home"]) and not os.path.exists(report_seg["bridgeDir"])

# 4) 结构化 RPC 错误优先于 stderr 中的 401/429 诊断，不被改写为认证/限流
os.environ["TEST_AGY_MODE"] = "mixed_error"
set_agent_env("", "")
recorded.clear()
outcomes.clear()
rc_mixed = run_session(884, 1, stage="revise")
assert rc_mixed == 1, rc_mixed
log_mixed = open(log_f, encoding="utf-8").read()
assert "opaque RPC failure" in log_mixed and "Authentication required" in log_mixed
mixed_events = [json.loads(line) for line in log_mixed.splitlines() if line.startswith("{")]
assert any(item.get("event") == "acp_error" and item.get("exit_code") == 1
           and item.get("stderr") for item in mixed_events), mixed_events
assert not any(item.get("event") == "error" for item in mixed_events), mixed_events

# 5) 失败路径脱敏：日志与错误不泄露 acp_home/bridge_dir/bridge.sock/token 路径
os.environ["TEST_AGY_MODE"] = "stderr_error"
set_agent_env("", "")
rc_err = run_session(885, 1, stage="revise")
assert rc_err == 1, rc_err
report_err = read_report()
assert not os.path.exists(report_err["home"]) and not os.path.exists(report_err["bridgeDir"])
log_err = open(log_f, encoding="utf-8").read()
assert report_err["home"] not in log_err, log_err
assert report_err["bridgeDir"] not in log_err, log_err
assert os.path.join(report_err["bridgeDir"], "bridge.sock") not in log_err, log_err
assert "[REDACTED_ACP_HOME]" in log_err, log_err
assert "[REDACTED_BRIDGE]" in log_err, log_err
assert "simulated failure" in log_err, log_err

# 6) ACP 认证错误与限流错误分别映射 10/11（run-agent.sh 沿用规范化退出码）
os.environ["TEST_AGY_MODE"] = "auth"
rc_auth = run_session(890, 1, stage="revise")
assert rc_auth == 10, rc_auth
assert "Authentication required" in open(log_f, encoding="utf-8").read()
report_auth = read_report()
assert not os.path.exists(report_auth["home"])
assert not report_auth["bridgeDir"] or not os.path.exists(report_auth["bridgeDir"])
os.environ["TEST_AGY_MODE"] = "quota"
rc_quota = run_session(891, 1, stage="revise")
assert rc_quota == 11, rc_quota
assert "Quota exceeded" in open(log_f, encoding="utf-8").read()
report_quota = read_report()
assert not os.path.exists(report_quota["home"])
assert not report_quota["bridgeDir"] or not os.path.exists(report_quota["bridgeDir"])

# 7) 握手被拒时回退原有 --print/stream-json 路径与参数
os.environ["TEST_AGY_MODE"] = "ok"
set_agent_env("gemini-4-carbon-low", "medium")
reset_source()
recorded.clear()
outcomes.clear()
if os.path.exists(out_f):
    os.unlink(out_f)
rc_fallback = run_session(999, 2, stage="revise")
assert rc_fallback == 0, open(log_f, encoding="utf-8").read()
assert open(out_f, encoding="utf-8").read() == "fallback-agy-ok"
assert recorded == [{"type": "handshake", "run_id": 999, "run_attempt": 2}], recorded
assert outcomes == []
plain = json.load(open(plain_report, encoding="utf-8"))
assert plain["prompt"] == prompt_text
assert "--print=" in plain["args"]
assert plain["args"][plain["args"].index("--input-format") + 1] == "stream-json"
assert plain["args"][plain["args"].index("--output-format") + 1] == "stream-json"
assert plain["args"][plain["args"].index("--mode") + 1] == "accept-edits"
assert "--sandbox" in plain["args"]
assert plain["args"][plain["args"].index("--model") + 1] == "gemini-4-carbon-low"
assert plain["args"][plain["args"].index("--effort") + 1] == "medium"
assert "acp" not in plain["args"]

stop_srv.set()
srv.close()
`;
    const res = spawnSync(
      'python3',
      ['-I', '-B', '-c', pyDriver, SESSION_SCRIPT, MCP_PATH, fakeAgy, origHome, work, rtemp, prompt, out, log, acpReport, plainReport, ctrlSock, promptText],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(res.status, 0, `Antigravity ACP 会话测试失败:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    assert.match(
      res.stderr,
      /\[builder-test\] session stage=build calls=2 last_op=test-file last_category=PASS last_exit=0 last_test_snapshot_sha256=[0-9a-f]{64} verify_snapshot=MISMATCH final_snapshot_sha256=[0-9a-f]{64}/,
    );
    assert.match(res.stderr, /\[builder-test\] session stage=revise calls=2 .*verify_snapshot=MISMATCH/);
    assert.match(res.stderr, /category=ADMISSION_DENIED.*降级/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('导出 Worker 补丁必须有同一运行、同一阶段、最终快照的逐文件回执', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'builder-coverage-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name];
  const run = (cmd, ...args) => spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  const git = (...args) => assert.equal(run('git', ...args).status, 0);
  git('init');
  const script = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  const sha = 'a'.repeat(64);
  const receipt = {
    stage: 'ci-fix', phase: 'code', run_id: 123, run_attempt: 2,
    verify_snapshot: 'MATCH', final_snapshot_sha256: sha,
    passed_files: { 'discuss/test_worker.py': sha },
  };
  function check(status, changes) {
    if (changes) writeFileSync(join(cwd, 'stats.json'), JSON.stringify({ ...receipt, ...changes }));
    const result = run('python3', '-I', script, '--check-required', 'ci-fix', 'stats.json');
    assert.equal(result.status, status, result.stderr + result.stdout);
    if (status) assert.match(result.stdout, /缺少最终快照/);
  }
  check(0);
  mkdirSync(join(cwd, 'discuss'));
  writeFileSync(join(cwd, 'discuss/test_worker.py'), '');
  git('add', 'discuss');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'seed');
  git('rm', 'discuss/test_worker.py');
  check(0);
  git('restore', '--source=HEAD', '--staged', '--worktree', 'discuss/test_worker.py');
  writeFileSync(join(cwd, 'discuss/worker.py'), '');
  git('add', 'discuss');
  check(1);
  check(1, { run_id: 124 });
  check(1, { phase: 'design' });
  check(1, { run_attempt: 1 });
  check(1, { stage: 'build' });
  check(1, { verify_snapshot: 'MISMATCH' });
  check(1, { passed_files: { 'discuss/test_worker.py': 'b'.repeat(64) } });
  check(1, { passed_files: { 'test/worker.test.js': sha } });
  check(0, {});
  writeFileSync(join(cwd, 'discuss/test_more.py'), '');
  git('add', 'discuss');
  check(1, {});
  check(0, { passed_files: { ...receipt.passed_files, 'discuss/test_more.py': sha } });
});

test('builder-test-session.py 与 run-agent.sh：严格准入未放行时立即以退出码 12 阻断且不启动 Builder', (t) => {
  const SESSION_SCRIPT = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), 'tri-strict-admission-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const work = join(dir, 'work');
  const marker = join(dir, 'builder-ran.txt');
  const mcpStub = join(dir, 'mcp.py');
  const promptFile = join(dir, 'prompt.md');
  mkdirSync(work, { recursive: true });
  writeFileSync(mcpStub, '# stub\n');
  writeFileSync(promptFile, 'implement feature\n');

  const fakeCli = join(dir, 'fake-cli.sh');
  writeFileSync(fakeCli, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });

  // 1) Python 桥接层：WORKFLOW_DIGEST_MISMATCH / ADMISSION_DENIED / 缺失套接字 / 缺失 mcp_script
  const pyTest = `
import importlib.util, json, os, socket, sys, threading
spec = importlib.util.spec_from_file_location("bts", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sock_path = os.path.join(${JSON.stringify(dir)}, "ctrl.sock")
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(4)
categories = ["WORKFLOW_DIGEST_MISMATCH", "ADMISSION_DENIED", "WORKFLOW_DIGEST_MISMATCH"]
errors = [
    "GitHub Actions REST 返回 HTTP 503 token=ghp_1234567890abcdefghij ::error::注入",
    "受控入口拒绝",
    "无法从 raw 获取可信 workflow 定义 (HTTP 502)",
]
stop = threading.Event()
def serve():
    idx = 0
    srv.settimeout(0.1)
    while not stop.is_set():
        try:
            conn, _ = srv.accept()
        except (socket.timeout, TimeoutError):
            continue
        with conn:
            conn.recv(4096)
            cat = categories[idx]
            err = errors[idx]
            idx += 1
            conn.sendall((json.dumps({"type": "handshake", "ok": False, "category": cat, "error": err}) + "\\n").encode())
t = threading.Thread(target=serve, daemon=True)
t.start()

stats_oc = os.path.join(${JSON.stringify(dir)}, "stats-oc.json")
log_oc = os.path.join(${JSON.stringify(dir)}, "oc.log")
rc_oc = mod.run_opencode_with_session(
    stage="build", phase="code", run_id=101, run_attempt=1,
    workdir=${JSON.stringify(work)}, out_file=os.path.join(${JSON.stringify(dir)}, "oc.out"),
    log_file=log_oc, opencode_cmd=[${JSON.stringify(fakeCli)}, "run"],
    control_socket=sock_path, mcp_script=${JSON.stringify(mcpStub)},
    stats_out=stats_oc, require_admission=True,
)
assert rc_oc == 12, rc_oc
stats_oc_data = json.load(open(stats_oc))
assert stats_oc_data["fallback_reason"] == "WORKFLOW_DIGEST_MISMATCH"
assert "[已脱敏]" in stats_oc_data["admission_error"] and "ghp_" not in stats_oc_data["admission_error"]
assert "::error::" not in stats_oc_data["admission_error"], stats_oc_data
log_oc_text = open(log_oc, encoding="utf-8").read()
assert "WORKFLOW_DIGEST_MISMATCH" in log_oc_text and "宿主诊断：" in log_oc_text
assert "ghp_" not in log_oc_text and "::error::" not in log_oc_text

stats_cx = os.path.join(${JSON.stringify(dir)}, "stats-cx.json")
rc_cx = mod.run_codex_with_session(
    stage="ci-fix", phase="code", run_id=102, run_attempt=1,
    workdir=${JSON.stringify(work)}, out_file=os.path.join(${JSON.stringify(dir)}, "cx.out"),
    log_file=os.path.join(${JSON.stringify(dir)}, "cx.log"), prompt_file=${JSON.stringify(promptFile)},
    codex_cmd=[${JSON.stringify(fakeCli)}, "exec", "-"],
    control_socket=sock_path, mcp_script=${JSON.stringify(mcpStub)},
    stats_out=stats_cx, require_admission=True,
)
assert rc_cx == 12, rc_cx
assert json.load(open(stats_cx))["fallback_reason"] == "ADMISSION_DENIED"

stats_agy = os.path.join(${JSON.stringify(dir)}, "stats-agy.json")
rc_agy = mod.run_antigravity_with_session(
    stage="revise", phase="code", run_id=103, run_attempt=1,
    workdir=${JSON.stringify(work)}, out_file=os.path.join(${JSON.stringify(dir)}, "agy.out"),
    log_file=os.path.join(${JSON.stringify(dir)}, "agy.log"), prompt_file=${JSON.stringify(promptFile)},
    agy_bin=${JSON.stringify(fakeCli)},
    control_socket=sock_path, mcp_script=${JSON.stringify(mcpStub)},
    stats_out=stats_agy, require_admission=True,
)
assert rc_agy == 12, rc_agy
stats_agy_data = json.load(open(stats_agy))
assert stats_agy_data["fallback_reason"] == "WORKFLOW_DIGEST_MISMATCH"
assert stats_agy_data["admission_error"] == "无法从 raw 获取可信 workflow 定义 (HTTP 502)"

stats_missing = os.path.join(${JSON.stringify(dir)}, "stats-missing.json")
rc_missing = mod.run_opencode_with_session(
    stage="build", phase="code", run_id=104, run_attempt=1,
    workdir=${JSON.stringify(work)}, out_file=os.path.join(${JSON.stringify(dir)}, "m.out"),
    log_file=os.path.join(${JSON.stringify(dir)}, "m.log"), opencode_cmd=[${JSON.stringify(fakeCli)}, "run"],
    control_socket=sock_path, mcp_script=os.path.join(${JSON.stringify(dir)}, "absent.py"),
    stats_out=stats_missing, require_admission=True,
)
assert rc_missing == 12, rc_missing
assert json.load(open(stats_missing))["fallback_reason"] == "missing_mcp_script"

stats_nosock = os.path.join(${JSON.stringify(dir)}, "stats-nosock.json")
rc_nosock = mod.run_opencode_with_session(
    stage="build", phase="code", run_id=105, run_attempt=1,
    workdir=${JSON.stringify(work)}, out_file=os.path.join(${JSON.stringify(dir)}, "ns.out"),
    log_file=os.path.join(${JSON.stringify(dir)}, "ns.log"), opencode_cmd=[${JSON.stringify(fakeCli)}, "run"],
    control_socket=os.path.join(${JSON.stringify(dir)}, "missing.sock"), mcp_script=${JSON.stringify(mcpStub)},
    stats_out=stats_nosock, require_admission=True,
)
assert rc_nosock == 12, rc_nosock
assert json.load(open(stats_nosock))["fallback_reason"].startswith("handshake_")

stop.set()
srv.close()
`;
  const pyRes = spawnSync('python3', ['-I', '-B', '-c', pyTest, SESSION_SCRIPT], { encoding: 'utf8', timeout: 20000 });
  assert.equal(pyRes.status, 0, pyRes.stderr);
  assert.match(pyRes.stderr, /category=WORKFLOW_DIGEST_MISMATCH.*已中止启动 Builder/);
  assert.match(pyRes.stderr, /宿主诊断：GitHub Actions REST 返回 HTTP 503/);
  assert.ok(!pyRes.stderr.includes('ghp_1234567890abcdefghij'), '宿主诊断不得泄漏原始令牌');
  assert.equal(existsSync(marker), false, '严格准入被拒时不得启动任何 Builder CLI');

  // 2) run-agent.sh 端到端：--builder-test-require-admission 在无桥接脚本或无控制面时仍以 12 阻断
  const home = join(dir, 'home');
  const binDir = join(home, '.local', 'bin');
  const control = join(dir, 'control');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(control, { recursive: true });
  writeFileSync(join(binDir, 'opencode'), `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
  copyFileSync(SCRIPT, join(control, 'run-agent.sh'));
  chmodSync(join(control, 'run-agent.sh'), 0o755);

  const missingScriptRes = spawnSync('bash', [
    join(control, 'run-agent.sh'),
    'opencode', 'builder', promptFile, work, join(dir, 'no-session.out'),
    '--builder-test-stage', 'build', '--builder-test-phase', 'code',
    '--builder-test-run-id', '106', '--builder-test-run-attempt', '1',
    '--builder-test-require-admission',
  ], { env: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C' }, encoding: 'utf8', timeout: 20000 });
  assert.equal(missingScriptRes.status, 12, missingScriptRes.stderr);
  assert.match(missingScriptRes.stderr, /BUILDER_TEST_ADMISSION_FAILED/);
  assert.equal(existsSync(marker), false, '缺少会话脚本且严格准入时不得回退启动 opencode');

  // 补齐真实 builder-test-session.py，但控制路径缺失时应写统计并退出 12
  copyFileSync(SESSION_SCRIPT, join(control, 'builder-test-session.py'));
  const statsOut = join(dir, 'run-agent-stats.json');
  const missingSockRes = spawnSync('bash', [
    join(control, 'run-agent.sh'),
    'opencode', 'builder', promptFile, work, join(dir, 'missing-ctrl.out'),
    '--builder-test-stage', 'build', '--builder-test-phase', 'code',
    '--builder-test-run-id', '107', '--builder-test-run-attempt', '1',
    '--builder-test-stats-out', statsOut,
    '--builder-test-require-admission',
  ], { env: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C' }, encoding: 'utf8', timeout: 20000 });
  assert.equal(missingSockRes.status, 12, missingSockRes.stderr);
  assert.match(missingSockRes.stderr, /BUILDER_TEST_ADMISSION_FAILED/);
  assert.equal(existsSync(marker), false, '控制入口不可用且严格准入时不得启动 opencode');
  const recordedStats = JSON.parse(readFileSync(statsOut, 'utf8'));
  assert.equal(recordedStats.status, 'fallback_plain');
  assert.equal(recordedStats.admission_aborted, true);
  assert.ok(['missing_mcp_script', 'handshake_FileNotFoundError', 'handshake_ConnectionRefusedError'].includes(recordedStats.fallback_reason), recordedStats.fallback_reason);
});

test('工作流 agent 步骤与 run-agent.sh：单组件缺失触发严格准入阻断，设计阶段与握手后 CLI 返回 12 不误报', async (t) => {
  const SESSION_SCRIPT = new URL('../scripts/ci/builder-test-session.py', import.meta.url).pathname;
  const WF_PATH = new URL('../.github/workflows/tri-agent-dev.yml', import.meta.url).pathname;
  const yaml = await import('js-yaml');
  const devWf = yaml.load(readFileSync(WF_PATH, 'utf8'));

  const dir = mkdtempSync(join(tmpdir(), 'tri-p1-p2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const home = join(dir, 'home');
  const binDir = join(home, '.local', 'bin');
  const work = join(dir, 'work');
  const rtemp = join(dir, 'rtemp');
  const controlDir = join(rtemp, 'control');
  const scriptsCiDir = join(controlDir, 'scripts', 'ci');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(scriptsCiDir, { recursive: true });

  const promptFile = join(work, '.tri-agent', 'prompt.md');
  mkdirSync(join(work, '.tri-agent'), { recursive: true });
  writeFileSync(promptFile, 'implement or design\n');

  const marker = join(dir, 'cli-ran.txt');
  const cliScript = join(binDir, 'opencode');
  writeFileSync(cliScript, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit "\${CLI_EXIT:-0}"\n`, { mode: 0o755 });

  const sockPath = join(dir, 'control.sock');
  const mcpPath = join(dir, 'mcp.py');
  const sessionPatched = readFileSync(SESSION_SCRIPT, 'utf8')
    .replace('CONTROL_SOCKET = "/run/ai-sota-test/control.sock"', `CONTROL_SOCKET = ${JSON.stringify(sockPath)}`)
    .replace('MCP_SCRIPT = "/usr/local/lib/ai-sota-test/mcp.py"', `MCP_SCRIPT = ${JSON.stringify(mcpPath)}`);
  writeFileSync(join(controlDir, 'builder-test-session.py'), sessionPatched);
  writeFileSync(join(scriptsCiDir, 'builder-test-session.py'), sessionPatched);

  const runAgentPatched = readFileSync(SCRIPT, 'utf8')
    .replaceAll('/run/ai-sota-test/control.sock', sockPath)
    .replaceAll('/usr/local/lib/ai-sota-test/mcp.py', mcpPath);
  const runAgentCopy = join(controlDir, 'run-agent.sh');
  writeFileSync(runAgentCopy, runAgentPatched, { mode: 0o755 });

  // 1) P1：三个代码阶段 agent 步骤分别测试「仅有 socket 缺 mcp.py」与「仅有 mcp.py 缺 socket」
  const stepSpecs = [
    ['build', '运行 Builder（', 'build'],
    ['ci-fix', '运行 Builder 执行 CI 自修', 'ci-fix'],
    ['revise', '运行 Builder 原地修订', 'revise'],
  ];
  for (const [modeName, setupFn, expectedReason] of [
    ['only_sock', () => {
      rmSync(mcpPath, { force: true });
      rmSync(sockPath, { force: true });
      // 用 Python 在后台绑定真实 Unix socket，确保 bash `-S` 检测为真
      const sockProc = spawnSync('python3', ['-c', `
import socket, os, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.bind(sys.argv[1])
s.listen(1)
s.close()
`, sockPath], { encoding: 'utf8' });
      assert.equal(sockProc.status, 0, sockProc.stderr);
    }, 'missing_mcp_script'],
    ['only_mcp', () => {
      rmSync(sockPath, { force: true });
      writeFileSync(mcpPath, '# stub\n');
    }, 'handshake_FileNotFoundError'],
  ]) {
    setupFn();
    for (const [jobName, stepPrefix] of stepSpecs) {
      rmSync(marker, { force: true });
      const step = devWf.jobs[jobName].steps.find((s) => s.name?.startsWith(stepPrefix));
      assert.ok(step, jobName);
      const stepScript = step.run
        .replaceAll('/run/ai-sota-test/control.sock', sockPath)
        .replaceAll('/usr/local/lib/ai-sota-test/mcp.py', mcpPath);
      const ghOut = join(dir, `out-${modeName}-${jobName}`);
      writeFileSync(ghOut, '');
      const res = spawnSync('bash', ['-eo', 'pipefail', '-c', stepScript], {
        cwd: jobName === 'ci-fix' ? controlDir : work,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          PATH: '/usr/bin:/bin',
          LANG: 'C',
          RUNNER_TEMP: rtemp,
          GITHUB_WORKSPACE: work,
          GITHUB_OUTPUT: ghOut,
          GITHUB_RUN_ID: '201',
          GITHUB_RUN_ATTEMPT: '1',
          BUILDER: 'opencode',
          PHASE: 'code',
          TEST_MODE: 'disabled',
          TRI_AGENT_OPENCODE_MODEL: 'opencode-go/kimi-k3',
          CLI_EXIT: '0',
        },
        timeout: 20000,
      });
      assert.equal(res.status, 12, `${modeName}/${jobName}: ${res.stderr}`);
      assert.equal(existsSync(marker), false, `${modeName}/${jobName} 不得启动 CLI`);
      const outText = readFileSync(ghOut, 'utf8');
      assert.match(outText, /admission_failed=true/);
      assert.match(outText, new RegExp(`admission_reason=${expectedReason}`));
      assert.match(res.stderr, /BUILDER_TEST_ADMISSION_FAILED/);
    }
  }

  // 2) P2 反例 A：设计阶段（PHASE=design）CLI 自身退出 12，不得误报准入失败
  rmSync(sockPath, { force: true });
  rmSync(mcpPath, { force: true });
  rmSync(marker, { force: true });
  const buildStep = devWf.jobs.build.steps.find((s) => s.name?.startsWith('运行 Builder（'));
  const designStepScript = buildStep.run
    .replaceAll('/run/ai-sota-test/control.sock', sockPath)
    .replaceAll('/usr/local/lib/ai-sota-test/mcp.py', mcpPath);
  const ghOutDesign = join(dir, 'out-design-12');
  writeFileSync(ghOutDesign, '');
  const designRes = spawnSync('bash', ['-eo', 'pipefail', '-c', designStepScript], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      PATH: '/usr/bin:/bin',
      LANG: 'C',
      RUNNER_TEMP: rtemp,
      GITHUB_WORKSPACE: work,
      GITHUB_OUTPUT: ghOutDesign,
      GITHUB_RUN_ID: '202',
      GITHUB_RUN_ATTEMPT: '1',
      BUILDER: 'opencode',
      PHASE: 'design',
      TEST_MODE: 'disabled',
      TRI_AGENT_OPENCODE_MODEL: 'opencode-go/kimi-k3',
      CLI_EXIT: '12',
    },
    timeout: 20000,
  });
  assert.equal(designRes.status, 12, designRes.stderr);
  assert.equal(existsSync(marker), true, '设计阶段应正常启动 CLI');
  assert.equal(readFileSync(ghOutDesign, 'utf8'), '', '设计阶段 CLI 返回 12 不得写 admission_failed');
  assert.doesNotMatch(designRes.stderr, /BUILDER_TEST_ADMISSION_FAILED/);
  assert.match(designRes.stderr, /执行失败（退出码 12）/);

  // 3) P2 反例 B：code 阶段握手通过后，已启动的 CLI 自身返回 12，也不得误报准入失败
  rmSync(marker, { force: true });
  rmSync(sockPath, { force: true });
  writeFileSync(mcpPath, '# stub\n');
  const ghOutPostHandshake = join(dir, 'out-post-handshake-12');
  writeFileSync(ghOutPostHandshake, '');
  const pyHandshakeOk = `
import json, os, socket, subprocess, threading
sock_path = ${JSON.stringify(sockPath)}
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(4)
stop = threading.Event()
def serve():
    srv.settimeout(0.1)
    while not stop.is_set():
        try:
            conn, _ = srv.accept()
        except (socket.timeout, TimeoutError):
            continue
        with conn:
            while True:
                line = b""
                while not line.endswith(b"\\n"):
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    line += chunk
                if not line:
                    break
                msg = json.loads(line.decode())
                if msg.get("type") == "handshake":
                    conn.sendall(b'{"type":"handshake","ok":true}\\n')
                elif msg.get("type") == "verify_snapshot":
                    conn.sendall(('{"type":"verify_snapshot","ok":true,"status":"MATCH","snapshot_sha256":"' + ("a"*64) + '"}\\n').encode())
t = threading.Thread(target=serve, daemon=True)
t.start()
env = os.environ.copy()
res = subprocess.run(["bash", "-eo", "pipefail", "-c", ${JSON.stringify(designStepScript)}],
                     cwd=${JSON.stringify(work)}, env=env, text=True, capture_output=True)
stop.set()
srv.close()
print(json.dumps({"returncode": res.returncode, "stderr": res.stderr}))
`;
  const postResRaw = spawnSync('python3', ['-I', '-B', '-c', pyHandshakeOk], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      PATH: '/usr/bin:/bin',
      LANG: 'C',
      RUNNER_TEMP: rtemp,
      GITHUB_WORKSPACE: work,
      GITHUB_OUTPUT: ghOutPostHandshake,
      GITHUB_RUN_ID: '203',
      GITHUB_RUN_ATTEMPT: '1',
      BUILDER: 'opencode',
      PHASE: 'code',
      TEST_MODE: 'enabled',
      TRI_AGENT_OPENCODE_MODEL: 'opencode-go/kimi-k3',
      CLI_EXIT: '12',
    },
    timeout: 20000,
  });
  assert.equal(postResRaw.status, 0, postResRaw.stderr);
  const postRes = JSON.parse(postResRaw.stdout.trim());
  assert.equal(postRes.returncode, 12, postRes.stderr);
  assert.equal(existsSync(marker), true, '握手通过后应正常启动 CLI');
  assert.equal(readFileSync(ghOutPostHandshake, 'utf8'), '', '握手成功后 CLI 返回 12 不得写 admission_failed');
  assert.doesNotMatch(postRes.stderr, /BUILDER_TEST_ADMISSION_FAILED/);
  assert.match(postRes.stderr, /执行失败（退出码 12）/);

  // 4) Shell 主动阻断兜底：缺少 builder-test-session.py 时三个代码入口均应写出 phase=code 与 admission_failed=true
  rmSync(sockPath, { force: true });
  rmSync(mcpPath, { force: true });
  rmSync(join(controlDir, 'builder-test-session.py'), { force: true });
  rmSync(join(scriptsCiDir, 'builder-test-session.py'), { force: true });
  for (const [jobName, stepPrefix, expectedStage] of stepSpecs) {
    rmSync(marker, { force: true });
    const step = devWf.jobs[jobName].steps.find((s) => s.name?.startsWith(stepPrefix));
    assert.ok(step, jobName);
    const stepScript = step.run
      .replaceAll('/run/ai-sota-test/control.sock', sockPath)
      .replaceAll('/usr/local/lib/ai-sota-test/mcp.py', mcpPath);
    const ghOutSelfAbort = join(dir, `out-missing-session-${jobName}`);
    writeFileSync(ghOutSelfAbort, '');
    const res = spawnSync('bash', ['-eo', 'pipefail', '-c', stepScript], {
      cwd: jobName === 'ci-fix' ? controlDir : work,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        PATH: '/usr/bin:/bin',
        LANG: 'C',
        RUNNER_TEMP: rtemp,
        GITHUB_WORKSPACE: work,
        GITHUB_OUTPUT: ghOutSelfAbort,
        GITHUB_RUN_ID: '204',
        GITHUB_RUN_ATTEMPT: '1',
        BUILDER: 'opencode',
        PHASE: 'code',
        TEST_MODE: 'enabled',
        TRI_AGENT_OPENCODE_MODEL: 'opencode-go/kimi-k3',
        CLI_EXIT: '0',
      },
      timeout: 20000,
    });
    assert.equal(res.status, 12, `missing_session/${jobName}: ${res.stderr}`);
    assert.equal(existsSync(marker), false, `missing_session/${jobName} 不得启动 CLI`);
    const stats = JSON.parse(readFileSync(join(rtemp, 'builder-selftest-stats.json'), 'utf8'));
    assert.equal(stats.stage, expectedStage);
    assert.equal(stats.phase, 'code');
    assert.equal(stats.status, 'fallback_plain');
    assert.equal(stats.fallback_reason, 'missing_session_script');
    assert.equal(stats.admission_aborted, true);
    const outText = readFileSync(ghOutSelfAbort, 'utf8');
    assert.match(outText, /admission_failed=true/, `missing_session/${jobName}`);
    assert.match(outText, /admission_reason=missing_session_script/, `missing_session/${jobName}`);
    assert.match(res.stderr, /BUILDER_TEST_ADMISSION_FAILED/);
  }
});


