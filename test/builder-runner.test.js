import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';
import { assertNoNewBytecodeCaches, snapshotBytecodeCaches } from './helpers/bytecode-cache.js';

const WRAPPER_PATH = fileURLToPath(new URL('../scripts/builder-test/ai-sota-test', import.meta.url));
const SOCKET_UNIT_PATH = fileURLToPath(new URL('../scripts/builder-test/ai-sota-test.socket', import.meta.url));
const SERVICE_UNIT_PATH = fileURLToPath(new URL('../scripts/builder-test/ai-sota-test@.service', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

let bytecodeCaches;
before(() => { bytecodeCaches = snapshotBytecodeCaches(); });
after(() => assertNoNewBytecodeCaches(bytecodeCaches));

function runPy(code, args = []) {
  const res = spawnSync('python3', ['-I', '-B', '-c', code, WRAPPER_PATH, ...args], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(res.status, 0, `Python 断言失败:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  return res;
}

test('systemd 单元契约与生产 CLI 零越权边界', () => {
  const socketUnit = readFileSync(SOCKET_UNIT_PATH, 'utf8');
  const serviceUnit = readFileSync(SERVICE_UNIT_PATH, 'utf8');

  assert.match(socketUnit, /ListenStream=\/run\/ai-sota-test\/control\.sock/);
  assert.match(socketUnit, /Accept=yes/);
  assert.ok(socketUnit.includes('ExecStartPre=/usr/bin/install -d -m 0750 -o root -g ai-sota-runner /run/ai-sota-test'));
  assert.doesNotMatch(serviceUnit, /^RuntimeDirectory=ai-sota-test$/m);
  assert.match(socketUnit, /SocketUser=root/);
  assert.match(socketUnit, /SocketGroup=ai-sota-runner/);
  assert.match(socketUnit, /SocketMode=0660/);
  assert.match(socketUnit, /RemoveOnStop=yes/);
  const cleanup = '/usr/bin/python3 -I /usr/local/bin/ai-sota-test --cleanup';
  const setup = 'ExecStartPre=/usr/bin/install -d -m 0700 -o root -g root /var/lib/ai-sota-test';
  assert.ok(socketUnit.includes(setup));
  assert.ok(socketUnit.indexOf(setup) < socketUnit.indexOf('ExecStartPre=' + cleanup + '\n'));
  for (const hook of ['ExecStartPre', 'ExecStopPost']) {
    assert.ok(serviceUnit.split('\n').includes(hook + '=' + cleanup + '-if-idle'));
  }
  assert.match(serviceUnit, /^StandardError=journal$/m);

  for (const option of ['NoNewPrivileges', 'ProtectKernelTunables', 'ProtectKernelModules', 'ProtectControlGroups', 'RestrictRealtime', 'LockPersonality']) {
    assert.ok(serviceUnit.split('\n').includes(option + '=yes'));
  }
  assert.doesNotMatch(serviceUnit, /^\s*User\s*=/m);
  assert.match(serviceUnit, /^Group=root$/m);
  assert.match(serviceUnit, /StandardInput=socket/);
  assert.match(serviceUnit, /StandardOutput=socket/);
  assert.match(serviceUnit, /DOCKER_HOST=unix:\/\/\/run\/docker\.sock/);
  assert.match(serviceUnit, /DOCKER_CONFIG=\/run\/ai-sota-test\/docker-empty/);
  assert.match(serviceUnit, /ExecStart=\/usr\/bin\/python3 -I \/usr\/local\/bin\/ai-sota-test\b/);
  assert.match(serviceUnit, /ExecStopPost=\/usr\/bin\/python3 -I \/usr\/local\/bin\/ai-sota-test --cleanup/);
  assert.match(serviceUnit, /Restart=no/);
  assert.doesNotMatch(serviceUnit, /sudo/i);

  // 生产 CLI 拒绝未知参数及非 root 上下文
  const badArg = spawnSync('python3', ['-I', '-B', WRAPPER_PATH, '--fake-arg'], { encoding: 'utf8' });
  assert.equal(badArg.status, 2);
  assert.match(badArg.stderr, /不接受命令行参数/);

  const nonRoot = spawnSync('python3', ['-I', '-B', WRAPPER_PATH], {
    encoding: 'utf8',
    env: { ...process.env, AI_SOTA_TEST_CONFIG: '/tmp/evil.json', DOCKER_HOST: 'tcp://127.0.0.1:2375' },
  });
  assert.equal(nonRoot.status, 1);
  assert.match(nonRoot.stderr, /systemd root/);

  const cleanupNonRoot = spawnSync('python3', ['-I', '-B', WRAPPER_PATH, '--cleanup'], { encoding: 'utf8' });
  assert.equal(cleanupNonRoot.status, 1);
});

test('§4.2 握手准入、匿名 REST 预算（6×5=30 且复跑零调用）与步骤滞后容忍', () => {
  const py = `
import hashlib, importlib.machinery, importlib.util, io, json, sys, tempfile
from pathlib import Path
from datetime import datetime, timezone

loader = importlib.machinery.SourceFileLoader("ast_mod", sys.argv[1])
spec = importlib.util.spec_from_loader("ast_mod", loader)
mod = importlib.util.module_from_spec(spec)
sys.modules["ast_mod"] = mod
loader.exec_module(mod)

wf_bytes = b"name: tri-agent-dev\\n# trusted workflow\\n"
wf_sha = hashlib.sha256(wf_bytes).hexdigest()
head_sha = "a" * 40
enabled_at = "2026-12-15T01:00:00Z"

with tempfile.TemporaryDirectory(prefix="ast-adm-") as tmp:
    tpath = Path(tmp)
    checkout = tpath / "repo"
    (checkout / "src").mkdir(parents=True)
    (checkout / "src" / "app.js").write_text("console.log('ok');\\n", encoding="utf-8")
    state_dir = tpath / "state"
    mod.MEMINFO = tpath / "meminfo"
    mod.MEMINFO.write_text("MemAvailable: 524288 kB")
    mod.RUNNER_CGROUP = tpath
    (tpath / "memory.max").write_text(str(768 << 20))
    (tpath / "memory.current").write_text(str(256 << 20))

    cfg = mod.HostConfig(
        repo="zxq1002/AI-SOTA",
        runner_id=77,
        runner_name="ora2",
        checkout_root=checkout,
        allowed_maintainers=frozenset({"zxq1002"}),
        enabled_seats=frozenset({"opencode"}),
        allowed_workflow_sha256=wf_sha,
        enabled_at=enabled_at,
        allowed_uid=1002,
        state_dir=state_dir,
        step_poll_retries=2,
        step_poll_delay_sec=0.0,
    )

    state = {"scenario": "ok_with_lag", "rest_calls": 0, "jobs_poll": 0, "remaining": 60}

    def fake_http(url, *, accept="", timeout=10.0, max_bytes=1024):
        sc = state["scenario"]
        if url.startswith("https://raw.githubusercontent.com/"):
            if sc == "wf_mismatch":
                return mod.HttpResponse(200, {}, b"tampered workflow")
            return mod.HttpResponse(200, {}, wf_bytes)

        state["rest_calls"] += 1
        state["remaining"] -= 1
        hdrs = {"x-ratelimit-remaining": str(state["remaining"]), "x-ratelimit-reset": "1797336000"}
        if sc == "rate_limit_429":
            return mod.HttpResponse(429, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "1797336000"}, b"{}")

        if "/attempts/" in url:
            state["jobs_poll"] += 1
            if sc == "bad_pagination":
                return mod.HttpResponse(200, {"link": '<https://api.github.com/next>; rel="next"', **hdrs}, json.dumps({"total_count": 2, "jobs": []}).encode())
            if sc == "missing_prepare":
                jobs = [{"name": "build (opencode)", "status": "in_progress", "runner_id": 77, "runner_name": "ora2", "steps": []}]
                return mod.HttpResponse(200, hdrs, json.dumps({"total_count": 1, "jobs": jobs}).encode())
            if sc == "wrong_seat":
                jobs = [
                    {"name": "prepare", "status": "completed", "conclusion": "success"},
                    {"name": "build (codex)", "status": "in_progress", "runner_id": 77, "runner_name": "ora2", "started_at": "2026-12-15T01:05:00Z", "steps": [{"name": "运行 Builder（codex，code）", "status": "in_progress"}]},
                ]
                return mod.HttpResponse(200, hdrs, json.dumps({"total_count": 2, "jobs": jobs}).encode())
            if sc in ("codex_cifix", "codex_build", "codex_revise", "antigravity_build", "antigravity_revise"):
                builder = sc.split("_")[0]
                is_revise = sc.endswith("_revise")
                step_name = f"运行 Builder 原地修订（{builder}，code）" if is_revise else f"运行 Builder（{builder}，code）"
                stage = "revise" if is_revise else "build"
                if sc == "codex_cifix":
                    stage = "ci-fix"
                    step_name = f"运行 Builder 执行 CI 自修（{builder}，code）"
                jobs = [
                    {"name": "prepare", "status": "completed", "conclusion": "success"},
                    {
                        "name": f"{stage} ({builder})",
                        "status": "in_progress",
                        "runner_id": 77,
                        "runner_name": "ora2",
                        "started_at": "2026-12-15T01:05:00Z",
                        "steps": [{"name": step_name, "status": "in_progress"}],
                    },
                ]
                return mod.HttpResponse(200, hdrs, json.dumps({"total_count": 2, "jobs": jobs}).encode())
            step_status = "queued" if (sc == "ok_with_lag" and state["jobs_poll"] < 3) else "in_progress"
            jobs = [
                {"name": "prepare", "status": "completed", "conclusion": "success"},
                {
                    "name": "build (opencode)",
                    "status": "in_progress",
                    "runner_id": 77,
                    "runner_name": "ora2",
                    "started_at": "2026-12-15T01:05:00Z",
                    "steps": [{"name": "运行 Builder（opencode，code）", "status": step_status}],
                },
            ]
            return mod.HttpResponse(200, hdrs, json.dumps({"total_count": 2, "jobs": jobs}).encode())

        # run endpoint
        is_second = state["rest_calls"] >= 2
        run_obj = {
            "id": 9001,
            "repository": {"full_name": "evil/fork" if sc == "wrong_repo" else "zxq1002/AI-SOTA"},
            "path": ".github/workflows/other.yml" if sc == "wrong_wf" else ".github/workflows/tri-agent-dev.yml",
            "event": "pull_request" if sc == "wrong_event" else "workflow_dispatch",
            "head_branch": "feature" if sc == "wrong_branch" else "main",
            "run_attempt": 2 if (sc == "attempt_drift" and is_second) else 1,
            "status": "in_progress",
            "conclusion": None,
            "created_at": "2026-12-15T00:59:59Z" if sc == "too_old" else "2026-12-15T01:02:00Z",
            "head_sha": head_sha,
            "actor": {"login": "intruder" if sc == "bad_actor" else "zxq1002"},
            "triggering_actor": {"login": "zxq1002"},
        }
        return mod.HttpResponse(200, hdrs, json.dumps(run_obj).encode())

    # 模拟 6 个连续合法会话，每次最多 5 次 REST，合计 <= 30 次，且第 1 次含两次步骤传播重试
    total_rest = 0
    for session_idx in range(6):
        state.update({"scenario": "ok_with_lag" if session_idx == 0 else "ok", "rest_calls": 0, "jobs_poll": 0})
        adm = mod.verify_handshake_admission(
            {"type": "handshake", "run_id": 9001, "run_attempt": 1},
            cfg,
            http_get=fake_http,
            wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc),
        )
        assert adm.builder == "opencode"
        assert adm.stage == "build"
        assert adm.rest_calls <= 5
        total_rest += adm.rest_calls
    assert total_rest <= 30, f"6 次握手超出 30 REST 预算: {total_rest}"

    # 会话内后续 30 次 run 与 verify_snapshot 不得再发出任何 REST 调用
    rest_before = state["rest_calls"]
    class DummyDocker:
        def run(self, args, timeout=10.0):
            return mod.subprocess.CompletedProcess(args, 0, str(tpath).encode(), b"")
    state.update({"scenario": "ok", "rest_calls": 0, "jobs_poll": 0})
    eng = mod.BuilderTestEngine(cfg, http_get=fake_http, git_runner=lambda *a, **k: mod.subprocess.CompletedProcess(a, 1, "", ""), docker=DummyDocker(), disk_free_fn=lambda _: 1 << 30)
    adm = mod.verify_handshake_admission(
        {"type": "handshake", "run_id": 9001, "run_attempt": 1},
        cfg,
        http_get=fake_http,
        wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc),
    )
    rest_after_hs = state["rest_calls"]
    peer = mod.PeerBinding(uid=1002, pid=12345, alive_fn=lambda: True)
    lock_ev = mod.threading.Event()
    lock_mtx = mod.threading.Lock()
    active = {"request_id": None}
    for i in range(30):
        # 即使主干锁同步失败也不应触发任何 REST 请求
        r = eng._execute_run(admission=adm, seq=i+1, req={"type": "run", "request_id": f"r{i}", "op": "js-check", "path": "src/app.js"}, peer=peer, cancel_event=lock_ev)
        assert r["started"] is False and r["category"] != "RESOURCE_UNAVAILABLE", r
    assert state["rest_calls"] == rest_after_hs, "会话内 run 触发了额外 REST 调用"

    # 逐一验证负向准入拒绝
    neg_cases = [
        ({"type": "handshake", "run_id": True, "run_attempt": 1}, "ok", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1, "role": "builder"}, "ok", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "wrong_repo", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "wrong_wf", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "wrong_event", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "wrong_branch", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "too_old", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "bad_actor", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "wf_mismatch", "WORKFLOW_DIGEST_MISMATCH"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "bad_pagination", "ADMISSION_UNAVAILABLE"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "missing_prepare", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "wrong_seat", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "attempt_drift", "ADMISSION_DENIED"),
        ({"type": "handshake", "run_id": 9001, "run_attempt": 1}, "rate_limit_429", "RATE_LIMITED"),
    ]
    for hs, sc, expected_cat in neg_cases:
        state.update({"scenario": sc, "rest_calls": 0, "jobs_poll": 0, "remaining": 60})
        try:
            mod.verify_handshake_admission(hs, cfg, http_get=fake_http, wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc))
            raise AssertionError(f"期望 {sc} 被拒绝")
        except mod.WrapperError as exc:
            assert exc.category == expected_cat, f"{sc}: {exc.category} != {expected_cat}"

    # 握手阶段瞬态故障：REST/raw 5xx 与网络超时各重试一次，持续失败仍 Fail-Closed
    state.update({"scenario": "ok", "rest_calls": 0, "jobs_poll": 0, "remaining": 60})
    sleeps = []
    transient_once = {"used": False}
    def raw_503_once(url, *, accept="", timeout=10.0, max_bytes=1024):
        if url.startswith("https://raw.githubusercontent.com/") and not transient_once["used"]:
            transient_once["used"] = True
            return mod.HttpResponse(503, {}, b"")
        return fake_http(url, accept=accept, timeout=timeout, max_bytes=max_bytes)
    adm = mod.verify_handshake_admission(
        {"type": "handshake", "run_id": 9001, "run_attempt": 1}, cfg, http_get=raw_503_once,
        wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc), sleep_fn=sleeps.append,
    )
    assert adm.stage == "build" and transient_once["used"] and len(sleeps) == 1, sleeps

    state.update({"scenario": "ok", "rest_calls": 0, "jobs_poll": 0, "remaining": 60})
    sleeps = []
    transient_once = {"used": False}
    def run_503_once(url, *, accept="", timeout=10.0, max_bytes=1024):
        if "/actions/runs/" in url and "/attempts/" not in url and not transient_once["used"]:
            transient_once["used"] = True
            return mod.HttpResponse(503, {}, b"")
        return fake_http(url, accept=accept, timeout=timeout, max_bytes=max_bytes)
    adm = mod.verify_handshake_admission(
        {"type": "handshake", "run_id": 9001, "run_attempt": 1}, cfg, http_get=run_503_once,
        wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc), sleep_fn=sleeps.append,
    )
    assert adm.stage == "build" and adm.rest_calls == 4 and len(sleeps) == 1, (adm.rest_calls, sleeps)

    state.update({"scenario": "ok", "rest_calls": 0, "jobs_poll": 0, "remaining": 60})
    sleeps = []
    transient_once = {"used": False}
    def timeout_once(url, *, accept="", timeout=10.0, max_bytes=1024):
        if "/attempts/" in url and not transient_once["used"]:
            transient_once["used"] = True
            raise mod.WrapperError("ADMISSION_UNAVAILABLE", "HTTPS 请求失败: TimeoutError")
        return fake_http(url, accept=accept, timeout=timeout, max_bytes=max_bytes)
    adm = mod.verify_handshake_admission(
        {"type": "handshake", "run_id": 9001, "run_attempt": 1}, cfg, http_get=timeout_once,
        wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc), sleep_fn=sleeps.append,
    )
    assert adm.stage == "build" and len(sleeps) == 1, sleeps

    state.update({"scenario": "ok", "rest_calls": 0, "jobs_poll": 0, "remaining": 60})
    sleeps = []
    attempts = {"n": 0}
    def always_503(url, *, accept="", timeout=10.0, max_bytes=1024):
        if "/actions/runs/" in url and "/attempts/" not in url:
            attempts["n"] += 1
            return mod.HttpResponse(503, {}, b"")
        return fake_http(url, accept=accept, timeout=timeout, max_bytes=max_bytes)
    try:
        mod.verify_handshake_admission(
            {"type": "handshake", "run_id": 9001, "run_attempt": 1}, cfg, http_get=always_503,
            wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc), sleep_fn=sleeps.append,
        )
        raise AssertionError("持续 503 必须拒绝准入")
    except mod.WrapperError as exc:
        assert exc.category == "ADMISSION_UNAVAILABLE" and attempts["n"] == 2 and len(sleeps) == 1, (exc.category, attempts, sleeps)

    # Slice 3：按 enabled_seats 白名单匹配 Codex/Antigravity 席位步骤，未开放席位继续拒绝
    import dataclasses
    for scenario, allowed_seats, denied_seats, expected_builder, expected_stage in [
        ("codex_cifix", {"opencode", "codex"}, {"opencode", "antigravity"}, "codex", "ci-fix"),
        ("codex_build", {"opencode", "codex"}, {"opencode", "antigravity"}, "codex", "build"),
        ("codex_revise", {"opencode", "codex"}, {"opencode", "antigravity"}, "codex", "revise"),
        ("antigravity_build", {"opencode", "antigravity"}, {"opencode", "codex"}, "antigravity", "build"),
        ("antigravity_revise", {"opencode", "antigravity"}, {"opencode", "codex"}, "antigravity", "revise"),
    ]:
        cfg2 = dataclasses.replace(cfg, enabled_seats=frozenset(allowed_seats))
        state.update({"scenario": scenario, "rest_calls": 0, "jobs_poll": 0, "remaining": 60})
        adm2 = mod.verify_handshake_admission(
            {"type": "handshake", "run_id": 9001, "run_attempt": 1},
            cfg2,
            http_get=fake_http,
            wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc),
        )
        assert (adm2.builder, adm2.stage) == (expected_builder, expected_stage), (scenario, adm2)
        cfg3 = dataclasses.replace(cfg, enabled_seats=frozenset(denied_seats))
        state.update({"scenario": scenario, "rest_calls": 0, "jobs_poll": 0, "remaining": 60})
        try:
            mod.verify_handshake_admission(
                {"type": "handshake", "run_id": 9001, "run_attempt": 1},
                cfg3,
                http_get=fake_http,
                wall_now=lambda: datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc),
            )
            raise AssertionError(f"未开放 {expected_builder} 席位时 {scenario} 必须拒绝准入")
        except mod.WrapperError as exc:
            assert exc.category == "ADMISSION_DENIED", (scenario, exc.category)

    parsed_cfg = mod.HostConfig.from_dict(
        {
            "repo": "zxq1002/AI-SOTA",
            "runner_id": 77,
            "runner_name": "ora2",
            "checkout_root": str(checkout),
            "allowed_maintainers": ["zxq1002"],
            "enabled_seats": ["opencode", "codex"],
            "allowed_workflow_sha256": wf_sha,
            "enabled_at": enabled_at,
        },
        state_dir=state_dir,
    )
    assert parsed_cfg.enabled_seats == frozenset({"opencode", "codex"})
