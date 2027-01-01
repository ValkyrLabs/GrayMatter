#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gm-invariant-preflight-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fake_api="$TMP_DIR/fake-graymatter-api"
out="$TMP_DIR/preflight.out"
err="$TMP_DIR/preflight.err"

cat >"$fake_api" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

METHOD="${1:-}"
PATH_PART="${2:-}"
if [[ "$PATH_PART" == "/MemoryEntry?page="* ]]; then
  [[ "$PATH_PART" == *"page=0&"* ]] || { printf "[]\n"; exit 0; }
  PATH_PART="/MemoryEntry"
fi

if [[ "$METHOD" == "GET" && "$PATH_PART" == "/memory/status" ]]; then
  printf '{"ready":true,"memoryLayer":"ready"}\n'
  exit 0
fi

if [[ "$METHOD" == "GET" && "$PATH_PART" == "/MemoryEntry" ]]; then
  cat <<'JSON'
[
  {
    "id": "acl-invariant",
    "type": "decision",
    "text": "Rule: ValkyrAI ACL enforcement must use generated ThorAPI service paths.",
    "sourceChannel": "codex:workspace:ValkyrAI",
    "tags": ["invariant", "acl", "thorapi"]
  },
  {
    "id": "context-note",
    "type": "context",
    "text": "ValkyrAI context but not a binding invariant.",
    "sourceChannel": "codex:workspace:ValkyrAI",
    "tags": ["context"]
  },
  {
    "id": "graymatter-global",
    "type": "decision",
    "text": "Rule: GrayMatter mandatory preflight applies across installed agents.",
    "sourceChannel": "codex:workspace:GrayMatter",
    "tags": ["invariant", "mandatory-preflight", "graymatter"]
  }
]
JSON
  exit 0
fi

echo "unexpected fake API call: $*" >&2
exit 64
SH
chmod +x "$fake_api"

GRAYMATTER_API_COMMAND="$fake_api" \
  "$ROOT_DIR/scripts/gm-invariant-preflight" ValkyrAI signup acl --format json \
  >"$out" 2>"$err"

jq -e '
  .sourceChannel == "codex:workspace:ValkyrAI"
  and .workspace == "ValkyrAI"
  and .status.state == "ready"
  and .failClosed == true
  and .count == 2
  and ([.entries[].id] | index("acl-invariant") != null)
  and ([.entries[].id] | index("graymatter-global") != null)
  and ([.entries[].id] | index("context-note") == null)
' "$out" >/dev/null

GRAYMATTER_API_COMMAND="$fake_api" \
  "$ROOT_DIR/plugins/graymatter/scripts/gm-invariant-preflight" ValkyrAI signup acl --format brief \
  >"$out" 2>"$err"

grep -q "GrayMatter invariant preflight" "$out"
grep -q "matches=2" "$out"
grep -q "acl-invariant" "$out"
! grep -q "context-note" "$out"

cat >"$fake_api" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

METHOD="${1:-}"
PATH_PART="${2:-}"
if [[ "$PATH_PART" == "/MemoryEntry?page="* ]]; then
  [[ "$PATH_PART" == *"page=0&"* ]] || { printf "[]\n"; exit 0; }
  PATH_PART="/MemoryEntry"
fi

if [[ "$METHOD" == "GET" && "$PATH_PART" == "/memory/status" ]]; then
  printf '{"ready":true,"memoryLayer":"ready"}\n'
  exit 0
fi

if [[ "$METHOD" == "GET" && "$PATH_PART" == "/MemoryEntry" ]]; then
  printf '[{"id":"context-note","type":"context","text":"No binding rule here.","sourceChannel":"codex:workspace:EmptyProduct","tags":["context"]}]\n'
  exit 0
fi

echo "unexpected fake API call: $*" >&2
exit 64
SH
chmod +x "$fake_api"

GRAYMATTER_API_COMMAND="$fake_api" \
  "$ROOT_DIR/scripts/gm-invariant-preflight" EmptyProduct --format brief \
  >"$out" 2>"$err"

grep -q "matches=0" "$out"
grep -q "No binding invariants were found" "$err"

