"""Council 结果判定替身：供单元测试隔离正式 council-result.py 的后续判定，仅回显可信输入。"""
import json
import re
from pathlib import Path


def phase_path(run_dir, phase, index, persona):
    slug = re.sub(r"[^a-z0-9]+", "-", str(persona).lower()).strip("-")
    return Path(run_dir) / phase / f"{index:02d}-{slug}.md"


def verify(plan_path, summary_path, depth, plugin_exit, collect=False, topic_public_id="",
           round_attempt="", trusted_origin_proofs=None, voting_mode=None):
    plan = json.loads(Path(plan_path).read_text(encoding="utf-8"))
    summary = json.loads(Path(summary_path).read_text(encoding="utf-8"))
    return {
        "complete": True,
        "passable": True,
        "collected_only": bool(collect),
        "depth": depth,
        "plugin_exit": plugin_exit,
        "voting_mode": voting_mode,
        "topic": topic_public_id,
        "round_attempt": round_attempt,
        "seat_verdicts": [],
        "strong_objections": [],
        "strong_unparsed": [],
        "ordinary_objections": [],
        "approving_origins": 2,
        "required_delivery_met": True,
        "seat_origin_proofs": list(trusted_origin_proofs or []),
        "summary_status": summary.get("status") if isinstance(summary, dict) else None,
        "planned_seats": len(plan) if isinstance(plan, list) else 0,
    }