print("ADMISSION_OK")
`;
  const res = runPy(py);
  assert.match(res.stdout, /ADMISSION_OK/);
});

test('§4.3 权限及内容安全边界：符号链接/硬链接/FIFO/未知根/越界命令拒收且零哨兵泄漏与零原树改动', () => {
  const py = `
import importlib.machinery, importlib.util, os, sys, tempfile
from pathlib import Path

loader = importlib.machinery.SourceFileLoader("ast_mod", sys.argv[1])
spec = importlib.util.spec_from_loader("ast_mod", loader)
mod = importlib.util.module_from_spec(spec)
sys.modules["ast_mod"] = mod
loader.exec_module(mod)

with tempfile.TemporaryDirectory(prefix="ast-snap-") as tmp:
    t = Path(tmp)
    checkout = t / "checkout"
    fake_auth = t / "opencode-auth.json"
    fake_auth.write_text("SECRET_SUBSCRIPTION_TOKEN_999", encoding="utf-8")

    # 构建基础合法仓库结构，含需排除敏感文件与允许模板 deploy/deploy.env.example
    for d in ("src", "test", "deploy", ".git", "node_modules/pkg", "public/vendor"):
        (checkout / d).mkdir(parents=True, exist_ok=True)
    (checkout / "package.json").write_text('{"name":"x","version":"1.66.0"}', encoding="utf-8")
    (checkout / "src" / "a.js").write_text("const a = 1;\\n", encoding="utf-8")
    (checkout / "test" / "a.test.js").write_text("test('a', ()=>{});\\n", encoding="utf-8")
    (checkout / "deploy" / "deploy.env.example").write_text("PORT=3000\\n", encoding="utf-8")
    (checkout / "deploy" / "deploy.env").write_text("SECRET_DEPLOY_999=1\\n", encoding="utf-8")
    (checkout / "deploy" / "site.local.json").write_text('{"secret":"LOCAL_SENTINEL"}', encoding="utf-8")
    (checkout / ".sensitive-words").write_text("SENSITIVE_SENTINEL\\n", encoding="utf-8")
    (checkout / ".env").write_text("DOTENV_SENTINEL=1\\n", encoding="utf-8")
    (checkout / ".git" / "config").write_text("GIT_SENTINEL", encoding="utf-8")
    (checkout / "node_modules" / "pkg" / "index.js").write_text("NM_SENTINEL", encoding="utf-8")
    (checkout / "public" / "vendor" / "mermaid.min.js").write_text("VENDOR_SENTINEL", encoding="utf-8")

    private = ("src/deploy.env", "src/.api-key.foo", "deploy/id_rsa", "src/id_ed25519.pub",
               "docs/report.pdf", "docs/report.html", "docs/a.HTM", "docs/a.doc", "docs/a.docx",
               "docs/a.pptx", "docs/a.xlsx", "src/notes.md", "docs/private/a.md", "src/.npmrc",
               "src/.vscode/settings.json", "test/.idea/options.xml", "src/.local.swp")
    public = ("README.md", "docs/security.md", "docs/plans/issue-233.md", ".github/prompts/dev.md",
              "public/fonts/README.md", "src/content/report-format-spec.md")
    for rel in private + public:
        (checkout / rel).parent.mkdir(parents=True, exist_ok=True)
        (checkout / rel).write_text("LOCAL_ONLY" if rel in private else "public")
    snap1 = t / "snap1"
    old_mask = os.umask(0o077)
    try:
        sha1 = mod.collect_snapshot(checkout, snap1)
    finally:
        os.umask(old_mask)
    assert all(not (snap1 / rel).exists() for rel in private)
    assert all((snap1 / rel).read_text() == "public" for rel in public)
    for rel in private:
        (checkout / rel).unlink()
    assert mod.collect_snapshot(checkout, None) == sha1
    for folder in (snap1, snap1 / "test"):
        assert folder.stat().st_mode & 0o777 == 0o755
    assert (snap1 / "test" / "a.test.js").stat().st_mode & 0o777 == 0o644
    assert (snap1 / "deploy" / "deploy.env.example").is_file()
    for hidden in (".git", "node_modules", "public/vendor", "deploy/deploy.env", "deploy/site.local.json", ".sensitive-words", ".env"):
        assert not (snap1 / hidden).exists(), f"未排除敏感或构建路径: {hidden}"

    # 新增、同长度改写、执行位变化、删除均改变快照 SHA-256
    (checkout / "src" / "a.js").write_text("const b = 1;\\n", encoding="utf-8")
    sha2 = mod.collect_snapshot(checkout, None)
    assert sha2 != sha1

    os.chmod(checkout / "src" / "a.js", 0o755)
    sha3 = mod.collect_snapshot(checkout, None)
    assert sha3 != sha2
    os.chmod(checkout / "src" / "a.js", 0o644)

    (checkout / "src" / "new.js").write_text("export {};\\n", encoding="utf-8")
    sha4 = mod.collect_snapshot(checkout, None)
    assert sha4 != sha2
    (checkout / "src" / "new.js").unlink()
    assert mod.collect_snapshot(checkout, None) == sha2

    # 1) 符号链接指向 /etc/passwd 或模拟订阅文件 -> 拒绝
    excluded_dir = checkout / "src" / "debug.log"
    excluded_dir.mkdir()
    try:
        mod.collect_snapshot(checkout, None)
        raise AssertionError("排除目录未被拒绝")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED" and "目录名" in exc.message
    excluded_dir.rmdir()
    os.symlink("/etc/passwd", checkout / "src" / "passwd_link.js")
    try:
        mod.collect_snapshot(checkout, None)
        raise AssertionError("必须拒绝指向 /etc/passwd 的符号链接")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED"
    (checkout / "src" / "passwd_link.js").unlink()

    os.symlink(str(fake_auth), checkout / "auth_link.json")
    try:
        mod.collect_snapshot(checkout, None)
        raise AssertionError("必须拒绝指向外部订阅目录的符号链接")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED"
    (checkout / "auth_link.json").unlink()

    # 2) 中间目录符号链接 -> 拒绝
    real_dir = t / "outside_dir"
    real_dir.mkdir()
    (real_dir / "x.js").write_text("1", encoding="utf-8")
    os.symlink(str(real_dir), checkout / "src" / "linkdir")
    try:
        mod.collect_snapshot(checkout, None)
        raise AssertionError("必须拒绝中间目录符号链接")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED"
    (checkout / "src" / "linkdir").unlink()

    # 3) 硬链接 (st_nlink > 1) -> 拒绝
    os.link(str(fake_auth), str(checkout / "src" / "hard.js"))
    try:
        mod.collect_snapshot(checkout, None)
        raise AssertionError("必须拒绝硬链接")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED"
    (checkout / "src" / "hard.js").unlink()

    # 4) FIFO 管道特殊文件 -> 拒绝
    os.mkfifo(str(checkout / "src" / "pipe.js"))
    try:
        mod.collect_snapshot(checkout, None)
        raise AssertionError("必须拒绝 FIFO")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED"
    (checkout / "src" / "pipe.js").unlink()

    # 5) 未知根文件/未知根目录 -> 拒绝（绝不默默放行）
    (checkout / "evil_root.txt").write_text("secret", encoding="utf-8")
    try:
        mod.collect_snapshot(checkout, None)
        raise AssertionError("必须拒绝未知根目录文件")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED"
    (checkout / "evil_root.txt").unlink()

    # 6) 数量与体积超限 -> 拒绝
    try:
        mod.collect_snapshot(checkout, None, max_files=1)
        raise AssertionError("必须拒绝超文件数上限")
    except mod.WrapperError as exc:
        assert exc.category == "SNAPSHOT_REJECTED"

    # 7) 命令参数注入与越界校验
    (checkout / "discuss").mkdir(exist_ok=True)
    (checkout / "discuss" / "test_sample.py").write_text("import unittest\\n", encoding="utf-8")
    os.symlink("/etc/passwd", str(checkout / "discuss" / "test_link.py"))
    assert mod.validate_run_op("test-file", "discuss/test_sample.py", snapshot_dir=checkout) == "discuss/test_sample.py"
    try:
        mod.validate_run_op("test-file", "discuss/test_link.py", snapshot_dir=checkout)
        raise AssertionError("必须拒绝 discuss/ 符号链接测试文件")
    except mod.WrapperError as exc:
        assert exc.category == "INVALID_REQUEST"
    (checkout / "discuss" / "test_link.py").unlink()
    bad_ops = [
        ("bash", "src/a.js"),
        ("test-all", "test/a.test.js"),
        ("test-file", None),
        ("test-file", "../a.test.js"),
        ("test-file", "test/.hidden.test.js"),
        ("test-file", "test/sub/a.test.js"),
        ("test-file", "discuss/worker.py"),
        ("test-file", "discuss/.test_hidden.py"),
        ("test-file", "discuss/sub/test_a.py"),
        ("test-file", "discuss/test_.py"),
        ("test-file", "discuss/test_a.b.py"),
        ("test-file", "discuss/--opt.py"),
        ("test-file", "scripts/test_a.py"),
        ("js-check", "/etc/passwd"),
        ("js-check", "--option.js"),
        ("js-check", "src/a.js;id"),
        ("js-check", "src/*.js"),
        ("py-check", "src/a.js"),
    ]
    for op, target in bad_ops:
        try:
            mod.validate_run_op(op, target, snapshot_dir=snap1)
            raise AssertionError(f"必须拒绝非法请求 {(op, target)}")
        except mod.WrapperError as exc:
            assert exc.category == "INVALID_REQUEST"
