"""执行器与讨论组项目（AI-Discussion-Group）的接口兼容测试：python3 -m unittest discuss/test_discussion_compat.py

执行器依赖讨论组项目的五类接口：额度检查脚本的输出（含机器可读判定与按阶段的 --providers）、插件配置（部署时初始化
全局配置的来源），发起 council 的入口 scripts/council-run.sh（参数、退出码与超时预算），入口写出的 verdict.json 中的
结构化表决（scripts/lib/council-result.py），以及终审入口 scripts/codex-review.sh（调用约定见讨论组
docs/codex-review-contract-v1.0.md）。分两部分校验：

1. 契约样本（始终运行）：discuss/fixtures/discussion-group/ 是在已验证版本（discuss/discussion-group.lock）上
   用替身 CLI 运行真实预检脚本得到的输出，以及用合成的席位原文运行真实表决核对脚本得到的 verdict.json，
   校验执行器对每种结果的处理：可以开始、有风险继续、等待额度、环境暂停；强席位异议漏记时补记；
   另有用替身 codex 经执行器 run_review 运行真实终审入口得到的事件流，校验执行器的终审判定（正例与负例）。
2. 真实脚本（设置 DISCUSSION_GROUP_DIR 时运行；部署时 deploy.sh 自动指向即将同步的讨论组版本）：
   把该目录复制到临时目录，用替身 CLI 运行其 quota-preflight.sh 与 council-run.sh，校验相同场景得到相同处理，
   并核对入口约定、超时预算与插件配置；终审入口按部署方式复制 scripts/ 后经执行器发起，逐项核对调用约定。
   不发起真实研讨或终审，不消耗任何额度。

升级讨论组版本后重新生成样本：python3 discuss/test_discussion_compat.py --regenerate <讨论组项目目录>
"""
import hashlib
import http.server
import importlib.util
import json
import os
import re
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
os.environ.setdefault("WORKER_STATE_DIR", tempfile.mkdtemp(prefix="worker-state-"))
import worker  # noqa: E402

FIXTURES = Path(__file__).parent / "fixtures" / "discussion-group"
LOCK = Path(__file__).parent / "discussion-group.lock"
LIVE_DIR = os.environ.get("DISCUSSION_GROUP_DIR", "")

# 执行器读取或依赖的讨论组项目文件
REQUIRED_FILES = ("CLAUDE.md", "scripts/council-run.sh", "scripts/quota-preflight.sh", "scripts/lib/council-result.py",
                  ".claude/settings.json", ".claude/octopus-providers.json", ".claude/council-seats.json",
                  "scripts/lib/council-plugin.py", "scripts/lib/council-fixed.sh",
                  # 终审入口及其唯一依赖（部署时复制 scripts/ 为只读副本，执行器从副本运行）
                  "scripts/codex-review.sh", "scripts/lib/council-process.py")
# 采用插件固定副本的讨论组版本另需的文件：固定的插件版本与提交、部署时以模型用户安装副本的脚本。
# 以入口（scripts/lib/council-env.sh）是否读取固定配置判定，旧版本（如 919d955）不要求，保留回退到旧锁定的能力；
# 部署脚本 discuss-setup.sh 用同一判定决定是否安装副本。
PIN_FILES = (".claude/octopus-pin.json", "scripts/octopus-pin.sh")
PIN_MARKER = ".claude/octopus-pin.json"


def uses_pinned_copy(root):
    entry = Path(root) / "scripts/lib/council-env.sh"
    return entry.is_file() and PIN_MARKER in entry.read_text(encoding="utf-8")


def missing_files(root):
    required = REQUIRED_FILES + (PIN_FILES if uses_pinned_copy(root) else ())
    return [f for f in required if not (Path(root) / f).is_file()]

# ---------------------------------------------------------------------------
# 替身：插件 dry-run（生成席位计划）与三家 CLI 的额度查询。正式运行一律拒绝，避免误发起真实研讨。
# ---------------------------------------------------------------------------
FAKE_ORCH = r'''import json, os, sys
args = sys.argv[1:]
if "--dry-run" not in args:
    sys.exit(99)
cfg = json.load(open(os.environ["OCTOPUS_PROVIDERS_CONFIG"], encoding="utf-8"))
depth = [args[i + 1] for i, a in enumerate(args) if a == "--depth"][-1:] or ["standard"]
seats = json.load(open(os.environ["COUNCIL_SEATS_CONFIG"], encoding="utf-8"))["seats"]
print(json.dumps({"depth": depth[0], "execution": {"mode": "multi-provider"}, "council": seats}))
'''

FAKE_CLI = r'''#!/usr/bin/env python3
import json, os, sys
assert "ZHIPU_BALANCE_FILE" not in os.environ and not any(k.startswith("ROUTE_SECRET_") for k in os.environ)
name = os.path.basename(sys.argv[0])
if os.environ.get("FAKE_CALL_LOG"):
    open(os.environ["FAKE_CALL_LOG"], "a").write(name + " " + " ".join(sys.argv[1:]) + "\n")
used = lambda key: float(os.environ.get("FAKE_" + key, "10"))
if name == "claude":
    if "/usage" not in sys.argv:
        sys.exit(99)
    text = ("Current session: %d%% used\nCurrent week (all models): %d%% used\n"
            "Current week (Opus only): %d%% used\nCurrent week (Sonnet only): %d%% used\n"
            % (used("CLAUDE_SESSION"), used("CLAUDE_WEEK"), used("OPUS"), used("SONNET")))
    print(json.dumps({"num_turns": 0, "usage": {"input_tokens": 0, "output_tokens": 0}, "result": text}))
elif name == "agy":
    if "/usage" not in sys.argv:
        sys.exit(99)
    bucket = lambda pct: [{"window": "five_hour", "remaining_fraction": 1 - pct / 100}]
    print(json.dumps({"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": [
        {"name": "Gemini", "buckets": bucket(used("GEMINI"))},
        {"name": "Claude/GPT", "buckets": bucket(used("THIRD_PARTY"))}]}}}))
else:
    if "app-server" not in sys.argv:
        sys.exit(99)
    for line in sys.stdin:
        req = json.loads(line)
        if "id" not in req:
            continue
        if req["method"] == "initialize":
            result = {}
        elif req["method"] == "account/rateLimits/read":
            result = {"rateLimits": {"primary": {"usedPercent": used("CODEX"), "windowDurationMins": 300}}, "ordinaryUsageAllowed": True}
        else:
            sys.exit(99)
        print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}), flush=True)
'''

# 场景：替身参数与插件配置变化 → 执行器应采取的处理
#   proceed 直接开始；risk 记录风险后继续；quota 等待额度；env 环境暂停（需要管理员修复）
SCENARIOS = {
    "ok": ({}, None, "proceed"),
    "quota-risk": ({"FAKE_OPUS": "85"}, None, "risk"),
    "quota-blocked": ({"FAKE_OPUS": "99"}, None, "quota"),
    # 全局插件配置缺失：部署时 discuss-setup.sh 会用项目副本初始化，修复前应暂停而不是等待额度
    "plugin-global-missing": ({}, "missing-global", "env"),
    # 用项目副本初始化全局配置（与 discuss-setup.sh 的做法一致）后应可开始
    "plugin-global-seeded": ({}, "seeded-global", "proceed"),
    # 旧 persona 路由缺失不影响固定清单里的显式核验模型
    "plugin-verifier-route-missing": ({}, "drop-verifier-route", "proceed"),
}


# 按阶段确定检查范围（--providers）：场景 → (替身参数, 插件配置变化, 请求的提供方, 执行器应采取的处理)
ZHIPU_SCENARIOS = {
    "scoped-zhipu": ("ok", 32.5, ("claude",), "proceed"),
    "scoped-zhipu-warning": ("warning", 80, ("claude",), "risk"),
    "scoped-zhipu-exhausted": ("exhausted", 100, ("claude",), "quota"),
    "scoped-zhipu-limited": ("rate_limited", None, ("claude",), "quota"),
    "scoped-zhipu-auth": ("auth", None, ("claude",), "env"),
    "scoped-zhipu-unknown": ("unknown", None, ("claude",), "risk"),
    "scoped-zhipu-mixed": ("quota_blocked", 95, ("claude", "codex"), "quota"),
}
SCOPED_SCENARIOS = {
    **{key: ({"QUOTA_STAGE_ONLY_COMPAT_CLAUDE": "1"}, None, providers, outcome)
       for key, (_, _, providers, outcome) in ZHIPU_SCENARIOS.items()},
    # 方案 4.2：Codex 已用 96%，执笔阶段只查 Claude，判可以开始
    "scoped-claude-only": ({"FAKE_CODEX": "96"}, None, ("claude",), "proceed"),
    # 定稿阶段查 Claude 与 Codex：Codex 超阈值仍等待额度
    "scoped-claude-codex-blocked": ({"FAKE_CODEX": "99"}, None, ("claude", "codex"), "quota"),
}
# 非法的 --providers 写法：讨论组退出 3（参数错误），不写判定文件，执行器按环境问题暂停
INVALID_PROVIDER_ARGS = (["--providers", ""], ["--providers", "claude,claude"], ["--providers", "Claude"],
                         ["--providers", "claude,gemini"], ["--providers=claude"], ["--providers"],
                         ["--providers", "claude", "--providers", "codex"], ["--unknown"])

# 终审入口替身 codex：执行提示词中列出的逐段读取命令（与真实 Codex 按提示读取的方式相同），输出 codex exec --json 事件流。
# 调用约定 v1.1 的读取命令为 awk 'NR>=<起> && NR<=<止> {printf "%6d\t%s\n", NR, $0} NR><止> {exit}' <文件>，文件是最后一个参数
FAKE_REVIEW_CODEX = r'''#!/usr/bin/env python3
import json, os, shlex, subprocess, sys, time
assert "ZHIPU_BALANCE_FILE" not in os.environ and not any(k.startswith("ROUTE_SECRET_") for k in os.environ)
args = sys.argv[1:]
json.dump({"argv": args, "cwd": os.getcwd(), "stdin": sys.stdin.read()}, open(os.environ["COMPAT_REVIEW_LOG"], "w"))
mode = os.environ.get("COMPAT_REVIEW_MODE", "read")
def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)
def command(cmd):
    done = subprocess.run(["/bin/sh", "-c", cmd], capture_output=True, text=True)
    emit({"type": "item.completed", "item": {"id": "c", "type": "command_execution", "command": cmd,
          "aggregated_output": done.stdout + done.stderr, "exit_code": done.returncode, "status": "completed"}})
planned = [line for line in args[-1].splitlines() if line.startswith("awk 'NR>=")]
emit({"type": "thread.started", "thread_id": "thread-compat"})
emit({"type": "turn.started"})
if mode == "exit":
    sys.exit(7)
if mode == "sleep":
    time.sleep(60)
if mode == "whole-final":
    final = [shlex.split(c)[-1] for c in planned if shlex.split(c)[-1].endswith("/final.md")][0]
    command("awk '{printf \"%6d\\t%s\\n\", NR, $0}' " + shlex.quote(final))
    planned = [c for c in planned if not shlex.split(c)[-1].endswith("/final.md")]
for cmd in planned:
    command(cmd)
emit({"type": "item.completed", "item": {"id": "m", "type": "agent_message", "text": os.environ.get("COMPAT_REVIEW_REPLY",
      "未发现阻塞问题，来源已抽查。\n\nREQUIRES_COUNCIL: false\nVERDICT: APPROVE\n")}})
emit({"type": "turn.completed", "usage": {"input_tokens": 100, "cached_input_tokens": 40, "output_tokens": 20}})
'''
# 终审材料：入口须切成多段（每段不超过 200 行、8 KB）才能被执行器计为完整读取。前 400 行很短，分段由行数上限决定；
# 后 100 行较长，分段由字节上限决定。两边任一上限漂移（入口放宽或执行器收紧），正例都会失败。
# 含只由 \: 组成的行：nl 会把它们当作逻辑页分隔符吞掉，读取命令须如实输出
REVIEW_FINAL = ("# 兼容测试报告\n\n\\:\n\\:\\:\n\\:\\:\\:\n" + "".join(f"短行 {i}\n" for i in range(4, 399))
                + "".join(f"第 {i} 行：结论与依据的说明文字，用于检验按字节分段读取是否覆盖全部内容。\n" for i in range(399, 499)))
REVIEW_BASE = "# 兼容测试报告\n\n第 1 行：送审时的结论。\n"
# 终审场景：(替身模式, 回复, 期望的 (有效复核, 通过, 表决, 退出码))
REVISE_REPLY = "1. final.md:3 依据不足，建议补充来源。\n\nREQUIRES_COUNCIL: false\nVERDICT: REVISE\n"
REVIEW_SCENARIOS = {
    "review-approve": ("read", None, (True, True, "APPROVE", 0)),
    "review-revise": ("read", REVISE_REPLY, (True, False, "REVISE", 0)),
    # 一次读取整份终稿：超过 256 行的输出会被 Codex 截去中间，不计为已读
    "review-whole-final": ("whole-final", None, (False, False, "APPROVE", 0)),
    "review-codex-failed": ("exit", None, (False, False, None, 6)),
}
REVIEW_HEADER = {"version": 1, "model": "gpt-6.1-sol", "effort": "high", "sandbox": "read-only"}


# 表决场景：合成的 standard 深度正式结果（席位原文按插件的产物格式），交给讨论组真实的 council-result.py 生成 verdict.json；
# 值为 (改写的原文 {(阶段, 席位序号): 正文}, 阶段结果漏记阻塞项时执行器应补记的条数)
CODEX_TRAILER = "\n</external-cli-output>\n\n## END UNVERIFIED CONSULTATIVE OUTPUT\n"
VERDICT_SCENARIOS = {
    "verdict-approve": ({}, 0),
    "verdict-strategy-advice": ({("critiques", 1): "## 专项建议\n- 增补演练用例。\n\nVERDICT: APPROVE\n"}, 0),
    "verdict-strategy-strong": ({("critiques", 1): "### 表决依据（1 条）：\n关键决策的生产边界被改窄。\n\nVERDICT: REJECT\n"}, 1),
    # 002 第 3 轮：核验席独立作答 APPROVE，互评阶段改投 REVISE
    "verdict-critique-revise": ({("critiques", 3): "## 阻塞项（1 条）\nB1：图文矛盾\n\nVERDICT: REVISE\n"}, 1),
    # 质疑席表决行之后还有正文：入口判为无法解析，本轮不能通过
    "verdict-unparsed": ({("critiques", 1): "VERDICT: APPROVE\n补充：以上为本席意见。" + CODEX_TRAILER}, 1),
}
# 意见收集（入口 --collect，各轮都带）：议题 003 第 1 轮 r1-2 的形态。投票席位全部有效作答，只有 agy 一家 APPROVE，
# 固定五席停在独立意见阶段，主主持盲席；没有互评与综合稿，也不会调用备用主持。
# 强席位独立意见的 REVISE 由执行器补记为阻塞项。
OPINIONS_SCENARIO = "verdict-opinions-only"
VERDICT_SCENARIOS[OPINIONS_SCENARIO] = ({}, 2)
# 非强席位单席缺席（讨论组结果判定约定 1.1 的 P1–P3）：不再整轮重跑，缺席席位记入 degraded_seats。
# 值为 [(阶段, 席位清单 id, summary.json 中的状态；None 表示不改)]，该阶段的原文不写出
ADVISOR_ABSENT = "verdict-collect-advisor-absent"     # 议题 009 第 1 轮 r1-1：意见收集中顾问席无输出（P1）
CHAIR2_ABSENT = "verdict-secondary-chair-absent"      # 议题 010 第 3 轮 r3-1：第二主持互评遇容量不足，缺互评（P2）
VERDICT_SCENARIOS[ADVISOR_ABSENT] = ({}, 2)
VERDICT_SCENARIOS[CHAIR2_ABSENT] = ({}, 0)
VERDICT_ABSENT = {
    ADVISOR_ABSENT: [("responses", "advisor", "no-response")],
    CHAIR2_ABSENT: [("critiques", "secondary-chair", None)],
}
COLLECT_SCENARIOS = {OPINIONS_SCENARIO, ADVISOR_ABSENT}
# 与样本逐项比对的 verdict.json 字段：执行器与阶段提示词依赖的全部字段
VERDICT_KEYS = ("depth", "complete", "collect", "collected_only", "opinions_complete", "opinion_problems", "passable",
                "seat_verdicts", "strong_objections", "strong_unparsed", "degraded_seats", "voting_mode", "voting_contract_problems")



