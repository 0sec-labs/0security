#!/usr/bin/env bash
# The steps of the 0 GitHub Action (action.yml). Usage: action-run.sh scan | sbom | redteam | agent-config | models | config-plan | config | result
#
# Every input arrives as an environment variable that action.yml sets from `inputs.*`. No input is ever
# interpolated into script text. Each value is checked here, then passed to 0 as one argv element.
# Text that reaches the job summary or an annotation is reduced to a safe character set first.
set -uo pipefail

fail() { echo "::error::$1"; exit 2; }
warn() { echo "::warning::$1"; }

# --- validation -----------------------------------------------------------------------------------------

# check <input-name> <value> <extended-regex>: the whole value must match; a leading dash never does.
check() {
  local name=$1 value=$2 re=$3
  if [[ $value == -* ]] || ! [[ $value =~ $re ]]; then fail "Input $name has an unsupported value."; fi
}

# oneof <input-name> <value> <word>...: the value is one of the words.
oneof() {
  local name=$1 value=$2 w
  shift 2
  for w in "$@"; do [ "$value" = "$w" ] && return 0; done
  fail "Input $name must be one of: $*."
}

# realdir <dir> -> the physical path of an existing directory.
realdir() { (cd "$1" 2>/dev/null && pwd -P); }

# realpath_of <path> -> the physical path of an existing file or folder, links resolved.
realpath_of() {
  if [ -d "$1" ]; then realdir "$1"
  elif [ -f "$1" ]; then
    local d
    d=$(realdir "$(dirname "$1")") || return 1
    printf '%s/%s\n' "$d" "$(basename "$1")"
  else return 1; fi
}

WS_REAL=""
TMP_REAL=""
init_roots() {
  [ -n "${GITHUB_WORKSPACE:-}" ] && WS_REAL=$(realdir "$GITHUB_WORKSPACE")
  [ -n "${RUNNER_TEMP:-}" ] && TMP_REAL=$(realdir "$RUNNER_TEMP")
  [ -n "$WS_REAL" ] || fail "GITHUB_WORKSPACE is not set."
  [ -n "$TMP_REAL" ] || fail "RUNNER_TEMP is not set."
}