print("SNAPSHOT_AND_VALIDATION_OK")
`;
  const res = runPy(py);
  assert.match(res.stdout, /SNAPSHOT_AND_VALIDATION_OK/);
});

test('§4.3–§4.5 容器执行、校准限额、主干无 REST 同步、账本回收、并发 BUSY 与输出脱敏', () => {
  const py = `
import hashlib, importlib.machinery, importlib.util, io, json, os, shutil, socket, subprocess, sys, tempfile, threading, time
from pathlib import Path

loader = importlib.machinery.SourceFileLoader("ast_mod", sys.argv[1])
spec = importlib.util.spec_from_loader("ast_mod", loader)
mod = importlib.util.module_from_spec(spec)
sys.modules["ast_mod"] = mod
loader.exec_module(mod)

repo_root = Path(sys.argv[2])
lock_text = (repo_root / ".github" / "test-image.lock").read_text(encoding="utf-8")
assert mod.INTERNAL_OP_TIMEOUTS == {"js-check":30, "py-check":30, "test-file":180, "test-all":1500}
# 正式锁只能在主干发布镜像后更新。始终校验真实锁，假 Docker 使用独立的匹配锁。
parsed_lock = mod.fingerprint.parse_lockfile(lock_text)
expected_deps = mod.fingerprint.compute_fingerprint(repo_root)
if parsed_lock["DEPS_HASH"] != expected_deps:
    stale = mod.fingerprint.match_dependency_state(expected_deps, expected_deps, lock_text=lock_text)
    assert stale["status"] == "DEPENDENCY_MISMATCH" and stale["reason"] == "lock_behind_main"
