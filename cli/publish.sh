#!/usr/bin/env bash
# 报告发布命令行入口：转交给同目录下的 publish.mjs（需要 Node.js ≥ 18）
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "需要 Node.js 18 或更高版本：brew install node" >&2
  exit 1
fi
exec node "$DIR/publish.mjs" "$@"
