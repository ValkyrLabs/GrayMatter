#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
node --test "$ROOT/tests/packaged_mcp_runtime.test.mjs" "$ROOT/tests/packaged_session_recovery.test.cjs"