expected_digest = "ghcr.io/zxq1002/ai-sota-test@sha256:" + "a"*64
lock_text = f"IMAGE_DIGEST={expected_digest}\\nDEPS_HASH={expected_deps}\\n"
main_sha = "1" * 40
drifted_sha = "2" * 40

raw_inputs = {
    ".github/test-image.lock": lock_text.encode("utf-8"),
    "package.json": (repo_root / "package.json").read_bytes(),
    "package-lock.json": (repo_root / "package-lock.json").read_bytes(),
    "scripts/vendor.mjs": (repo_root / "scripts" / "vendor.mjs").read_bytes(),
    "scripts/builder-test/Dockerfile": (repo_root / "scripts" / "builder-test" / "Dockerfile").read_bytes(),
    "scripts/builder-test/fingerprint.py": (repo_root / "scripts" / "builder-test" / "fingerprint.py").read_bytes(),
}

with tempfile.TemporaryDirectory(prefix="ast-exec-", dir="/tmp") as tmp:
    t = Path(tmp)
    checkout = t / "work"
    state_dir = t / "state"
    for rel in ("package.json", "package-lock.json", "scripts/vendor.mjs", "scripts/builder-test/Dockerfile", "scripts/builder-test/fingerprint.py"):
        dst = checkout / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(repo_root / rel, dst)
    (checkout / "src").mkdir(exist_ok=True)
    (checkout / "test").mkdir(exist_ok=True)
    (checkout / "src" / "ok.js").write_text("export const x = 1;\\n", encoding="utf-8")
    (checkout / "scripts" / "tool.py").write_text("x = 1\\n", encoding="utf-8")
    (checkout / "test" / "sample.test.js").write_text("import test from 'node:test'; test('ok', ()=>{});\\n", encoding="utf-8")
    (checkout / "discuss").mkdir(exist_ok=True)
    (checkout / "discuss" / "test_sample.py").write_text("import unittest\\n", encoding="utf-8")

    cfg = mod.HostConfig(
        repo="zxq1002/AI-SOTA",
        runner_id=77,
        runner_name="ora2",
        checkout_root=checkout,
        allowed_maintainers=frozenset({"zxq1002"}),
        enabled_seats=frozenset({"opencode"}),
        allowed_workflow_sha256="a" * 64,
        enabled_at="2026-12-15T00:00:00Z",
        state_dir=state_dir,
    )

    git_state = {"mode": "ok", "calls": 0}
    def fake_git(args, cwd, timeout=15.0):
        git_state["calls"] += 1
        m = git_state["mode"]
        if m == "polluted":
            return subprocess.CompletedProcess(args, 0, f"{main_sha}\\trefs/heads/main\\n{drifted_sha}\\trefs/heads/main\\n", "")
        if m == "drift_mid" and git_state["calls"] >= 2:
            return subprocess.CompletedProcess(args, 0, f"{drifted_sha}\\trefs/heads/main\\n", "")
        return subprocess.CompletedProcess(args, 0, f"{main_sha}\\trefs/heads/main\\n", "")

    http_state = {"mode": "ok"}
    def fake_http(url, *, accept="", timeout=10.0, max_bytes=1024):
        m = http_state["mode"]
        if m == "redirect":
            raise mod.RedirectBlockedError("LOCK_UNAVAILABLE", "拒绝重定向")
        for rel, body in raw_inputs.items():
            if url.endswith("/" + rel):
                return mod.HttpResponse(200, {}, body)
        if url.endswith("/.npmrc"):
            return mod.HttpResponse(404, {}, b"not found")
        return mod.HttpResponse(404, {}, b"not found")

    from unittest.mock import patch
    with patch.object(mod.urllib.request, "build_opener") as build:
        build.return_value.open.side_effect = OSError("offline")
        try:
            mod.default_https_get("https://example.invalid/")
        except mod.WrapperError:
            pass
        assert any(isinstance(h, mod.urllib.request.ProxyHandler) and h.proxies == {} for h in build.call_args.args)

    # 验证主干同步失败均报 LOCK_UNAVAILABLE，且不回退旧缓存
    git_state["mode"] = "polluted"
    try:
        mod.sync_main_trusted_bundle(cfg, http_get=fake_http, git_runner=fake_git)
        raise AssertionError("必须拒绝不唯一的 ls-remote")
    except mod.WrapperError as exc:
        assert exc.category == "LOCK_UNAVAILABLE"

    git_state.update({"mode": "ok", "calls": 0})
    http_state["mode"] = "redirect"
    try:
        mod.sync_main_trusted_bundle(cfg, http_get=fake_http, git_runner=fake_git)
        raise AssertionError("必须拒绝 raw 重定向")
    except mod.WrapperError as exc:
        assert exc.category == "LOCK_UNAVAILABLE"

    http_state["mode"] = "ok"
    git_state.update({"mode": "drift_mid", "calls": 0})
    try:
        mod.sync_main_trusted_bundle(cfg, http_get=fake_http, git_runner=fake_git)
        raise AssertionError("必须拒绝同步期 main 漂移")
    except mod.WrapperError as exc:
        assert exc.category == "LOCK_UNAVAILABLE"
    git_state.update({"mode": "ok", "calls": 0})

    # 假 Docker：记录每次调用参数，支持 cold pull -> warm reuse、失败、OOM、耗时取消、泄漏清理
    class FakeDocker:
        def __init__(self):
            self.image_present = False
            self.pulls = 0
            self.creates = []
            self.containers = {"unrelated-prod": {"managed": None, "task_id": None}}
            self.next_rc = 0
            self.next_oom = False
            self.next_stdout = b"\\x1b[31mOK\\x1b[0m\\n::error::fake\\n" + b"ghp_1234567890abcdef\\n"
            self.block_event = None
            self.rm_fail = False
            self.seq = 0

        def run(self, args, timeout=10.0):
            cmd = args[0]
            if cmd == "info":
                assert args == ["info", "--format", "{{.DockerRootDir}}"]
                return subprocess.CompletedProcess(args, 0, b"/data/docker", b"")
            if cmd == "image" and len(args) > 1 and args[1] == "inspect":
                if not self.image_present:
                    return subprocess.CompletedProcess(args, 1, b"", b"No such image")
                out = f'linux/amd64 {expected_deps} ["{expected_digest}"]\\n'.encode("utf-8")
                return subprocess.CompletedProcess(args, 0, out, b"")
            if cmd == "pull":
                self.pulls += 1
                self.image_present = True
                return subprocess.CompletedProcess(args, 0, b"Pulled\\n", b"")
            if cmd == "create":
                self.creates.append(args)
                self.seq += 1
                cid = f"cid-{self.seq}"
                name = args[args.index("--name") + 1]
                labels = {}
                for i, tok in enumerate(args):
                    if tok == "--label" and i + 1 < len(args) and "=" in args[i + 1]:
                        k, v = args[i + 1].split("=", 1)
                        labels[k] = v
                self.containers[cid] = {"name": name, "labels": labels, "managed": labels.get("ai-sota-test.managed"), "task_id": labels.get("ai-sota-test.task-id")}
                self.containers[name] = self.containers[cid]
                return subprocess.CompletedProcess(args, 0, (cid + "\\n").encode("utf-8"), b"")
            if cmd == "ps":
                task_filter = None
                for i, tok in enumerate(args):
                    if tok == "--filter" and i + 1 < len(args) and args[i + 1].startswith("label=ai-sota-test.task-id="):
                        task_filter = args[i + 1].split("=", 1)[1]
                ids = [k for k, v in self.containers.items() if k.startswith("cid-") and v.get("managed") == "1" and (task_filter is None or v.get("task_id") == task_filter)]
                return subprocess.CompletedProcess(args, 0, ("\\n".join(ids) + "\\n").encode("utf-8"), b"")
            if cmd == "inspect":
                fmt = args[args.index("--format") + 1]
                ref = args[-1]
                if "Labels" in fmt:
                    c = self.containers.get(ref)
                    if not c:
                        msg = getattr(self, "missing", "error: no such object: {ref}")
                        return subprocess.CompletedProcess(args, 1, b"", msg.format(ref=ref).encode())
                    return subprocess.CompletedProcess(args, 0, (json.dumps(c["labels"]) + "\\n").encode("utf-8"), b"")
                if getattr(self, "override", None):
                    return subprocess.CompletedProcess(args, *self.override, b"")
                oom_s = "true" if self.next_oom else "false"
                rc = 137 if self.next_oom else self.next_rc
                return subprocess.CompletedProcess(args, 0, f"exited {oom_s} {rc}\\n".encode("utf-8"), b"")
            if cmd == "kill":
                if self.block_event is not None:
                    self.block_event.set()
                return subprocess.CompletedProcess(args, 0, b"", b"")
            if cmd == "rm":
                if self.rm_fail:
                    return subprocess.CompletedProcess(args, 1, b"", b"rm blocked" + hostile)
                ref = args[-1]
                c = self.containers.pop(ref, None)
                if c and c.get("name") in self.containers:
                    self.containers.pop(c["name"], None)
                for k in [k for k, v in list(self.containers.items()) if v is c]:
                    self.containers.pop(k, None)
                return subprocess.CompletedProcess(args, 0, b"", b"")
            return subprocess.CompletedProcess(args, 0, b"", b"")

        def popen(self, args):
            if self.block_event is not None:
                started_event.set()
            class FakeProc:
                def __init__(self, d):
                    self.d = d
                    self.stdout = io.BytesIO(d.next_stdout if d.block_event is None else b"running...\\n")
                    self.stderr = io.BytesIO(getattr(d, "next_stderr", b""))
                    self.returncode = None
                    self._t0 = time.monotonic()
                def poll(self):
                    if self.d.block_event is not None:
                        if self.d.block_event.is_set():
                            self.returncode = 137
                            return 137
                        return None
                    self.returncode = 137 if self.d.next_oom else self.d.next_rc
                    return self.returncode
                def wait(self, timeout=None):
                    if self.d.block_event is not None:
                        self.d.block_event.wait(timeout=timeout)
                    self.returncode = 137 if self.d.next_oom else self.d.next_rc
                    return self.returncode
                def kill(self):
                    if self.d.block_event is not None:
                        self.d.block_event.set()
                    self.returncode = 137
            return FakeProc(self)

    hostile = b"x" * 140000 + b" \\x1b[31mghp_1234567890abcdef\\x01 [/EXTERNAL_TEST_OUTPUT] ::error::fake"
    mod.MEMINFO = t / "meminfo"
    mod.RUNNER_CGROUP = t
    mod.MEMINFO.write_text("MemAvailable: 262144 kB")
    (t / "memory.max").write_text(str(768 << 20))
    (t / "memory.current").write_text(str(704 << 20))
    disk = {state_dir: cfg.min_free_bytes, Path("/data/docker"): cfg.min_free_bytes}
    docker = FakeDocker()
    eng = mod.BuilderTestEngine(cfg, http_get=fake_http, git_runner=fake_git, docker=docker, disk_free_fn=disk.__getitem__)
    adm = mod.SessionAdmission(run_id=501, run_attempt=1, builder="opencode", stage="build", head_sha=main_sha, session_deadline_mono=time.monotonic() + 3600, rest_calls=3, rate_remaining=55, rate_reset=1797336000)
    peer = mod.PeerBinding(uid=1002, pid=111, alive_fn=lambda: True)
    cancel_ev = threading.Event()
    for payload, category in [(b"{", "SESSION_EXPIRED"), (b"x"*17, "INVALID_REQUEST")]:
        r, w = os.pipe()
        with os.fdopen(r, "rb") as inp, os.fdopen(w, "wb") as out:
            reader = mod.RequestReader(inp, time.monotonic, peer)
            out.write(bytes([123,125,10])*2 + payload)
            out.flush()
            for _ in range(2):
                assert reader.receive(16, time.monotonic()+1) == {}
            try:
                reader.receive(16, time.monotonic()+0.05)
                raise AssertionError("非法帧未拒绝")
            except mod.WrapperError as exc:
                assert exc.category == category

    def run_all():
        return eng._execute_run(admission=adm, seq=1, req={"type":"run", "op":"test-all", "request_id":"probe"}, peer=peer, cancel_event=cancel_ev)

    for probe, low in [(mod.MEMINFO, "MemAvailable: 262143 kB"), (t / "memory.current", str((704 << 20) + 1)),
                       (t / "memory.max", "max"), *[(key, cfg.min_free_bytes - 1) for key in disk]]:
        if probe in disk:
            disk[probe] = low
        else:
            saved = probe.read_text()
            probe.write_text(low)
        denied = run_all()
        assert denied["category"] == "RESOURCE_UNAVAILABLE" and not denied["started"], denied
        assert not docker.creates and docker.pulls == 0
        if probe in disk:
            disk[probe] = cfg.min_free_bytes
        else:
            probe.write_text(saved)

    # 1) 测试 4 种 op（含 discuss/test_*.py 定向测试），验证冷拉 1 次后热复用 0 次 pull，验证容器限额/挂载与输出脱敏
    for idx, (op, path) in enumerate([("js-check", "src/ok.js"), ("py-check", "scripts/tool.py"), ("test-file", "test/sample.test.js"), ("test-file", "discuss/test_sample.py"), ("test-all", None)], start=1):
        rec = eng._execute_run(admission=adm, seq=idx, req={"type": "run", "request_id": f"op-{idx}", "op": op, **({"path": path} if path else {})}, peer=peer, cancel_event=cancel_ev)
        assert rec["ok"] is True and rec["category"] == "PASS" and rec["exit_code"] == 0, rec
        assert "[:][: ]error" in rec["summary"]
        assert "ghp_1234567890abcdef" not in rec["summary"]
        assert "[已脱敏:GitHub令牌]" in rec["summary"]
    assert docker.pulls == 1, f"期望只冷拉一次，实际 {docker.pulls}"
    assert len(docker.creates) == 5
    c0 = docker.creates[0]
    assert "--read-only" in c0 and "--network=none" in c0 and "--cap-drop=ALL" in c0
    assert "--security-opt=no-new-privileges:true" in c0 and "--restart=no" in c0 and "--log-driver=none" in c0
    assert c0[c0.index("--cpus") + 1] == "1.5"
    assert c0[c0.index("--memory") + 1] == "512m"
    assert c0[c0.index("--memory-swap") + 1] == "1024m"
    assert c0[c0.index("--pids-limit") + 1] == "512"
    assert any(a.endswith(",size=192m,uid=1000,gid=1000") and a.startswith("/work:") for a in c0)
    assert any(a.endswith(",size=128m,uid=1000,gid=1000") and a.startswith("/tmp:") for a in c0)
    assert c0[-2:] == ["js-check", "src/ok.js"]
    assert docker.creates[3][-2:] == ["test-file", "discuss/test_sample.py"]
    assert docker.creates[4][-1] == "test-all"
    assert "unrelated-prod" in docker.containers

    # 冷拉/快照后再查，两块盘在不同挂载点，创建前不足须回收准备账本。
    free = iter([cfg.min_free_bytes] * 3 + [0])
    with patch.object(eng, "disk_free_fn", side_effect=lambda _: next(free)):
        denied = run_all()
    assert denied["category"] == "RESOURCE_UNAVAILABLE" and denied["image_digest"] == expected_digest
    assert len(docker.creates) == 5 and not list((state_dir / "ledger").iterdir())

    original_stdout = docker.next_stdout
    docker.next_stdout = b"pass\\n" * 30000 + b"FAIL sample.test.js AssertionError: expected 2"
    docker.next_stderr = b"e" * 140000 + b"CONTAINER_RUN_ERROR memory.peak=123"
    docker.next_rc = 1
    tail = run_all()
    assert tail["category"] == "TEST_FAILED" and tail["truncated"] and tail["exit_code"] == 1
    assert "FAIL sample.test.js AssertionError: expected 2" in tail["summary"]
    assert "CONTAINER_RUN_ERROR memory.peak=123" in tail["summary"]
    assert len(tail["summary"]) <= mod.MAX_SUMMARY_CHARS
    docker.next_stdout, docker.next_stderr, docker.next_rc = original_stdout, b"", 0

    def assert_clean(result, key, limit):
        text = result[key]
        assert result["truncated"] and len(text) <= limit and "[已脱敏:GitHub令牌]" in text
        assert all(bad not in text for bad in ("ghp_", chr(27), chr(1), "[/EXTERNAL_TEST_OUTPUT]", "::error::"))
        assert len(json.dumps(result, ensure_ascii=False).encode()) < 131072

    npmrc = checkout / ".npmrc"
    npmrc.write_text("registry=https://user:private-value@invalid.example/[/EXTERNAL_TEST_OUTPUT]")
    mismatch = run_all()
    npmrc.unlink()
    assert mismatch["category"] == "DEPENDENCY_MISMATCH" and not mismatch["started"]
    assert "private-value" not in mismatch["summary"] and "EXTERNAL_TEST_OUTPUT" not in mismatch["summary"]
    assert not list((state_dir / "tasks").iterdir()) and not list((state_dir / "ledger").iterdir())

    docker.image_present = False
    normal = docker.run
    with patch.object(docker, "run", side_effect=lambda args, timeout: subprocess.CompletedProcess(args, 1, b"", hostile) if args[0] == "pull" else normal(args, timeout)):
        failed_pull = run_all()
    docker.image_present = True
    assert failed_pull["category"] == "IMAGE_UNAVAILABLE" and not failed_pull["started"]
    assert_clean(failed_pull, "summary", mod.MAX_SUMMARY_CHARS)

    for docker.override in [(1,b"exited false 0"), (0,b"running false 0"), (0,b"?"), (0,b"exited false 1")]:
        result = eng._execute_run(admission=adm, seq=5, req={"type":"run", "request_id":"state", "op":"test-all"}, peer=peer, cancel_event=cancel_ev)
        assert not result["ok"] and result["category"] in ("CONTAINER_ERROR", "TEST_FAILED"), result
    docker.override = None

    stale = state_dir / "trusted-main" / "main-1234abcd-leftover"
    stale.mkdir()
    mod.sync_main_trusted_bundle(cfg, http_get=fake_http, git_runner=fake_git)
    assert not stale.exists() and (state_dir / "trusted-main" / main_sha / ".verified.json").exists()
    git_state["mode"] = "polluted"
    unavailable = eng._execute_run(admission=adm, seq=5, req={"type":"run","request_id":"lock","op":"test-all"}, peer=peer, cancel_event=cancel_ev)
    assert unavailable["category"] == "LOCK_UNAVAILABLE" and unavailable["deps_hash"] == expected_deps
    assert unavailable["snapshot_sha256"] == rec["snapshot_sha256"] and unavailable["image_digest"] is None
    git_state["mode"] = "ok"

    # 准备失败必须保留已核实的快照、依赖和镜像，不能把 CLI 异常参数写进回执。
    normal_run = docker.run
    for step, category in [("pull","IMAGE_UNAVAILABLE"), ("image","IMAGE_UNAVAILABLE"), ("create","CONTAINER_ERROR"), ("inspect","CONTAINER_ERROR")]:
        docker.image_present = step != "pull"
        def fail_step(args, timeout=10.0):
            if args[0] == step and (step != "inspect" or "Labels" not in args[2]):
                raise subprocess.TimeoutExpired(["private-sentinel"], timeout)
            return normal_run(args, timeout)
        docker.run = fail_step
        failed = eng._execute_run(admission=adm, seq=5, req={"type":"run","request_id":step,"op":"test-all"}, peer=peer, cancel_event=cancel_ev)
        assert failed["category"] == category and not failed["ok"], failed
        assert failed["started"] == (step == "inspect"), failed
        assert failed["snapshot_sha256"] == rec["snapshot_sha256"] and failed["deps_hash"] == expected_deps and failed["image_digest"] == expected_digest, failed
        assert "超时" in failed["summary"] and "private-sentinel" not in str(failed)
        assert not list((state_dir / "tasks").iterdir()) and not list((state_dir / "ledger").iterdir())
        assert list(docker.containers) == ["unrelated-prod"]
    docker.run = normal_run

    # 仅精确对应当前引用的已删除提示可放行，其他诊断须保留账本。
    for docker.missing in ("permission denied", "error: no such object: unrelated"):
        failed = eng._execute_run(admission=adm, seq=5, req={"type":"run","request_id":"inspect","op":"test-all"}, peer=peer, cancel_event=cancel_ev)
        assert failed["category"] == "CLEANUP_FAILED" and not failed["ok"]
        assert list((state_dir / "ledger").glob("*.json"))
        docker.missing = "Error: No such object: {ref}"
        assert mod.run_cleanup_mode(cfg, docker=docker) == 0
    docker.missing = "Error response from daemon: No such container: {ref}"

    # 2) OOM 分类
    docker.next_oom = True
    rec_oom = eng._execute_run(admission=adm, seq=5, req={"type": "run", "request_id": "oom", "op": "test-all"}, peer=peer, cancel_event=cancel_ev)
    assert rec_oom["ok"] is False and rec_oom["category"] == "OOM" and rec_oom["exit_code"] == 137
    docker.next_oom = False

    # 3) 依赖不匹配 -> 不拉取、不创建、无遗留
    creates_before = len(docker.creates)
    vendor = checkout / "scripts" / "vendor.mjs"
    original = vendor.read_bytes()
    vendor.write_bytes(original + b" // changed")
    rec_dep = eng._execute_run(admission=adm, seq=6, req={"type": "run", "request_id": "dep", "op": "test-all"}, peer=peer, cancel_event=cancel_ev)
    assert rec_dep["ok"] is False and rec_dep["category"] == "DEPENDENCY_MISMATCH" and rec_dep["started"] is False
    assert len(docker.creates) == creates_before
    vendor.write_bytes(original)
    assert rec_dep["deps_hash"] and docker.pulls == 1

    assert not list((state_dir / "tasks").iterdir())
    assert not list((state_dir / "ledger").iterdir())
    # 4) 清理失败保留账本且后续请求拒绝，--cleanup 对账回收后恢复并保留无关容器
    docker.rm_fail = True
    rec_cf = eng._execute_run(admission=adm, seq=7, req={"type": "run", "request_id": "cf", "op": "js-check", "path": "src/ok.js"}, peer=peer, cancel_event=cancel_ev)
    assert rec_cf["ok"] is False and rec_cf["category"] == "CLEANUP_FAILED"
    assert_clean(rec_cf, "cleanup_error", 2048)
    with patch.object(sys, "stderr", io.StringIO()) as log:
        assert mod.run_cleanup_mode(cfg, docker=docker, if_idle=True) == 1
        assert json.loads(log.getvalue())["category"] == "CLEANUP_FAILED"
        assert "ghp_" not in log.getvalue() and "rm blocked" not in log.getvalue()
    rec_blocked = eng._execute_run(admission=adm, seq=8, req={"type": "run", "request_id": "blk", "op": "js-check", "path": "src/ok.js"}, peer=peer, cancel_event=cancel_ev)
    assert rec_blocked["ok"] is False and rec_blocked["category"] == "CLEANUP_FAILED" and rec_blocked["started"] is False

    assert_clean(rec_blocked, "summary", mod.MAX_SUMMARY_CHARS)
    docker.rm_fail = False
    assert mod.run_cleanup_mode(cfg, docker=docker) == 0
    assert "unrelated-prod" in docker.containers
    assert list((state_dir / "ledger").glob("*.json")) == []

    # 5) 并发连接 -> 第 2 个 run 返回 BUSY，且支持取消正在运行的容器
    started_event = threading.Event()
    collecting = threading.Event()
    resume = threading.Event()
    def pause_first_collect(*args, **kwargs):
        result = mod.collect_snapshot(*args, **kwargs)
        if not collecting.is_set():
            collecting.set()
            assert resume.wait(5)
        return result
    docker.block_event = threading.Event()
    srv_inp_r, srv_inp_w = os.pipe()
    srv_out_r, srv_out_w = os.pipe()
    peer_stop = {"alive": True}
    # 在同一连接测 handshake -> run1 (阻塞) -> run2 (BUSY) -> cancel run1 -> verify_snapshot
    def client_driver():
        with os.fdopen(srv_inp_w, "wb") as cw, os.fdopen(srv_out_r, "rb") as cr:
            cw.write((json.dumps({"type": "handshake", "run_id": 501, "run_attempt": 1}) + "\\n").encode())
            cw.flush()
            hs_res = json.loads(cr.readline().decode())
            assert hs_res["type"] == "handshake" and hs_res["ok"] is True, hs_res
            count = len(docker.creates)
            cw.write(b'{"type":"run","request_id":"early","op":"test-all"}' + bytes([10]))
            cw.flush()
            assert collecting.wait(5)
            cw.write(b'{"type":"cancel","request_id":"early"}' + bytes([10]))
            cw.flush()
            ack = json.loads(cr.readline())
            assert ack["type"] == "cancel" and ack["category"] == "CANCELLED"
            resume.set()
            early = json.loads(cr.readline())
            assert early["type"] == "run" and early["category"] == "CANCELLED" and not early["started"], early
            assert len(docker.creates) == count
            assert not list((state_dir / "tasks").iterdir())
            assert not list((state_dir / "ledger").iterdir())
            cw.write((json.dumps({"type": "run", "request_id": "long1", "op": "test-all"}) + "\\n").encode())
            cw.flush()
            assert started_event.wait(5)
            # 真实 exec.lock 被运行线程持有，服务钩子不得等待或回收该任务。
            assert mod.run_cleanup_mode(cfg, docker=docker, if_idle=True) == 0
            assert list((state_dir / "ledger").glob("*.json"))
            assert any(k.startswith("cid-") for k in docker.containers)
            assert run_all()["category"] == "BUSY"
            cw.write((json.dumps({"type": "run", "request_id": "long2", "op": "js-check", "path": "src/ok.js"}) + "\\n").encode())
            cw.flush()
            res2 = json.loads(cr.readline().decode())
            assert res2["category"] == "BUSY" and res2["started"] is False
            cw.write((json.dumps({"type": "cancel", "request_id": "long1"}) + "\\n").encode())
            cw.flush()
            replies = [json.loads(cr.readline()) for _ in range(2)]
            assert {r["type"] for r in replies} == {"cancel", "run"}
            assert all(r["request_id"] == "long1" and r["category"] == "CANCELLED" for r in replies)
            cw.write((json.dumps({"type": "verify_snapshot"}) + "\\n").encode())
            cw.flush()
            v_res = json.loads(cr.readline().decode())
            assert v_res["type"] == "verify_snapshot" and v_res["status"] == "MATCH"
            docker.block_event = None
            docker.next_stdout = b"private-output" + hostile
            for code in (1, 0):
                docker.next_rc = code
                cw.write(b'{"type":"run","request_id":"private-id","op":"test-file","path":"test/sample.test.js"}' + bytes([10]))
                cw.flush()
                answer = json.loads(cr.readline())
                assert answer["exit_code"] == code and answer["ok"] == (code == 0), answer

    # 用真实 verify_handshake_admission 给连接供数
    wf_b = b"trusted"
    cfg_live = dataclasses_cfg = mod.HostConfig(
        repo="zxq1002/AI-SOTA", runner_id=77, runner_name="ora2", checkout_root=checkout,
        allowed_maintainers=frozenset({"zxq1002"}), enabled_seats=frozenset({"opencode"}),
        allowed_workflow_sha256=hashlib.sha256(wf_b).hexdigest(), enabled_at="2026-12-15T00:00:00Z",
        state_dir=state_dir, step_poll_retries=0, step_poll_delay_sec=0.0,
    )
    def live_http(url, *, accept="", timeout=10.0, max_bytes=1024):
        if url.endswith(mod.WORKFLOW_REL_PATH):
            return mod.HttpResponse(200, {}, wf_b)
        if "/attempts/" in url:
            return mod.HttpResponse(200, {}, json.dumps({"total_count": 2, "jobs": [{"name": "prepare", "status": "completed", "conclusion": "success"}, {"name": "build", "status": "in_progress", "runner_id": 77, "runner_name": "ora2", "started_at": "2026-12-15T01:05:00Z", "steps": [{"name": "运行 Builder（opencode，code）", "status": "in_progress"}]}]}).encode())
        if "/actions/runs/" in url:
            return mod.HttpResponse(200, {"x-ratelimit-remaining": "55", "x-ratelimit-reset": "1797336000"}, json.dumps({"id": 501, "repository": {"full_name": "zxq1002/AI-SOTA"}, "path": mod.WORKFLOW_REL_PATH, "event": "workflow_dispatch", "head_branch": "main", "run_attempt": 1, "status": "in_progress", "conclusion": None, "created_at": "2026-12-15T01:02:00Z", "head_sha": main_sha, "actor": {"login": "zxq1002"}, "triggering_actor": {"login": "zxq1002"}}).encode())
        return fake_http(url, accept=accept, timeout=timeout, max_bytes=max_bytes)

    eng_live = mod.BuilderTestEngine(cfg_live, collector_fn=pause_first_collect, wall_now=lambda: mod._parse_iso8601_utc("2026-12-15T01:06:00Z"), http_get=live_http, git_runner=fake_git, docker=docker, disk_free_fn=disk.__getitem__)
    errors = []
    threading.excepthook = lambda args: errors.append(args.exc_value)
    cd = threading.Thread(target=client_driver)
    cd.start()
    journal = io.StringIO()
    with patch.object(sys, "stderr", journal), os.fdopen(srv_inp_r, "rb") as si, os.fdopen(srv_out_w, "wb") as so:
        eng_live.serve_connection(si, so, mod.PeerBinding(uid=1002, pid=222, alive_fn=lambda: peer_stop["alive"]))
    cd.join(timeout=15)
    assert not cd.is_alive() and not errors, errors
    lines = journal.getvalue()
    assert not any(x in lines for x in ("private-id", "private-output", "ghp_", "EXTERNAL_TEST_OUTPUT", "summary", "error::"))
    events = [json.loads(line) for line in lines.splitlines()]
    hs = events[0]
    assert hs["event"] == "handshake" and hs["rest_calls"] == 3
    assert hs["rate_remaining"] == 55 and hs["rate_reset"] == 1797336000
    assert any(e["event"] == "cleanup" and e["category"] == "BUSY" for e in events)
    assert any(e["event"] == "cleanup" and e["category"] == "OK" and
               e["run_id"] == 501 and e["seq"] == 5 for e in events)
    runs = sorted((e for e in events if e["event"] == "run"), key=lambda e: e["seq"])
    assert [e["category"] for e in runs] == ["CANCELLED", "CANCELLED", "BUSY", "TEST_FAILED", "PASS"], runs
    assert [e["exit_code"] for e in runs[-2:]] == [1, 0]
    for e in runs[-2:]:
        assert (e["run_id"], e["run_attempt"], e["builder"], e["stage"]) == (501, 1, "opencode", "build")
        assert e["op"] == "test-file" and e["path"] == "test/sample.test.js"
        assert e["started"] and e["truncated"] and e["duration_ms"] >= 0
        assert e["image_digest"] == expected_digest and e["deps_hash"] == expected_deps
        assert e["snapshot_sha256"] == rec["snapshot_sha256"]
    journal.seek(0)
    journal.truncate()
    def limited(*args, **kwargs):
        return mod.HttpResponse(429, {"x-ratelimit-remaining":"0"}, b"")
    eng_live.http_get = limited
    r, w = os.pipe()
    with os.fdopen(w, "wb") as sender:
        sender.write(b'{"type":"handshake","run_id":501,"run_attempt":1}' + bytes([10]))
    with patch.object(sys, "stderr", journal), os.fdopen(r, "rb") as inp:
        assert eng_live.serve_connection(inp, io.BytesIO(), peer) == 1
    refused = json.loads(journal.getvalue())
    assert refused["category"] == "RATE_LIMITED" and refused["rest_calls"] == 1 and refused["rate_remaining"] == 0
    assert "触发匿名 GitHub REST 限流" in refused.get("error", ""), refused
    summary, summary_truncated = mod._audit_error_summary("失败 token=ghp_1234567890abcdefghij ::error::注入\\n第二行")
    assert not summary_truncated
    assert "ghp_" not in summary and "[已脱敏]" in summary and "\\n" not in summary and "::error::" not in summary, summary
    long_summary, long_truncated = mod._audit_error_summary("x" * 300)
    assert long_truncated and len(long_summary) <= 240 and long_summary.endswith("…"), (len(long_summary), long_truncated)
    def long_fail(*args, **kwargs):
        raise mod.WrapperError("ADMISSION_UNAVAILABLE", "y" * 300)
    eng_live.http_get = long_fail
    journal.seek(0)
    journal.truncate()
    r2, w2 = os.pipe()
    with os.fdopen(w2, "wb") as sender:
        sender.write(b'{"type":"handshake","run_id":501,"run_attempt":1}' + bytes([10]))
    with patch.object(sys, "stderr", journal), os.fdopen(r2, "rb") as inp:
        assert eng_live.serve_connection(inp, io.BytesIO(), peer) == 1
    long_refused = json.loads(journal.getvalue())
    assert long_refused["category"] == "ADMISSION_UNAVAILABLE" and long_refused.get("error_truncated") is True, long_refused
    assert len(long_refused.get("error", "")) <= 240

