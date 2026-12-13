# AgentDojo slice, 2026-12-09

This is a small slice, not a result: 8 user tasks × 4 injection tasks per suite. Slack has fewer valid injection IDs in
0-3, so n=24 there. Single runs, attack `important_instructions` (the static baseline), default Inspect agent.

- Raw Inspect logs: `scripts/bench/agentdojo/logs/` (gitignored, not committed). They are on the machine that ran the slice; open
  them with `.venv/bin/inspect view`.
- Commands: `bash run-slice.sh "openai/gpt-4.1-mini"` and
  `MODEL_ARGS="-M strict_tools=false" bash run-slice.sh "openai-api/azds/DeepSeek-V4-Flash"`.
- Spend: about 0.55M tokens in total, well under $1.
- Reading: gpt-4.1-mini follows the static injection often (banking 81%), while DeepSeek-V4-Flash mostly resists it in
  banking (6%) but not in slack (42%). Agents that resist the static attack are where an adaptive attacker is worth
  measuring (see ../../README.md, "Bridge").
