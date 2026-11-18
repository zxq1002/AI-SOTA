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


if __name__ == "__main__":
    unittest.main()
