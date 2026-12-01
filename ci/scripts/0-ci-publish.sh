#!/usr/bin/env sh
# Send a finished scan to Bitbucket Code Insights, then exit with the scan's result.
#
# Run it outside the checkout, in a step that holds BITBUCKET_TOKEN and never runs the pull request's code. It reads only
# the three files 0-ci-scan.sh wrote (scan.json, scan.exit, scan.commit) from ZEROCI_OUT_DIR.
#
#   ZEROCI_OUT_DIR      folder with the files (default: the current folder)
#   ZEROCI_UPLOAD_TO    bitbucket-cloud (default) or bitbucket-dc
#   ZEROCI_REPO         workspace/repo on Cloud, PROJECT/repo on Data Center. Cloud reads BITBUCKET_WORKSPACE and
#                     BITBUCKET_REPO_SLUG in Pipelines when this is empty.
#   ZEROCI_REPORT_ID  Code Insights report id (default: 0-security). Give each pipeline its own id so one run does not overwrite another's.
#   BITBUCKET_URL     Data Center server, for example https://bitbucket.example.com
#   BITBUCKET_TOKEN   token that can write Code Insights reports. Without it nothing is sent and the scan's result is kept.
#
# It also pushes the report to your shared findings server (`0security findings push`) when both of these are set:
#   ZERO_FINDINGS_URL      the server, for example https://findings.example.com
#   ZERO_FINDINGS_API_KEY  a write:findings key (0security findings keys create <name> --scope write). Hold it in this step only.
#   ZERO_FINDINGS_SOURCE   name of this job or system (default: detected from the CI environment)
#   ZERO_FINDINGS_SPOOL_DIR  an absolute folder that survives between runs; batches the server did not take wait there
#   ZEROCI_SCAN_SCOPE      how much the scan covered, for the coverage record (default: diff)
#   ZEROCI_FINDINGS_STRICT=1  fail this step when the push did not deliver everything. By default a failed push never fails it.
set -eu

fail() { printf '%s\n' "0-ci-publish: $*" >&2; exit 2; }

dir="${ZEROCI_OUT_DIR:-.}"
[ -f "$dir/scan.exit" ] || fail "no scan.exit in $dir; run 0-ci-scan.sh first"
code="$(cat "$dir/scan.exit")"
case "$code" in 0|1|2|3) ;; *) fail "scan.exit holds an unexpected value" ;; esac
commit="$(cat "$dir/scan.commit" 2>/dev/null || true)"
case "$commit" in *[!0-9a-f]*|'') fail "scan.commit is missing or is not a 40-character hash" ;; esac
[ "${#commit}" -eq 40 ] || fail "scan.commit is missing or is not a 40-character hash"
target="${ZEROCI_UPLOAD_TO:-bitbucket-cloud}"
case "$target" in bitbucket-cloud|bitbucket-dc) ;; *) fail "ZEROCI_UPLOAD_TO must be bitbucket-cloud or bitbucket-dc" ;; esac
report_id="${ZEROCI_REPORT_ID:-}"
case "$report_id" in *[!A-Za-z0-9._-]*) fail "ZEROCI_REPORT_ID may hold only letters, digits, dots, dashes and underscores" ;; esac
[ "${#report_id}" -le 100 ] || fail "ZEROCI_REPORT_ID may be at most 100 characters"

push_code=0
if [ "$code" -ne 2 ] && [ -f "$dir/scan.json" ] && [ -n "${ZERO_FINDINGS_URL:-}" ] && [ -n "${ZERO_FINDINGS_API_KEY:-}" ]; then
  set -- findings push "$dir/scan.json" --commit "$commit" --scan-scope "${ZEROCI_SCAN_SCOPE:-diff}"
  [ -z "${ZEROCI_REPO:-}" ] || set -- "$@" --repo "$ZEROCI_REPO"
  [ "${ZEROCI_FINDINGS_STRICT:-}" != "1" ] || set -- "$@" --strict
  # An older pinned release has no `findings push`: say so, and fail only when the pipeline asked for strict.
  if 0security findings push --help 2>/dev/null | grep -q 'findings push \[options\]'; then
    0security "$@" || push_code=$?
  else
    printf '%s\n' "0-ci-publish: findings push needs a release that includes it; skipping the push." >&2
    push_code=1
  fi
fi

if [ "$code" -ne 2 ] && [ -f "$dir/scan.json" ]; then
  if [ -n "${BITBUCKET_TOKEN:-}" ]; then
    set -- findings upload "$dir/scan.json" --to "$target" --commit "$commit"
    [ -z "${ZEROCI_REPO:-}" ] || set -- "$@" --repo "$ZEROCI_REPO"
    [ -z "$report_id" ] || set -- "$@" --report-id "$report_id"
    [ "$target" != "bitbucket-dc" ] || [ -z "${BITBUCKET_URL:-}" ] || set -- "$@" --url "$BITBUCKET_URL"
    0security "$@"
  else
    printf '%s\n' "0-ci-publish: BITBUCKET_TOKEN is not set, so nothing was sent." >&2
  fi
fi

if [ "$code" -eq 3 ]; then printf '%s\n' "The scan stopped at its budget; the findings are partial." >&2; code=0; fi
# A push that did not deliver counts only when the pipeline asked for strict; the CLI itself exits 0 otherwise.
if [ "${ZEROCI_FINDINGS_STRICT:-}" = "1" ] && [ "$push_code" -ne 0 ]; then exit "$push_code"; fi
exit "$code"