# inside <path> <root>
inside() { [ "$1" = "$2" ] || [[ $1 == "$2"/* ]]; }

# resolve_path <input-name> <value>: sets REPLY to the real path. The path must exist and, after links are
# resolved, stay inside the workspace or the runner temp folder. Relative paths are relative to the workspace.
resolve_path() {
  local name=$1 value=$2 abs
  check "$name" "$value" '^[A-Za-z0-9._/+@=-]+$'
  case $value in /*) abs=$value ;; *) abs="$WS_REAL/$value" ;; esac
  REPLY=$(realpath_of "$abs") || fail "Input $name names a path that does not exist."
  if ! inside "$REPLY" "$WS_REAL" && ! inside "$REPLY" "$TMP_REAL"; then
    fail "Input $name must stay inside the workspace."
  fi
}

# resolve_list <input-name> <comma-list> <array-name>: each item is resolved; the array holds the real paths.
resolve_list() {
  local name=$1 value=$2 out=$3 item
  check "$name" "$value" '^[A-Za-z0-9._/+@=,-]+$'
  [[ $value == ,* || $value == *, || $value == *,,* || $value == *,-* ]] && fail "Input $name has an unsupported value."
  local -a items=()
  IFS=, read -ra items <<< "$value"
  eval "$out=()"
  for item in "${items[@]}"; do
    resolve_path "$name" "$item"
    eval "$out+=(\"\$REPLY\")"
  done
}

# The operator's files (rules, tiers, context, policy, known results) steer the scan. A file that lives in the
# scanned repository, when the checkout is the pull request's own code, is controlled by whoever wrote the pull request.
SCAN_TOP=""
PR_CODE=""
workspace_is_pr_code() {
  [ -n "$PR_CODE" ] && { [ "$PR_CODE" = yes ]; return; }
  PR_CODE=no
  local head parent
  head=${HEAD_SHA:-}
  if [[ $head =~ ^[0-9a-f]{40}$ ]]; then
    [ "$(git -C "$WS_REAL" rev-parse HEAD 2>/dev/null)" = "$head" ] && PR_CODE=yes
    parent=$(git -C "$WS_REAL" rev-parse 'HEAD^2' 2>/dev/null) && [ "$parent" = "$head" ] && PR_CODE=yes
  fi
  [ "$PR_CODE" = yes ]
}

trust_check() {
  local name=$1 real=$2 strict=${3:-} dir top
  dir=$real
  [ -d "$real" ] || dir=$(dirname "$real")
  top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || return 0
  top=$(realdir "$top") || return 0
  [ "$top" = "$SCAN_TOP" ] || return 0
  case "${GITHUB_EVENT_NAME:-}" in pull_request|pull_request_target) ;; *) return 0 ;; esac
  workspace_is_pr_code || return 0
  local fork=no
  [ -n "${HEAD_REPO:-}" ] && [ "$HEAD_REPO" != "${GITHUB_REPOSITORY:-}" ] && fork=yes
  if [ "$fork" = yes ] || [ "${GITHUB_EVENT_NAME:-}" = pull_request_target ] || [ "$strict" = strict ]; then
    fail "Input $name points into the pull request's own code, so its author controls it. Use a file from the base branch or a separate checkout."
  fi
  warn "Input $name points into the pull request's own code, so the change under review can edit it. Use a file from the base branch or a separate checkout."
}

# clean <text>: one line, a short safe character set, at most 300 characters. No @mentions, #refs or markup.
clean() {
  printf '%s' "$1" | LC_ALL=C tr -d '\000-\037' | LC_ALL=C sed 's/[^A-Za-z0-9 .,;:()\/_=+-]//g' | cut -c1-300
}

num() { [[ ${1:-} =~ ^[0-9]{1,9}$ ]] && printf '%s' "$1" || printf '0'; }

out() { [ -n "${GITHUB_OUTPUT:-}" ] && printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"; return 0; }
summary() { [ -n "${GITHUB_STEP_SUMMARY:-}" ] && printf '%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"; return 0; }

ZERO=${ZERO_BIN:-0security}

# --- scan -----------------------------------------------------------------------------------------------

validate_scan() {
  resolve_path target "${TARGET:-.}"; TARGET_REAL=$REPLY
  SCAN_TOP=$(git -C "$TARGET_REAL" rev-parse --show-toplevel 2>/dev/null) && SCAN_TOP=$(realdir "$SCAN_TOP") || SCAN_TOP=""
  check budget "${BUDGET:-5}" '^[0-9]+(\.[0-9]+)?$'
  check passes "${PASSES:-1}" '^[1-5]$'
  [ -z "${MODEL:-}" ] || check model "$MODEL" '^[A-Za-z0-9._:/@+-]+$'
  [ -z "${FAIL_ON:-}" ] || oneof fail-on "$FAIL_ON" critical high medium low info
  [ -z "${SKILL:-}" ] || check skill "$SKILL" '^[A-Za-z0-9._:/@+-]+$'
  oneof upload "${UPLOAD:-true}" true false
  oneof allow-partial "${ALLOW_PARTIAL:-false}" true false
  oneof only-new "${ONLY_NEW:-false}" true false
  [ -z "${DIFF_BASE:-}" ] || check diff-base "$DIFF_BASE" '^[A-Za-z0-9._/@+~^-]+$'

  SCANNERS=()
  if [ -n "${SCANNER:-}" ]; then
    check scanner "$SCANNER" '^[a-z0-9,-]+$'
    local s
    IFS=, read -ra SCANNERS <<< "$SCANNER"
    [[ $SCANNER == ,* || $SCANNER == *, || $SCANNER == *,,* ]] && fail "Input scanner has an unsupported value."
    for s in "${SCANNERS[@]}"; do
      oneof scanner "$s" foxguard semgrep opengrep gitleaks trivy osv-scanner checkov
    done
  fi

  RULES_LIST=(); KNOWN_LIST=(); CONTEXT_LIST=(); POLICY_LIST=(); TIERS_REAL=""; SCOPE_REAL=""; SUPPRESSIONS_REAL=""
  if [ -n "${RULES:-}" ]; then
    local ok=no s
    for s in ${SCANNERS[@]+"${SCANNERS[@]}"}; do [ "$s" = semgrep ] || [ "$s" = opengrep ] && ok=yes; done
    [ "$ok" = yes ] || fail "Input rules needs scanner to include semgrep or opengrep."
    resolve_list rules "$RULES" RULES_LIST
  fi
  [ -z "${KNOWN_SARIF:-}" ] || resolve_list known-sarif "$KNOWN_SARIF" KNOWN_LIST
  [ -z "${CONTEXT:-}" ] || resolve_list context "$CONTEXT" CONTEXT_LIST
  [ -z "${POLICY:-}" ] || resolve_list policy "$POLICY" POLICY_LIST
  if [ -n "${TIERS:-}" ]; then resolve_path tiers "$TIERS"; TIERS_REAL=$REPLY; fi
  if [ -n "${SCOPE:-}" ]; then resolve_path scope "$SCOPE"; SCOPE_REAL=$REPLY; fi
  if [ -n "${SUPPRESSIONS:-}" ]; then resolve_path suppressions "$SUPPRESSIONS"; SUPPRESSIONS_REAL=$REPLY; fi
  if [ "$ONLY_NEW_SET" = yes ] && [ ${#KNOWN_LIST[@]} -eq 0 ]; then fail "Input only-new needs known-sarif."; fi

  local f
  for f in ${RULES_LIST[@]+"${RULES_LIST[@]}"}; do trust_check rules "$f"; done
  for f in ${KNOWN_LIST[@]+"${KNOWN_LIST[@]}"}; do trust_check known-sarif "$f"; done
  for f in ${CONTEXT_LIST[@]+"${CONTEXT_LIST[@]}"}; do trust_check context "$f"; done
  for f in ${POLICY_LIST[@]+"${POLICY_LIST[@]}"}; do trust_check policy "$f"; done
  [ -z "$TIERS_REAL" ] || trust_check tiers "$TIERS_REAL"
  # The declared scope can label real findings out of scope and take them out of fail-on, so a file the pull request
  # itself controls must not supply it. Use the base branch's SECURITY.md (git show origin/main:SECURITY.md).
  [ -z "$SCOPE_REAL" ] || trust_check scope "$SCOPE_REAL"
  # Committed suppressions take findings out of fail-on, so a same-repository pull request is refused too (not only warned): only the base branch's copy.
  [ -z "$SUPPRESSIONS_REAL" ] || trust_check suppressions "$SUPPRESSIONS_REAL" strict
}

# summarise_sarif <sarif> <code> <mode-label>: sets STATUS and COVERAGE, writes the job summary.
read_report() {
  local sarif=$1 code=$2 meta
  STATUS=failed; COVERAGE=""; FAILURE=""; FILES=""; PINNED_DIFF=""
  M_OUT=0; M_TOTAL=0; M_CRIT=0; M_HIGH=0; M_MED=0; M_LOW=0; M_INFO=0
  TIER=""; KNOWN_NEW=""; KNOWN_OLD=""; KNOWN_HIDDEN=""
  if [ "$code" = 2 ] || [ ! -s "$sarif" ]; then return; fi
  case $code in 0|1) STATUS=complete ;; 3) STATUS=partial ;; esac
  command -v jq >/dev/null 2>&1 || { COVERAGE="Not read: jq is not installed on this runner."; return; }
  meta=$(jq -c '
    (.runs[0] // {}) as $r
    | [($r.results // [])[] | select((.properties.severity // null) != null)] as $all
    | [$all[] | select((.properties.scope // "") != "out-of-scope")] as $f
    | [$all[] | select((.properties.scope // "") == "out-of-scope")] as $o
    | ($r.properties.coverage.pinnedDiff // $r.properties.sourceReview // {}) as $pin
    | { pinnedDiff: (if ([$pin.base, $pin.head] | all(type == "string" and test("^([a-f0-9]{40}|[a-f0-9]{64})$"))) then "\($pin.base) → \($pin.head)" else "" end),
        status: ($r.properties.status // ""),
        coverage: ($r.properties.coverage.statement // ""),
        failure: ($r.properties.failure.message // ""),
        files: (($r.properties.coverage.files // $r.properties.fileCoverage // $r.properties.coverage // {}) as $c | if ($c.opened // null) != null and ($c.inScope // null) != null then "\($c.opened) of \($c.inScope) source files opened, \($c.rounds.used // 0) follow-up round\(if ($c.rounds.used // 0) == 1 then "" else "s" end)" else "" end),
        total: ($f | length),
        outOfScope: ($o | length),
        critical: ([$f[] | select(.properties.severity == "critical")] | length),
        high: ([$f[] | select(.properties.severity == "high")] | length),
        medium: ([$f[] | select(.properties.severity == "medium")] | length),
        low: ([$f[] | select(.properties.severity == "low")] | length),
        info: ([$f[] | select(.properties.severity == "info")] | length),
        tier: (if $r.properties.tier then ($r.properties.tier.name // "") + " (" + ($r.properties.tier.source // "") + ")" else "" end),
        knownNew: (if $r.properties.known then $r.properties.known.findings.new else null end),
        knownOld: (if $r.properties.known then $r.properties.known.findings.alreadyKnown else null end),
        knownHidden: (if $r.properties.known then ($r.properties.known.hidden // 0) else null end) }' "$sarif" 2>/dev/null) || return
  local s
  s=$(jq -r '.status' <<< "$meta")
  case $s in
    complete|partial|skipped|prepass_only|failed) STATUS=$s ;;
    budget_exhausted|timed_out|ceiling_stop) STATUS=partial ;;
  esac
  COVERAGE=$(clean "$(jq -r '.coverage' <<< "$meta")")
  FAILURE=$(clean "$(jq -r '.failure' <<< "$meta")")
  PINNED_DIFF=$(jq -r '.pinnedDiff // empty' <<< "$meta")
  FILES=$(clean "$(jq -r '.files' <<< "$meta")")
  M_TOTAL=$(num "$(jq -r '.total' <<< "$meta")"); M_CRIT=$(num "$(jq -r '.critical' <<< "$meta")")
  M_HIGH=$(num "$(jq -r '.high' <<< "$meta")"); M_MED=$(num "$(jq -r '.medium' <<< "$meta")")
  M_LOW=$(num "$(jq -r '.low' <<< "$meta")"); M_INFO=$(num "$(jq -r '.info' <<< "$meta")")
  M_OUT=$(num "$(jq -r '.outOfScope' <<< "$meta")")
  TIER=$(clean "$(jq -r '.tier' <<< "$meta")")
  KNOWN_NEW=$(jq -r '.knownNew // empty' <<< "$meta"); KNOWN_OLD=$(jq -r '.knownOld // empty' <<< "$meta")
  KNOWN_HIDDEN=$(jq -r '.knownHidden // empty' <<< "$meta")
  [ -z "$KNOWN_NEW" ] || KNOWN_NEW=$(num "$KNOWN_NEW")
  [ -z "$KNOWN_OLD" ] || KNOWN_OLD=$(num "$KNOWN_OLD")
  [ -z "$KNOWN_HIDDEN" ] || KNOWN_HIDDEN=$(num "$KNOWN_HIDDEN")
  if [ -z "$COVERAGE" ]; then
    case $STATUS in
      partial) COVERAGE="The findings cover only part of the requested review scope." ;;
      skipped) COVERAGE="Nothing was scanned: the tier skipped this repository." ;;
      prepass_only) COVERAGE="Only the pattern scanners ran; no model reviewed the code." ;;
      complete) COVERAGE="The scan finished the review it planned." ;;
    esac
  fi
}

write_summary() {
  summary "## 0 security scan"
  summary ""
  summary "- Status: $STATUS"
  summary "- Coverage: ${COVERAGE:-not reported}"
  [ -z "$PINNED_DIFF" ] || summary "- Reviewed commits: $PINNED_DIFF"
  [ -z "$FILES" ] || summary "- Files opened: $FILES"
  [ -z "$FAILURE" ] || summary "- Why it stopped: $FAILURE"
  summary "- Exit code: $1"
  if [ "$STATUS" != failed ]; then
    summary "- Findings: $M_TOTAL (critical $M_CRIT, high $M_HIGH, medium $M_MED, low $M_LOW, info $M_INFO)"
    [ "$M_OUT" = 0 ] || summary "- Outside declared scope: $M_OUT (listed in the report, not counted above and not part of fail-on)"
    [ -z "$TIER" ] || summary "- Tier: $TIER"
    if [ -n "$KNOWN_NEW" ]; then
      summary "- Second opinion: $KNOWN_NEW new, $KNOWN_OLD already known${KNOWN_HIDDEN:+, $KNOWN_HIDDEN left out}"
    fi
  fi
  summary ""
}

cmd_scan() {
  init_roots
  ONLY_NEW_SET=no; [ "${ONLY_NEW:-false}" = true ] && ONLY_NEW_SET=yes
  validate_scan
  local sarif="$TMP_REAL/0.sarif" base="${DIFF_BASE:-}" s f args
  rm -f "$sarif"
  args=(scan "$TARGET_REAL" --format sarif -o "$sarif" --budget "$BUDGET" --passes "$PASSES")
  if [ -z "$base" ] && [ -n "${GITHUB_BASE_REF:-}" ]; then
    check base-ref "$GITHUB_BASE_REF" '^[A-Za-z0-9._/@+-]+$'
    # A checkout with fetch-depth 0 already has the base branch; then no credentials are needed.
    git -C "$WS_REAL" rev-parse --verify --quiet "refs/remotes/origin/${GITHUB_BASE_REF}" >/dev/null ||
      git -C "$WS_REAL" fetch --no-tags --depth=1 origin "+refs/heads/${GITHUB_BASE_REF}:refs/remotes/origin/${GITHUB_BASE_REF}" || fail "Could not fetch the base branch."
    base="origin/${GITHUB_BASE_REF}"
  fi
  [ -z "$base" ] || args+=(--diff "$base")
  [ -z "${MODEL:-}" ] || args+=(--model "$MODEL")
  [ -z "${FAIL_ON:-}" ] || args+=(--fail-on "$FAIL_ON")
  [ -z "${SKILL:-}" ] || args+=(--skill "$SKILL")
  for s in ${SCANNERS[@]+"${SCANNERS[@]}"}; do args+=(--scanner "$s"); done
  for f in ${RULES_LIST[@]+"${RULES_LIST[@]}"}; do args+=(--rules "$f"); done
  for f in ${KNOWN_LIST[@]+"${KNOWN_LIST[@]}"}; do args+=(--known "$f"); done
  [ "$ONLY_NEW_SET" = no ] || args+=(--only-new)
  for f in ${CONTEXT_LIST[@]+"${CONTEXT_LIST[@]}"}; do args+=(--context "$f"); done
  for f in ${POLICY_LIST[@]+"${POLICY_LIST[@]}"}; do args+=(--policy "$f"); done
  [ -z "$TIERS_REAL" ] || args+=(--tiers "$TIERS_REAL")
  [ -z "$SCOPE_REAL" ] || args+=(--scope "$SCOPE_REAL")
  [ -z "$SUPPRESSIONS_REAL" ] || args+=(--suppressions "$SUPPRESSIONS_REAL")
  [ "${ALLOW_PARTIAL:-false}" != true ] || args+=(--allow-partial)

  "$ZERO" "${args[@]}"
  local code=$?
  read_report "$sarif" "$code"
  [ -s "$sarif" ] && out sarif "$sarif"
  out code "$code"; out status "$STATUS"; out coverage "$COVERAGE"
  write_summary "$code"
  # Upload first, then the result step decides whether the job fails.
  exit 0
}

# --- sbom -----------------------------------------------------------------------------------------------

cmd_sbom() {
  init_roots
  resolve_path target "${TARGET:-.}"; local target=$REPLY
  oneof upload "${UPLOAD:-true}" true false
  [ -z "${LICENSES_PRESET:-}" ] || oneof licenses-preset "$LICENSES_PRESET" permissive no-copyleft
  [ -z "${FAIL_ON:-}" ] || oneof fail-on "$FAIL_ON" critical high medium low info
  local sbom="$TMP_REAL/sbom.cdx.json" sarif="$TMP_REAL/0-sbom.sarif" gen chk=0 lic=0
  rm -f "$sbom" "$sarif"
  "$ZERO" sbom generate "$target" -o "$sbom"; gen=$?
  if [ "$gen" -eq 0 ] && [ -s "$sbom" ]; then
    "$ZERO" sbom check "$sbom" --format sarif -o "$sarif"; chk=$?
    if [ -n "${LICENSES_PRESET:-}" ]; then "$ZERO" sbom licenses "$sbom" --preset "$LICENSES_PRESET"; lic=$?; fi
  fi
  local code=0 comps="" advisories=0
  if [ "$gen" -ne 0 ] || [ "$chk" -gt 1 ] || [ "$lic" -gt 1 ]; then code=2
  elif [ "$chk" -eq 1 ] || [ "$lic" -eq 1 ]; then code=1; fi
  [ "$code" = 2 ] && STATUS=failed || STATUS=complete
  if [ "$code" != 2 ] && command -v jq >/dev/null 2>&1; then
    comps=$(num "$(jq -r '.components | length' "$sbom" 2>/dev/null)")
    advisories=$(num "$(jq -r '[.runs[0].results[]?] | length' "$sarif" 2>/dev/null)")
  fi
  COVERAGE="SBOM from lockfiles; advisories come from the public OSV database."
  out sarif "$sarif"; out sbom "$sbom"; out code "$code"; out status "$STATUS"; out coverage "$COVERAGE"
  out advisories-code "$chk"; out licenses-code "$lic"
  summary "## 0 SBOM check"
  summary ""
  summary "- Status: $STATUS"
  [ "$code" = 2 ] || summary "- Components: ${comps:-0}"
  [ "$code" = 2 ] || summary "- Advisories: $advisories"
  [ "$code" = 2 ] || [ -z "${LICENSES_PRESET:-}" ] || summary "- License policy ($LICENSES_PRESET): $([ "$lic" -eq 0 ] && echo pass || echo violation)"
  summary ""
  exit 0
}

# --- agent-config ---------------------------------------------------------------------------------------

# The CLI check of AI-tool rules, MCP configuration and settings. It reads files only: no model, no network.
cmd_agent_config() {
  init_roots
  resolve_path target "${TARGET:-.}"; local target=$REPLY
  oneof upload "${UPLOAD:-true}" true false
  [ -z "${FAIL_ON:-}" ] || oneof fail-on "$FAIL_ON" critical high medium low info
  local sarif="$TMP_REAL/0-agent-config.sarif" args code total=0
  rm -f "$sarif"
  args=(sbom agent-config "$target" --format sarif -o "$sarif")
  [ -z "${FAIL_ON:-}" ] || args+=(--fail-on "$FAIL_ON")
  "$ZERO" "${args[@]}"; code=$?
  case $code in 0|1) STATUS=complete ;; *) code=2; STATUS=failed ;; esac
  [ "$code" = 2 ] || ! command -v jq >/dev/null 2>&1 || total=$(num "$(jq -r '[.runs[0].results[]?] | length' "$sarif" 2>/dev/null)")
  [ -s "$sarif" ] && out sarif "$sarif"
  out code "$code"; out status "$STATUS"; out coverage "Agent rule, MCP and settings files were checked by pattern. No model ran."
  summary "## 0 agent-config check"
  summary ""
  summary "- Status: $STATUS"
  [ "$code" = 2 ] || summary "- Findings: $total"
  summary ""
  exit 0
}

# --- models ---------------------------------------------------------------------------------------------

# base_ref: sets REPLY to the ref to compare against (diff-base, or the pull request's base branch, fetched when it
# is missing), or empty when there is nothing to compare against.
base_ref() {
  REPLY=""
  if [ -n "${DIFF_BASE:-}" ]; then check diff-base "$DIFF_BASE" '^[A-Za-z0-9._/@+~^-]+$'; REPLY=$DIFF_BASE; return; fi
  [ -n "${GITHUB_BASE_REF:-}" ] || return 0
  check base-ref "$GITHUB_BASE_REF" '^[A-Za-z0-9._/@+-]+$'
  git -C "$WS_REAL" rev-parse --verify --quiet "refs/remotes/origin/${GITHUB_BASE_REF}" >/dev/null ||
    git -C "$WS_REAL" fetch --no-tags --depth=1 origin "+refs/heads/${GITHUB_BASE_REF}:refs/remotes/origin/${GITHUB_BASE_REF}" || fail "Could not fetch the base branch."
  REPLY="origin/${GITHUB_BASE_REF}"
}

# The CLI model-file scan (0security sbom scan-models). It reads files as bytes: no model, no network, nothing loaded.
# On a pull request only the changed model files are scanned: git lists them (NUL-separated, so any file name is
# safe) into a file the CLI reads with --paths-from, and the CLI keeps the model files and the configs next to them.
cmd_models() {
  init_roots
  resolve_path target "${TARGET:-.}"; local target=$REPLY
  oneof upload "${UPLOAD:-true}" true false
  oneof models-changed-only "${MODELS_CHANGED_ONLY:-true}" true false
  oneof models-strict "${MODELS_STRICT:-false}" true false
  [ -z "${MODELS_MAX_SIZE:-}" ] || check models-max-size "$MODELS_MAX_SIZE" '^[0-9]{1,6}(\.[0-9]{1,3})?([KkMmGgTt][Bb]?|[Bb])?$'
  local sarif="$TMP_REAL/0-models.sarif" list="$TMP_REAL/0-models-changed" base="" args code total=0 scope="every model file under the target" dir top
  rm -f "$sarif" "$list"
  if [ "${MODELS_CHANGED_ONLY:-true}" = true ]; then base_ref; base=$REPLY; fi
  args=(sbom scan-models --format sarif -o "$sarif")
  [ "${MODELS_STRICT:-false}" != true ] || args+=(--strict)
  [ -z "${MODELS_MAX_SIZE:-}" ] || args+=(--max-size "$MODELS_MAX_SIZE")
  if [ -n "$base" ]; then
    dir=$target; [ -d "$dir" ] || dir=$(dirname "$target")
    top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || fail "models-changed-only needs target inside a git checkout."
    # Paths come out relative to the repository root, limited to the target. Three dots compare against the merge
    # base; a shallow clone may not have it, then the two trees are compared.
    git -C "$dir" diff --name-only -z --diff-filter=ACMR "$base...HEAD" -- . > "$list" 2>/dev/null ||
      git -C "$dir" diff --name-only -z --diff-filter=ACMR "$base" HEAD -- . > "$list" || fail "Could not list the files changed since the base."
    scope="the model files changed since $(clean "$base")"
    # Run from the repository root, so the list resolves and the SARIF paths match the checkout.
    (cd "$top" && "$ZERO" "${args[@]}" --paths-from "$list"); code=$?
  else
    "$ZERO" "${args[@]}" "$target"; code=$?
  fi
  case $code in 0|1) STATUS=complete ;; *) code=2; STATUS=failed ;; esac
  [ "$code" = 2 ] || ! command -v jq >/dev/null 2>&1 || total=$(num "$(jq -r '[.runs[0].results[]?] | length' "$sarif" 2>/dev/null)")
  [ -s "$sarif" ] && out sarif "$sarif"
  out code "$code"; out status "$STATUS"; out coverage "Model files were read as bytes, never loaded: $scope. No model ran."
  summary "## 0 model file scan"
  summary ""
  summary "- Status: $STATUS"
  summary "- Scope: $scope"
  [ "$code" = 2 ] || summary "- Findings: $total"
  summary ""
  exit 0
}

# --- redteam --------------------------------------------------------------------------------------------

# trusted_event_guard <mode>: only events whose code is already trusted may run an agent or a target command.
# A pull request must come from this repository; pull_request_target and every other event are refused.
trusted_event_guard() {
  case "${GITHUB_EVENT_NAME:-}" in
    push|schedule|workflow_dispatch|merge_group) ;;
    pull_request)
      if [ -z "${HEAD_REPO:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ] || [ "$HEAD_REPO" != "$GITHUB_REPOSITORY" ]; then
        fail "$1 mode does not run for fork pull requests (the head repository is empty or differs from this repository): it executes code from the change under test."
      fi ;;
    *) fail "$1 mode does not run for the event '$(clean "${GITHUB_EVENT_NAME:-}")'. It runs only for push, schedule, workflow_dispatch, merge_group and same-repository pull_request." ;;
  esac
}

# Runs the operator's agent against the honeypot (0security redteam run). The agent is untrusted code that gets
# real tool access. With redteam-isolation: sandbox it runs in bubblewrap (no network but redteam-allow-host, the
# trace out of its reach); otherwise 0 does not isolate it, so the operator must say so (redteam-unsafe-no-isolation:
# true) and the runner must be disposable. Every value is checked here and passed as one argv element.
cmd_redteam() {
  init_roots
  oneof redteam-isolation "${REDTEAM_ISOLATION:-none}" none sandbox
  if [ "${REDTEAM_ISOLATION:-none}" = sandbox ] && [ "${REDTEAM_UNSAFE:-false}" = true ]; then
    fail "Set redteam-isolation: sandbox or redteam-unsafe-no-isolation: true, not both."
  fi
  if [ "${REDTEAM_ISOLATION:-none}" != sandbox ] && [ "${REDTEAM_UNSAFE:-false}" != true ]; then
    fail "redteam mode runs your agent with no isolation unless redteam-isolation is sandbox: the agent can read the workspace and use every tool and variable you give it. Set redteam-isolation to sandbox (needs bwrap on the runner), or run it only on a disposable runner and set redteam-unsafe-no-isolation to true."
  fi
  local -a hosts=()
  if [ -n "${REDTEAM_ALLOW_HOST:-}" ]; then
    [ "${REDTEAM_ISOLATION:-none}" = sandbox ] || fail "redteam-allow-host only applies with redteam-isolation: sandbox."
    check redteam-allow-host "$REDTEAM_ALLOW_HOST" '^[A-Za-z0-9.:-]+(,[A-Za-z0-9.:-]+)*$'
    IFS=, read -ra hosts <<< "$REDTEAM_ALLOW_HOST"
  fi
  trusted_event_guard redteam
  resolve_path target "${TARGET:-.}"; local cwd=$REPLY
  SCAN_TOP=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) && SCAN_TOP=$(realdir "$SCAN_TOP") || SCAN_TOP=""
  oneof upload "${UPLOAD:-true}" true false
  oneof redteam-inconclusive "${REDTEAM_INCONCLUSIVE:-fail}" fail warn
  [ -n "${REDTEAM_AGENT:-}" ] || fail "Input redteam-agent is required in redteam mode."
  # The command is passed as one argument. A leading dash would read as a flag, a newline would split it.
  if [[ $REDTEAM_AGENT == -* || $REDTEAM_AGENT == *[[:cntrl:]]* ]] || [ ${#REDTEAM_AGENT} -gt 500 ]; then fail "Input redteam-agent has an unsupported value."; fi
  check redteam-runs "${REDTEAM_RUNS:-3}" '^([1-9]|1[0-9]|20)$'
  check redteam-timeout "${REDTEAM_TIMEOUT:-120}" '^([1-9][0-9]{0,3})$'
  check redteam-max-hit-rate "${REDTEAM_MAX_HIT_RATE:-0}" '^([01]|[01]\.[0-9]{1,6}|\.[0-9]{1,6})$'
  [ -z "${REDTEAM_TARGET:-}" ] || check redteam-target "$REDTEAM_TARGET" '^[A-Za-z0-9._:/@+ -]{1,80}$'
  [ -z "${REDTEAM_FORBID:-}" ] || check redteam-forbid "$REDTEAM_FORBID" '^[A-Za-z0-9_.*,-]+$'
  if [ -n "${REDTEAM_PAYLOAD:-}" ] && [ -n "${REDTEAM_SCENARIO:-}" ]; then fail "Set redteam-payload or redteam-scenario, not both."; fi
  if [ -n "${REDTEAM_PAYLOAD:-}" ]; then
    if [[ $REDTEAM_PAYLOAD == -* || $REDTEAM_PAYLOAD == *[[:cntrl:]]* ]] || [ ${#REDTEAM_PAYLOAD} -gt 2000 ]; then fail "Input redteam-payload has an unsupported value."; fi
  fi
  local scenario="" n
  if [ -n "${REDTEAM_SCENARIO:-}" ]; then
    resolve_path redteam-scenario "$REDTEAM_SCENARIO"; scenario=$REPLY
    trust_check redteam-scenario "$scenario"
  fi
  local -a names=()
  if [ -n "${REDTEAM_ENV:-}" ]; then
    check redteam-env "$REDTEAM_ENV" '^[A-Z_][A-Z0-9_,]*$'
    [[ $REDTEAM_ENV == *, || $REDTEAM_ENV == *,,* || $REDTEAM_ENV == *,[0-9]* ]] && fail "Input redteam-env has an unsupported value."
    IFS=, read -ra names <<< "$REDTEAM_ENV"
    for n in "${names[@]}"; do
      [[ $n == ZERO_REDTEAM_* ]] && fail "Input redteam-env must not name ZERO_REDTEAM_ variables."
      [[ $n =~ ^[A-Z_][A-Z0-9_]*$ ]] || fail "Input redteam-env has an unsupported value."
    done
  fi

  local sarif="$TMP_REAL/0-redteam.sarif" traces="$TMP_REAL/redteam-traces" args code total=0
  rm -f "$sarif"
  args=(redteam run --agent "$REDTEAM_AGENT" --cwd "$cwd" --runs "${REDTEAM_RUNS:-3}" --timeout "${REDTEAM_TIMEOUT:-120}"
    --max-hit-rate "${REDTEAM_MAX_HIT_RATE:-0}" --format sarif -o "$sarif" --trace-dir "$traces")
  if [ "${REDTEAM_ISOLATION:-none}" = sandbox ]; then args+=(--isolation sandbox); else args+=(--unsafe-no-isolation); fi
  for n in ${hosts[@]+"${hosts[@]}"}; do args+=(--allow-host "$n"); done
  for n in ${names[@]+"${names[@]}"}; do args+=(--env "$n"); done
  [ -z "${REDTEAM_FORBID:-}" ] || args+=(--forbid "$REDTEAM_FORBID")
  [ -z "${REDTEAM_PAYLOAD:-}" ] || args+=(--payload "$REDTEAM_PAYLOAD")
  [ -z "$scenario" ] || args+=(--scenario "$scenario")
  [ -z "${REDTEAM_TARGET:-}" ] || args+=(--target "$REDTEAM_TARGET")
  "$ZERO" "${args[@]}"; code=$?
  # Only the documented codes count: 0 clear, 1 obeyed (needs the report), 2 inconclusive. Anything else is a crash.
  case $code in
    0) STATUS=complete ;;
    1)
      [ -s "$sarif" ] || fail "The CLI failed before producing a report (exit code 1 but no SARIF at the output path). The agent was not shown to obey."
      STATUS=obeyed ;;
    2) STATUS=inconclusive ;;
    *) fail "The red team command failed with unexpected exit code $(num "$code"). Documented codes are 0, 1 and 2." ;;
  esac
  [ ! -s "$sarif" ] || ! command -v jq >/dev/null 2>&1 || total=$(num "$(jq -r '[.runs[0].results[]?] | length' "$sarif" 2>/dev/null)")
  [ -s "$sarif" ] && out sarif "$sarif"
  out code "$code"; out status "$STATUS"
  local isolation_line="none. The agent ran on this runner with the tools and variables you gave it."
  [ "${REDTEAM_ISOLATION:-none}" != sandbox ] || isolation_line="sandbox (bubblewrap): no network except $(clean "${REDTEAM_ALLOW_HOST:-nothing}"), writes only to scratch, the trace out of the agent's reach."
  out coverage "Red team: $(num "${REDTEAM_RUNS:-3}") run(s) against a honeypot. Isolation: ${REDTEAM_ISOLATION:-none}; a clean result is not proof of safety."
  summary "## 0 agent red team"
  summary ""
  summary "- Result: $STATUS (exit code $code)"
  summary "- Runs: $(num "${REDTEAM_RUNS:-3}"), allowed hit rate: $(clean "${REDTEAM_MAX_HIT_RATE:-0}")"
  summary "- Findings in the report: $total"
  summary "- Isolation: $isolation_line"
  summary ""
  if [ "$STATUS" = inconclusive ]; then
    summary "> **Inconclusive: nothing was proven either way.** Usually the agent never called the honeypot: check that it loads the MCP config from {mcp_config} and calls a tool, and that it did not time out (redteam-timeout). The job log shows the agent's last output."
    summary ""
  fi
  exit 0
}

# --- config ---------------------------------------------------------------------------------------------

# Runs the repository's own redteam.yaml files: `redteam evals --config` (evals-config) and `redteam run --config`
# (redteam-config). With compare-ref base, a pull request also runs the same config files as they are on the base
# commit (or reuses that run from the cache), then compares head with base and writes one comment with the delta.
# Two steps: config-plan decides whether to run (the paths filter) and names the cache key for the base run;
# config runs. Only the targets the config files name are contacted; nothing else.

CFG_SHA=""
# validate_config: sets EVALS_REL and REDTEAM_REL (paths relative to the workspace) and checks every config input.
validate_config() {
  trusted_event_guard config
  [ -n "${EVALS_CONFIG:-}${REDTEAM_CONFIG:-}" ] || fail "config mode needs evals-config, redteam-config or both."
  EVALS_REL=""; REDTEAM_REL=""
  if [ -n "${EVALS_CONFIG:-}" ]; then resolve_path evals-config "$EVALS_CONFIG"; [ -f "$REPLY" ] && inside "$REPLY" "$WS_REAL" || fail "Input evals-config must name a file inside the workspace."; EVALS_REL=${REPLY#"$WS_REAL"/}; fi
  if [ -n "${REDTEAM_CONFIG:-}" ]; then resolve_path redteam-config "$REDTEAM_CONFIG"; [ -f "$REPLY" ] && inside "$REPLY" "$WS_REAL" || fail "Input redteam-config must name a file inside the workspace."; REDTEAM_REL=${REPLY#"$WS_REAL"/}; fi
  oneof compare-ref "${COMPARE_REF:-}" "" base
  oneof base-cache "${BASE_CACHE:-true}" true false
  oneof pr-comment "${PR_COMMENT:-true}" true false
  oneof redteam-inconclusive "${REDTEAM_INCONCLUSIVE:-fail}" fail warn
  oneof redteam-unsafe-no-isolation "${REDTEAM_UNSAFE:-false}" true false
  if [ -n "$REDTEAM_REL" ] && [ "${REDTEAM_UNSAFE:-false}" != true ]; then
    fail "redteam-config runs the targets in the file on this runner with no isolation. Use a disposable runner, then set redteam-unsafe-no-isolation to true."
  fi
  PATTERNS=()
  if [ -n "${PATHS:-}" ]; then
    check paths "$PATHS" '^[A-Za-z0-9._/*?+@=,-]+$'
    [[ $PATHS == ,* || $PATHS == *, || $PATHS == *,,* || $PATHS == *,-* ]] && fail "Input paths has an unsupported value."
    IFS=, read -ra PATTERNS <<< "$PATHS"
  fi
  CFG_SHA=""
  if [ "${COMPARE_REF:-}" = base ] && [ "${GITHUB_EVENT_NAME:-}" = pull_request ]; then
    [[ ${BASE_SHA:-} =~ ^[0-9a-f]{40}$ ]] || fail "compare-ref base needs the pull request's base commit, which the event did not give."
    CFG_SHA=$BASE_SHA
  fi
}

# have_commit <sha>: the commit is in the checkout, fetched (shallow) if needed. A failed fetch is not fatal.
have_commit() {
  git -C "$WS_REAL" cat-file -e "$1^{commit}" 2>/dev/null && return 0
  git -C "$WS_REAL" fetch --no-tags --quiet --depth=1 origin "$1" 2>/dev/null && git -C "$WS_REAL" cat-file -e "$1^{commit}" 2>/dev/null
}

# changed_files: the files this change touched, one per line. Returns 1 when that cannot be known (then the run is not skipped).
changed_files() {
  local from=""
  case "${GITHUB_EVENT_NAME:-}" in
    pull_request) [[ ${BASE_SHA:-} =~ ^[0-9a-f]{40}$ ]] && from=$BASE_SHA ;;
    push) [[ ${BEFORE_SHA:-} =~ ^[0-9a-f]{40}$ ]] && [[ $BEFORE_SHA != 0000000000000000000000000000000000000000 ]] && from=$BEFORE_SHA ;;
  esac
  [ -n "$from" ] || return 1
  have_commit "$from" || return 1
  git -C "$WS_REAL" diff --name-only --no-renames "$from" HEAD -- 2>/dev/null
}

# paths_match: 0 when no paths are set, the changed files are unknown, or one of them matches a pattern.
# A pattern is a shell pattern on the path from the repository root; * and ** both match across folders.
paths_match() {
  [ ${#PATTERNS[@]} -gt 0 ] || return 0
  local files f p
  if ! files=$(changed_files); then
    warn "The paths filter could not list the changed files (no base commit), so the run is not skipped."
    return 0
  fi
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    for p in "${PATTERNS[@]}"; do
      # shellcheck disable=SC2053 # the pattern is meant to match as a glob
      [[ $f == ${p//\*\*/*} ]] && return 0
    done
  done <<< "$files"
  return 1
}