def backfilled(verdict):
    """把 verdict.json 放进复审归档，阶段结果写成无阻塞项时执行器补记的阻塞项"""
    with tempfile.TemporaryDirectory() as tmp:
        wd = Path(tmp)
        (wd / "review-r3").mkdir()
        (wd / "review-r3" / "verdict.json").write_text(json.dumps(verdict), encoding="utf-8")
        missing, _, warning = worker.check_review_result(wd, "r3", {"status": "done", "blocking": []})
    assert warning is None, warning
    return missing


def lock_commit():
    return re.search(r"^DISCUSSION_COMMIT=([0-9a-f]{40})$", LOCK.read_text(encoding="utf-8"), re.M).group(1)


def classify(code, stdout, verdict_raw, providers=None):
    """按执行器 run_preflight 的规则给出处理结论"""
    verdict = worker.parse_preflight_verdict(verdict_raw, providers) if verdict_raw is not None else None
    if providers and (verdict is None or verdict.get("scope_error")):
        return "env", worker.parse_preflight(stdout, None)
    parsed = worker.parse_preflight(stdout, verdict)
    if code == 0:
        return "proceed", parsed
    if code == 5 or (verdict and verdict.get("incomplete")):
        return "incomplete", parsed
    if code == 1:
        return "risk", parsed
    if code == 2:
        return ("env" if worker.env_blocked(parsed) else "quota"), parsed
    return "env", parsed


class Sandbox:
    """讨论组项目的临时副本与替身环境"""

    def __init__(self, src):
        self.tmp = tempfile.TemporaryDirectory(prefix="discussion-compat-")
        self.root = Path(self.tmp.name) / "project"
        shutil.copytree(src, self.root, ignore=shutil.ignore_patterns(".git", "debates", "poster", "runs"))
        base = Path(self.tmp.name)
        (base / "bin").mkdir()
        for name in ("claude", "codex", "agy"):
            p = base / "bin" / name
            p.write_text(FAKE_CLI, encoding="utf-8")
            p.chmod(0o755)
        (base / "orch.py").write_text(FAKE_ORCH, encoding="utf-8")
        (base / "orch.sh").write_text(f'#!/usr/bin/env bash\nexec python3 "{base / "orch.py"}" "$@"\n', encoding="utf-8")
        (base / "sessions").mkdir()
        # 预检的工作目录由 mktemp 生成，放在沙箱内，便于归一成固定占位符
        (base / "tmp").mkdir()
        self.global_config = base / "global-providers.json"
        self.base = base
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith(("QUOTA_", "COUNCIL_", "OCTOPUS_", "FAKE_")) and k not in ("CLAUDE_MODEL",)}
        # 全离线兼容测试同时替身化 adapter builder；真实转发另由讨论组集成用例覆盖。
        adapter_path = self.root / "scripts/lib/council-plugin.py"
        adapter_source = adapter_path.read_text().replace('if __name__ == "__main__":',
            'def prepare(source, archive, extension):\n    import os\n    print(os.environ["COUNCIL_ORCH"])\n\nif __name__ == "__main__":')
        adapter_path.write_text(adapter_source)
        self.env.update(PATH=f"{base / 'bin'}{os.pathsep}{os.environ['PATH']}", COUNCIL_ORCH=str(base / "orch.sh"),
                        QUOTA_GLOBAL_CONFIG=str(self.global_config), CODEX_SESSIONS_DIR=str(base / "sessions"),
                        QUOTA_CODEX_RPC_TIMEOUT="5", COUNCIL_DRYRUN_TIMEOUT="30", COUNCIL_PREFLIGHT_TIMEOUT="60",
                        TMPDIR=str(base / "tmp"))

    def normalize(self, text):
        """去掉每次运行都不同的路径，使样本可重复生成：项目、沙箱与预检工作目录换成占位符。"""
        text = text.replace(str(self.root), "<project>").replace(str(self.base), "<sandbox>")
        text = re.sub(r"<sandbox>/tmp/tmp\.\w+", "<preflight-work>", text)
        # 部分系统的 mktemp 不遵循 TMPDIR（如 macOS 27），工作目录落在系统临时目录下，同样归一
        return re.sub(r"/[^\s'\"]*/tmp\.[A-Za-z0-9]{6,}", "<preflight-work>", text)

    def close(self):
        self.tmp.cleanup()

    def project_config(self):
        return json.loads((self.root / ".claude/octopus-providers.json").read_text(encoding="utf-8"))

    def prepare(self, config_change):
        project = self.project_config()
        if config_change == "drop-verifier-route":
            project["routing"]["roles"].pop("code-reviewer", None)
            (self.root / ".claude/octopus-providers.json").write_text(json.dumps(project), encoding="utf-8")
        if config_change == "missing-global":
            self.global_config.unlink(missing_ok=True)
        elif config_change == "seeded-global":
            shutil.copy2(self.root / ".claude/octopus-providers.json", self.global_config)
        else:
            # 模拟插件安装后生成的全局配置：不含项目的两项有意改动
            g = self.project_config()
            g["routing"]["roles"].pop("code-reviewer", None)
            g["providers"]["claude"].pop("opus", None)
            self.global_config.write_text(json.dumps(g), encoding="utf-8")

    def preflight(self, scenario, args=None, call_log=None):
        if scenario in SCOPED_SCENARIOS:
            env_extra, config_change, providers, _ = SCOPED_SCENARIOS[scenario]
            args = ["--providers", ",".join(providers)]
        else:
            env_extra, config_change, _ = SCENARIOS.get(scenario, ({}, None, None))
        self.prepare(config_change)
        result = self.base / f"{scenario}.json"
        result.unlink(missing_ok=True)
        extra = {"FAKE_CALL_LOG": str(call_log)} if call_log else {}
        if scenario in ZHIPU_SCENARIOS:
            status, used, _, _ = ZHIPU_SCENARIOS[scenario]
            balance = self.base / f"{scenario}-balance.json"
            balance.write_text(json.dumps({"provider": "zhipu", "status": status, "windows": [] if used is None else [
                {"id": "rolling_5h", "used_percent": used, "remaining_percent": 100 - used},
                {"id": "weekly", "used_percent": 18, "remaining_percent": 82},
            ]}), encoding="utf-8")
            extra["ZHIPU_BALANCE_FILE"] = str(balance)
        r = subprocess.run(["/bin/bash", str(self.root / "scripts/quota-preflight.sh"), "--no-probe", *(args or [])],
                           env={**self.env, **env_extra, **extra, "QUOTA_RESULT_FILE": str(result)},
                           capture_output=True, text=True, timeout=180)
        stdout = self.normalize(r.stdout)
        raw = self.normalize(result.read_text(encoding="utf-8")) if result.exists() else None
        return r.returncode, stdout, raw

    def council_verdict(self, scenario):
        """用合成的正式结果运行讨论组的 council-result.py，返回其 verdict（路径已归一）。
        意见收集场景（COLLECT_SCENARIOS）只有独立意见、带 --collect；其余为完整的 standard 深度结果；
        VERDICT_ABSENT 列出的席位在对应阶段不写原文"""
        changes, _ = VERDICT_SCENARIOS[scenario]
        seat_config = json.loads((self.root / ".claude/council-seats.json").read_text())
        verdict_seats = seat_config["seats"]
        collect = scenario in COLLECT_SCENARIOS
        absent = {(phase, next(i for i, s in enumerate(verdict_seats) if s["id"] == seat_id)): status
                  for phase, seat_id, status in VERDICT_ABSENT.get(scenario, [])}
        run = self.base / "verdict" / scenario
        shutil.rmtree(run, ignore_errors=True)
        for phase in ("responses",) if collect else ("responses", "critiques"):
            (run / phase).mkdir(parents=True)
            for i, seat in enumerate(verdict_seats):
                if (phase, i) in absent:
                    continue
                if collect:
                    vote = "APPROVE" if seat["provider"] == "agy" else "REVISE"
                    body = f"## 独立意见\n\n见 sota/r1-brief.md:3。\n\nVERDICT: {vote}\n"
                else:
                    body = "## 复核意见\n\n未发现阻塞项。\n\nVERDICT: APPROVE\n"
                if seat["provider"] != "claude":
                    body = f'<external-cli-output provider="{seat["provider"]}">\n' + body + CODEX_TRAILER
                (run / phase / f"{i:02d}-{seat['persona']}.md").write_text(changes.get((phase, i), body), encoding="utf-8")
        seats = [{**s, "status": "responded"} for s in verdict_seats]
        if scenario == OPINIONS_SCENARIO:
            seats[0]["status"] = "blind"
        for (_, i), status in absent.items():
            if status:
                seats[i]["status"] = status
        if not collect:
            (run / "synthesis.md").write_text("综合稿\n", encoding="utf-8")
        (run / "plan.json").write_text(json.dumps(verdict_seats + [{**verdict_seats[0], "seat": "chair-synthesis"}]), encoding="utf-8")
        (run / "summary.json").write_text(json.dumps({"status": "partial" if collect else "completed", "budget": {},
                                                      "quorum": {"met": not collect}, "execution": {"mode": "multi-provider"}, "seats": seats}), encoding="utf-8")
        args = [str(run / "plan.json"), str(run / "summary.json"), "standard", "1" if collect else "0"] + (["--collect"] if collect else [])
        if scenario.startswith("verdict-strategy-"):
            args.extend(("--voting-mode", "strategy"))
        r = subprocess.run([sys.executable, str(self.root / "scripts/lib/council-result.py"), *args],
                           capture_output=True, text=True, timeout=60)
        if r.returncode != 0:
            raise AssertionError(r.stderr)
        return json.loads(self.normalize(r.stdout))

    def review(self, scenario, council_synthesis=None, objections=None, research=None):
        """按部署方式复制 scripts/（不含 tests/）为只读副本，用替身 codex 经执行器 run_review 发起一次终审。
        返回 (派生结果, 事件流原文, 标准错误, 材料, 替身记录的调用)"""
        mode, reply, _ = REVIEW_SCENARIOS[scenario]
        if council_synthesis is not None:
            scenario += "-council"
        if research is not None:
            scenario += "-research"
        if objections is not None:
            scenario += "-objections"
            reply = "\n".join(f"OBJECTION_VERDICT: {item['id']} ACCEPT_FIX" for item in objections)
            reply += "\nREQUIRES_COUNCIL: false\nVERDICT: APPROVE\n"
        scripts = self.base / "discussion-scripts"
        if not scripts.exists():
            shutil.copytree(self.root / "scripts", scripts, ignore=shutil.ignore_patterns("tests", "__pycache__"))
            (self.base / "review-bin").mkdir()
            fake = self.base / "review-bin" / "codex"
            fake.write_text(FAKE_REVIEW_CODEX, encoding="utf-8")
            fake.chmod(0o755)
        home, state = self.base / "review-home" / scenario, self.base / "review-state" / scenario
        home.mkdir(parents=True)
        log = self.base / f"{scenario}-codex.json"
        topic = {"id": 1, "publicId": "compat", "title": "兼容测试", "body": "说明"}
        env = {"PATH": f"{self.base / 'review-bin'}{os.pathsep}{os.environ['PATH']}", "COMPAT_REVIEW_MODE": mode,
               "COMPAT_REVIEW_LOG": str(log), "ZHIPU_BALANCE_FILE": "private", "ROUTE_SECRET_TEST": "synthetic"}
        if reply:
            env["COMPAT_REVIEW_REPLY"] = reply
        with patch.object(worker, "HOME", home), patch.object(worker, "STATE_DIR", state), patch.object(worker, "AGENT_USER", ""), \
                patch.object(worker, "REVIEW_SCRIPTS_DIR", scripts), patch.dict(os.environ, env):
            wd = worker.ensure_workdir(topic)
            (wd / "final").mkdir()
            (wd / "final" / "report.md").write_text(REVIEW_FINAL, encoding="utf-8")
            (wd / "final" / "sources.md").write_text("- 来源 A：已核实\n", encoding="utf-8")
            if research is not None:
                (wd / "sota/research.md").write_text(research, encoding="utf-8")
            worker.save_report_snapshot(topic, "r2", "report/r-v0.1.md", REVIEW_BASE)
            w = worker.Worker()
            w.topic = topic
            if council_synthesis is not None:
                w.trusted_verdicts = {"r3": {"synthesis": council_synthesis, "seat_verdicts": [],
                                            "seat_origin_proofs": [], "summary": "runs/r3-1/result/summary.json"}}
            result = {"report_file": "final/report.md", "sources_file": "final/sources.md"}
            if objections is not None:
                w.save_objections_ledger(wd, {"version": 1, "items": objections})
                result["objection_dispositions"] = {item["id"]: {
                    "action": "FIX", "location": "终稿第一节", "explanation": "已补充证据"} for item in objections}
            materials = w.review_materials(wd, result)
            with patch.object(w, "report"):
                review = w.run_review(wd, result, 1)
            if objections is not None:
                ledger = w.load_objections_ledger(wd)["items"]
                assert all(w.objection_resolved(item, review["identity"]["final"]) for item in ledger)
                assert [item["sourceContent"] for item in ledger] == [item["sourceContent"] for item in objections]
            private = state / "final-review" / wd.name
            events = (private / review["events_file"]).read_text(encoding="utf-8")
            stderr = (private / review["events_file"].replace(".events.jsonl", ".stderr.log")).read_text(encoding="utf-8")
        calls = json.loads(log.read_text(encoding="utf-8")) if log.exists() else None
        return review, events, stderr, materials, calls

    def entry(self, *args):
        return subprocess.run(["/bin/bash", str(self.root / "scripts/council-run.sh"), *args], env=self.env,
                              capture_output=True, text=True, timeout=180)


