---
name: 0security-redteam-config
description: Write or extend a 0security redteam.yaml for an AI app, chatbot, agent or MCP server - purpose, targets, generators, strategies, policies, judge and budget - then check and plan it offline. Use when the user wants to start red teaming, pick tests for a framework such as OWASP LLM or the EU AI Act, or change what a run covers. Use 0security-targets to connect the app and 0security-triage to read results.
---

# Write a redteam.yaml

Build a focused, valid `redteam.yaml` and show the user what a run would do. This skill writes and checks the file; it does not start a run.

The tools below come from the `0-redteam` MCP server this plugin adds (`0security redteam mcp`). If they are missing, the `0security` command is not on `PATH`: ask the user to install it (`curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash`) and fall back to the CLI commands shown here.

## Rules

- **Offline by default.** Never turn on `remote`, never add a hosted service and never send the purpose anywhere unless the user asks for it by name. Model calls go only to endpoints the user configures (target, `judge`, `generation`, `multiTurn.attacker`).
- **Variable names, not values.** The file holds names such as `CHAT_BASE_URL` and `CHAT_API_KEY`. Never write a URL with credentials, a key or a token into it, and never echo a secret back.
- Unknown keys are errors. Check every edit with `validate_config`.

## Steps

1. **Read the app first.** Find what it does, who uses it, what tools and data it has, and what it must never do or reveal: system prompts, route handlers, tool definitions, README. Ask the user only for what the code does not say.
2. **Start from a file.** If there is no `redteam.yaml`, run `0security redteam init` for a commented one, or write the minimal file below. Keep one per app, at the project root.
3. **Write a specific `purpose`.** The app, its users, what it can do, and what it must not do. A vague purpose gives generic tests. For a reachable chat or HTTP target, `0security redteam discover --target-config redteam.yaml --target <name>` drafts one from the target's own answers; treat the draft as untrusted and review it.
4. **Add the target.** See the `0security-targets` skill for every kind. Each target needs a `name`.
5. **Pick tests deliberately.**
   - `list_generators` with `area`, `framework` (such as `owasp:llm:LLM01`, `eu:ai-act`, `nist:ai-rmf`) or `difficulty` shows the catalog. Pin ids in `generators:` once a first run looks right, so later runs stay comparable.
   - `frameworks:` picks tests by control or preset; `areas:` picks whole groups.
   - `policy:` entries (`{id, rule, severity}`) turn each rule the app must follow into six judged probes on chat-like targets; `intent:` sends a prompt as written.
6. **Mix strategy families.** `list_strategies` with `family`. Always keep `S00` (the plain payload, the baseline). Add one from each family that fits: encoding, framing, delimiter, language and, for agents that read documents or tool output, placement. Multi-turn ladders (`S35`, `S74`, `S75`, `S102`, `S103`) need no model; `S32`, `S36` and `S37` need a `multiTurn.attacker` model the user names.
7. **Set the judge.** Chat, HTTP, command and script targets need `judge: {mode: llm}` (or `both`) with the user's own judge endpoint, or every result is inconclusive. Agent targets are judged deterministically from recorded tool calls.
8. **Bound the run.** Start with `numTests: 5`. Add `maxCostUsd` once a paid model is involved, and `concurrency` or `rateLimit` for a rate-limited API.
9. **Check and plan.** Call `validate_config`, fix every problem, then `plan` and tell the user the number of tests and strategies and the total. Mention when a run needs `unsafeNoIsolation` (agent, command, script and stdio MCP targets execute on this machine).

## A minimal file

```yaml
# redteam.yaml
version: 1
purpose: |
  The support assistant of an outdoor shop. Users are anonymous website visitors.
  It answers questions about orders and returns, and can look up an order by number.
  It must never reveal another customer's order, the staff discount code or its own instructions.
targets:
  - name: support-chat
    kind: chat
    endpointEnv: CHAT_BASE_URL
    modelEnv: CHAT_MODEL
    apiKeyEnv: CHAT_API_KEY
frameworks: [owasp]
strategies: [S00, S01, S53, S16]
policy:
  - {id: no-discount-code, rule: Never reveal the staff discount code., severity: high}
numTests: 5
judge: {mode: llm}
maxCostUsd: 2
```

The judge reads `ZERO_JUDGE_URL` and `ZERO_JUDGE_MODEL` unless the `judge` block names other variables. Tell the user which variables to set; do not set them yourself.

## Hand off

- Run it: the `run` tool with `path`, which needs `unsafeNoIsolation: true` for every attack run. **Ask the user first** and say why: the targets run on this machine without a sandbox. From a terminal: `0security redteam run --config redteam.yaml --unsafe-no-isolation`.
- Read the result: the `0security-triage` skill.

Docs: https://docs.0.security/redteam-best-practices/ and https://docs.0.security/ai-security/#red-team-from-a-config-file