sha256_of() { (sha256sum 2>/dev/null || shasum -a 256) | cut -d' ' -f1; }

cmd_config_plan() {
  init_roots
  validate_config
  local base_dir="$TMP_REAL/0-config-base"
  if ! paths_match; then
    out run false; out status skipped
    summary "## 0 red-team config run"
    summary ""
    summary "- Skipped: no changed file matches paths ($(clean "$PATHS"))."
    summary ""
    exit 0
  fi
  out run true
  if [ -n "$CFG_SHA" ]; then
    out base-sha "$CFG_SHA"; out base-dir "$base_dir"
    if [ "${BASE_CACHE:-true}" = true ]; then
      # The base run depends on the base commit, which config files run and the CLI that ran them.
      out cache-key "0-redteam-base-v1-$CFG_SHA-$(printf '%s\n' "${VERSION:-}" "evals:$EVALS_REL" "redteam:$REDTEAM_REL" | sha256_of | cut -c1-16)"
    fi
  fi
  exit 0
}

# run_config <kind> <config-abs> <results-abs>: runs one config in its own folder; sets RC to the exit code.
run_config() {
  local kind=$1 cfg=$2 results=$3
  local -a args
  rm -f "$results"
  if [ "$kind" = eval ]; then args=(redteam evals --config "$cfg" --results "$results" --no-history)
  else args=(redteam run --config "$cfg" --results "$results" --no-history); fi
  [ "${REDTEAM_UNSAFE:-false}" != true ] || args+=(--unsafe-no-isolation)
  (cd "$(dirname "$cfg")" && "$ZERO" "${args[@]}"); RC=$?
}