cat >"$fake_api" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$2" == /memory/status ]]; then printf '{"ready":true}\n'; exit 0; fi
node -e '
  const page = Number(new URL(process.argv[1], "https://test/").searchParams.get("page"));
  process.stdout.write(JSON.stringify(page >= 3 ? [] : Array.from({length:100}, (_,i) => ({
    id:`large-${page*100+i}`, type:"decision", sourceChannel:"codex:workspace:GrayMatter",
    text:"Rule: GrayMatter pagination invariant " + "x".repeat(5000), tags:["invariant"]
  }))));
' "$2"
SH
chmod +x "$fake_api"
GRAYMATTER_API_COMMAND="$fake_api" "$ROOT_DIR/scripts/gm-invariant-preflight" GrayMatter --limit 500 --format json >"$out" 2>"$err"
jq -e '.count == 300 and .coverage.complete and .coverage.pages == 4 and .readyToProceed' "$out" >/dev/null
set +e
GRAYMATTER_API_COMMAND="$fake_api" "$ROOT_DIR/scripts/gm-invariant-preflight" GrayMatter --limit 20 --format json >"$out" 2>"$err"
thor_status=$?
set -e
[[ "$thor_status" == 2 ]]
jq -e '.count == 20 and .omittedInvariants == 280 and .readyToProceed == false' "$out" >/dev/null

cat >"$fake_api" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == GET ]]
printf '%s\n' "$2" >>"$FIXTURE_LOG"
[[ "${GRAYMATTER_HTTP_RETRIES:-}" == 0 && "${GRAYMATTER_SKIP_AUTH_REISSUE:-}" == true ]]
case "$2" in
  /memory/status) printf '{"canRead":%s}\n' "${FIXTURE_ALLOWED:-true}" ;;
  '/MemoryEntry/invariants?workspace=Widget&sourceChannel=team%3AWidget&page=0&size=100')
    echo '{"page":0,"size":100,"content":[],"nextPage":1}' ;;
  '/MemoryEntry/invariants?workspace=Widget&sourceChannel=team%3AWidget&page=1&size=100')
    if [[ "${FIXTURE_FAILED:-}" == true ]]; then exit 1; fi
    echo '{"page":1,"size":100,"content":[{"id":"x","type":"decision","sourceChannel":"team:Widget","tags":[" plan, RBaC "],"text":"Preserve attribution","sourceMessageId":"fixture"}]}' ;;
  *) exit 64 ;;
esac
SH
chmod +x "$fake_api"
export FIXTURE_LOG="$TMP_DIR/requests"
for root in "$ROOT_DIR" "$ROOT_DIR/plugins/graymatter"; do
  : >"$FIXTURE_LOG"
  GRAYMATTER_API_COMMAND="$fake_api" VALKYR_API_BASE=https://api-0.valkyrlabs.com/v1 \
    "$root/scripts/gm-invariant-preflight" team:Widget --format json >"$out"
  jq -e '.readyToProceed and .entries[0].sourceMessageId == "fixture" and .coverage.pages == 2' "$out" >/dev/null
  [[ "$(wc -l <"$FIXTURE_LOG")" -eq 3 ]]
  : >"$FIXTURE_LOG"
  set +e
  FIXTURE_FAILED=true GRAYMATTER_API_COMMAND="$fake_api" GRAYMATTER_INVARIANT_READER=scoped \
    "$root/scripts/gm-invariant-preflight" team:Widget --format json >"$out" 2>"$err"
  thor_status=$?
  set -e
  [[ "$thor_status" -eq 2 && "$(wc -l <"$FIXTURE_LOG")" -eq 3 ]]
  jq -e '.readyToProceed == false and .coverage.complete == false and .matchingInvariants == null and .omittedInvariants == null' "$out" >/dev/null
  for reader in scoped legacy; do
    : >"$FIXTURE_LOG"
    set +e
    FIXTURE_ALLOWED=false GRAYMATTER_API_COMMAND="$fake_api" GRAYMATTER_INVARIANT_READER="$reader" \
      "$root/scripts/gm-invariant-preflight" team:Widget --format json >"$out" 2>"$err"
    thor_status=$?
    set -e
    [[ "$thor_status" -eq 2 && "$(cat "$FIXTURE_LOG")" == /memory/status ]]
    jq -e '.readyToProceed == false and .coverage.requestedPages == 0 and .matchingInvariants == null' "$out" >/dev/null
  done
done

echo "gm_invariant_preflight_test: PASS"