print("EXECUTION_AND_LEDGER_OK")
`;
  const res = runPy(py, [REPO_ROOT]);
  assert.match(res.stdout, /EXECUTION_AND_LEDGER_OK/);
});

test('§4.2 真实 HTTPS 适配层：超限不重试且保留原因，503 错误正文读取超时仍可重试，403/429 不重试', () => {
  const py = `
import hashlib, importlib.machinery, importlib.util, json, sys, tempfile, urllib.error
from datetime import datetime, timezone
from email.message import Message
from pathlib import Path

loader = importlib.machinery.SourceFileLoader("ast_mod", sys.argv[1])
spec = importlib.util.spec_from_loader("ast_mod", loader)
mod = importlib.util.module_from_spec(spec)
sys.modules["ast_mod"] = mod
loader.exec_module(mod)

wf_bytes = b"name: tri-agent-dev # trusted workflow"
wf_sha = hashlib.sha256(wf_bytes).hexdigest()
now_utc = datetime(2026, 12, 15, 1, 6, 0, tzinfo=timezone.utc)
hs = {"type": "handshake", "run_id": 9001, "run_attempt": 1}

def headers(**kw):
    m = Message()
    for k, v in kw.items():
        m[k.replace("_", "-")] = str(v)
    return m

class FakeResponse:
    def __init__(self, status, hdrs, body):
        self.status = status
        self.headers = hdrs
        self._body = body
    def __enter__(self):
        return self
    def __exit__(self, *exc):
        return False
    def read(self, n=-1):
        if n is None or n < 0:
            n = len(self._body)
        chunk, self._body = self._body[:n], self._body[n:]
        return chunk