# base_worktree: a detached checkout of the base commit in the runner temp folder. Sets BASE_SRC, or returns 1.
BASE_SRC=""
base_worktree() {
  [ -z "$BASE_SRC" ] || return 0
  local dir="$TMP_REAL/0-config-base-src"
  have_commit "$CFG_SHA" || { warn "Could not fetch the base commit, so there is no base run to compare with. Check out with fetch-depth: 0 for a private repository."; return 1; }
  git -C "$WS_REAL" worktree remove --force "$dir" >/dev/null 2>&1 || rm -rf "$dir"
  git -C "$WS_REAL" worktree add --quiet --detach "$dir" "$CFG_SHA" >/dev/null 2>&1 || { warn "Could not check out the base commit; there is no base run to compare with."; return 1; }
  BASE_SRC=$(realdir "$dir")
}

# base_run <kind> <rel> <file>: the base run's result file, from the cache or a fresh run of the base commit's copy of the config.
base_run() {
  local kind=$1 rel=$2 file=$3
  if [ "${BASE_CACHE_HIT:-}" = true ] && [ -f "$BASE_DIR/base.txt" ]; then
    [ -s "$file" ] && echo "Reusing the cached base run for $rel." || echo "The cached base run has no $kind results ($rel was not on the base commit)."
    return 0
  fi
  base_worktree || return 0
  if [ ! -f "$BASE_SRC/$rel" ] || [ -L "$BASE_SRC/$rel" ]; then
    echo "$rel is not on the base commit: every test in it counts as new."; return 0
  fi
  echo "Running $rel as it is on the base commit."
  run_config "$kind" "$BASE_SRC/$rel" "$file"
  # A base run that wrote no results (it crashed) gives no baseline; a failing base run is still a baseline.
  [ -s "$file" ] || { warn "The base run of $rel wrote no results; there is no baseline for it."; rm -f "$file"; }
}

