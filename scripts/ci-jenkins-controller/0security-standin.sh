#!/bin/sh
# Stand-in for the 0security release binary in the controller test. The real installer downloads and checks it like
# the real binary. It reports each call to the fake Bitbucket server ($ZERO_TEST_BITBUCKET), writes a fixture report
# for `scan`, and sends `findings upload` to the fake server with the same requests the CLI makes to Bitbucket Data
# Center Code Insights: DELETE the report, PUT it, POST its annotations.
set -eu
server="${ZERO_TEST_BITBUCKET:?ZERO_TEST_BITBUCKET is not set}"
note() { printf '%s' "$1" | /usr/bin/curl -fsS -X POST -H 'Content-Type: text/plain' --data-binary @- "$server/__calls" >/dev/null; }
note "$* | node=${NODE_NAME:-} model_key=${OPENAI_API_KEY:+set} bitbucket_token=${BITBUCKET_TOKEN:+set}"
case "${1:-}" in
  --version) echo "0security 0.49.0 (test stand-in)" ;;
  scan)
    out=""
    prev=""
    for arg do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done
    [ -n "$out" ] || { echo "stand-in: scan needs -o" >&2; exit 2; }
    # The branch decides the result: a marker file means a clean change, otherwise three findings, one of them high.
    if [ -f .zero-test-clean ]; then printf '%s\n' '{"findings":[]}' > "$out"; exit 0; fi
    cp /fixtures/fixture-scan.json "$out"
    exit 1
    ;;
  findings)
    [ "${2:-}" = upload ] || { echo "stand-in: only findings upload is supported" >&2; exit 2; }
    file="$3"
    shift 3
    to=""; commit=""; repo=""; url=""; report="0-security"
    while [ $# -gt 0 ]; do
      case "$1" in
        --to) to="$2" ;; --commit) commit="$2" ;; --repo) repo="$2" ;; --url) url="$2" ;; --report-id) report="$2" ;;
      esac
      shift 2
    done
    [ "$to" = bitbucket-dc ] || { echo "stand-in: expected --to bitbucket-dc" >&2; exit 2; }
    project="${repo%%/*}"
    slug="${repo#*/}"
    base="$server/rest/insights/latest/projects/$project/repos/$slug/commits/$commit/reports/$report"
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    grep -o '"severity": "[a-z]*"' "$file" | sed 's/.*: "\(.*\)"/\1/' | tr 'a-z' 'A-Z' > "$work/severity" || true
    grep -o '"path": "[^"]*"' "$file" | sed 's/.*: "\(.*\)"/\1/' > "$work/path" || true
    grep -o '"startLine": [0-9]*' "$file" | sed 's/.*: //' > "$work/line" || true
    count="$(wc -l < "$work/severity" | tr -d ' ')"
    result=PASS
    [ "$count" -eq 0 ] || result=FAIL
    printf '{"title":"0 security scan","reporter":"0","result":"%s","data":[{"title":"Findings","type":"NUMBER","value":%s}]}' "$result" "$count" > "$work/report.json"
    paste -d ' ' "$work/severity" "$work/path" "$work/line" | awk 'BEGIN { printf "{\"annotations\":[" } { if (NR > 1) printf ","; printf "{\"externalId\":\"0-%d\",\"type\":\"VULNERABILITY\",\"severity\":\"%s\",\"path\":\"%s\",\"line\":%d,\"message\":\"finding %d\"}", NR, $1, $2, $3, NR } END { printf "]}" }' > "$work/annotations.json"
    # The token goes to curl on standard input, so it is never an argument. X-Zero-Target is the server the CLI would call.
    send() { printf 'header = "Authorization: Bearer %s"\nheader = "X-Zero-Target: %s"\n' "$BITBUCKET_TOKEN" "$url" | /usr/bin/curl -sS -o /dev/null -w '%{http_code}' --config - "$@"; }
    send -X DELETE "$base" > /dev/null
    [ "$(send -X PUT -H 'Content-Type: application/json' --data-binary @"$work/report.json" "$base")" = 200 ] || { echo "stand-in: report upload failed" >&2; exit 1; }
    if [ "$count" -gt 0 ]; then
      [ "$(send -X POST -H 'Content-Type: application/json' --data-binary @"$work/annotations.json" "$base/annotations")" = 204 ] || { echo "stand-in: annotation upload failed" >&2; exit 1; }
    fi
    echo "Uploaded the report and $count annotations for $commit"
    ;;
  *) echo "stand-in: unsupported command $*" >&2; exit 2 ;;
esac
