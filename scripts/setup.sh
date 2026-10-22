#!/bin/sh
# One-command setup for this repo: git hooks + checks. Safe to run again.
set -e
cd "$(dirname "$0")/.."
git config core.hooksPath .githooks
chmod +x .githooks/* 2>/dev/null || true
echo "Hooks: .githooks (pre-push blocks direct pushes to main)"
node --version
npm test