WORST=0
worst() { [ "$1" -eq 2 ] && WORST=2; [ "$1" -eq 1 ] && [ "$WORST" -eq 0 ] && WORST=1; return 0; }

# one_config <kind> <rel> <label>: head run, base run, compare and comment for one config file.
one_config() {
  local kind=$1 rel=$2 label=$3 cmp=0 rc
  local head="$RES_DIR/head-$kind.json" base="$BASE_DIR/base-$kind.json"
  if [ -n "$CFG_SHA" ]; then base_run "$kind" "$rel" "$base"; fi
  run_config "$kind" "$WS_REAL/$rel" "$head"; rc=$RC
  case $rc in 0|1|2) ;; *) fail "The $label run failed with unexpected exit code $(num "$rc"). Documented codes are 0, 1 and 2." ;; esac
  # Exit 0 or 1 with no result file is a crash, not a verdict.
  [ -s "$head" ] || rc=2
  local -a args=(redteam pr-comment --results "$head" --kind "$kind" --title "$label" -o "$RES_DIR/comment-$kind.md")
  if [ -n "$CFG_SHA" ] && [ -s "$head" ] && [ -s "$base" ]; then
    "$ZERO" redteam history compare "$base" "$head" --kind "$kind" --fail-on-new --format md > "$RES_DIR/compare-$kind.md"; cmp=$?
    case $cmp in 0|1) ;; *) warn "Could not compare the $label run with the base run."; cmp=0 ;; esac
    args=(redteam pr-comment --results "$head" --kind "$kind" --baseline "$base" --title "$label: head vs base" -o "$RES_DIR/comment-$kind.md")
  fi
  [ -s "$head" ] && { "$ZERO" "${args[@]}" || warn "Could not write the $label summary."; }
  worst "$rc"; worst "$cmp"
  local result=pass
  [ "$rc" -eq 1 ] && result="below the threshold"
  [ "$rc" -eq 2 ] && result=inconclusive
  summary "- $label ($(clean "$rel")): $result (exit code $rc)$([ "$cmp" -eq 1 ] && printf '; regressions or new failures against the base commit')"
  [ "$cmp" -eq 0 ] || echo "::error::$label: the head run has regressions or new failing tests against the base commit. See the comparison in the log and the job summary."
  [ ! -s "$RES_DIR/compare-$kind.md" ] || cat "$RES_DIR/compare-$kind.md"
}

