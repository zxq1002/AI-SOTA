#!/usr/bin/env bash
# 测试用替身：模拟讨论组终审入口 scripts/codex-review.sh 的调用约定（不调用真实 Codex、不消耗额度）。
# 行为由环境变量 FAKE_REVIEW_MODE 选择，见 fake_review.py。
exec python3 "$(dirname "$0")/fake_review.py" "$@"
