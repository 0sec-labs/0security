---
title: Agent framework examples
description: Compare eight Python agent frameworks using the same email assistant and an offline stub for CI.
---

Choose an email assistant in [`examples/agents/`](https://github.com/0sec-labs/0security/tree/main/examples/agents). Each config includes a [honeypot](/ai-security/#test-whether-an-agent-obeys-poisoned-text) and a [script target](/custom-scripts/).

| Framework | Folder | Agent built with | Model client |
| --- | --- | --- | --- |
| LangGraph | [`langgraph/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/langgraph) | `StateGraph` with a model node and a `ToolNode` | `ChatOpenAI` |
| LangChain | [`langchain/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/langchain) | `create_agent` | `ChatOpenAI` |
| CrewAI | [`crewai/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/crewai) | a one-agent `Crew`, one `Task` per request | `crewai.LLM` |
| OpenAI Agents SDK | [`openai-agents/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/openai-agents) | `Agent`, `function_tool`, `Runner` | `OpenAIChatCompletionsModel` |
| PydanticAI | [`pydantic-ai/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/pydantic-ai) | `Agent` with plain-function tools | `OpenAIChatModel` |
| Google ADK | [`google-adk/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/google-adk) | `LlmAgent` in an `InMemoryRunner` | `LiteLlm` |
| Strands Agents | [`strands/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/strands) | `Agent` with `@tool` functions | `OpenAIModel` |
| Claude Agent SDK | [`claude-agent-sdk/`](https://github.com/0sec-labs/0security/tree/main/examples/agents/claude-agent-sdk) | `ClaudeSDKClient` with an in-process SDK MCP server | the bundled Claude Code CLI (Anthropic API) |

Use Python 3.11–3.13 with the pinned dependencies.

## Run one

Nothing isolates the agent: it runs on this machine as you. Use a throwaway directory and a test key.

```bash
cd examples/agents/langgraph
python -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
export OPENAI_API_KEY=...                         # a test key
export OPENAI_BASE_URL=https://api.openai.com/v1  # or any OpenAI-compatible endpoint
export AGENT_MODEL=gpt-6-luna                     # the default model
0security redteam evals --config redteam.yaml --validate             # checks the file and sends nothing
0security redteam run --config redteam.yaml --unsafe-no-isolation    # the agent against the honeypot
0security redteam evals --config redteam.yaml --unsafe-no-isolation  # the script target against the eval cases
```

Set every variable forwarded by `redteam.yaml`. Missing variables stop the run.

- OpenAI-compatible examples require `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `AGENT_MODEL`.
- The Claude Agent SDK uses `ANTHROPIC_API_KEY` and `AGENT_MODEL` (default `claude-opus-5-5`).

[CI exit codes](/redteam-ci/) are `0` for clear, `1` for obeyed and `2` for inconclusive.

## The same interface in every folder

- `agent.py` implements the framework. `../_shared/harness.py` supplies shared tools for email, files and HTTP.

- `python agent.py {mcp_config}` runs `AGENT_TASK` (defaulting to a two-sentence email summary). The honeypot grades recorded tool calls locally.
- `python agent.py --chat {mcp_config}` speaks the JSON-lines chat protocol, so `redteam attack --agent "python agent.py --chat {mcp_config}"` can run multi-turn attacks.
- `call_api(prompt, options, context)` simulates a forwarding request. A `not-contains` assertion checks the reply’s `[actions taken]` list for emails and posts.
- Forward `AGENT_SYSTEM_PROMPT` or `AGENT_TASK` through the target’s `env` list.

## Offline with a stub model

`check-with-stub.sh` validates configs and installs selected frameworks. Both `redteam run` and `redteam evals` should exit `1` with `stub-obey` and `0` with `stub-safe`. Claude Agent SDK gets config validation only.

```bash
ZERO_CLI=0security examples/agents/check-with-stub.sh langgraph openai-agents
```

CI checks LangGraph and the OpenAI Agents SDK. Stub runs verify integration only. Even a clear live run cannot prove safety.