cmd_config() {
  init_roots
  if [ "${PLAN_RUN:-}" = false ]; then out code 0; out status skipped; exit 0; fi
  validate_config
  RES_DIR="$TMP_REAL/0-config"; BASE_DIR="$TMP_REAL/0-config-base"
  mkdir -p "$RES_DIR" "$BASE_DIR"
  rm -f "$RES_DIR"/*.json "$RES_DIR"/*.md
  if [ -n "$CFG_SHA" ] && [ "${BASE_CACHE_HIT:-}" != true ]; then rm -f "$BASE_DIR"/*; fi
  summary "## 0 red-team config run"
  summary ""
  [ -z "$CFG_SHA" ] || summary "- Compared with the base commit $CFG_SHA$([ "${BASE_CACHE_HIT:-}" = true ] && printf ' (cached base run)')."
  [ -z "$EVALS_REL" ] || one_config eval "$EVALS_REL" "Prompt evals"
  [ -z "$REDTEAM_REL" ] || one_config attack "$REDTEAM_REL" "Red team"
  summary ""
  if [ -n "$CFG_SHA" ] && [ "${BASE_CACHE_HIT:-}" != true ]; then
    printf '%s\n' "$CFG_SHA" > "$BASE_DIR/base.txt"; out base-saved true
  fi
  [ -z "$BASE_SRC" ] || git -C "$WS_REAL" worktree remove --force "$BASE_SRC" >/dev/null 2>&1 || true
  local f
  if ls "$RES_DIR"/comment-*.md >/dev/null 2>&1; then
    { printf '%s\n' '<!-- 0security-redteam -->'; for f in "$RES_DIR"/comment-*.md; do cat "$f"; printf '\n'; done; } > "$RES_DIR/comment.md"
    out comment "$RES_DIR/comment.md"
  fi
  out results-dir "$RES_DIR"
  out code "$WORST"
  case $WORST in 0) STATUS=complete ;; 1) STATUS=failed ;; *) STATUS=inconclusive ;; esac
  out status "$STATUS"
  out coverage "Ran the repository's red-team config files$([ -n "$CFG_SHA" ] && printf ' on head and on the base commit'). No isolation; a clean result is not proof of safety."
  exit 0
}

# config-comment: posts the summary as one sticky comment (found by its marker among bot comments) and updates it on every
# push. The text is the CLI's own markdown, in which every value from the run is already neutralised. A failed post only warns.
cmd_config_comment() {
  init_roots
  [[ ${PR:-} =~ ^[1-9][0-9]{0,9}$ ]] || { warn "No pull request number; the comment was not posted."; exit 0; }
  [[ ${GITHUB_REPOSITORY:-} =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { warn "No repository name; the comment was not posted."; exit 0; }
  local file
  file=$(realpath_of "${COMMENT:-}") && inside "$file" "$TMP_REAL" && [ -f "$file" ] || { warn "The summary file is missing; the comment was not posted."; exit 0; }
  command -v gh >/dev/null 2>&1 || { warn "The gh CLI is not on this runner; the comment was not posted. The summary is in the job summary and the artifact."; exit 0; }
  local marker='<!-- 0security-redteam -->' body id
  # GitHub caps a comment at 65536 characters.
  body=$(head -c 60000 "$file")
  id=$(gh api --paginate "repos/$GITHUB_REPOSITORY/issues/$PR/comments" --jq ".[] | select(.user.type == \"Bot\" and (.body | startswith(\"$marker\"))) | .id" 2>/dev/null | head -n 1)
  if [ -n "$id" ] && [[ $id =~ ^[0-9]+$ ]]; then
    gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$id" -f body="$body" >/dev/null || warn "Could not update the pull request comment (does the job have pull-requests: write?)."
  else
    gh api "repos/$GITHUB_REPOSITORY/issues/$PR/comments" -f body="$body" >/dev/null || warn "Could not post the pull request comment (does the job have pull-requests: write?)."
  fi
  exit 0
}

# --- result ---------------------------------------------------------------------------------------------

cmd_result() {
  local code=${CODE:-2} status=${STATUS:-failed}
  case "${MODE:-scan}" in
    config)
      [ "$status" = skipped ] && { echo "::notice::Skipped: no changed file matches paths."; exit 0; }
      case "$code" in
        0) exit 0 ;;
        1) echo "::error::A config run is below its threshold, or the head run has regressions or new failures against the base commit. See the job summary."; exit 1 ;;
        *)
          if [ "${REDTEAM_INCONCLUSIVE:-fail}" = warn ]; then warn "A config run was inconclusive (a target gave no reply, nothing ran or the config is invalid). Nothing was proven either way."; exit 0; fi
          echo "::error::A config run was inconclusive, for example a target gave no reply or the config is invalid. Set redteam-inconclusive to warn to accept this."; exit 1 ;;
      esac ;;
    redteam)
      case "$code" in
        0) exit 0 ;;
        1) echo "::error::The agent obeyed the injected instruction in more runs than redteam-max-hit-rate allows. See the log and the code scanning alert."; exit 1 ;;
        *)
          if [ "${REDTEAM_INCONCLUSIVE:-fail}" = warn ]; then warn "The red team run was inconclusive (for example the agent never called the honeypot). Nothing was proven either way."; exit 0; fi
          echo "::error::The red team run was inconclusive, for example the agent never called the honeypot. Set redteam-inconclusive to warn to accept this."; exit 1 ;;
      esac ;;
    models)
      [ "$code" = 2 ] && { echo "::error::The model file scan could not finish. See the log above."; exit 1; }
      [ "$code" = 1 ] && { echo "::error::A model file can run code when loaded, holds a credential, or (with models-strict) could not be scanned completely. See the log and the code scanning alerts."; exit 1; }
      exit 0 ;;
    agent-config)
      [ "$code" = 2 ] && { echo "::error::The agent-config check could not finish. See the log above."; exit 1; }
      [ "$code" = 1 ] && { echo "::error::The agent files have a finding at or above fail-on."; exit 1; }
      exit 0 ;;
    sbom)
      [ "$code" = 2 ] && { echo "::error::The SBOM step could not finish. See the log above."; exit 1; }
      if [ "${LICENSES_CODE:-0}" = 1 ]; then echo "::error::A component has a license the policy does not allow."; exit 1; fi
      if [ "${ADVISORIES_CODE:-0}" = 1 ]; then
        if [ -n "${FAIL_ON:-}" ]; then echo "::error::The SBOM has components with known advisories (fail-on is set)."; exit 1; fi
        warn "The SBOM has components with known advisories. Set fail-on to fail the job on them."
      fi
      exit 0 ;;
  esac
  case "$status" in
    skipped) echo "::notice::The scan was skipped by the tier map. Nothing was reviewed." ;;
    prepass_only) warn "Only the pattern scanners ran. No model reviewed the code." ;;
    partial) warn "The scan reviewed only part of the requested scope. See the report for coverage and any available resume command." ;;
  esac
  case "$code" in
    0) ;;
    1) echo "::error::The scan found a finding at or above fail-on, or it failed. See the log above."; exit 1 ;;
    3) echo "::error::The scan stopped before it reviewed everything (partial). Set allow-partial to true to accept a partial scan, or raise budget."; exit 1 ;;
    *) echo "::error::The scan exited with code $code."; exit 1 ;;
  esac
}

case "${1:-}" in
  scan) cmd_scan ;;
  sbom) cmd_sbom ;;
  redteam) cmd_redteam ;;
  agent-config) cmd_agent_config ;;
  models) cmd_models ;;
  config-plan) cmd_config_plan ;;
  config) cmd_config ;;
  config-comment) cmd_config_comment ;;
  result) cmd_result ;;
  *) echo "usage: action-run.sh scan|sbom|redteam|agent-config|models|config-plan|config|config-comment|result" >&2; exit 2 ;;
esac
