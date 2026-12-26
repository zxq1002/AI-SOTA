"""Exa 首轮宿主入口、来源归档和终审交付回归。"""
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

from discuss import worker


URL = "https://docs.example.org/release"
PAGE = "# 发布说明\n\n功能仍处于预览，不代表生产采用。\n"


class ExaResearch(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.wd = self.home / "debates" / "001-test"
        self.wd.mkdir(parents=True)
        changes = patch.multiple(worker, HOME=self.home, HOME_FD=None, STATE_DIR=self.home / "state",
                                 MODEL_CONFIG_DIR=self.home / "models", AGENT_USER="", CGROUP_BASE=None)
        changes.start()
        self.addCleanup(changes.stop)

    def test_r1_host_uses_real_local_entry_and_revokes_it_before_r2(self):
        host = self.home / "fake-claude"
        host.write_text(f"""#!{sys.executable}
import json, os, shlex, subprocess, sys
from pathlib import Path
config = json.loads(sys.argv[sys.argv.index('--settings') + 1])
settings = config['env']
assert 'EXA_API_KEY' not in os.environ and 'EXA_API_KEY' not in settings
env = dict(os.environ, **settings)
evidence = {{}}
if 'SOTA_RESEARCH_TOKEN_FILE' in settings:
    assert '--research search' in sys.argv[2]
    key_file = Path(settings['SOTA_RESEARCH_TOKEN_FILE'])
    evidence.update(token=key_file.read_text().strip(), key_file=str(key_file))
    def call(action, value):
        entry = shlex.join([sys.executable, {str(Path(worker.__file__).resolve())!r}, '--research', action])
        command = entry + " '" + value + "'"
        payload = {{'tool_name': 'Bash', 'tool_input': {{'command': command}}}}
        hook = config['hooks']['PreToolUse'][0]['hooks'][0]['command']
        response = json.loads(subprocess.check_output(shlex.split(hook), input=json.dumps(payload), text=True, env=env))
        wrapped = response['hookSpecificOutput']['updatedInput']['command']
        return json.loads(subprocess.check_output(['bash', '-c', wrapped], env=env))
    results = call('search', 'public release announcement')
    snapshot = call('fetch', results['results'][0]['url'])
    assert call('fetch', results['results'][0]['url'] + '#feature') == snapshot
    evidence.update(snapshot=snapshot)
else:
    assert '--research search' not in sys.argv[2]
Path('host-test.json').write_text(json.dumps(evidence))
print(json.dumps({{'type': 'result', 'is_error': False}}))
""", encoding="utf-8")
        host.chmod(0o700)
        w = worker.Worker()
        self.addCleanup(w.proxy.stop)
        w.topic = {"id": 1, "publicId": "test", "title": "公开来源核验"}
        pages = [[{"url": URL, "title": "发布说明"}], [{"url": URL, "title": "发布说明", "text": PAGE}]]
        with patch.object(worker, "CLAUDE_BIN", str(host)), patch.dict(os.environ, {"EXA_API_KEY": "worker-only"}), \
                patch.object(worker, "exa_request", side_effect=pages) as exa:
            self.assertEqual(w.run_claude(self.wd, "r1", 1)[0], 0)
            evidence = json.loads((self.home / "host-test.json").read_text())
            self.assertFalse(Path(evidence["key_file"]).exists())
            self.assertEqual(w.proxy.research_sessions, {})
            req = urllib.request.Request(w.proxy.base_url + "/_research/search", data=b'{"value":"public"}',
                                         headers={"Authorization": "Bearer " + evidence["token"]})
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(req, timeout=3)
            self.assertEqual(error.exception.code, 401)
            error.exception.close()
            self.assertEqual(w.run_claude(self.wd, "r2", 1)[0], 0)
            self.assertEqual(json.loads((self.home / "host-test.json").read_text()), {})
            with patch.dict(os.environ, {"EXA_API_KEY": ""}):
                self.assertEqual(w.run_claude(self.wd, "r1", 2)[0], 0)
                self.assertEqual(json.loads((self.home / "host-test.json").read_text()), {})
        self.assertEqual(exa.call_count, 2)
        self.assertEqual(exa.call_args_list[0].args, (
            "worker-only", "search", {"query": "public release announcement", "type": "auto", "numResults": 5},
        ))
        self.assertEqual(exa.call_args_list[1].args[1:], (
            "contents", {"urls": [URL], "maxAgeHours": 0, "text": {"maxCharacters": 30_000}},
        ))
        meta = evidence["snapshot"]
        snapshot = (self.wd / meta["path"]).read_text()
        self.assertIn(f"来源 URL：{URL}", snapshot)
        self.assertEqual(hashlib.sha256(snapshot.encode()).hexdigest(), meta["sha256"])
        self.assertEqual(snapshot.splitlines()[meta["firstSourceLine"] - 1], "# 发布说明")

    def test_research_access_is_stripped_from_the_actual_council_command(self):
        entry = self.home / "scripts" / "council-run.sh"
        entry.parent.mkdir()
        entry.write_text("#!/bin/bash\ntest -z \"$SOTA_RESEARCH_URL$SOTA_RESEARCH_TOKEN_FILE\"\n")
        entry.chmod(0o700)
        seat_command = "scripts/council-run.sh task"
        marker = "# AI-SOTA non-interactive stdin\n"
        shell_env = dict(os.environ, SOTA_RESEARCH_TOKEN_FILE="/tmp/test-token", SOTA_RESEARCH_URL="http://127.0.0.1:8000")
        # 检查 hook 未收到配置、而实际 Bash 进程有环境变量时仍会清理。
        for command in (seat_command, "cd . && " + seat_command + " | cat",
                        marker + seat_command, marker + "{\n" + seat_command + "\n} </dev/null"):
            with self.subTest(command=command), patch.dict(os.environ, {"SOTA_RESEARCH_TOKEN_FILE": "", "SOTA_RESEARCH_URL": ""}):
                result = worker.guard_bash_input({
                    "tool_name": "Bash", "cwd": str(self.home), "tool_input": {"command": command, "timeout": 120000},
                })["hookSpecificOutput"]
                self.assertNotEqual(result.get("permissionDecision"), "deny")
                subprocess.run(["bash", "-o", "pipefail", "-c", result["updatedInput"]["command"]],
                               cwd=self.home, env=shell_env, check=True, timeout=3)

    def test_only_canonical_single_research_command_preserves_access(self):
        entry = shlex.join(worker.research_cli_entry())
        # 仅比较处理结果，不执行非规范的 shell 片段。
        for arg in ('"$RESEARCH_SAMPLE"', '"$(…)"', '"`…`"', "one;two"):
            with self.subTest(arg=arg):
                outcome = worker.guard_bash_input({"tool_name": "Bash", "tool_input": {"command": f"{entry} search {arg}"}})
                self.assertIn("unset SOTA_RESEARCH_URL", outcome["hookSpecificOutput"]["updatedInput"]["command"])
        command = shlex.join([*worker.research_cli_entry(), "search", "Codex release notes, price $5"])
        outcome = worker.guard_bash_input({"tool_name": "Bash", "tool_input": {"command": "  " + command}})
        rendered = outcome["hookSpecificOutput"]["updatedInput"]["command"]
        self.assertIn("\n" + command + "\n", rendered)
        self.assertNotIn("unset SOTA_RESEARCH_URL", rendered)

    def test_no_key_uses_existing_research_prompt(self):
        prompt = worker.build_prompt(self.wd, "r1")
        self.assertIn("使用 WebSearch", prompt)
        self.assertNotIn("--research search", prompt)
        self.assertNotIn("--research search", worker.build_prompt(self.wd, "final", exa_research=True))

    def test_configured_r1_uses_exa_for_discovery_and_keeps_research_requirements(self):
        prompt = worker.build_prompt(self.wd, "r1", exa_research=True)
        self.assertNotIn("使用 WebSearch 查找", prompt)
        self.assertIn(shlex.join(worker.research_cli_entry()) + " search ", prompt)
        self.assertIn(shlex.join(worker.research_cli_entry()) + " fetch ", prompt)
        self.assertIn("不能把搜索摘要", prompt)
        self.assertIn("核心外部事实无法核实", prompt)
        self.assertIn("仍可按需使用现有 WebFetch", prompt)

    def test_invalid_or_empty_capture_does_not_leave_a_snapshot(self):
        research = worker.ResearchSession(self.wd, "unused", 60)
        with patch.object(worker, "exa_request", return_value=[]) as exa:
            for url in ("http://docs.example.org/release", "https://127.0.0.1/secret",
                        "https://docs.example.org@private.internal/page"):
                with self.assertRaises(worker.ResearchError):
                    research.request("fetch", url)
            exa.assert_not_called()
            with self.assertRaisesRegex(worker.ResearchError, "未取得可用原文"):
                research.request("fetch", URL)
        self.assertFalse((self.wd / "sota" / "sources").exists())

    def test_review_includes_only_cited_lines_and_flags_tampered_snapshot(self):
        research = worker.ResearchSession(self.wd, "unused", 60)
        with patch.object(worker, "exa_request", return_value=[{"url": URL, "text": PAGE + "不应进入终审的其他内容\n"}]):
            meta = research.request("fetch", URL)
        line = meta["firstSourceLine"] + 2
        ref = f'{meta["path"]}:{line}'
        worker.safe_write(self.wd, "sota", "research.md", data=f"E01：预览。{ref}\n")
        worker.safe_write(self.wd, "final", "report.md", data="# 终稿\n")
        worker.safe_write(self.wd, "final", "sources.md", data=f"同一引用 {ref}\n")
        w = worker.Worker()
        self.addCleanup(w.proxy.stop)
        w.topic = {"id": 1, "publicId": "test", "title": "公开来源核验"}
        result = {"report_file": "final/report.md", "sources_file": "final/sources.md"}
        source = w.review_materials(self.wd, result)["sources"]
        self.assertEqual(source.count("## " + ref), 1)
        self.assertIn("功能仍处于预览", source)
        self.assertNotIn("不应进入终审", source)
        self.assertIn("来源 URL：" + URL, source)
        self.assertIn("定位无效", worker.research_snapshot_excerpts(self.wd, f'{meta["path"]}:0'))
        (self.wd / meta["path"]).write_text("被修改", encoding="utf-8")
        source = w.review_materials(self.wd, result)["sources"]
        self.assertIn("摘要不符", source)
        self.assertNotIn("被修改", source)

    def test_revision_prompts_shared_quota_and_cache_contract(self):
        prompts = {stage: worker.build_prompt(self.wd, stage)
                   for stage in ("rev2", "rev3", "rev4", worker.RESUME_REVISION)}
        for stage, prompt in prompts.items():
            with self.subTest(stage=stage):
                self.assertIn("最多两轮定向补证", prompt)
                self.assertIn("已有充分一手证据即刻停止", prompt)
                self.assertIn("两种认证", prompt)
                self.assertIn("不能推出某具体产品", prompt)
                self.assertIn("免除该要求", prompt)
                self.assertIn("支持范围和未核实项", prompt)
                self.assertIn("收窄结论或保留核心阻塞", prompt)
                # 无会话/离线提示不出现受控检索入口；启用会话时给出规范命令与共享 4/4 配额
                self.assertNotIn("--research search", prompt)
                enabled = worker.build_prompt(self.wd, stage, exa_research=True)
                entry = shlex.join(worker.research_cli_entry())
                self.assertIn(entry + " search '", enabled)
                self.assertIn(entry + " fetch '", enabled)
                self.assertIn("规范 5 参数", enabled)
                self.assertIn(f"search={worker.REVISION_RESEARCH_MAX_SEARCH}", enabled)
                self.assertIn(f"fetch={worker.REVISION_RESEARCH_MAX_FETCH}", enabled)
                self.assertIn("共享", enabled)
                offline = worker.build_prompt(self.wd, stage, exa_research=True, offline=True)
                self.assertNotIn("--research search", offline)
                self.assertNotIn(entry, offline)
                # 提示中的规范命令可经 guard_bash_input 保留检索环境并执行
                sample = entry + " search 'synthetic query'"
                hook = worker.guard_bash_input({"tool_name": "Bash", "tool_input": {"command": sample}})
                rendered = hook["hookSpecificOutput"]["updatedInput"]["command"]
                self.assertNotIn("unset SOTA_RESEARCH_URL", rendered)
                self.assertIn(sample, rendered)
        r1 = worker.ResearchSession(self.wd, "unused", 60)
        self.assertEqual(r1.remaining, {"search": 12, "fetch": 12})
        self.assertEqual(worker.REVISION_RESEARCH_MAX_SEARCH, 4)
        self.assertEqual(worker.REVISION_RESEARCH_MAX_FETCH, 4)
        session = worker.ResearchSession(self.wd, "unused", 60, max_search=4, max_fetch=4, stage="rev2")
        self.assertEqual(session.remaining, {"search": 4, "fetch": 4})
        calls = []

        def fake(api_key, endpoint, payload):
            calls.append((endpoint, payload))
            if endpoint == "search":
                return []
            return [{"url": payload["urls"][0], "title": "发布", "text": "# 标题\n正文。\n"}]

        with patch.object(worker, "exa_request", side_effect=fake) as exa:
            for i in range(4):
                self.assertEqual(session.request("search", f"q{i}"), {"results": []})
            self.assertEqual(session.remaining["search"], 0)
            with self.assertRaisesRegex(worker.ResearchError, "共享.*上限|已达上限"):
                session.request("search", "q5")
            self.assertEqual(exa.call_count, 4)
            urls = [f"https://docs.example.org/p{i}" for i in range(1, 5)]
            first_meta = session.request("fetch", urls[0])
            self.assertEqual(session.remaining["fetch"], 3)
            calls_after_first = exa.call_count
            self.assertEqual(session.request("fetch", urls[0]), first_meta)
            self.assertEqual(exa.call_count, calls_after_first, "同 URL 缓存命中不得发外部请求")
            self.assertEqual(session.remaining["fetch"], 3, "同 URL 缓存命中不得扣减配额")
            for url in urls[1:]:
                session.request("fetch", url)
            self.assertEqual(session.remaining["fetch"], 0)
            self.assertEqual(exa.call_count, 8)
            with self.assertRaisesRegex(worker.ResearchError, "共享.*上限|已达上限"):
                session.request("fetch", "https://docs.example.org/p5")
            self.assertEqual(session.request("fetch", urls[0]), first_meta, "缓存 URL 在配额耗尽后仍可复用")
            self.assertEqual(exa.call_count, 8)
            excerpts = worker.research_snapshot_excerpts(self.wd, f"{first_meta['path']}:{first_meta['firstSourceLine']}")
            self.assertIn("# 已引用的受控检索来源快照片段（执行器附入）", excerpts)
            self.assertNotIn("首轮来源快照", excerpts)
        # 空正文/HTTP 失败不写快照、不编造核验状态
        bad_cases = [b"", b"   \n", None]
        for body in bad_cases:
            with self.subTest(body=body), patch.object(worker, "exa_request", return_value=[{"url": URL, "text": body}]):
                fresh = worker.ResearchSession(self.wd / "fresh", "unused", 60, max_search=4, max_fetch=4, stage="rev3")
                (self.wd / "fresh").mkdir(exist_ok=True)
                with self.assertRaises(worker.ResearchError):
                    fresh.request("fetch", URL)
                self.assertFalse((self.wd / "fresh" / "sota/sources").exists())
        with patch.object(worker, "exa_request", side_effect=worker.ResearchError("Exa 请求失败（HTTP 500）")):
            fresh = worker.ResearchSession(self.wd / "fresh2", "unused", 60, max_search=4, max_fetch=4, stage="rev4")
            (self.wd / "fresh2").mkdir(exist_ok=True)
            with self.assertRaisesRegex(worker.ResearchError, "HTTP 500"):
                fresh.request("fetch", URL)
            self.assertFalse((self.wd / "fresh2" / "sota/sources").exists())

    def test_revision_host_reuses_shared_quota_across_attempts_and_cleans_token(self):
        host = self.home / "fake-revision-host"
        out_file = self.home / "rev-host.json"
        host.write_text(f"""#!{sys.executable}
import json, os, sys, urllib.request, urllib.error
from pathlib import Path
settings = json.loads(sys.argv[sys.argv.index('--settings') + 1])['env']
assert 'EXA_API_KEY' not in os.environ and 'EXA_API_KEY' not in settings
prompt = sys.argv[sys.argv.index('-p') + 1]
assert '最多两轮定向补证' in prompt
assert '--research search' in prompt and 'search=4' in prompt
assert 'SOTA_RESEARCH_TOKEN_FILE' in settings and 'SOTA_RESEARCH_URL' in settings
token_file = Path(settings['SOTA_RESEARCH_TOKEN_FILE'])
token = token_file.read_text().strip()
statuses = []
for query in json.loads(os.environ['FAKE_QUERIES']):
    req = urllib.request.Request(settings['SOTA_RESEARCH_URL'] + '/_research/search',
                                 data=json.dumps({{'value': query}}).encode(),
                                 headers={{'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}})
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({{}})).open(req, timeout=10) as res:
            statuses.append([res.status, json.loads(res.read())])
    except urllib.error.HTTPError as exc:
        statuses.append([exc.code, exc.read().decode('utf-8')])
        exc.close()
Path({str(out_file)!r}).write_text(json.dumps(statuses, ensure_ascii=False))
print(json.dumps({{'type': 'result', 'is_error': False, 'result': 'ok'}}))
""", encoding="utf-8")
        host.chmod(0o700)
        w = worker.Worker()
        self.addCleanup(w.proxy.stop)
        w.topic = {"id": 1, "publicId": "rev-shared", "title": "修订", "body": "正文"}
        w.generation, w.lease_token = 1, "lease"
        with patch.object(worker, "CLAUDE_BIN", str(host)), patch.dict(os.environ, {"EXA_API_KEY": "worker-only"}), \
                patch.object(worker, "exa_request", return_value=[]) as exa:
            with patch.dict(os.environ, {"FAKE_QUERIES": json.dumps(["one"])}):
                self.assertEqual(w.run_claude(self.wd, "rev2", 1)[0], 0)
            first = json.loads(out_file.read_text())
            self.assertEqual(first[0][0], 200)
            self.assertEqual(w.revision_research["remaining"], {"search": 3, "fetch": 4})
            self.assertEqual(w.proxy.research_sessions, {})
            self.assertFalse(list((worker.STATE_DIR / "host-keys").glob("*.research")) if (worker.STATE_DIR / "host-keys").exists() else [])
            with patch.dict(os.environ, {"FAKE_QUERIES": json.dumps(["two", "three", "four", "five"])}):
                self.assertEqual(w.run_claude(self.wd, "rev2", 2)[0], 0)
            second = json.loads(out_file.read_text())
            self.assertEqual([row[0] for row in second], [200, 200, 200, 502], second)
            self.assertEqual(w.revision_research["remaining"]["search"], 0)
            self.assertEqual(exa.call_count, 4, "阶段内重试共享 4 次搜索配额，不按命题或重试重置")
            self.assertFalse(list((worker.STATE_DIR / "host-keys").glob("*.research")) if (worker.STATE_DIR / "host-keys").exists() else [])
            self.assertEqual(w.proxy.research_sessions, {})
            self.assertEqual(w.revision_research["snapshots"], {})
        # 进入下一修订阶段重新计数，r1 仍为 12/12
        self.assertEqual(worker.ResearchSession(self.wd, "k", 60).remaining, {"search": 12, "fetch": 12})

    def test_offline_revision_issues_no_research_token_and_runs_through_proxy(self):
        root = self.home
        locked = root / "locked-scripts"
        locked.mkdir()
        (locked / "codex-review.sh").write_text("#!/bin/bash\nexit 0\n")
        (root / "scripts").mkdir(exist_ok=True)
        (root / "scripts" / "codex-review.sh").write_text("#!/bin/bash\nexit 0\n")
        (root / "scripts" / "codex-review.sh").chmod(0o755)
        fake_bwrap = root / "fake-bwrap"
        bwrap_log = root / "bwrap-args.log"
        fake_bwrap.write_text("""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if os.environ.get("OFFLINE_BWRAP_LOG"):
    open(os.environ["OFFLINE_BWRAP_LOG"], "a").write(json.dumps(args) + "\\n")
if args and args[0].startswith("TMPDIR="):
    sys.exit(3)
if not all(flag in args for flag in ("--unshare-user", "--unshare-net", "--die-with-parent", "--ro-bind", "--tmpfs")):
    sys.exit(4)
if "--" in args:
    cmd = args[args.index("--") + 1:]
    os.execvp(cmd[0], cmd)
sys.exit(2)
""")
        fake_bwrap.chmod(0o755)
        fake_codex = root / "fake-codex"
        fake_codex.write_text("#!/bin/sh\nexit 0\n")
        fake_codex.chmod(0o755)
        fake_claude = root / "fake-claude-offline"
        log = root / "offline-host.json"
        fake_claude.write_text(f"""#!{sys.executable}
import json, os, sys
from pathlib import Path
settings = json.loads(sys.argv[sys.argv.index('--settings') + 1])['env']
prompt = sys.argv[sys.argv.index('-p') + 1]
Path({str(log)!r}).write_text(json.dumps({{
    'research_env': sorted(k for k in settings if 'RESEARCH' in k),
    'exa': 'EXA_API_KEY' in os.environ or 'EXA_API_KEY' in settings,
    'offline_prompt': '本任务为离线任务' in prompt and '最多两轮定向补证' in prompt,
}}, ensure_ascii=False))
print(json.dumps({{'type': 'result', 'is_error': False, 'result': 'ok'}}))
""", encoding="utf-8")
        fake_claude.chmod(0o700)
        route = {"id": "route-test", "version": "1", "endpoint": "http://127.0.0.1:9", "credentialRef": "cred-test",
                 "models": {"test-model": {"upstreamModel": "test-model"}, "*": {"upstreamModel": "*"}},
                 "originVendor": "anthropic", "modelFamily": "claude"}
        config = {"protocol": 2, "routes": [route],
                  "bindings": {"host": {"runnerType": "claude", "modelId": "test-model",
                                        "routeId": "route-test", "routeRevision": "1"},
                               "final": {"runnerType": "codex", "modelId": "gpt-test", "routeId": "native"}},
                  "host": {"bindingRef": "host"}, "council": {"seats": []},
                  "finalReview": {"bindingRef": "final"}}
        env = {"ALLOW_HTTP_TEST": "1", "ROUTE_SECRET_CRED_TEST": "secret",
               "OFFLINE_BWRAP_BIN": str(fake_bwrap), "OFFLINE_BWRAP_LOG": str(bwrap_log),
               "CODEX_BIN": str(fake_codex),
               "OFFLINE_CODEX_UPSTREAM_URL": "http://127.0.0.1:9", "OFFLINE_CODEX_API_KEY": "k",
               "CLAUDE_ROUTES_JSON": json.dumps({"routes": [route]}), "EXA_API_KEY": "worker-only"}
        w = worker.Worker()
        self.addCleanup(w.proxy.stop)
        w.topic = {"id": 1, "publicId": "offline-rev", "title": "离线任务", "body": "禁止外部检索"}
        w.generation, w.lease_token = 1, "lease"
        w.model_config = config
        with patch.object(worker, "CLAUDE_BIN", str(fake_claude)), \
                patch.object(worker, "REVIEW_SCRIPTS_DIR", locked), \
                patch.object(worker, "ResearchSession", side_effect=AssertionError("离线任务不得创建 ResearchSession")), \
                patch.object(worker, "exa_request", side_effect=AssertionError("离线任务不得调用 Exa")), \
                patch.dict(os.environ, env):
            code, _, err = w.run_claude(self.wd, "rev2", 1)
        self.assertEqual(code, 0, err)
        seen = json.loads(log.read_text())
        self.assertEqual(seen["research_env"], [])
        self.assertFalse(seen["exa"])
        self.assertTrue(seen["offline_prompt"])
        host_keys = worker.STATE_DIR / "host-keys"
        self.assertFalse(list(host_keys.glob("*.research")) if host_keys.exists() else [])
        self.assertEqual(w.proxy.research_sessions, {})
        self.assertTrue(worker.offline_lock_path(w.topic).exists())
        # 宿主 bwrap 通过 --setenv 恢复包含离线包装器的 PATH（不被 agent-launch.sh 重置丢失）
        calls = [json.loads(line) for line in bwrap_log.read_text().splitlines() if line.strip()]
        self.assertTrue(calls)
        host_calls = [call for call in calls if "--offline-bridge" in call and "--probe" not in call]
        self.assertTrue(host_calls)
        for call in host_calls:
            pairs = {}
            for i, item in enumerate(call):
                if item == "--setenv" and i + 2 < len(call):
                    pairs[call[i + 1]] = call[i + 2]
            self.assertIn("PATH", pairs)
            self.assertIn("offline-bin", pairs["PATH"])
        offline_bin = worker.MODEL_CONFIG_DIR / "offline-bin"
        self.assertEqual(list(offline_bin.iterdir()) if offline_bin.exists() else [], [])


if __name__ == "__main__":
    unittest.main()