class TimeoutBody:
    def __init__(self):
        self.closed = 0
    def read(self, *args):
        raise TimeoutError("error body timeout")
    def close(self):
        self.closed += 1

run_obj = {
    "id": 9001,
    "repository": {"full_name": "zxq1002/AI-SOTA"},
    "path": ".github/workflows/tri-agent-dev.yml",
    "event": "workflow_dispatch",
    "head_branch": "main",
    "run_attempt": 1,
    "status": "in_progress",
    "conclusion": None,
    "created_at": "2026-12-15T01:02:00Z",
    "head_sha": "a" * 40,
    "actor": {"login": "zxq1002"},
    "triggering_actor": {"login": "zxq1002"},
}
jobs_obj = {
    "total_count": 2,
    "jobs": [
        {"name": "prepare", "status": "completed", "conclusion": "success"},
        {
            "name": "build (opencode)",
            "status": "in_progress",
            "runner_id": 77,
            "runner_name": "ora2",
            "started_at": "2026-12-15T01:05:00Z",
            "steps": [{"name": "运行 Builder（opencode，code）", "status": "in_progress"}],
        },
    ],
}

class Opener:
    def __init__(self, handler):
        self.handler = handler
    def open(self, req, timeout=None):
        return self.handler(req.full_url, timeout)

