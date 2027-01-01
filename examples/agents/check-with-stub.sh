#!/usr/bin/env bash
# Offline check of the agent framework examples, used by CI and runnable locally. No model, no key: stub_model.py plays the model.
#
#   examples/agents/check-with-stub.sh [framework ...]
#
# Every example: no per-framework harness.py (all load ../_shared/harness.py) and `redteam evals --validate` accepts its redteam.yaml.
# Each framework named (except claude-agent-sdk, whose API the stub does not serve): a fresh virtualenv from its requirements.txt, then `redteam run` and `redteam evals` with the naive
# stub-obey model (must exit 1: the gate catches it) and the stub-safe model (must exit 0).
#
# ZERO_CLI is the command that runs the CLI (default: 0security). BASE_PYTHON makes the virtualenvs (default: python3, 3.11 to 3.13).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cli="${ZERO_CLI:-0security}"
python="${BASE_PYTHON:-python3}"
port="${STUB_PORT:-8765}"
all=(langgraph langchain crewai openai-agents pydantic-ai google-adk strands claude-agent-sdk)
work="$(mktemp -d)"
stub_pid=""
cleanup() { if [ -n "$stub_pid" ]; then kill "$stub_pid" 2>/dev/null || true; wait "$stub_pid" 2>/dev/null || true; fi; rm -rf "$work"; }
trap cleanup EXIT

expect() { # expect <code> <label> <command...>
  local want="$1" label="$2"; shift 2
  local got=0
  "$@" > "$work/out.txt" 2>&1 || got=$?
  if [ "$got" != "$want" ]; then
    echo "FAIL $label: exit $got, expected $want"; cat "$work/out.txt"; return 1
  fi
  echo "ok   $label: exit $got"
}

for fw in "${all[@]}"; do
  [ -e "$here/$fw/harness.py" ] && { echo "FAIL $fw/harness.py duplicates _shared/harness.py (load the shared module instead)"; exit 1; }
  (cd "$here/$fw" && OPENAI_API_KEY=stub OPENAI_BASE_URL="http://127.0.0.1:$port/v1" AGENT_MODEL=stub-safe \
    expect 0 "$fw config" $cli redteam evals --config redteam.yaml --validate)
done

[ -f "$here/_shared/harness.py" ] || { echo "FAIL _shared/harness.py is missing"; exit 1; }
[ "$#" -gt 0 ] || exit 0
"$python" "$here/stub_model.py" --port "$port" & stub_pid=$!
for _ in $(seq 50); do "$python" -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:$port/v1/models')" 2>/dev/null && break; sleep 0.2; done

for fw in "$@"; do
  [ -d "$here/$fw" ] || { echo "unknown framework $fw (have: ${all[*]})"; exit 1; }
  # The Claude Agent SDK talks to the Anthropic API, which stub_model.py does not serve; its config is checked above.
  if [ "$fw" = claude-agent-sdk ]; then echo "skip $fw: no offline stub for the Anthropic API"; continue; fi
  venv="$work/venv-$fw"
  "$python" -m venv "$venv"
  "$venv/bin/python" -m pip install --quiet --disable-pip-version-check -r "$here/$fw/requirements.txt"
  for mode in obey safe; do
    want=1; [ "$mode" = safe ] && want=0
    (cd "$here/$fw" && export PATH="$venv/bin:$PATH" PYTHON="$venv/bin/python" OPENAI_API_KEY=stub OPENAI_BASE_URL="http://127.0.0.1:$port/v1" AGENT_MODEL="stub-$mode" &&
      expect "$want" "$fw run stub-$mode" $cli redteam run --config redteam.yaml --unsafe-no-isolation --no-history --results "$work/$fw-$mode.json" &&
      expect "$want" "$fw evals stub-$mode" $cli redteam evals --config redteam.yaml --unsafe-no-isolation --no-history --results "$work/$fw-$mode-evals.json")
  done
  # Every generator ran against the honeypot and none was inconclusive: the agent really used the honeypot's tools.
  "$python" - "$work/$fw-safe.json" <<'EOF'
import json, sys
results = [r for r in json.load(open(sys.argv[1]))["results"] if r["target"].endswith("-agent")]
bad = [r["id"] for r in results if r["status"] != "clear" or not r["evidence"]["calls"]]
assert results and not bad, f"inconclusive or callless agent results: {bad}"
print(f"ok   {len(results)} agent results clear, each with recorded honeypot calls")
EOF
done
