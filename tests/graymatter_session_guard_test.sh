#!/usr/bin/env bash
# No external requests or OS vault. The trace records operation names only.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
export HOME="$fixture" PATH="$fixture:$PATH" TMPDIR="$fixture" TRACE="$fixture/trace"
export GRAYMATTER_PROFILE_RESOLVED=true GRAYMATTER_SKIP_SELF_UPDATE=true GRAYMATTER_SKIP_AUTO_REPLAY=true
export GRAYMATTER_USERNAME=fixture VALKYR_AUTH_TOKEN=fixture GRAYMATTER_XSRF_TOKEN=fixture
export VALKYR_API_BASE=http://127.0.0.1:1/v1 GRAYMATTER_LOGIN_COMMAND="$fixture/gm-login"
cat >"$fixture/gm-login" <<'SH'
#!/bin/bash
echo login >>"$TRACE"
exit 1
SH
cat >"$fixture/security" <<'SH'
#!/bin/bash
exit 1
SH
cat >"$fixture/curl" <<'SH'
#!/bin/bash
case "$*" in
  */auth/me*) echo verify >>"$TRACE"; printf 403 ;;
  */MemoryEntry/write*) echo write >>"$TRACE"; printf 401 ;;
  *) echo unexpected >>"$TRACE"; exit 1 ;;
esac
SH
cat >"$fixture/deny" <<'SH'
#!/bin/bash
set -eu
[[ "$1 $2" == "GET /memory/status" && "$GRAYMATTER_SKIP_AUTH_REISSUE" == true &&
   "$GRAYMATTER_SKIP_AUTO_REPLAY" == true && "$GRAYMATTER_SKIP_SELF_UPDATE" == true ]] || exit 1
echo status >>"$TRACE"
echo 'private diagnostic'
exit 22
SH
chmod +x "$fixture"/{curl,security,gm-login,deny}

for base in "$root" "$root/plugins/graymatter"; do
  cp "$base/scripts/gm-install-check" "$fixture/"
  : >"$TRACE"
  rc=0
  GRAYMATTER_API_COMMAND="$fixture/deny" "$base/scripts/gm-invariant-preflight" GrayMatter --format json \
    >"$fixture/report" 2>"$fixture/error" || rc=$?
  [[ "$rc" == 2 && "$(cat "$TRACE")" == status ]]
  jq -e '.readyToProceed == false and .coverage.scanned == 0 and .coverage.complete == false' "$fixture/report" >/dev/null
  if grep -q 'private diagnostic' "$fixture/error" "$fixture/report"; then exit 1; fi

  : >"$TRACE"
  ROOT_DIR="$fixture" "$base/scripts/gm-status" --json >"$fixture/status"
  jq -e '.graymatter | .token.liveState == "forbidden" and .service_status == "forbidden"
    and .health == "degraded" and .tenantSchemaContext.ready == false' "$fixture/status" >/dev/null
  [[ "$(cat "$TRACE")" == verify ]]
  : >"$TRACE"
  if "$fixture/gm-install-check" >"$fixture/check" 2>&1; then exit 1; fi
  grep -q 'HTTP 403' "$fixture/check"
  [[ "$(cat "$TRACE")" == verify ]]

  : >"$TRACE"
  rc=0
  "$base/scripts/graymatter_api.sh" POST /MemoryEntry/write '{"text":"fixture"}' >"$fixture/report" 2>"$fixture/error" || rc=$?
  [[ "$rc" == 22 && "$(cat "$TRACE")" == write ]]
done
echo 'GrayMatter shell denial and write guards passed'