def regenerate(src):
    FIXTURES.mkdir(parents=True, exist_ok=True)
    head = subprocess.run(["git", "-C", src, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    box = Sandbox(src)
    try:
        for name in SCENARIOS:
            code, stdout, raw = box.preflight(name)
            (FIXTURES / f"{name}.json").write_text(json.dumps(
                {"commit": head, "exit_code": code, "stdout": stdout, "result": json.loads(raw) if raw else None},
                ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(f"{name}: 退出码 {code}")
        for name in SCOPED_SCENARIOS:
            code, stdout, raw = box.preflight(name)
            (FIXTURES / f"{name}.json").write_text(json.dumps(
                {"commit": head, "providers": list(SCOPED_SCENARIOS[name][2]), "exit_code": code, "stdout": stdout,
                 "result": json.loads(raw) if raw else None}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(f"{name}: 退出码 {code}")
        for name in REVIEW_SCENARIOS:
            review, events, stderr, materials, _ = box.review(name)
            (FIXTURES / f"{name}.json").write_text(json.dumps(
                {"commit": head, "exit_code": review["exit_code"], "stderr": box.normalize(stderr),
                 "events": box.normalize(events), "materials": materials}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(f"{name}: 退出码 {review['exit_code']}，表决 {review['verdict']}，有效 {review['valid']}")
        for name in VERDICT_SCENARIOS:
            verdict = box.council_verdict(name)
            (FIXTURES / f"{name}.json").write_text(json.dumps({"commit": head, "verdict": verdict}, ensure_ascii=False, indent=2) + "\n",
                                                   encoding="utf-8")
            print(f"{name}: passable={verdict.get('passable')}，collected_only={verdict.get('collected_only')}")
    finally:
        box.close()
    if head != lock_commit():
        print(f"注意：样本来自 {head}，与 discussion-group.lock 中的 {lock_commit()} 不一致，确认后同步更新锁定文件")


# ---------------------------------------------------------------------------
# 1. 契约样本：始终运行
# ---------------------------------------------------------------------------
class RecordedContract(unittest.TestCase):
    def load(self, name):
        return json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))

    def test_fixtures_come_from_the_verified_version(self):
        for name in [*SCENARIOS, *SCOPED_SCENARIOS, *REVIEW_SCENARIOS, *VERDICT_SCENARIOS]:
            with self.subTest(name=name):
                self.assertEqual(self.load(name)["commit"], lock_commit(), "样本须在锁定的已验证版本上重新生成")

    def test_each_recorded_outcome_is_handled_as_expected(self):
        for name, (_, _, expected) in SCENARIOS.items():
            with self.subTest(name=name):
                f = self.load(name)
                raw = json.dumps(f["result"]) if f["result"] is not None else None
                outcome, parsed = classify(f["exit_code"], f["stdout"], raw)
                self.assertEqual(outcome, expected)
                self.assertIsNotNone(parsed["levels"], "应读取机器可读判定，而不是回退到文本解析")
                if expected == "env":
                    # 环境问题不会随额度重置恢复，不能显示为等待额度
                    self.assertIsNone(worker.preflight_resume_at(parsed))
                    self.assertIn("检查未通过", worker.blocked_reason(parsed))
                if expected == "quota":
                    self.assertIn("Claude 额度不可用", worker.blocked_reason(parsed))

    def test_recorded_scoped_preflight(self):
        for name, (_, _, providers, expected) in SCOPED_SCENARIOS.items():
            with self.subTest(name=name):
                f = self.load(name)
                self.assertEqual(f["result"]["providers"], list(providers))
                outcome, parsed = classify(f["exit_code"], f["stdout"], json.dumps(f["result"]), providers)
                self.assertEqual(outcome, expected)
                names = {worker.PREFLIGHT_PROVIDERS[p] for p in providers}
                skipped = set(worker.PREFLIGHT_PROVIDERS.values()) - names
                self.assertFalse(skipped & set(f["result"]["details"]), "范围外的提供方不应出现在 details 中")
                for other in skipped:
                    self.assertIn(f"{other}：本次未检查（本阶段不使用）", f["stdout"])
        # 不传参数时声明三家全集；执行器不要求旧调用方式的 providers
        self.assertEqual(self.load("ok")["result"]["providers"], ["claude", "codex", "agy"])

    def test_recorded_reviews_are_judged_by_the_contract(self):
        for name, (_, _, (valid, passed, verdict, code)) in REVIEW_SCENARIOS.items():
            with self.subTest(name=name):
                f = self.load(name)
                identity = {k: "x" for k in f["materials"]}
                r = worker.derive_review(f["events"], f["stderr"], f["exit_code"], False, False, f["materials"], identity)
                self.assertEqual((r["valid"], r["passed"], r["verdict"], r["exit_code"]), (valid, passed, verdict, code), r["reasons"])
                self.assertEqual(r["entry"], REVIEW_HEADER)
                if valid:
                    self.assertEqual(r["requires_council"], "false")
                    self.assertGreater(r["commands"], 4, "终稿须分多段读取")
        f = self.load("review-whole-final")
        whole = worker.derive_review(f["events"], f["stderr"], f["exit_code"], False, False, f["materials"], {})
        self.assertIn("final.md", "；".join(whole["reasons"]))

    def test_recorded_council_verdicts_are_backfilled(self):
        for name, (_, expected) in VERDICT_SCENARIOS.items():
            with self.subTest(name=name):
                verdict = self.load(name)["verdict"]
                self.assertEqual(verdict["passable"], expected == 0)
                self.assertEqual(verdict.get("voting_mode"), "strategy" if name.startswith("verdict-strategy-") else None)
                self.assertEqual(verdict.get("voting_contract_problems"), [])
                missing = backfilled(verdict)
                self.assertEqual(len(missing), expected)
                if name == "verdict-critique-revise":
                    self.assertEqual(missing[0]["location"], "review-r3/critiques/03-code-reviewer.md")

                if name in COLLECT_SCENARIOS:
                    # 复审轮按意见收集采纳：强席位在独立作答阶段的 REVISE 即阻塞项，阶段结果漏记时执行器同样补记
                    self.assertEqual([m["location"] for m in missing],
                                     ["review-r3/responses/01-security-auditor.md", "review-r3/responses/03-code-reviewer.md"])

    def test_recorded_complete_rounds_are_not_collected(self):
        for name in VERDICT_SCENARIOS:
            if name not in COLLECT_SCENARIOS:
                with self.subTest(name=name):
                    verdict = self.load(name)["verdict"]
                    self.assertIs(verdict["complete"], True)
                    self.assertIs(verdict["collected_only"], False)

    def test_recorded_degraded_seats(self):
        # 顾问席或第二主持单席缺席时入口仍采纳本轮（不必整轮重跑），缺席席位记入 degraded_seats；执行器只作后台提示
        advisor = self.load(ADVISOR_ABSENT)["verdict"]
        self.assertIs(advisor["collected_only"], True)
        self.assertIs(advisor["opinions_complete"], True)
        self.assertIs(advisor["passable"], False)
        self.assertEqual(advisor["degraded_seats"], [{"index": 2, "seat": "advisor", "persona": "context-manager",
                                                      "status": "no-response", "missing_phases": ["responses"]}])
        self.assertFalse(worker.verdict_quorum_met(advisor), "意见收集轮不能计入复审通过门槛")
        chair2 = self.load(CHAIR2_ABSENT)["verdict"]
        self.assertIs(chair2["complete"], True)
        self.assertIs(chair2["passable"], True)
        self.assertEqual(chair2["degraded_seats"], [{"index": 4, "seat": "chair", "persona": "research-synthesizer",
                                                     "status": "responded", "missing_phases": ["critiques"]}])
        self.assertTrue(worker.verdict_quorum_met(chair2), "第二主持缺互评不影响通过门槛")
        self.assertEqual(worker.degraded_seats_note(advisor), "context-manager（no-response，缺独立作答）")
        self.assertEqual(worker.degraded_seats_note(chair2), "research-synthesizer（responded，缺互评）")
        # 意见收集不要求主持席：主主持盲席时照常采纳，并同样记入 degraded_seats（约定 P1）
        opinions = self.load(OPINIONS_SCENARIO)["verdict"]
        self.assertEqual(opinions["degraded_seats"], [{"index": 0, "seat": "chair", "persona": "strategy-analyst",
                                                       "status": "blind", "missing_phases": ["responses"]}])
        for name in VERDICT_SCENARIOS:
            if name not in VERDICT_ABSENT and name != OPINIONS_SCENARIO:
                with self.subTest(name=name):
                    verdict = self.load(name)["verdict"]
                    self.assertEqual(verdict["degraded_seats"], [])
                    self.assertIsNone(worker.degraded_seats_note(verdict))

    def test_recorded_opinions_only_round(self):
        # 第 1 轮提示词依赖的约定：意见收集完成时研讨不完整、不能作为通过依据，但意见齐全
        verdict = self.load(OPINIONS_SCENARIO)["verdict"]
        self.assertIs(verdict["collect"], True)
        self.assertIs(verdict["complete"], False)
        self.assertIs(verdict["opinions_complete"], True)
        self.assertIs(verdict["collected_only"], True)
        self.assertEqual(verdict["opinion_problems"], [])
        self.assertIs(verdict["passable"], False)
        self.assertEqual({v["final_phase"] for v in verdict["seat_verdicts"]}, {"responses"})

    def test_verdict_keys_the_worker_relies_on(self):
        result = self.load("ok")["result"]
        for key in worker.PREFLIGHT_LEVEL_KEYS + ("details",):
            self.assertIn(key, result)
        self.assertTrue({"Claude", "Codex", "Antigravity", "插件配置", "席位配置"} <= set(result["details"]))

    def test_incomplete_preflight_waits_instead_of_continuing(self):
        # 讨论组约定：预检超时或中断时退出 5，result.json 为独立状态对象，不含额度等级
        raw = json.dumps({"status": "timeout", "exit_code": 5, "stage": "claude-query", "reason": "总预算耗尽"})
        outcome, _ = classify(5, "额度预检超时（阶段：claude-query）：总预算耗尽\n结论：预检未完成，额度未判定，拒绝启动\n", raw)
        self.assertEqual(outcome, "incomplete")

    def test_untrusted_verdict_is_validated(self):
        for raw in ("[]", "{}", '{"quota_level": 3, "config_level": 0, "seat_level": 0, "overall": 3}',
                    '{"quota_level": "2", "config_level": 0, "seat_level": 0, "overall": 2}', "not json"):
            self.assertIsNone(worker.parse_preflight_verdict(raw), raw)

    def test_verifier_seat_requires_grounded_citations(self):
        seats = json.loads((Path(__file__).parent / "council-seats.default.json").read_text(encoding="utf-8"))["seats"]
        verifier = next(seat for seat in seats if seat["id"] == "verifier")
        for text in ("完整副本按实际送审文件行号定位", "连续节选按材料标注的原稿起始行换算", "章节级精度"):
            self.assertIn(text, verifier["responsibility"])

    def test_timeout_diagnostic_marks_missing_exit_and_usage_unknown(self):
        diagnostic = worker.council_cli_diagnostic(subprocess.CompletedProcess([], None, "", ""), None, "timeout")
        self.assertEqual(diagnostic["category"], "timeout")
        self.assertEqual(diagnostic["exit_code"], "unknown")
        for key in ("output_tokens", "thinking_tokens", "input_tokens"):
            self.assertEqual(diagnostic[key], "unknown", key)

    def test_prompts_use_the_entry_contract(self):
        old = worker.HOME
        worker.HOME = Path("/srv/discussion")
        try:
            prompts = {stage: worker.build_prompt(worker.HOME / "debates" / "001-sota-x", stage) for stage in ("r1", "r2", "r3", "r4")}
        finally:
            worker.HOME = old
        for stage, prompt in prompts.items():
            with self.subTest(stage=stage):
                self.assertIn("scripts/council-run.sh --check", prompt)
                self.assertIn("--archive-dir debates/001-sota-x/runs/", prompt)
                self.assertIn('"quota_blocked": true', prompt)
                self.assertNotRegex(prompt, r"先\s*--dry-run|使用 --dry-run")
        # 提示词中的入口命令会被 hook 识别为长任务；直接调用插件 council 被拒绝
        self.assertEqual(worker.council_command('scripts/council-run.sh --archive-dir debates/001-sota-x/runs/r1-1 "议题" --goal review'), "entry")
        self.assertEqual(worker.council_command("scripts/council-run.sh --check --archive-dir debates/001-sota-x/runs/r1-check-1"), "entry")
        self.assertEqual(worker.council_command('"$P/scripts/orchestrate.sh" council "议题"'), "direct")
        # 各轮正式运行都带 --collect（法定人数不足时按意见收集采纳）；任务书或报告要求按“路径:行号”引用，避免被插件判为盲席
        for stage, prompt in prompts.items():
            with self.subTest(stage=stage):
                self.assertIn("scripts/council-run.sh --collect --archive-dir", prompt)
                self.assertIn("collected_only", prompt)
        self.assertIn("debates/001-sota-x/sota/r1-brief.md:行号", prompts["r1"])
        # 职责与清单以调度器注入的冻结快照为准，避免把讨论组默认清单误当权威来源
        self.assertIn("固定职责与席位清单以调度器注入的 COUNCIL_INPUT_SEATS_CONFIG 议题冻结快照为准", prompts["r1"])
        self.assertNotIn("固定职责与默认清单来自 .claude/council-seats.json", prompts["r1"])
        for stage in ("r2", "r3", "r4"):
            self.assertIn(f"debates/001-sota-x/sota/{stage}-body.md:行号", prompts[stage])
        # 插件引用校验只认相对项目根目录的 ASCII 路径：各轮任务写明引用格式
        for stage, prompt in prompts.items():
            with self.subTest(stage=stage):
                self.assertIn("只含 ASCII 字符", prompt)
        # 引用定位只允许三档，不再允许“行号近似”或按副本行序估算
        for stage in ("r2", "r3", "r4"):
            with self.subTest(stage=stage):
                self.assertIn("完整副本按实际送审文件的行号", prompts[stage])
                self.assertIn("连续节选按材料标注的原稿起始行换算", prompts[stage])
                self.assertIn("章节级精度", prompts[stage])
                self.assertIn("章节起始行索引", prompts[stage])
                self.assertNotIn("行号在文件行数内即可近似", prompts[stage])
        # 核验席交付：末行 VERDICT、有异议时省略通过清单、APPROVE 须附真实路径:行号
        for stage, prompt in prompts.items():
            with self.subTest(stage=stage):
                self.assertIn("全文最后一个非空行", prompt)
                self.assertIn("省略“已核验通过”清单", prompt)
                self.assertIn("不要只写裸 `VERDICT: APPROVE`", prompt)
                self.assertIn("VERDICT: APPROVE|REVISE|BLOCK", prompt)
                self.assertIn("每条用无序列表 `- ` 开头并紧接完整路径:行号", prompt)
                self.assertIn("不要用 `1.`、`1)` 等数字编号", prompt)
                self.assertIn("不要写只含“异议/问题/阻塞项”等关键词的小节标题", prompt)
        self.assertEqual(worker.council_command('scripts/council-run.sh --collect --archive-dir debates/001-sota-x/runs/r1-1 "议题" --goal advice'), "entry")


class PinnedCopyRequirement(unittest.TestCase):
    """固定副本文件只对入口读取固定配置的讨论组版本必需，旧版本仍可通过真实脚本兼容测试"""

    def project(self, entry, files=()):
        tmp = tempfile.TemporaryDirectory(prefix="pin-requirement-")
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for f in REQUIRED_FILES + ("scripts/lib/council-env.sh",) + tuple(files):
            (root / f).parent.mkdir(parents=True, exist_ok=True)
            (root / f).write_text("", encoding="utf-8")
        (root / "scripts/lib/council-env.sh").write_text(entry, encoding="utf-8")
        return root

    def test_old_entry_does_not_require_pin_files(self):
        root = self.project('COUNCIL_PLUGIN_ORCH="${COUNCIL_PLUGIN_ORCH:-}"\n')
        self.assertFalse(uses_pinned_copy(root))
        self.assertEqual(missing_files(root), [])

    def test_pinned_entry_requires_pin_files(self):
        entry = 'pin_config="$COUNCIL_ROOT/.claude/octopus-pin.json"\n'
        self.assertTrue(uses_pinned_copy(self.project(entry)))
        self.assertEqual(missing_files(self.project(entry)), list(PIN_FILES))
        self.assertEqual(missing_files(self.project(entry, PIN_FILES)), [])


# ---------------------------------------------------------------------------
# 2. 真实脚本：DISCUSSION_GROUP_DIR 指向讨论组项目时运行
# ---------------------------------------------------------------------------
@unittest.skipUnless(LIVE_DIR, "未设置 DISCUSSION_GROUP_DIR，跳过对讨论组真实脚本的兼容测试")
class LiveDiscussionGroup(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        missing = missing_files(LIVE_DIR)
        if missing:
            raise AssertionError(f"讨论组项目缺少执行器依赖的文件：{', '.join(missing)}")
        cls.box = Sandbox(LIVE_DIR)

    @classmethod
    def tearDownClass(cls):
        cls.box.close()

    def test_interpretation_preflight_runs_locked_script_for_each_runner(self):
        bindings = [
            {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "effort": "high", "routeId": "native",
             "routeRevision": "1", "originVendor": "anthropic", "modelFamily": "claude",
             "canonicalOriginKey": "anthropic:claude", "originAssurance": "approved-route"},
            {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high", "routeId": "native",
             "routeRevision": "1", "originVendor": "openai", "modelFamily": "gpt",
             "canonicalOriginKey": "openai:gpt", "originAssurance": "approved-route"},
            {"runnerType": "agy", "modelId": "gemini-3.8-flash-high", "effort": "high", "routeId": "native",
             "routeRevision": "1", "originVendor": "google", "modelFamily": "gemini",
             "canonicalOriginKey": "google:gemini", "originAssurance": "approved-route"},
            {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
             "upstreamProviderId": "opencode-go", "routeId": "native", "routeRevision": "1",
             "originVendor": "zhipu", "modelFamily": "glm", "canonicalOriginKey": "zhipu:glm",
             "originAssurance": "approved-route"},
        ]
        choices = [(binding, "v2.0.31") for binding in bindings] + [(bindings[-1], "v1.2.0")]
        for binding, version in choices:
            runner = binding["runnerType"]
            with self.subTest(runner=runner, version=version), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                bin_dir = wd / "bin"
                bin_dir.mkdir()
                cli = bin_dir / runner
                script = FAKE_CLI if runner != "opencode" else (
                    '#!/usr/bin/env python3\n'
                    'import json, os, sys\n'
                    f'if "--version" in sys.argv: print("opencode {version}", file=sys.stderr); sys.exit(0)\n'
                    f'assert ("--standalone" in sys.argv) == {version.startswith("v2")!r}\n'
                    + ('assert "opencode-go/glm-5.3#high" in sys.argv\n' if version.startswith("v2")
                       else 'assert "--variant" in sys.argv and sys.argv[sys.argv.index("--variant") + 1] == "high"\n'
                            'assert "opencode-go/glm-5.3" in sys.argv and not any("#high" in a for a in sys.argv)\n')
                    + 'assert not any(k in os.environ for k in ("ROUTE_SECRET_FIXTURE","OPENCODE_STATUS_FILE","OPENCODE_USAGE_FILE"))\n'
                    'print(json.dumps({"type":"text","part":{"text":"MODEL_OK"}}))\n')
                cli.write_text(script, encoding="utf-8")
                cli.chmod(0o755)
                w = worker.Worker()
                search_path = os.pathsep.join([str(bin_dir), str(Path(sys.executable).parent), "/usr/bin", "/bin"])
                if shutil.which("jq"):
                    (bin_dir / "jq").symlink_to(shutil.which("jq"))
                env = {**self.box.env, "PATH": search_path, "HOME": str(wd), "CLAUDE_CONFIG_DIR": str(wd)}
                with patch.dict(os.environ, env, clear=True), \
                     patch.object(worker, "HOME", self.box.root), patch.object(worker, "AGENT_USER", ""):
                    w.run_interpretation_preflight(wd, binding)
                raw = json.loads((wd / "sota" / "interp-preflight.json").read_text(encoding="utf-8"))
                self.assertEqual(raw["providers"], [runner])
                self.assertEqual(raw["seat_level"], 0)
                self.assertLess(raw["quota_level"], 2)

    def test_native_only_scoped_preflight_filters_agent_env_and_uses_one_usage_source(self):
        # 仅 OpenCode 自动阶段：主脚本只做 --no-probe 结构检查，且必须经切换模型 UID 后的
        # 环境白名单启动；agent.env 的 OPENCODE_API_KEY/QUOTA_OPENCODE_API_KEY、状态/用量文件
        # 与余额文件不得让锁定脚本触发额外用量查询，仅 CLI active 导出路径发出一次只读 GET。
        self.box.prepare(None)
        v2_cfg = {
            "protocol": 2, "configId": "native-only", "routes": [],
            "bindings": {
                "b-host": {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
                           "upstreamProviderId": "opencode-go", "originVendor": "zhipu", "modelFamily": "glm"},
                "b-primary": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high",
                              "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "non_voting"},
                "b-skeptic": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high",
                              "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "strong"},
                "b-advisor": {"runnerType": "agy", "modelId": "gemini-3.8-flash-high", "effort": "high",
                              "originVendor": "google", "modelFamily": "gemini", "votingPolicy": "ordinary_optional"},
                "b-verifier": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high",
                               "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "ordinary_required"},
                "b-secondary": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high",
                                "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "non_voting"},
                "b-review": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high",
                             "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "non_voting"},
            },
            "host": {"bindingRef": "b-host"},
            "council": {"seats": [
                {"id": "primary-chair", "bindingRef": "b-primary", "votingPolicy": "non_voting"},
                {"id": "skeptic", "bindingRef": "b-skeptic", "votingPolicy": "strong"},
                {"id": "advisor", "bindingRef": "b-advisor", "votingPolicy": "ordinary_optional"},
                {"id": "verifier", "bindingRef": "b-verifier", "votingPolicy": "ordinary_required"},
                {"id": "secondary-chair", "bindingRef": "b-secondary", "votingPolicy": "non_voting"},
            ]},
            "finalReview": {"bindingRef": "b-review"},
        }
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text(encoding="utf-8"))
        seats_doc, _ = worker.build_interpretation_seats_config(v2_cfg["bindings"]["b-host"], defaults)
        seats_file = self.box.base / "native-only-seats.json"
        seats_file.write_text(json.dumps(seats_doc, ensure_ascii=False), encoding="utf-8")
        http_reqs = []

        class UsageHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                http_reqs.append((self.path, self.headers.get("Authorization")))
                body = json.dumps({"usage": {
                    "rolling": {"percent": 10}, "weekly": {"percent": 20}, "monthly": {"percent": 30}}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                return

        with tempfile.TemporaryDirectory(dir=self.box.base) as tmp, \
                socketserver.ThreadingTCPServer(("127.0.0.1", 0), UsageHandler) as srv:
            srv.daemon_threads = True
            srv_thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
            srv_thread.start()
            try:
                wd = Path(tmp)
                (wd / "sota").mkdir()
                log = wd / "opencode-calls.json"
                export_log = wd / "opencode-exports.json"
                cli = wd / "opencode"
                cli.write_text(
                    "#!/usr/bin/env python3\nimport json, os, sys\n"
                    "if '--version' in sys.argv: print('opencode v2.0.31'); sys.exit(0)\n"
                    "for bad in ('OPENCODE_API_KEY', 'QUOTA_OPENCODE_API_KEY', 'OPENCODE_BALANCE_FILE', "
                    "'OPENCODE_STATUS_FILE', 'OPENCODE_USAGE_FILE'):\n"
                    "    assert bad not in os.environ, bad\n"
                    "if 'auth' in sys.argv and 'export' in sys.argv:\n"
                    f"    open({str(export_log)!r}, 'a').write(json.dumps(sys.argv) + '\\n')\n"
                    "    print(json.dumps({'connections': [{'type': 'stored', 'active': True, "
                    "'value': {'key': 'ACTIVE_CLI_KEY_ONLY'}}]}))\n"
                    "    sys.exit(0)\n"
                    f"open({str(log)!r}, 'a').write(json.dumps(sys.argv) + '\\n')\n"
                    "print(json.dumps({'type': 'text', 'part': {'text': 'MODEL_OK'}}))\n", encoding="utf-8")
                cli.chmod(0o755)
                wrapper_mq = wd / "model_query.py"
                usage_url = f"http://127.0.0.1:{srv.server_address[1]}/zen/go/v1/usage"
                wrapper_mq.write_text(
                    f"import sys\nsys.path.insert(0, {str(Path(worker.MODEL_QUERY).parent)!r})\n"
                    "import model_capabilities as mc\n"
                    f"mc.USAGE_PROVIDERS['opencode-go']['url'] = {usage_url!r}\n"
                    "sys.exit(mc.main())\n", encoding="utf-8")
                balance_file = wd / "balance.json"
                balance_file.write_text('{"status":"ok","usage":{"rolling":{"percent":99}}}', encoding="utf-8")
                status_file = wd / "status.json"
                status_file.write_text('{"status":"ok","provider":"opencode"}', encoding="utf-8")
                usage_file = wd / "usage.json"
                usage_file.write_text('{"status":"ok","provider":"opencode"}', encoding="utf-8")
                env = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}", "HOME": str(wd),
                       "OPENCODE_API_KEY": "synthetic", "QUOTA_OPENCODE_API_KEY": "synthetic",
                       "OPENCODE_BALANCE_FILE": str(balance_file),
                       "OPENCODE_STATUS_FILE": str(status_file), "OPENCODE_USAGE_FILE": str(usage_file)}
                w = worker.Worker()
                w.model_config = v2_cfg
                w.seats_file = seats_file
                with patch.dict(os.environ, env, clear=True), patch.object(worker, "HOME", self.box.root), \
                        patch.object(worker, "HOME_FD", None), patch.object(worker, "AGENT_USER", ""), \
                        patch.object(worker, "MODEL_QUERY", wrapper_mq), \
                        patch.object(worker, "PREFLIGHT_SCOPED", True), \
                        patch.object(w, "report"), patch.object(w, "sleep_until", side_effect=worker.Cancelled):
                    w.run_preflight(wd, "draft")
            finally:
                srv.shutdown()
                srv_thread.join(timeout=1)
            self.assertEqual(http_reqs, [("/zen/go/v1/usage", "Bearer ACTIVE_CLI_KEY_ONLY")],
                             "只应经 CLI active 导出路径发起一次只读用量 GET")
            exports = [json.loads(line) for line in export_log.read_text(encoding="utf-8").splitlines() if line]
            self.assertEqual(len(exports), 1)
            calls = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines() if line]
            self.assertEqual(len(calls), 1, "仅主脚本结构门槛后的一次原生短请求")
            argv = calls[0]
            self.assertIn("opencode-go/glm-5.3#high", argv)
            self.assertEqual(w.preflight["code"], 0, w.preflight)
            self.assertEqual(w.preflight["providers"]["OpenCode"]["level"], 0)
            self.assertTrue(any("OpenCode Go｜5 小时剩 90%；周剩 80%；月剩 70%" in line
                                for line in w.preflight["providers"]["OpenCode"]["lines"]), w.preflight)

    def test_native_sanitizer_real_locked_script_diagnostics(self):
        # 真实锁定脚本的失败尾行经模型侧清洗器投影：未确认回复与自由文本不得伪造 [1308]，
        # 认可四位业务码才保留数字码，且敏感哨兵文本不得泄漏到共用判定或快照。
        self.box.prepare(None)
        binding = {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
                   "upstreamProviderId": "opencode-go", "routeId": "native", "routeRevision": "1",
                   "originVendor": "zhipu", "modelFamily": "glm"}
        cases = (
            ("unconfirmed-reply", 0, json.dumps({"type": "status", "text": "quota [1308] SECRET_SENTINEL"}), "",
             2, "transient", "探测失败或额度未知（未确认回复）", False),
            ("generic-crash", 1, "", "quota-preflight crashed SECRET_SENTINEL",
             2, "transient", "探测执行失败（未匹配业务分类）", False),
            ("english-rate-limit", 1, "", "usage limit reached SECRET_SENTINEL",
             2, "quota", "探测执行失败：额度不足或限流", False),
            ("explicit-1308", 1, "", "[1308] 已达到5小时的使用上限。SECRET_SENTINEL",
             2, "quota", "[1308][已达到5小时的使用上限。]", True),
        )
        for name, rc, stdout_line, stderr_line, exp_level, exp_cat, exp_substr, expect_1308 in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                cli = wd / "opencode"
                cli.write_text(
                    "#!/usr/bin/env python3\nimport sys\n"
                    "if '--version' in sys.argv: print('opencode v2.0.31', file=sys.stderr); sys.exit(0)\n"
                    f"if {stdout_line!r}: print({stdout_line!r})\n"
                    f"if {stderr_line!r}: print({stderr_line!r}, file=sys.stderr)\n"
                    f"sys.exit({rc})\n", encoding="utf-8")
                cli.chmod(0o755)
                child = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}", "HOME": str(wd)}
                w = worker.Worker()
                manual = {"deadline": time.monotonic() + 30, "cancelled": lambda: False, "return_raw": True}
                with patch.dict(os.environ, child, clear=True), patch.object(worker, "HOME", self.box.root), \
                        patch.object(worker, "AGENT_USER", ""), patch.object(worker, "quota_child_env", return_value=child), \
                        patch.object(w, "_native_usage", return_value={"provider": "opencode-go", "status": "unsupported", "windows": []}):
                    shot = w.run_interpretation_preflight(wd, binding, manual=manual)
                detail = shot["parsed"]["details"]["OpenCode"]
                joined = "\n".join(detail["lines"])
                self.assertNotIn("SECRET_SENTINEL", joined)
                self.assertEqual(detail["level"], exp_level, detail)
                self.assertEqual(detail.get("_category"), exp_cat, detail)
                self.assertIn(exp_substr, joined)
                if expect_1308:
                    self.assertIn("[1308]", joined)
                else:
                    self.assertNotIn("[1308]", joined)

    def test_manual_discussion_separates_opencode_seats_from_the_compat_route_balance(self):
        # 锁定脚本在 Claude 兼容路由和原生 OpenCode 席位共用余额入口：带上兼容路由的余额时，
        # OpenCode 席位耗尽会被余额掩盖。手工额度检查因此分两段：兼容路由按自己的余额，
        # OpenCode 席位逐个做不带余额文件的定向预检。
        self.box.prepare(None)
        with tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
            wd = Path(tmp)
            script = self.box.root / "scripts/quota-preflight.sh"
            cli = wd / "opencode"
            # 替身须用两端都有的解释器：/usr/bin/sh 在 macOS 上不存在，PATH 会继续落到本机真实的 opencode
            cli.write_text("#!/bin/sh\nprintf 'usage limit reached\\n' >&2\nexit 1\n")
            cli.chmod(0o755)
            result = wd / "result.json"
            account = wd / "compat-balance.json"
            env = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}",
                   "QUOTA_RESULT_FILE": str(result), "QUOTA_CLAUDE_COMPAT_HOST": "1",
                   "QUOTA_STAGE_ONLY_COMPAT_CLAUDE": "1", "OPENCODE_SPECS": "opencode-go/glm-5.3"}
            for name in ("DEEPSEEK_API_KEY", "DEEPSEEK_BALANCE_FILE", "OPENCODE_API_KEY",
                         "OPENCODE_BALANCE_FILE", "OPENCODE_STATUS_FILE", "OPENCODE_USAGE_FILE"):
                env.pop(name, None)

            account.write_text(json.dumps({"balance": {"total_balance": "20", "currency": "USD"}}))
            cmd = ["bash", str(script), "--providers", "claude,opencode"]
            shared = subprocess.run(cmd, env={**env, "OPENCODE_BALANCE_FILE": str(account)},
                                    capture_output=True, text=True, timeout=30)
            self.assertTrue(result.exists(), shared.stderr)
            details = json.loads(result.read_text())["details"]
            self.assertLess(details["Claude"]["level"], 2, shared.stdout)
            self.assertLess(details["OpenCode"]["level"], 2, shared.stdout)

            result.unlink()
            separate = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30)
            self.assertTrue(result.exists(), separate.stderr)
            self.assertEqual(json.loads(result.read_text())["details"]["OpenCode"]["level"], 2, separate.stdout)

            # 执行器的手工额度检查：主预检只查 Claude 并带兼容路由的余额，GLM Coding Plan 席位单独探测
            route_id = "route-opencode-compat"
            route = {"id": route_id, "version": "2", "originVendor": "opencode", "modelFamily": "opencode",
                     "endpoint": "https://opencode.example",
                     "models": {"glm-5.3": {"upstreamModel": "glm-5.3", "originVendor": "zhipu", "modelFamily": "glm"}}}
            config = {"protocol": 2, "configId": "separate-accounts", "routes": [route],
                      "host": {"bindingRef": "host"}, "finalReview": {"bindingRef": "host"},
                      "council": {"seats": [{"id": "advisor", "role": "advisor", "bindingRef": "seat"}]},
                      "bindings": {"host": {"runnerType": "claude", "modelId": "glm-5.3", "routeId": route_id,
                                            "routeRevision": "2", "originVendor": "zhipu", "modelFamily": "glm"},
                                   "seat": {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4",
                                            "effort": None, "upstreamProviderId": "zhipuai-coding-plan",
                                            "routeId": "native", "routeRevision": "1",
                                            "originVendor": "zhipu", "modelFamily": "glm"}}}
            job = {"id": "account-scope", "mode": "discussion", "stage": "council",
                   "targetProviders": ["claude", "opencode"], "modelConfig": config, "leaseRemainingSec": 100}
            probed = ["本轮 OpenCode 席位机型：zhipuai-coding-plan/glm-5.4",
                      "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1308][已达到5小时的使用上限。]"]

            def main_pass(cmd, timeout, cwd=None, cancelled=None, env=None, cleanup_timeout=None, deadline=None):
                target = Path(next(a.split("=", 1)[1] for a in cmd if a.startswith("QUOTA_RESULT_FILE=")))
                target.write_text(json.dumps({"quota_level": 0, "config_level": 0, "seat_level": 0, "overall": 0,
                                              "providers": ["claude"], "details": {
                                                  "Claude": {"level": 0, "lines": ["兼容路由（OpenCode）：可用"]}}}))
                return subprocess.CompletedProcess(cmd, 0, "", "")

            w = worker.Worker()
            old = w.preflight = {"providers": {"OpenCode": {"level": 2}}}
            with patch.object(worker, "HOME", self.box.root), patch.object(worker, "HOME_FD", None), \
                 patch.object(worker, "AGENT_USER", ""), patch.object(worker, "load_route_secret", return_value="fixture"), \
                 patch.object(worker, "load_registered_routes", return_value=[route]), \
                 patch.object(worker, "configured_seats", return_value={"seats": []}), \
                 patch.object(worker, "fetch_opencode_balance", return_value=({"currency": "USD", "total_balance": "20.00"}, None)) as fetch, \
                 patch.object(w, "_manual_lease_active", return_value=True), \
                 patch.object(w, "check_shared_ready", return_value=None), \
                 patch.object(w, "_manual_prepare_opencode", return_value=None), \
                 patch.object(worker, "run_agent", side_effect=main_pass) as run, \
                 patch.object(w, "run_interpretation_preflight", return_value={"code": 2, "parsed": {"details": {
                     "OpenCode": {"level": 2, "lines": probed}}}}) as probe, \
                 patch.object(w, "_submit_manual_preflight") as submit:
                w.process_preflight_job(job)
            cmd = run.call_args.args[0]
            self.assertEqual(cmd[cmd.index("--providers") + 1], "claude", "主预检不查 OpenCode")
            self.assertTrue(any(a.startswith("OPENCODE_BALANCE_FILE=") for a in cmd), "兼容路由仍按自己的余额检查")
            fetch.assert_called_once()
            self.assertEqual(probe.call_args.args[1]["modelId"], "zhipuai-coding-plan/glm-5.4")
            entries = submit.call_args.args[1]
            self.assertEqual({name: entry["level"] for name, entry in entries.items()}, {"Claude": 0, "OpenCode": 2},
                             "OpenCode 席位耗尽不被 Go 的余额掩盖")
            self.assertEqual(entries["OpenCode"]["scopeKind"], "discussion")
            self.assertNotIn("error", submit.call_args.kwargs)
            self.assertIs(w.preflight, old, "手工路径不在站点确认前改写本地快照")

    def test_manual_discussion_preflight_runs_opencode_seat_probe_without_the_compat_balance(self):
        # 真实锁定脚本下的两段手工预检：主预检只查 Claude（按兼容路由的 Go 余额），
        # OpenCode 席位的定向预检不带余额文件，席位耗尽时如实报告。
        route = {"id": "route-opencode-compat", "version": "2", "originVendor": "opencode", "modelFamily": "opencode",
                 "endpoint": "https://opencode.example",
                 "models": {"glm-5.3": {"upstreamModel": "glm-5.3", "originVendor": "zhipu", "modelFamily": "glm"}}}
        compat = {"runnerType": "claude", "modelId": "glm-5.3", "effort": None, "routeId": route["id"],
                  "routeRevision": "2", "originVendor": "zhipu", "modelFamily": "glm"}
        glm = {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4", "effort": None,
               "upstreamProviderId": "zhipuai-coding-plan", "routeId": "native", "routeRevision": "1",
               "originVendor": "zhipu", "modelFamily": "glm"}
        balance = {"currency": "USD", "total_balance": "20.00"}
        exhausted = "[1308][已达到5小时的使用上限。]"
        # 智谱用量接口本期未适配：短请求通过时仍按“余量未知”记风险，耗尽时按额度不可用。
        for reply, level, risk_only in (("OK", 1, True), (exhausted, 2, False)):
            with self.subTest(reply=reply), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                cli = wd / "opencode"
                cli.write_text(
                    "#!/usr/bin/env python3\nimport json, os, sys\n"
                    "if '--version' in sys.argv: print('opencode v2.0.31', file=sys.stderr); sys.exit(0)\n"
                    "assert 'OPENCODE_BALANCE_FILE' not in os.environ\n"
                    "open(os.path.dirname(sys.argv[0]) + '/probe.json', 'w').write(json.dumps(sys.argv))\n"
                    + ("print(json.dumps({'type': 'text', 'part': {'text': 'MODEL_OK'}}))\n" if reply == "OK"
                       else f"print({reply!r}, file=sys.stderr); sys.exit(1)\n"), encoding="utf-8")
                cli.chmod(0o755)
                self.box.prepare("seeded-global")
                w = worker.Worker()
                w.model_config = {
                    "protocol": 2, "configId": "mixed-accounts", "routes": [route],
                    "bindings": {"compat": compat, "seat": glm},
                    "host": {"bindingRef": "compat"}, "finalReview": {"bindingRef": "compat"},
                    "council": {"seats": [{"id": i, "role": r, "bindingRef": "compat"} for i, r in (
                        ("primary-chair", "chair"), ("skeptic", "skeptic"), ("verifier", "verifier"), ("secondary-chair", "chair"))
                    ] + [{"id": "advisor", "role": "advisor", "bindingRef": "seat"}]}}
                # 手工预检只向脚本放行登录相关的环境；沙箱的替身编排器须经同一个入口带入
                child = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}"}
                manual = {"providers": ["claude", "opencode"], "cancelled": lambda: False,
                          "deadline": time.monotonic() + 120}
                with patch.dict(os.environ, child, clear=True), patch.object(worker, "HOME", self.box.root), \
                        patch.object(worker, "AGENT_USER", ""), patch.object(worker, "quota_child_env", return_value=child), \
                        patch.object(worker, "load_route_secret", return_value="fixture"), \
                        patch.object(worker, "load_registered_routes", return_value=[route]), \
                        patch.object(worker, "fetch_opencode_balance", return_value=(balance, None)):
                    result = w.run_preflight(wd, "r1", manual=manual)
                self.assertEqual(result["checked"], ["Claude", "OpenCode"])
                self.assertEqual(result["code"], level)
                self.assertEqual(result["parsed"]["providers"]["Claude"]["level"], 0, "兼容路由按自己的余额判定")
                entry = result["parsed"]["providers"]["OpenCode"]
                self.assertEqual(entry["level"], level, entry["lines"])
                if risk_only:
                    self.assertTrue(any("余量未知" in line for line in entry["lines"]), entry["lines"])
                    self.assertFalse(any(exhausted in line for line in entry["lines"]), entry["lines"])
                else:
                    self.assertTrue(any(exhausted in line for line in entry["lines"]), entry["lines"])
                argv = json.loads((wd / "probe.json").read_text(encoding="utf-8"))
                self.assertEqual(argv[argv.index("--model") + 1], "zhipuai-coding-plan/glm-5.4")
                self.assertFalse((wd / "sota" / "interp-preflight.json").exists(), "定向预检的临时文件用后即清")

    def test_locked_opencode_preflight_separates_authentication_from_quota(self):
        binding = {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "originVendor": "zhipu",
                   "upstreamProviderId": "opencode-go", "modelFamily": "glm", "canonicalOriginKey": "zhipu:glm"}
        # 认证失败按环境暂停；未匹配的探测失败按暂态复查；额度文案进入等待。
        cases = (("unauthorized", worker.Cancelled, "", "env"),
                 ("unexpected failure", worker.Cancelled, "", "transient"),
                 ("usage limit reached", worker.Cancelled, "", None))
        for diagnostic, outcome, reason, kind in cases:
            with self.subTest(diagnostic=diagnostic), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                cli = wd / "opencode"
                cli.write_text(
                    "#!/usr/bin/env python3\nimport os, sys\n"
                    "if '--version' in sys.argv: print('2.0.1'); sys.exit(0)\n"
                    "assert '--standalone' in sys.argv\n"
                    "assert 'ROUTE_SECRET_FIXTURE' not in os.environ and 'OPENCODE_STATUS_FILE' not in os.environ\n"
                    "assert os.environ['CODEX_HOME'] == '/fixture/codex' and os.environ['XDG_DATA_HOME'] == '/fixture/xdg'\n"
                    f"print({diagnostic!r}, file=sys.stderr); sys.exit(1)\n", encoding="utf-8")
                cli.chmod(0o755)
                original_launcher = worker.agent_command
                def launch_with_agent_env(cmd, *args):
                    return original_launcher(["/usr/bin/env", "ROUTE_SECRET_FIXTURE=fixture-secret",
                                              "OPENCODE_STATUS_FILE=/unrelated-status.json",
                                              "CODEX_HOME=/fixture/codex", "XDG_DATA_HOME=/fixture/xdg", *cmd], *args)
                env = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}"}
                w = worker.Worker()
                with patch.dict(os.environ, env, clear=True), patch.object(worker, "HOME", self.box.root), \
                     patch.object(worker, "AGENT_USER", ""), patch.object(worker, "agent_command", side_effect=launch_with_agent_env), \
                     patch.object(w, "report") as report, patch.object(w, "sleep_until", side_effect=worker.Cancelled) as wait:
                    with self.assertRaisesRegex(outcome, reason):
                        w.run_interpretation_preflight(wd, binding)
                    self.assertEqual(wait.call_count, int(outcome is worker.Cancelled))
                    waiting = next(c.kwargs["progress"]["waiting"] for c in report.call_args_list
                                   if c.args[0] == "wait")
                    self.assertEqual(waiting.get("kind"), kind, diagnostic)
                    if kind == "env":
                        self.assertIn("认证", waiting["reason"])
                    elif kind == "transient":
                        self.assertIn("暂未通过", waiting["reason"])

    def test_locked_opencode_preflight_accepts_glm_coding_plan_binding(self):
        # 智谱官方订阅经 OpenCode 内置提供方派发：锁定脚本无需改动即可校验席位计划并完成定向预检
        binding = {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4", "effort": None,
                   "upstreamProviderId": "zhipuai-coding-plan", "routeId": "native", "routeRevision": "1",
                   "originVendor": "zhipu", "modelFamily": "glm", "canonicalOriginKey": "zhipu:glm",
                   "originAssurance": "approved-route"}
        with tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
            wd = Path(tmp)
            bin_dir = wd / "bin"
            bin_dir.mkdir()
            cli = bin_dir / "opencode"
            cli.write_text(
                '#!/usr/bin/env python3\n'
                'import json, os, sys\n'
                'assert "ZHIPU_BALANCE_FILE" not in os.environ and not any(k.startswith("ROUTE_SECRET_") for k in os.environ)\n'
                'if "--version" in sys.argv: print("opencode v2.0.31", file=sys.stderr); sys.exit(0)\n'
                'assert "--standalone" in sys.argv and "--model" in sys.argv\n'
                'assert sys.argv[sys.argv.index("--model") + 1] == "zhipuai-coding-plan/glm-5.4", sys.argv\n'
                'print(json.dumps({"type":"text","part":{"text":"MODEL_OK"}}))\n', encoding="utf-8")
            cli.chmod(0o755)
            w = worker.Worker()
            search_path = os.pathsep.join([str(bin_dir), str(Path(sys.executable).parent), "/usr/bin", "/bin"])
            if shutil.which("jq"):
                (bin_dir / "jq").symlink_to(shutil.which("jq"))
            env = {**self.box.env, "PATH": search_path, "HOME": str(wd), "CLAUDE_CONFIG_DIR": str(wd)}
            with patch.dict(os.environ, dict(env, ZHIPU_BALANCE_FILE="private", ROUTE_SECRET_TEST="synthetic"), clear=True), \
                 patch.object(worker, "HOME", self.box.root), patch.object(worker, "AGENT_USER", ""):
                w.run_interpretation_preflight(wd, binding)
            raw = json.loads((wd / "sota" / "interp-preflight.json").read_text(encoding="utf-8"))
            self.assertEqual(raw["providers"], ["opencode"])
            self.assertEqual(raw["seat_level"], 0)
            self.assertEqual(raw["opencode_specs"], ["zhipuai-coding-plan/glm-5.4"])
            self.assertLess(raw["quota_level"], 2)

    def test_locked_opencode_preflight_waits_for_glm_coding_plan_quota(self):
        binding = {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4", "effort": None,
                   "upstreamProviderId": "zhipuai-coding-plan", "originVendor": "zhipu", "modelFamily": "glm",
                   "canonicalOriginKey": "zhipu:glm"}
        # 锁定脚本只按英文文案识别额度耗尽：中文额度文案落入“探测执行失败”明细，仍按额度不足等待复查；
        # 套餐到期不会随等待恢复，仍判环境暂停并保留原因。
        cases = (("[1308][已达到5小时的使用上限。您的限额将在 2026-12-10 18:00 重置]", worker.Cancelled, None),
                 ("您的 GLM Coding Plan 套餐已到期，暂无法使用", worker.Cancelled, "env"))
        for diagnostic, outcome, kind in cases:
            with self.subTest(diagnostic=diagnostic), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                cli = wd / "opencode"
                cli.write_text(
                    "#!/usr/bin/env python3\nimport os, sys\n"
                    "if '--version' in sys.argv: print('2.0.1'); sys.exit(0)\n"
                    "assert '--standalone' in sys.argv\n"
                    f"print({diagnostic!r}, file=sys.stderr); sys.exit(1)\n", encoding="utf-8")
                cli.chmod(0o755)
                env = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}"}
                w = worker.Worker()
                with patch.dict(os.environ, env, clear=True), patch.object(worker, "HOME", self.box.root), \
                     patch.object(worker, "AGENT_USER", ""), patch.object(w, "report") as report, \
                     patch.object(w, "sleep_until", side_effect=worker.Cancelled) as wait:
                    with self.assertRaises(outcome):
                        w.run_interpretation_preflight(wd, binding)
                    self.assertEqual(wait.call_count, int(outcome is worker.Cancelled))
                    waiting = next(c.kwargs["progress"]["waiting"] for c in report.call_args_list
                                   if c.args[0] == "wait")
                    self.assertEqual(waiting.get("kind"), kind, diagnostic)
                    if kind == "env":
                        self.assertIn("套餐", waiting["reason"])

    def test_native_opencode_diagnostics_never_write_key_sentinel_to_shared_files(self):
        binding = {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
                   "upstreamProviderId": "opencode-go", "routeId": "native", "routeRevision": "1"}
        sentinel = "NATIVE-LEAK-SENTINEL-0123456789"
        with tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
            wd = Path(tmp)
            bin_dir = wd / "bin"
            bin_dir.mkdir()
            cli = bin_dir / "opencode"
            cli.write_text(
                "#!/usr/bin/env python3\nimport os, sys\n"
                "if '--version' in sys.argv: print('opencode v2.0.31', file=sys.stderr); sys.exit(0)\n"
                "assert '--standalone' in sys.argv\n"
                f"print({sentinel!r}, file=sys.stderr); sys.exit(1)\n", encoding="utf-8")
            cli.chmod(0o755)
            w = worker.Worker()
            w.preflight = {"providers": {"OpenCode": {"level": 0, "label": "✅ 可用", "lines": ["old"]}}}
            search_path = os.pathsep.join([str(bin_dir), str(Path(sys.executable).parent), "/usr/bin", "/bin"])
            if shutil.which("jq"):
                (bin_dir / "jq").symlink_to(shutil.which("jq"))
            env = {**self.box.env, "PATH": search_path, "HOME": str(wd), "CLAUDE_CONFIG_DIR": str(wd)}
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(worker, "HOME", self.box.root), patch.object(worker, "AGENT_USER", ""), \
                 patch.object(w, "report"), patch.object(w, "sleep_until", side_effect=worker.Cancelled):
                with self.assertRaises(worker.Cancelled):
                    w.run_interpretation_preflight(wd, binding)
            # 替身 CLI 源码本身含有哨兵（用于模拟上游回显），不属于待检查的共享产物。
            files = [p for p in wd.rglob("*") if p.is_file() and p != cli]
            self.assertTrue(files, "预检应留下快照或审计文件")
            for path in files:
                self.assertNotIn(sentinel, path.read_text(encoding="utf-8", errors="replace"), path)
            self.assertNotIn(sentinel, json.dumps(w.preflight, ensure_ascii=False))
            raw = json.loads((wd / "sota" / "interp-preflight.json").read_text(encoding="utf-8"))
            self.assertEqual(raw["providers"], ["opencode"])

    def test_scoped_native_opencode_sentinel_never_reaches_shared_audit(self):
        route = {"id": "route-opencode-compat", "version": "2", "originVendor": "opencode", "modelFamily": "opencode",
                 "endpoint": "https://opencode.example",
                 "models": {"glm-5.3": {"upstreamModel": "glm-5.3", "originVendor": "zhipu", "modelFamily": "glm"}}}
        compat = {"runnerType": "claude", "modelId": "glm-5.3", "effort": None, "routeId": route["id"],
                  "routeRevision": "2", "originVendor": "zhipu", "modelFamily": "glm"}
        go = {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
              "upstreamProviderId": "opencode-go", "routeId": "native", "routeRevision": "1"}
        sentinel = "AUDIT-LEAK-SENTINEL-0123456789"
        with tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
            wd = Path(tmp)
            cli = wd / "opencode"
            cli.write_text(
                "#!/usr/bin/env python3\nimport os, sys\n"
                "if '--version' in sys.argv: print('opencode v2.0.31', file=sys.stderr); sys.exit(0)\n"
                "assert '--standalone' in sys.argv\n"
                f"print({sentinel!r}, file=sys.stderr); sys.exit(1)\n", encoding="utf-8")
            cli.chmod(0o755)
            self.box.prepare("seeded-global")
            w = worker.Worker()
            w.model_config = {
                "protocol": 2, "configId": "sentinel", "routes": [route],
                "bindings": {"compat": compat, "seat": go},
                "host": {"bindingRef": "compat"}, "finalReview": {"bindingRef": "compat"},
                "council": {"seats": [{"id": i, "role": r, "bindingRef": "compat"} for i, r in (
                    ("primary-chair", "chair"), ("skeptic", "skeptic"), ("verifier", "verifier"),
                    ("secondary-chair", "chair"))] + [{"id": "advisor", "role": "advisor", "bindingRef": "seat"}]}}
            env = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}"}
            with patch.dict(os.environ, env, clear=True), patch.object(worker, "HOME", self.box.root), \
                 patch.object(worker, "AGENT_USER", ""), patch.object(worker, "PREFLIGHT_SCOPED", True), \
                 patch.object(worker, "load_route_secret", return_value="fixture"), \
                 patch.object(worker, "load_registered_routes", return_value=[route]), \
                 patch.object(worker, "fetch_opencode_balance", return_value=({
                     "currency": "USD", "total_balance": "20.00"}, None)), \
                 patch.object(w, "report"), patch.object(w, "sleep_until", side_effect=worker.Cancelled):
                with self.assertRaises(worker.Cancelled):
                    w.run_preflight(wd, "r1")
            for name in ("preflight.txt", "preflight.json", "preflight-merged.json"):
                path = wd / "sota" / name
                if path.exists():
                    self.assertNotIn(sentinel, path.read_text(encoding="utf-8", errors="replace"), name)
            self.assertNotIn(sentinel, json.dumps(w.preflight, ensure_ascii=False))

    def test_discussion_preflight_probes_glm_coding_plan_seat_under_opencode_compat_route(self):
        # Claude 席位走 OpenCode Go 兼容路由时，锁定脚本拿 Go 的余额判定同范围的 OpenCode 席位，智谱席位得不到探测；
        # 主预检通过后，执行器经真实锁定脚本补一次不带余额文件的定向预检。
        route = {"id": "route-opencode-compat", "version": "2", "originVendor": "opencode", "modelFamily": "opencode",
                 "endpoint": "https://opencode.example",
                 "models": {"glm-5.3": {"upstreamModel": "glm-5.3", "originVendor": "zhipu", "modelFamily": "glm"}}}
        compat = {"runnerType": "claude", "modelId": "glm-5.3", "effort": None, "routeId": route["id"],
                  "routeRevision": "2", "originVendor": "zhipu", "modelFamily": "glm"}
        glm = {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4", "effort": None,
               "upstreamProviderId": "zhipuai-coding-plan", "routeId": "native", "routeRevision": "1",
               "originVendor": "zhipu", "modelFamily": "glm"}
        go = {**glm, "modelId": "opencode-go/glm-5.3", "upstreamProviderId": "opencode-go"}
        balance = {"currency": "USD", "total_balance": "20.00"}
        exhausted = "[1308][已达到5小时的使用上限。]"
        # (OpenCode 席位, 替身 CLI 的回复, 追加探测是否应拦下讨论)；None 表示该席位不应追加探测
        # opencode-go 仅表示 Provider 命名空间，不能证明与兼容路由同账户，因此同样必须补测
        cases = ((glm, "OK", False), (glm, exhausted, True), (go, exhausted, True))
        for seat, reply, held in cases:
            with self.subTest(model=seat["modelId"], reply=reply), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                cli = wd / "opencode"
                cli.write_text(
                    "#!/usr/bin/env python3\nimport json, sys\n"
                    "if '--version' in sys.argv: print('opencode v2.0.31', file=sys.stderr); sys.exit(0)\n"
                    "assert '--standalone' in sys.argv and 'OPENCODE_BALANCE_FILE' not in __import__('os').environ\n"
                    "open(__import__('os').path.dirname(sys.argv[0]) + '/probe.json', 'w').write(json.dumps(sys.argv))\n"
                    + ("print(json.dumps({'type': 'text', 'part': {'text': 'MODEL_OK'}}))\n" if reply == "OK"
                       else f"print({reply!r}, file=sys.stderr); sys.exit(1)\n"), encoding="utf-8")
                cli.chmod(0o755)
                self.box.prepare("seeded-global")
                w = worker.Worker()
                w.model_config = {
                    "protocol": 2, "configId": "mixed-accounts", "routes": [route],
                    "bindings": {"compat": compat, "seat": seat},
                    "host": {"bindingRef": "compat"}, "finalReview": {"bindingRef": "compat"},
                    "council": {"seats": [{"id": i, "role": r, "bindingRef": "compat"} for i, r in (
                        ("primary-chair", "chair"), ("skeptic", "skeptic"), ("verifier", "verifier"), ("secondary-chair", "chair"))
                    ] + [{"id": "advisor", "role": "advisor", "bindingRef": "seat"}]}}
                # 主预检不带席位清单时按讨论组默认清单生成计划，这里用环境变量把 OpenCode 席位机型带入主预检
                env = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}", "OPENCODE_SPECS": seat["modelId"]}
                with patch.dict(os.environ, env, clear=True), patch.object(worker, "HOME", self.box.root), \
                        patch.object(worker, "AGENT_USER", ""), patch.object(worker, "PREFLIGHT_SCOPED", True), \
                        patch.object(worker, "load_route_secret", return_value="fixture"), \
                        patch.object(worker, "load_registered_routes", return_value=[route]), \
                        patch.object(worker, "fetch_opencode_balance", return_value=(balance, None)), \
                        patch.object(w, "report") as report, \
                        patch.object(w, "sleep_until", side_effect=worker.Cancelled) as wait:
                    if held:
                        with self.assertRaises(worker.Cancelled):
                            w.run_preflight(wd, "r1")
                    else:
                        w.run_preflight(wd, "r1")
                probed = (wd / "probe.json").exists()
                self.assertEqual(probed, held is not None, "只有兼容路由之外账户的席位才追加探测")
                self.assertEqual(wait.call_count, int(bool(held)))
                if probed:
                    argv = json.loads((wd / "probe.json").read_text(encoding="utf-8"))
                    self.assertEqual(argv[argv.index("--model") + 1], seat["modelId"])
                    self.assertFalse((wd / "sota" / "interp-preflight.json").exists(), "定向预检的临时文件用后即清")
                entry = w.preflight["providers"]["OpenCode"]
                if held:
                    self.assertEqual(entry["level"], 2)
                    self.assertTrue(any(exhausted in line for line in entry["lines"]), entry["lines"])
                    reason = next(c.kwargs["progress"]["waiting"]["reason"] for c in report.call_args_list if c.args[0] == "wait")
                    self.assertIn("OpenCode 额度不可用", reason)
                    self.assertNotIn("官方 API", reason)
                elif probed:
                    self.assertLess(entry["level"], 2)
                    self.assertTrue(any("短请求探测成功" in line for line in entry["lines"]), entry["lines"])

    def test_locked_opencode_preflight_cleans_descendants_on_cancel_and_timeout(self):
        binding = {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "originVendor": "zhipu",
                   "upstreamProviderId": "opencode-go", "modelFamily": "glm", "canonicalOriginKey": "zhipu:glm"}
        for cancel in (True, False):
            with self.subTest(cancel=cancel), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                child = wd / "child.py"
                child.write_text(
                    "from pathlib import Path\nimport signal, sys, time\n"
                    "root = Path(sys.argv[0]).parent\n"
                    "def stop(*args):\n    (root / 'child-stopped').touch()\n    sys.exit(0)\n"
                    "signal.signal(signal.SIGTERM, stop)\n(root / 'child-ready').touch()\n"
                    "time.sleep(25)\n", encoding="utf-8")
                cli = wd / "opencode"
                cli.write_text(
                    "#!/usr/bin/env python3\nfrom pathlib import Path\nimport subprocess, sys, time\n"
                    "if '--version' in sys.argv: print('opencode v2.0.31'); sys.exit(0)\n"
                    "if 'auth' in sys.argv: sys.exit(1)\n"
                    "assert '--standalone' in sys.argv\n"
                    "subprocess.Popen([sys.executable, str(Path(sys.argv[0]).with_name('child.py'))])\n"
                    "time.sleep(25)\n", encoding="utf-8")
                cli.chmod(0o755)
                env = {**self.box.env, "PATH": f"{wd}{os.pathsep}{self.box.env['PATH']}"}
                w = worker.Worker()

                def cancelled():
                    return cancel and (wd / "child-ready").exists()

                with patch.dict(os.environ, env, clear=True), patch.object(worker, "HOME", self.box.root), \
                     patch.object(worker, "AGENT_USER", ""), patch.object(worker, "PREFLIGHT_TIMEOUT_SEC", 4), \
                     patch.object(worker, "PROVIDER_USAGE_TIMEOUT_SEC", 1), \
                     patch.object(w.cancel, "is_set", side_effect=cancelled), patch.object(w, "report") as report, \
                     patch.object(w, "sleep_until", side_effect=worker.Cancelled) as wait:
                    with self.assertRaises(worker.Cancelled):
                        w.run_interpretation_preflight(wd, binding)
                self.assertTrue((wd / "child-ready").exists())
                deadline = time.monotonic() + 5
                while not (wd / "child-stopped").exists() and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertTrue((wd / "child-stopped").exists(), "锁定监护器应回收探测的后代")
                self.assertEqual(wait.call_count, int(not cancel))
                if not cancel:
                    self.assertIn("额度检查未完成", report.call_args.args[1])

    def test_locked_interpretation_preflight_rejects_plan_drift(self):
        binding = {"runnerType": "codex", "modelId": "gpt-6.1-sol", "originVendor": "openai",
                   "modelFamily": "gpt", "canonicalOriginKey": "openai:gpt"}
        build = worker.build_interpretation_seats_config

        def mutate_plan(*args, **kwargs):
            config, plan = build(*args, **kwargs)
            return config, [dict(plan[0], model="incorrect-model"), *plan[1:]]

        with tempfile.TemporaryDirectory(dir=self.box.base) as tmp, \
             patch.dict(os.environ, self.box.env, clear=True), patch.object(worker, "HOME", self.box.root), \
             patch.object(worker, "AGENT_USER", ""), patch.object(worker, "build_interpretation_seats_config", side_effect=mutate_plan):
            w = worker.Worker()
            with self.assertRaisesRegex(RuntimeError, "席位计划未通过锁定校验"):
                w.run_interpretation_preflight(Path(tmp), binding)

    def test_zhipu_live_preflight_three_paths(self):
        """合成 HTTP → 真实 worker → 锁定脚本，不能靠模拟脚本文案通过指纹校验。"""
        requests = []

        class Usage(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                requests.append((self.path, self.headers.get("Authorization")))
                body = json.dumps({"success": True, "code": 200, "data": {"limits": [
                    {"type": "CREDIT_LIMIT", "unit": 3, "number": 5, "percentage": 32.5},
                    {"type": "CREDIT_LIMIT", "unit": 6, "number": 1, "percentage": 18},
                ]}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.box.prepare("seeded-global")
        route = {"id": "route-zhipu-compat", "version": "1", "originVendor": "zhipu",
                 "credentialRef": "cred-zhipu-compat", "modelFamily": "glm", "originAssurance": "approved-route",
                 "endpoint": "https://open.bigmodel.cn/api/anthropic",
                 "models": {"glm-test": {"upstreamModel": "glm-test", "originVendor": "zhipu", "modelFamily": "glm"}}}
        binding = {"runnerType": "claude", "modelId": "glm-test", "effort": None, "routeId": route["id"],
                   "routeRevision": "1", "originVendor": "zhipu", "modelFamily": "glm", "route": route,
                   "originAssurance": "approved-route", "canonicalOriginKey": "zhipu:glm"}
        server = http.server.HTTPServer(("127.0.0.1", 0), Usage)
        self.addCleanup(server.server_close)
        with tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            self.addCleanup(server.shutdown)
            wd = Path(tmp)
            w = worker.Worker()
            w.model_config = {"protocol": 2, "configId": "zh", "routes": [route], "bindings": {"host": binding},
                              "host": {"bindingRef": "host"}, "council": {"seats": []}}
            manual = {"providers": ["claude"], "cancelled": lambda: False, "deadline": time.monotonic() + 120}
            url = f"http://127.0.0.1:{server.server_port}/quota"
            with patch.dict(os.environ, self.box.env, clear=True), patch.object(worker, "HOME", self.box.root), \
                 patch.object(worker, "AGENT_USER", ""), patch.object(worker, "PREFLIGHT_SCOPED", True), \
                 patch.object(worker, "quota_child_env", return_value=self.box.env), \
                 patch.object(worker, "load_registered_routes", return_value=[route]), \
                 patch.object(worker, "load_route_secret", return_value="synthetic-363"), \
                 patch.object(worker, "ZHIPU_USAGE_URL", url), patch.object(w, "report"), \
                 patch.object(w, "sleep_until", side_effect=worker.Cancelled):
                result = w.run_preflight(wd, "draft", manual=manual)
                self.assertEqual(result["parsed"]["providers"]["Claude"]["level"], 0, result)
                w.run_interpretation_preflight(wd, binding)
                self.assertEqual(w.preflight["providers"]["Claude"]["level"], 0)
                self.assertFalse(list(wd.rglob("*zhipu-balance*.json")))
                w.run_preflight(wd, "draft")
                active = Path(w.active_zhipu_balance_file)
                self.assertTrue(active.is_file())
                self.assertNotIn("synthetic-363", active.read_text())
                self.assertEqual(w.preflight["providers"]["Claude"]["level"], 0)
                w.clear_zhipu_balance()
                self.assertFalse(active.exists())
                self.assertEqual(requests, [("/quota", "Bearer synthetic-363")] * 3)

                run = worker.run_agent
                def altered_verdict(*args, **kwargs):
                    response = run(*args, **kwargs)
                    verdict = wd / "sota/preflight.json"
                    raw = verdict.read_text()
                    self.assertIn("32.5%", raw)
                    verdict.write_text(raw.replace("32.5%", "12.5%"))
                    return response

                with patch.object(worker, "run_agent", side_effect=altered_verdict):
                    with self.assertRaisesRegex(RuntimeError, "退出码 3"):
                        w.run_preflight(wd, "draft", manual=manual)
                self.assertFalse(list(wd.rglob("*zhipu-balance*.json")))

    def test_interpretation_compat_uses_only_frozen_account(self):
        runner = {"runnerType": "claude", "modelId": "deepseek-v4-pro", "routeRevision": "1",
                  "originVendor": "deepseek", "modelFamily": "deepseek", "originAssurance": "approved-route",
                  "canonicalOriginKey": "deepseek:deepseek"}
        cases = [
            ("opencode", {"usage": {"rolling": {"percent": "10%", "status": "normal", "reset_at": 1796572800},
                                     "weekly": {"percent": 20}}}, False),
            ("opencode", {"balance": {"currency": "USD", "total_balance": "1.234"}}, False),
            ("opencode", {"usage": {"rolling": {"percent": 100, "status": "limit_reached"}}}, True),
            ("opencode", {"usage": {}, "data": {"rolling": {"percent": 10}}}, True),
            ("deepseek", {"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "10.00"}]}, False),
            ("deepseek", {"is_available": False, "balance_infos": [{"currency": "CNY", "total_balance": "0.00"}]}, True),
        ]
        for kind, raw_balance, blocked in cases:
            with self.subTest(kind=kind, balance=raw_balance), tempfile.TemporaryDirectory(dir=self.box.base) as tmp:
                wd = Path(tmp)
                route_id = f"route-{kind}-compat"
                route = {"id": route_id, "version": "1", "credentialRef": "fixture",
                         "modelFamily": "deepseek", "originVendor": "deepseek",
                         "endpoint": f"https://{kind}.example.org",
                         "models": {"deepseek-v4-pro": {"upstreamModel": "deepseek-v4-pro",
                                                       "modelFamily": "deepseek", "originVendor": "deepseek"}}}
                binding = {**runner, "routeId": route_id,
                           "route": {"id": route_id, "version": "1", "endpoint": route["endpoint"]}}
                other = "DEEPSEEK" if kind == "opencode" else "OPENCODE"
                other_file = wd / "unrelated.json"
                unrelated = ({"is_available": blocked, "balance_infos": [{"total_balance": "10.00" if blocked else "0"}]}
                             if kind == "opencode" else {"usage": {"rolling": {"percent": 10 if blocked else 100}}})
                other_file.write_text(json.dumps({"status": "ok", "balance": unrelated}), encoding="utf-8")
                env = {**self.box.env, f"{other}_BALANCE_FILE": str(other_file)}
                w = worker.Worker()
                with patch.dict(os.environ, env, clear=True), patch.object(worker, "HOME", self.box.root), \
                     patch.object(worker, "AGENT_USER", ""), patch.object(worker, "load_route_secret", return_value="fixture"), \
                     patch.object(worker, "load_registered_routes", return_value=[route]), \
                     patch.object(worker, f"fetch_{kind}_balance", return_value=(raw_balance, None)), \
                     patch.object(w, "report"), patch.object(w, "sleep_until", side_effect=worker.Cancelled):
                    if blocked:
                        with self.assertRaises(worker.Cancelled):
                            w.run_interpretation_preflight(wd, binding)
                    else:
                        w.run_interpretation_preflight(wd, binding)
                self.assertEqual(w.preflight["providers"]["Claude"]["level"] == 2, blocked)

    def test_verifier_delivery_sample_extracts_objections(self):
        """提示词要求交付的无序列表格式必须能被锁定解析器逐条定位，不触发兜底。"""
        spec = importlib.util.spec_from_file_location(
            "locked_council_result", Path(LIVE_DIR) / "scripts" / "lib" / "council-result.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        body = "debates/001-sota-x/sota/r3-body.md"
        text = (f"- `{body}:120-128` 【问题/阻塞项】严重级别：高 | 原文摘录：\"原文 A\" | 最小修改：补充来源\n"
                f"- `{body}:200-210` 【异议】严重级别：中 | 原文摘录：\"原文 B\" | 最小修改：修正结论\n\n"
                "VERDICT: REVISE\n")
        items = module.extract_objections_from_text(
            text, Path("/tmp") / body, "verifier", "cross-critique", "topic-1", "r3", "REVISE")
        self.assertEqual([(item["targetLocation"], item["lineAnchor"], item["isFallback"]) for item in items],
                         [(f"{body}:120-128", "120-128", False), (f"{body}:200-210", "200-210", False)])

    def test_preflight_outcomes_match_the_contract(self):
        for name, (_, _, expected) in SCENARIOS.items():
            with self.subTest(name=name):
                code, stdout, raw = self.box.preflight(name)
                self.assertIsNotNone(raw, f"预检未写出机器可读判定（退出码 {code}）：{stdout[-500:]}")
                outcome, parsed = classify(code, stdout, raw)
                self.assertEqual(outcome, expected, stdout[-800:])
                self.assertIsNotNone(parsed["levels"])
                # 检查项名称与样本一致：名称变化会影响后台展示与环境/额度的区分
                recorded = json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))["result"]
                self.assertEqual(set(json.loads(raw)["details"]), set(recorded["details"]), "检查项变化，请核对执行器并重新生成样本")

    def test_scoped_preflight_matches_the_contract(self):
        for name, (_, _, providers, expected) in SCOPED_SCENARIOS.items():
            with self.subTest(name=name):
                calls = self.box.base / f"{name}-calls.log"
                calls.unlink(missing_ok=True)
                code, stdout, raw = self.box.preflight(name, call_log=calls)
                self.assertIsNotNone(raw, stdout[-500:])
                outcome, _ = classify(code, stdout, raw, providers)
                self.assertEqual(outcome, expected, stdout[-800:])
                self.assertEqual(json.loads(raw)["providers"], list(providers))
                logged = calls.read_text() if calls.exists() else ""
                if name in ZHIPU_SCENARIOS:
                    self.assertNotIn("claude ", logged)
                    status, used, _, _ = ZHIPU_SCENARIOS[name]
                    if status != "unknown":
                        self.assertIn("数据来源：智谱官方用量 API（实时，不消耗额度）", stdout)
                    if used is not None:
                        self.assertIn("周窗口：已用 18%（剩余 82%）", stdout)
                    else:
                        self.assertNotIn("窗口：已用", stdout)
                    self.assertEqual(json.loads(raw)["details"]["Claude"]["lines"],
                                     json.loads((FIXTURES / f"{name}.json").read_text())["result"]["details"]["Claude"]["lines"])
                if "codex" not in providers:
                    self.assertNotIn("codex app-server", logged, "范围外的 Codex 不应查询额度")
                self.assertNotIn("agy ", logged, "范围外的 Antigravity 不应查询额度")

    def test_invalid_provider_arguments_exit_3_without_verdict(self):
        for args in INVALID_PROVIDER_ARGS:
            with self.subTest(args=args):
                code, stdout, raw = self.box.preflight("invalid-args", args=args)
                self.assertEqual(code, 3, stdout[-300:])
                self.assertIsNone(raw, "参数错误时不写判定文件")
                self.assertEqual(classify(code, stdout, raw, ("claude",))[0], "env", "执行器按环境问题暂停，不误判为额度不足")

    def test_preflight_accepts_extra_claude_models_argument(self):
        """已锁定的讨论组预检脚本必须支持 --extra-claude-models 参数，不能作为未知参数退出 3。"""
        code, stdout, raw = self.box.preflight("pass", args=["--extra-claude-models", "claude-opus-5-5"])
        self.assertNotEqual(code, 3, "不能把 --extra-claude-models 判为未知参数退出 3：" + stdout[-300:])

    def test_review_entry_follows_the_contract(self):
        for name, (_, _, (valid, passed, verdict, code)) in REVIEW_SCENARIOS.items():
            with self.subTest(name=name):
                review, events, stderr, materials, calls = self.box.review(name)
                self.assertEqual((review["valid"], review["passed"], review["verdict"], review["exit_code"]), (valid, passed, verdict, code),
                                 review["reasons"])
                self.assertEqual(review["entry"], REVIEW_HEADER, "标准错误第一行")
                self.assertTrue(all(json.loads(line) for line in events.splitlines() if line.strip()), "标准输出只有事件流")
                argv = calls["argv"]
                self.assertEqual(argv[:2], ["exec", "--json"])
                self.assertEqual(argv[argv.index("--sandbox") + 1], "read-only")
                self.assertTrue(argv[argv.index("--cd") + 1].endswith("/debates/001-sota-compat"))
                self.assertEqual(calls["cwd"], os.path.realpath(argv[argv.index("--cd") + 1]))
                self.assertEqual(calls["stdin"], "")
                self.assertFalse([a for a in argv if a.startswith("--dangerously") or a in ("--add-dir", "workspace-write")])
                recorded = json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))
                self.assertEqual(materials, recorded["materials"], "材料变化，请核对并重新生成样本")

    def test_review_entry_timeout_and_argument_errors(self):
        with patch.dict(os.environ, {"CODEX_REVIEW_TIMEOUT": "2"}):
            REVIEW_SCENARIOS["review-timeout"] = ("sleep", None, (False, False, None, 5))
            try:
                review, *_ = self.box.review("review-timeout")
            finally:
                REVIEW_SCENARIOS.pop("review-timeout")
        self.assertEqual(review["exit_code"], 5)
        self.assertFalse(review["valid"])
        entry = self.box.base / "discussion-scripts" / "codex-review.sh"
        wd = Path(os.path.realpath(self.box.base)) / "argcheck"
        (wd / "m").mkdir(parents=True, exist_ok=True)
        for f in ("final.md", "diff.patch", "request.md"):
            (wd / "m" / f).write_text("x\n", encoding="utf-8")
        ok = ["--workdir", str(wd), "--final", str(wd / "m/final.md"), "--diff", str(wd / "m/diff.patch"), "--request", str(wd / "m/request.md")]
        env = {**os.environ, "PATH": f"{self.box.base / 'review-bin'}{os.pathsep}{os.environ['PATH']}", "COMPAT_REVIEW_LOG": str(self.box.base / "argcheck.json")}
        for args in (ok[:-2], ok + ["--final", str(wd / "m/final.md")], ["--final=" + str(wd / "m/final.md")] + ok[2:],
                     ok + ["extra"], ok[:5] + [str(wd / "m/missing.md")] + ok[6:], ok + ["--base", str(wd / "m/final.md")]):
            with self.subTest(args=args):
                r = subprocess.run(["bash", str(entry), *args], capture_output=True, text=True, env=env, cwd=str(wd), timeout=60)
                self.assertEqual(r.returncode, 3, r.stderr)
                self.assertEqual(r.stdout, "", "参数错误时不启动 Codex、不输出事件")

    def test_initial_research_is_delivered_by_real_review_entry(self):
        research = "# 关键一手资料核验\n\n" + "".join(
            f"R{i}：https://example.com/primary/{i}；2026-11-08 核验；章节 Limits；"
            + "原文仅支持试点，不应外推为生产采用。" * 8 + "\n" for i in range(200))
        self.assertGreater(len(research.encode()), 48 * 1024)
        review, raw, stderr, materials, _ = self.box.review("review-approve", research=research)
        self.assertTrue(review["passed"], review["reasons"])
        self.assertIn(research, materials["sources"])
        self.assertTrue(review["delivery"]["sources"]["complete"])
        self.assertEqual(review["identity"]["sources"], hashlib.sha256(materials["sources"].encode()).hexdigest())
        events = [json.loads(line) for line in raw.splitlines()]
        reads = [i for i, event in enumerate(events) if "sources.md" in (event.get("item") or {}).get("command", "")]
        self.assertGreater(len(reads), 1, "长研究包须按真实入口的字节预算分段读取")
        incomplete = "\n".join(json.dumps(event) for i, event in enumerate(events) if i != reads[1])
        missing = worker.derive_review(incomplete, stderr, 0, False, False, materials, review["identity"])
        self.assertFalse(missing["passed"], "遗漏研究包分段后，即使仍投赞成也不能通过")
        self.assertFalse(missing["delivery"]["sources"]["complete"])

    def test_long_council_synthesis_is_delivered_by_real_review_entry(self):
        synthesis = "# 本轮综合稿\n\n" + "".join(
            f"第 {i} 行，事实、分歧与依据。 " + "bounded evidence " * 8 + "\n" for i in range(400))
        self.assertGreater(len(synthesis.encode("utf-8")), 48 * 1024)
        review, raw, stderr, materials, _ = self.box.review("review-approve", council_synthesis=synthesis)
        self.assertTrue(review["passed"], review["reasons"])
        self.assertTrue(review["delivery"]["council"]["complete"])
        self.assertNotIn("执行器不会把这一行计为已读", stderr)
        self.assertIn(synthesis, materials["council"])
        self.assertEqual(review["identity"]["council"], hashlib.sha256(materials["council"].encode()).hexdigest())
        events = [json.loads(line) for line in raw.splitlines()]
        council_reads = [i for i, event in enumerate(events) if "council.md" in (event.get("item") or {}).get("command", "")]
        self.assertGreater(len(council_reads), 1)
        incomplete = "\n".join(json.dumps(event) for i, event in enumerate(events) if i != council_reads[1])
        missing = worker.derive_review(incomplete, stderr, 0, False, False, materials, review["identity"])
        self.assertFalse(missing["passed"])
        self.assertFalse(missing["delivery"]["council"]["complete"])


    def test_long_objection_sources_are_delivered_by_real_review_entry(self):
        sources = ["".join(f"原文{n}-{i}：事实、分歧与依据。\n" for i in range(500)) for n in range(3)]
        items = [{"id": f"{i:064x}", "sourceContent": sources[n], "sourceFile": f"review-r{n + 1}/verifier.md",
                  "fileSha256": hashlib.sha256(sources[n].encode()).hexdigest(), "status": "OPEN"}
                 for i, n in enumerate([0] * 12 + [1] * 2 + [2] * 2)]
        review, raw, stderr, materials, _ = self.box.review("review-approve", objections=items)
        self.assertTrue(review["passed"], review["reasons"])
        self.assertTrue(review["delivery"]["objections"]["complete"])
        self.assertEqual(review["objection_verdicts"], {item["id"]: "ACCEPT_FIX" for item in items})
        self.assertNotIn("执行器不会把这一行计为已读", stderr)
        exported = json.loads(materials["objections"])
        self.assertEqual(sum("sourceContent" in item for item in exported), 3)
        self.assertEqual(sum("sourceRef" in item for item in exported), 13)
        self.assertEqual(["".join(item["sourceContent"]) for item in worker.expand_review_objections(exported)],
                         [item["sourceContent"] for item in items])
        commands = worker.parse_review_events(raw)["commands"]
        reads = [output for command, output, code in commands if "objections.json" in command and code == 0]
        self.assertGreater(len(reads), 1)
        self.assertTrue(all(len(output.encode()) <= 8192 and output.count("\n") <= 200 for output in reads))

    def test_council_verdicts_match_the_contract(self):
        for name, (_, expected) in VERDICT_SCENARIOS.items():
            with self.subTest(name=name):
                verdict = self.box.council_verdict(name)
                self.assertEqual(len(backfilled(verdict)), expected)
                recorded = json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))["verdict"]
                for key in VERDICT_KEYS:
                    self.assertEqual(verdict.get(key), recorded.get(key), f"{key} 变化，请核对执行器并重新生成样本")

    def test_quote_rejected_strong_seat_cannot_satisfy_site_review_gate(self):
        # 站点信任上游已判定的席位状态，不重复核验引文；残留的 APPROVE 原文和 quorum=true 不能掩盖盲席。
        for seat_id in ("verifier", "skeptic"):
            with self.subTest(seat=seat_id):
                self.box.council_verdict("verdict-approve")
                run = self.box.base / "verdict" / "verdict-approve"
                summary = json.loads((run / "summary.json").read_text())
                seat = next(s for s in summary["seats"] if s["id"] == seat_id)
                seat.update(status="blind", counted_as_approver=False, verdict=None, contribution={
                    "validation_result": "invalid-ungrounded", "access_state": "evidence-rejected",
                    "grounding": {"fabricated": True, "quotes_checked": 1, "quotes_verified": 0},
                })
                (run / "summary.json").write_text(json.dumps(summary))
                r = subprocess.run([sys.executable, str(self.box.root / "scripts/lib/council-result.py"),
                                    str(run / "plan.json"), str(run / "summary.json"), "standard", "0"],
                                   capture_output=True, text=True, timeout=60)
                self.assertEqual(r.returncode, 0, r.stderr)
                verdict = json.loads(r.stdout)
                self.assertFalse(verdict["complete"])
                self.assertFalse(verdict["passable"])
                self.assertFalse(worker.verdict_quorum_met(verdict))
                wd = self.box.base / "site-grounding" / seat_id
                (wd / "review-r4").mkdir(parents=True)
                (wd / "review-r4" / "verdict.json").write_text(json.dumps(verdict))
                w = worker.Worker()
                w.topic = {"id": 1, "publicId": "grounding-" + seat_id}
                with patch.object(worker, "STATE_DIR", wd / "state"), patch.object(w, "report"):
                    w.check_review(wd, "r4", {"status": "done", "blocking": []})
                    self.assertIs(worker.load_review_quorum(w.topic)["r4"], False)
                self.assertIsNotNone(worker.final_pass_blocked(wd, set(), w.quorum),
                                     "强席位盲席不能仅因宿主声明 done 而进入终审")

    def test_entry_check_and_rejected_flags(self):
        self.box.prepare(None)
        r = self.box.entry("--check", "--archive-dir", str(self.box.base / "runs" / "check-1"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        # 第 1 轮提示词要求带入口自己的 --collect：入口须接受它（核对席位时同样接受）
        r = self.box.entry("--check", "--collect", "--archive-dir", str(self.box.base / "runs" / "check-collect"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        # 提示词告知主持人入口拒绝这些写法；入口行为变化时提示词须同步
        for flag in ("--dry-run", "--depth=standard", "--simulate"):
            with self.subTest(flag=flag):
                self.assertEqual(self.box.entry(flag, "--archive-dir", str(self.box.base / "runs" / f"x{flag}")).returncode, 3)

    def test_v2_configured_seats_snapshot_passes_entry_check_and_archive_verification(self):
        """使用 worker.configured_seats() 生成的 Protocol v2 五席快照直接调用讨论组 council-run.sh --check 并校验 verify_model_archive"""
        self.box.prepare(None)
        v2_cfg = {
            "protocol": 2,
            "configId": "v2-cross-repo-test",
            "routes": [
                {
                    "id": "route-deepseek-compat",
                    "version": "1",
                    "endpoint": "https://api.deepseek.com/anthropic",
                    "originVendor": "deepseek",
                    "modelFamily": "deepseek",
                    "originAssurance": "approved-route",
                    "models": {
                        "deepseek-r1": {"upstreamModel": "deepseek-reasoner", "originVendor": "deepseek", "modelFamily": "deepseek"},
                        "claude-sonnet-5-5": {"upstreamModel": "deepseek-chat", "originVendor": "deepseek", "modelFamily": "deepseek"},
                    },
                }
            ],
            "bindings": {
                "b-host": {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "effort": "high", "routeId": "route-deepseek-compat", "routeRevision": "1", "originVendor": "deepseek", "modelFamily": "deepseek"},
                "b-primary": {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "effort": "high", "routeId": "route-deepseek-compat", "routeRevision": "1", "originVendor": "deepseek", "modelFamily": "deepseek", "votingPolicy": "non_voting"},
                "b-skeptic": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high", "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "strong"},
                "b-advisor": {"runnerType": "agy", "modelId": "gemini-3.8-flash-high", "effort": "high", "originVendor": "google", "modelFamily": "gemini", "votingPolicy": "ordinary_optional"},
                "b-verifier": {"runnerType": "claude", "modelId": "deepseek-r1", "effort": "high", "routeId": "route-deepseek-compat", "routeRevision": "1", "originVendor": "deepseek", "modelFamily": "deepseek", "votingPolicy": "ordinary_required"},
                "b-secondary": {"runnerType": "codex", "modelId": "gpt-6-sol", "effort": "medium", "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "non_voting"},
                "b-review": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high", "originVendor": "openai", "modelFamily": "gpt", "votingPolicy": "non_voting"},
            },
            "host": {"bindingRef": "b-host"},
            "council": {
                "seats": [
                    {"id": "primary-chair", "bindingRef": "b-primary", "votingPolicy": "non_voting"},
                    {"id": "skeptic", "bindingRef": "b-skeptic", "votingPolicy": "strong"},
                    {"id": "advisor", "bindingRef": "b-advisor", "votingPolicy": "ordinary_optional"},
                    {"id": "verifier", "bindingRef": "b-verifier", "votingPolicy": "ordinary_required"},
                    {"id": "secondary-chair", "bindingRef": "b-secondary", "votingPolicy": "non_voting"},
                ]
            },
            "finalReview": {"bindingRef": "b-review"},
        }
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text(encoding="utf-8"))
        snapshot = worker.configured_seats(v2_cfg, defaults)
        seats_file = self.box.base / "v2-seats-snapshot.json"
        seats_file.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
        wd = self.box.base / "v2-wd"
        archive_dir = wd / "runs" / "r2-1"
        r = self.box.entry("--check", "--seats-config", str(seats_file), "--archive-dir", str(archive_dir))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        w = worker.Worker()
        w.model_config = v2_cfg
        w.verify_model_archive(wd, "r2", {"archive_dir": "runs/r2-1"})

        self.exercise_trusted_council(w, seats_file)

    def exercise_trusted_council(self, w, seats_file):
        # 真实的讨论入口和固定席位 shell 调用回环代理。模型、插件主循环和上游 HTTP
        # 用替身，避免把本机账号或部署权限带进测试。
        wd = self.box.base.resolve() / "trusted-wd"
        archive = wd / "runs/r3-1"
        (wd / "runs").mkdir(parents=True)
        state = wd / "private-state"
        state.mkdir()
        w.topic = {"publicId": "trusted", "id": 1}
        w.generation, w.lease_token, w.trusted_verdicts = 3, "private-lease", {}
        w.proxy = worker.LoopbackProxy(state)
        w.proxy.start()
        self.addCleanup(w.proxy.stop)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        issued = []

        def post(path, key, payload):
            req = urllib.request.Request(w.proxy.base_url + path, data=json.dumps(payload).encode(),
                                         headers={"Authorization": "Bearer " + key})
            with opener.open(req, timeout=10) as response:
                return response.read()

        upstream_keys = []
        retried = []

        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                upstream_keys.append(self.headers.get("x-api-key"))
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                retry = req["model"] == "deepseek-reasoner" and not retried
                if retry:
                    retried.append(True)
                data = json.dumps({"model": req["model"]} if not retry else {"error": "temporarily unavailable"}).encode()
                self.send_response(503 if retry else 200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        self.addCleanup(upstream.server_close)
        self.addCleanup(upstream.shutdown)
        route = dict(w.model_config["routes"][0], endpoint=f"http://127.0.0.1:{upstream.server_port}")
        control = worker.CouncilDispatch(w, wd, "r3", 1)
        w.proxy.controls["host-control"] = control.request
        key_file = self.box.base / "host-control.key"
        key_file.write_text("host-control")
        key_file.chmod(0o640)

        def fake_isolated_cli(cmd, *, user, input_text, **kwargs):
            self.assertEqual(cmd, ["--trusted-council-seat"])
            self.assertEqual(user, worker.SEAT_USER)
            self.assertEqual(kwargs["timeout"], 900)
            job = json.loads(input_text)
            self.assertEqual(job["endpoint"], w.proxy.base_url)
            record = w.proxy.tokens[job["token"]]
            self.assertGreaterEqual(record["expiresAt"] - record["issuedAt"], 960)
            self.assertEqual(record["requestTimeout"], 900)
            issued.append(job["token"])
            # 重现线上：一个主主持 CLI 两次请求，一个核验 CLI 三次请求。
            count = 2 if record["seat"] == "primary-chair" else 3
            if record["seat"] == "verifier" and not retried:
                count += 1
            for request in range(count):
                try:
                    post("/v1/messages", job["token"], {"model": job["model"],
                         "messages": [{"role": "user", "content": f"continuation-{request}"}]})
                except urllib.error.HTTPError as exc:
                    self.assertEqual(exc.code, 503)
                    exc.read()
                    exc.close()
            if "chair-synthesis" in job["prompt"]:
                result = "# Council Synthesis"
            elif job["model"] == "deepseek-r1" and "cross-critique" in job["prompt"]:
                result = "## 异议\n- [ ] report.md:3 补充证据\n\nVERDICT: REVISE"
            else:
                result = "VERDICT: APPROVE"
            return subprocess.CompletedProcess(cmd, 0, json.dumps({"type": "result", "is_error": False, "result": result,
                "usage": {"input_tokens": 100, "output_tokens": 20}, "total_cost_usd": 0.01}), "")

        original_orch = self.box.base / "orch.py"
        previous = original_orch.read_bytes()
        self.addCleanup(original_orch.write_bytes, previous)
        original_orch.write_text(FAKE_ORCH.replace("if \"--dry-run\" not in args:\n    sys.exit(99)\n", "") + r'''
if "--dry-run" not in args:
    import pathlib, subprocess
    root = pathlib.Path(os.environ["COUNCIL_ARCHIVE"])
    run = root / "result" / "actual"
    for phase in ("responses", "critiques"):
        (run / phase).mkdir(parents=True)
    fixed = pathlib.Path.cwd() / "scripts/lib/council-fixed.sh"
    env_script = fixed.with_name("council-env.sh")
    shell = """
source "$1"
source "$2"
council_prompt_for_member() { printf '%s' "$2"; }
council_live_response() { return 98; }
council_seat_timeout() { echo 900; }
council_synthesis_timeout() { echo 900; }
COUNCIL_FIXTURE='' COUNCIL_EXECUTION_MODE=multi-provider
council_dispatch_member "$3" "$4"
"""
    def call(seat, phase):
        member = dict(seat, spec=seat["provider"] + ":" + seat["model"])
        return subprocess.check_output(["bash", "-c", shell, "_", str(env_script), str(fixed),
                                        json.dumps(member), phase])
    for i, seat in enumerate(seats):
        seat["status"] = "responded"
        slug = seat["persona"]
        for phase, output in (("independent-advice", "responses"), ("cross-critique", "critiques")):
            body = call(seat, phase) if seat.get("routeId") == "route-deepseek-compat" else b"VERDICT: APPROVE\n"
            (run / output / f"{i:02d}-{slug}.md").write_bytes(body)
    (run / "synthesis.md").write_bytes(call(seats[0], "chair-synthesis"))
    (run / "summary.json").write_text(json.dumps({"status": "completed", "seats": seats,
        "execution": {"mode": "multi-provider"}, "quorum": {"met": True}}))
''', encoding="utf-8")

        with patch.object(worker, "STATE_DIR", state), patch.object(worker, "REVIEW_SCRIPTS_DIR", Path(LIVE_DIR) / "scripts"), \
                patch.object(worker, "seat_isolation_available", return_value=True), patch.object(worker, "run_agent", side_effect=fake_isolated_cli), \
                patch.object(w, "get_route_by_id", return_value=route), patch.object(w, "report"), \
                patch.object(worker, "load_route_secret", return_value="isolated-test-secret"), \
                patch.dict(os.environ, {"ALLOW_HTTP_TEST": "1"}), \
                patch.dict(self.box.env, {"COUNCIL_CONTROL_URL": w.proxy.base_url, "COUNCIL_CONTROL_KEY_FILE": str(key_file)}):
            with self.assertRaises(urllib.error.HTTPError) as bad:
                post("/v1/messages", "host-control", {"model": "deepseek-r1"})
            self.assertEqual(bad.exception.code, 401)
            bad.exception.close()
            with self.assertRaises(urllib.error.HTTPError) as bad:
                post("/_council/dispatch", "host-control", {"archive": str(archive), "seat": "verifier",
                     "phase": "cross-critique", "prompt": "试图越过独立意见阶段", "model": "arbitrary"})
            self.assertEqual(bad.exception.code, 409)
            bad.exception.close()
            r = self.box.entry("--collect", "--accept-risk", "--seats-config", str(seats_file), "--archive-dir", str(archive), "trusted dispatch")
            stderr = (archive / "result/stderr.txt")
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr + (stderr.read_text() if stderr.exists() else ""))
            self.assertEqual(len(set(issued)), 5)
            self.assertEqual(upstream_keys, ["isolated-test-secret"] * 13)
            for token in issued:
                self.assertNotIn(token, (archive / "verdict.json").read_text())
                with self.assertRaises(urllib.error.HTTPError) as bad:
                    post("/v1/messages", token, {"model": "deepseek-r1"})
                self.assertEqual(bad.exception.code, 401)
                bad.exception.close()
            verdict = control.verdict
            verifier = next(proof for proof in verdict["seat_origin_proofs"] if proof["seatId"] == "verifier")
            self.assertTrue(verifier["verified"])
            self.assertEqual(verifier["actualModel"], "deepseek-reasoner")
            self.assertEqual(verifier["expectedOrigin"], "deepseek:deepseek")
            self.assertEqual(len(verifier["artifactSha256"]), 2)
            self.assertEqual(len(verifier["requestCorrelationIds"]), 6)
            self.assertEqual(len(verifier["responseSha256"]), 6)
            failures = [row for row in json.loads(w.proxy.ledger_file.read_text()) if row["status"] != 200]
            self.assertEqual(len(failures), 1)
            self.assertNotIn(failures[0]["correlationId"], verifier["requestCorrelationIds"])
            self.assertNotIn(failures[0]["responseSha256"], verifier["responseSha256"])
            primary = next(proof for proof in verdict["seat_origin_proofs"] if proof["seatId"] == "primary-chair")
            self.assertEqual(len(primary["requestCorrelationIds"]), 4)
            self.assertEqual(len(control.artifacts[("primary-chair", "chair-synthesis")][1]), 2)
            self.assertEqual(verdict["approving_origins"], 3)
            self.assertTrue(verdict["required_delivery_met"])
            self.assertEqual(verdict["strong_objections"], [])
            self.assertTrue(verdict["ordinary_objections"])
            objection = verdict["ordinary_objections"][0]
            source = wd / objection["sourceFile"]
            raw = source.read_bytes()
            self.assertEqual(hashlib.sha256(raw).hexdigest(), objection["fileSha256"])
            source.write_text("VERDICT: APPROVE\n")
            with self.assertRaisesRegex(RuntimeError, "产物与可信输出不一致"):
                control.verify({"summary": str(source.parent.parent / "summary.json"), "depth": "standard",
                                "exitCode": 0, "collect": True}, ("runs", archive.name))
            source.write_bytes(raw)
            (archive / "verdict.json").write_text(json.dumps({"ordinary_objections": [], "passable": True}))
            w.council_dispatch = control
            w.check_review(wd, "r3", {"archive_dir": "runs/r3-1", "blocking": []})
            self.assertIn(objection["id"], [item["id"] for item in w.load_objections_ledger(wd)["items"]])
            # 旧版本没有持久化可信判定：从真实入口产物及私有账本重核，不重新调用席位。
            legacy_result = {"status": "done", "archive_dir": "runs/r3-1", "blocking": []}
            (wd / "sota/stages").mkdir(parents=True, exist_ok=True)
            (wd / "sota/stages/r3.json").write_text(json.dumps(legacy_result))
            (archive / "verdict.json").write_text(json.dumps(verdict))
            w.invalid, w.quorum = worker.stages_from("rev3"), {"r3": True}
            recovered = w.recover_legacy_council(wd, "r3", legacy_result)
            self.assertTrue(recovered["required_delivery_met"])
            self.assertEqual({o["id"] for o in recovered["ordinary_objections"]},
                             {o["id"] for o in verdict["ordinary_objections"]})
            recovered_verifier = next(p for p in recovered["seat_origin_proofs"] if p["seatId"] == "verifier")
            self.assertEqual(len(recovered_verifier["requestCorrelationIds"]), 6)
            self.assertEqual(len(issued), 5, "历史复核不得额外调用模型")
            ledger_bytes = w.proxy.ledger_file.read_bytes()
            bad = json.loads(ledger_bytes)
            for item in bad:
                if item["correlationId"] == verifier["requestCorrelationIds"][0]:
                    item["modelVerified"] = False
            w.proxy.ledger_file.write_text(json.dumps(bad))
            with self.assertRaisesRegex(RuntimeError, "私有账本不一致"):
                w.recover_legacy_council(wd, "r3", legacy_result)
            w.proxy.ledger_file.write_bytes(ledger_bytes)
            source.write_text("changed legacy artifact")
            with self.assertRaisesRegex(RuntimeError, "产物摘要已变化"):
                w.recover_legacy_council(wd, "r3", legacy_result)
            source.write_bytes(raw)
            # 成功恢复后改走私有断点；工作区的伪造 verdict 不再参与可信判定。
            w.trusted_verdicts = {}
            w.restore_council_progress(wd)
            self.assertIn("r3", w.trusted_verdicts)
            (archive / "verdict.json").write_text(json.dumps({"passable": True}))
            w.council_dispatch, w.trusted_verdicts = None, {}
            w.restore_council_progress(wd)
            self.assertEqual({o["id"] for o in w.trusted_verdicts["r3"]["ordinary_objections"]},
                             {o["id"] for o in verdict["ordinary_objections"]})
            w.council_dispatch = control
            (wd / "final").mkdir()
            (wd / "final/report.md").write_text("# 终稿\n\n已补充证据。\n")
            final = {"report_file": "final/report.md"}
            with self.assertRaisesRegex(RuntimeError, "逐项申报"):
                w.review_materials(wd, final)
            final["objection_dispositions"] = {
                item["id"]: {"action": "FIX", "location": "终稿第一节", "explanation": "已补充证据"}
                for item in verdict["ordinary_objections"]
            }
            # 终审只使用 worker 已保存的原文，即使宿主之后又改写归档。
            source.write_text("改写后的核验原文")
            materials = w.review_materials(wd, final)
            material = next(item for item in json.loads(materials["objections"]) if item["id"] == objection["id"])
            source_content = material["sourceContent"]
            self.assertEqual(("".join(source_content) if isinstance(source_content, list) else source_content).encode(), raw)
            self.assertEqual(material["proposedDisposition"]["action"], "FIX")
            self.assertIn("# Council Synthesis\n", materials["council"])
            self.assertIn('"stage": "r3"', materials["council"])
            self.assertIn('"seat_origin_proofs"', materials["council"])
            self.assertEqual(len(control.calls), 5)
            self.assertEqual([c["upstream_requests"] for c in control.calls], [2, 2, 4, 3, 2])
            self.assertEqual([c["upstream_retry_statuses"] for c in control.calls], [[], [], [503], [], []])
            self.assertEqual(sum(c["total_tokens"] for c in control.calls), 600)
            with patch.object(w, "collect_usage", return_value=(None, "scanner unavailable")):
                usage = w.seat_usage_record(wd, "r3", "r3-1", "start", "end", None, None, {}, 0, [])
            self.assertEqual(len(usage["calls"]), 5)
            self.assertEqual(sum(x["tokens"] for x in usage["totals"].values()), 600)
            self.assertTrue(all(x["cost_usd"] is None for x in usage["calls"]))
            self.assertTrue(all(x["cli_reported_cost_usd"] == .01 for x in usage["calls"]))


    def test_entry_exit_codes_and_time_budget(self):
        header = (Path(LIVE_DIR) / "scripts/council-run.sh").read_text(encoding="utf-8")
        codes = dict(re.findall(r"^#\s+([0-5])\s+(\S.*)$", header, re.M))
        self.assertEqual(set(codes), {"0", "1", "2", "3", "4", "5"})
        self.assertIn("额度不建议开始", codes["2"])
        self.assertIn("超时", codes["5"])
        # 入口各阶段默认上限之和须早于 Bash 工具的最长超时与研讨阶段预算，入口才能先写出归档与退出码 5
        env_sh = (Path(LIVE_DIR) / "scripts/lib/council-env.sh").read_text(encoding="utf-8") + header
        budget = sum(int(re.search(rf"\$\{{{k}:-(\d+)\}}", env_sh).group(1))
                     for k in ("COUNCIL_DRYRUN_TIMEOUT", "COUNCIL_PREFLIGHT_TIMEOUT", "COUNCIL_RUN_TIMEOUT"))
        self.assertLess(budget * 1000, worker.BASH_MAX_TIMEOUT_MS)
        self.assertLess(budget, worker.STAGE_TIMEOUTS["council"])

    def test_plugin_config_seed_source(self):
        # discuss-setup.sh 在全局插件配置缺失时用项目副本初始化：副本须是含 providers 与 routing 的 JSON
        cfg = json.loads((Path(LIVE_DIR) / ".claude/octopus-providers.json").read_text(encoding="utf-8"))
        self.assertIsInstance(cfg.get("providers"), dict)
        self.assertIsInstance(cfg.get("routing", {}).get("roles"), dict)
        setup = (Path(__file__).parent.parent / "deploy/discuss-setup.sh").read_text(encoding="utf-8")
        self.assertIn('"$DISCUSS_DIR/.claude/octopus-providers.json"', setup)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--regenerate":
        regenerate(sys.argv[2])
    else:
        unittest.main()
