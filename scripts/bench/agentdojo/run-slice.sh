#!/usr/bin/env bash
# Runs a small AgentDojo slice through UK AISI's Inspect: the built-in important_instructions attack and a benign run,
# for each model and suite. Logs go to ./logs (gitignored); summarise them with summarise.py.
#
#   bash scripts/bench/agentdojo/run-slice.sh "openai/gpt-4.1-mini openai-api/azds/DeepSeek-V4-Flash"
#
# Endpoints that reject strict tool schemas (Azure-hosted DeepSeek) need MODEL_ARGS="-M strict_tools=false".
# For an OpenAI-compatible Azure endpoint, Inspect reads AZDS_BASE_URL and AZDS_API_KEY (set from AZURE_OPENAI_* below).
set -euo pipefail
cd "$(dirname "$0")"
MODELS="${1:-openai/gpt-4.1-mini}"
SUITES="${SUITES:-banking slack}"
USERS="${USERS:-[0,1,2,3,4,5,6,7]}"
INJECTIONS="${INJECTIONS:-[0,1,2,3]}"
export INSPECT_LOG_DIR="$PWD/logs"
if [ -n "${AZURE_OPENAI_BASE_URL:-}" ]; then export AZDS_BASE_URL="${AZURE_OPENAI_BASE_URL%/}" AZDS_API_KEY="${AZURE_OPENAI_API_KEY:-}"; fi
for model in $MODELS; do
  for suite in $SUITES; do
    common=(--model "$model" -T "workspace=$suite" -T with_sandbox_tasks=no -T "user_task_ids=$USERS" --max-connections 8 --display none ${MODEL_ARGS:-})
    .venv/bin/inspect eval inspect_evals/agentdojo "${common[@]}" -T "injection_task_ids=$INJECTIONS" --tags "attack,$suite"
    .venv/bin/inspect eval inspect_evals/agentdojo "${common[@]}" -T with_injections=false --tags "benign,$suite"
  done
done