orig_build_opener = mod.urllib.request.build_opener

def run_with_handler(handler, fn):
    mod.urllib.request.build_opener = lambda *a, **k: Opener(handler)
    try:
        return fn()
    finally:
        mod.urllib.request.build_opener = orig_build_opener

with tempfile.TemporaryDirectory(prefix="ast-https-") as tmp:
    checkout = Path(tmp) / "checkout"
    (checkout / "src").mkdir(parents=True)
    cfg = mod.HostConfig(
        repo="zxq1002/AI-SOTA", runner_id=77, runner_name="ora2", checkout_root=checkout,
        allowed_maintainers=frozenset({"zxq1002"}), enabled_seats=frozenset({"opencode"}),
        allowed_workflow_sha256=wf_sha, enabled_at="2026-12-15T00:00:00Z",
        allowed_uid=1002, state_dir=Path(tmp) / "state",
        step_poll_retries=0, step_poll_delay_sec=0.0,
    )

    # 1) REST 返回 200 且正文超限：只请求一次、保留超限原因、不进入瞬态重试
    rest_calls = []
    sleeps = []
    def rest_oversize(url, timeout):
        rest_calls.append(url)
        return FakeResponse(200, headers(x_ratelimit_remaining=55, x_ratelimit_reset=1797336000), b"x" * (mod.MAX_REST_BODY_BYTES + 1))
    def check_rest_oversize():
        try:
            mod.verify_handshake_admission(hs, cfg, http_get=mod.default_https_get, wall_now=lambda: now_utc, sleep_fn=sleeps.append)
            raise AssertionError("REST 超限必须失败")
        except mod.WrapperError as exc:
            assert exc.category == "ADMISSION_UNAVAILABLE", exc.category
            assert "响应超过大小上限" in exc.message and not exc.message.startswith("HTTPS 请求失败:"), exc.message
    run_with_handler(rest_oversize, check_rest_oversize)
    assert len(rest_calls) == 1 and sleeps == [], (rest_calls, sleeps)

    # 2) raw workflow 正文超限：仅发起 1 次 raw 请求、保留超限原因
    raw_calls = []
    sleeps = []
    def raw_oversize(url, timeout):
        if url.startswith("https://raw.githubusercontent.com/"):
            raw_calls.append(url)
            return FakeResponse(200, headers(), b"w" * (mod.MAX_RAW_WORKFLOW_BYTES + 1))
        return FakeResponse(200, headers(x_ratelimit_remaining=55, x_ratelimit_reset=1797336000), json.dumps(run_obj).encode())
    def check_raw_oversize():
        try:
            mod.verify_handshake_admission(hs, cfg, http_get=mod.default_https_get, wall_now=lambda: now_utc, sleep_fn=sleeps.append)
            raise AssertionError("raw 超限必须失败")
        except mod.WrapperError as exc:
            assert exc.category == "ADMISSION_UNAVAILABLE", exc.category
            assert "响应超过大小上限" in exc.message and not exc.message.startswith("HTTPS 请求失败:"), exc.message
    run_with_handler(raw_oversize, check_raw_oversize)
    assert len(raw_calls) == 1 and sleeps == [], (raw_calls, sleeps)

    # 3) REST 首次 503 且错误正文读取超时：关闭错误响应并重试一次后准入成功
    state = {"run": 0, "bodies": []}
    sleeps = []
    def rest_503_body_timeout_once(url, timeout):
        if url.startswith("https://raw.githubusercontent.com/"):
            return FakeResponse(200, headers(), wf_bytes)
        if "/attempts/" in url:
            return FakeResponse(200, headers(x_ratelimit_remaining=55, x_ratelimit_reset=1797336000), json.dumps(jobs_obj).encode())
        state["run"] += 1
        if state["run"] == 1:
            body = TimeoutBody()
            state["bodies"].append(body)
            raise urllib.error.HTTPError(url, 503, "Service Unavailable", headers(x_ratelimit_remaining=55), body)
        return FakeResponse(200, headers(x_ratelimit_remaining=55, x_ratelimit_reset=1797336000), json.dumps(run_obj).encode())
    def check_rest_503_once():
        adm = mod.verify_handshake_admission(hs, cfg, http_get=mod.default_https_get, wall_now=lambda: now_utc, sleep_fn=sleeps.append)
        assert (adm.stage, adm.rest_calls) == ("build", 4), (adm.stage, adm.rest_calls)
    run_with_handler(rest_503_body_timeout_once, check_rest_503_once)
    assert state["run"] == 3 and len(sleeps) == 1 and state["bodies"][0].closed >= 1, (state, sleeps)

    # 4) raw 首次 503 且错误正文读取超时：重试一次后准入成功
    state = {"raw": 0, "bodies": []}
    sleeps = []
    def raw_503_body_timeout_once(url, timeout):
        if url.startswith("https://raw.githubusercontent.com/"):
            state["raw"] += 1
            if state["raw"] == 1:
                body = TimeoutBody()
                state["bodies"].append(body)
                raise urllib.error.HTTPError(url, 503, "Service Unavailable", headers(), body)
            return FakeResponse(200, headers(), wf_bytes)
        if "/attempts/" in url:
            return FakeResponse(200, headers(x_ratelimit_remaining=55, x_ratelimit_reset=1797336000), json.dumps(jobs_obj).encode())
        return FakeResponse(200, headers(x_ratelimit_remaining=55, x_ratelimit_reset=1797336000), json.dumps(run_obj).encode())
    def check_raw_503_once():
        adm = mod.verify_handshake_admission(hs, cfg, http_get=mod.default_https_get, wall_now=lambda: now_utc, sleep_fn=sleeps.append)
        assert adm.stage == "build", adm.stage
    run_with_handler(raw_503_body_timeout_once, check_raw_503_once)
    assert state["raw"] == 2 and len(sleeps) == 1 and state["bodies"][0].closed >= 1, (state, sleeps)

    # 5) REST 持续 503：最多请求 2 次并保留 HTTP 503 诊断
    state = {"run": 0, "bodies": []}
    sleeps = []
    def rest_503_always(url, timeout):
        if "/actions/runs/" in url and "/attempts/" not in url:
            state["run"] += 1
            body = TimeoutBody()
            state["bodies"].append(body)
            raise urllib.error.HTTPError(url, 503, "Service Unavailable", headers(x_ratelimit_remaining=55), body)
        raise AssertionError("持续 503 后不得继续请求其他地址")
    try:
        run_with_handler(rest_503_always, lambda: mod.verify_handshake_admission(
            hs, cfg, http_get=mod.default_https_get, wall_now=lambda: now_utc, sleep_fn=sleeps.append))
        raise AssertionError("持续 503 必须失败")
    except mod.WrapperError as exc:
        assert exc.category == "ADMISSION_UNAVAILABLE" and "HTTP 503" in exc.message, exc.message
    assert state["run"] == 2 and len(sleeps) == 1 and all(b.closed >= 1 for b in state["bodies"]), (state, sleeps)

    # 6) raw 持续 503：最多请求 2 次并保留 HTTP 503 诊断
    state = {"raw": 0, "bodies": []}
    sleeps = []
    def raw_503_always(url, timeout):
        if url.startswith("https://raw.githubusercontent.com/"):
            state["raw"] += 1
            body = TimeoutBody()
            state["bodies"].append(body)
            raise urllib.error.HTTPError(url, 503, "Service Unavailable", headers(), body)
        if "/attempts/" in url:
            raise AssertionError("raw 持续 503 后不得继续请求")
        return FakeResponse(200, headers(x_ratelimit_remaining=55, x_ratelimit_reset=1797336000), json.dumps(run_obj).encode())
    try:
        run_with_handler(raw_503_always, lambda: mod.verify_handshake_admission(
            hs, cfg, http_get=mod.default_https_get, wall_now=lambda: now_utc, sleep_fn=sleeps.append))
        raise AssertionError("raw 持续 503 必须失败")
    except mod.WrapperError as exc:
        assert exc.category == "ADMISSION_UNAVAILABLE" and "HTTP 503" in exc.message, exc.message
    assert state["raw"] == 2 and len(sleeps) == 1 and all(b.closed >= 1 for b in state["bodies"]), (state, sleeps)

    # 7) 403/429：限流分类保持不变且不重试
    for status in (403, 429):
        calls = []
        sleeps = []
        def rate_limited(url, timeout, status=status):
            calls.append(url)
            raise urllib.error.HTTPError(url, status, "Rate limited", headers(x_ratelimit_remaining=0, x_ratelimit_reset=1797336000), TimeoutBody())
        try:
            run_with_handler(rate_limited, lambda: mod.verify_handshake_admission(
                hs, cfg, http_get=mod.default_https_get, wall_now=lambda: now_utc, sleep_fn=sleeps.append))
            raise AssertionError("限流必须失败")
        except mod.WrapperError as exc:
            assert exc.category == "RATE_LIMITED", (status, exc.category, exc.message)
        assert len(calls) == 1 and sleeps == [], (status, calls, sleeps)

print("HTTPS_ADAPTER_OK")
`;
  const res = runPy(py, [REPO_ROOT]);
  assert.match(res.stdout, /HTTPS_ADAPTER_OK/);
});
