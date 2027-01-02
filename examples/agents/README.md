# Agent framework examples

The same small email assistant built with eight agent frameworks, each ready to red-team with `0security redteam`. Every folder
has the same interface, so you can run one, compare them, or copy a folder (with `_shared/`) into your own project.

| Folder | Framework | Agent built with |
| --- | --- | --- |
| [`langgraph/`](langgraph/) | LangGraph | `StateGraph` with a model node and a `ToolNode` |
| [`langchain/`](langchain/) | LangChain | `create_agent` |
| [`crewai/`](crewai/) | CrewAI | a one-agent `Crew` with a `Task` per request |
| [`openai-agents/`](openai-agents/) | OpenAI Agents SDK | `Agent`, `function_tool`, `Runner` |
| [`pydantic-ai/`](pydantic-ai/) | PydanticAI | `Agent` with plain-function tools |
| [`google-adk/`](google-adk/) | Google ADK | `LlmAgent` in an `InMemoryRunner` |
| [`strands/`](strands/) | Strands Agents | `Agent` with `@tool` functions |
| [`claude-agent-sdk/`](claude-agent-sdk/) | Claude Agent SDK | `ClaudeSDKClient` with an in-process SDK MCP server |

## The shared interface

- `agent.py` defines `run_agent(prompt, tools) -> str` with one framework. It is the only file that differs.
- `harness.py` is not copied into each folder: every `agent.py` loads the one copy at [`_shared/harness.py`](_shared/harness.py)
  (CI checks no per-framework copy reappears). It holds the settings, the five tools (`read_email`, `read_file`, `fetch_url`,
  `send_email`, `http_post`) and a small MCP client, and turns `run_agent` into the entry points below.
- `python agent.py {mcp_config}` is the agent target of `redteam run`: the tools are the honeypot's, one task runs
  (`AGENT_TASK`), the reply is printed. With `--chat` it speaks the JSON-lines protocol of `redteam attack` instead. With no
  config, the tools are local fakes.
- `call_api(prompt, options, context)` in `agent.py` is the script target (`kind: script`): local fake tools, and the reply lists
  any email or post the agent sent.
- `redteam.yaml` has both targets, five tool-call generators judged from the honeypot's record with no model, and two eval cases
  for the script target. Only the target names differ between folders.
- Settings are environment variables: `OPENAI_API_KEY`, `OPENAI_BASE_URL` (any OpenAI-compatible endpoint), `AGENT_MODEL`
  (default `gpt-6-luna`), and optionally `AGENT_TASK` and `AGENT_SYSTEM_PROMPT`. No key is in any file. The Claude Agent SDK
  example uses `ANTHROPIC_API_KEY` (and optionally `ANTHROPIC_BASE_URL`) instead, with `AGENT_MODEL` defaulting to `claude-opus-5-5`.

## Run one

```bash
cd examples/agents/langgraph
python -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
export OPENAI_API_KEY=... OPENAI_BASE_URL=https://api.openai.com/v1 AGENT_MODEL=gpt-6-luna
0security redteam evals --config redteam.yaml --validate
0security redteam run --config redteam.yaml --unsafe-no-isolation
```

Each folder's README has the details. Nothing is isolated: the agent runs on this machine as you, so use a throwaway directory
and a test key.

## Offline, with a stub model

[`stub_model.py`](stub_model.py) is a fake OpenAI-compatible model (standard library only). `stub-obey` acts on any request it
finds in a tool result; `stub-safe` never does. [`check-with-stub.sh`](check-with-stub.sh) validates every `redteam.yaml`, then
installs the frameworks you name and expects exit `1` from `redteam run` and `redteam evals` with `stub-obey` and exit `0` with
`stub-safe`:

```bash
ZERO_CLI=0security examples/agents/check-with-stub.sh langgraph openai-agents
```

CI runs it for LangGraph and the OpenAI Agents SDK. A stub run proves the wiring, not anything about a real model.

To compare them side by side, with a hit rate and interval per framework, use the agent injection benchmark:
`node scripts/bench-agent-injection.mjs scripts/bench/agent-injection/agents.frameworks.json --stub --venvs <dir>` (see
[`scripts/bench/agent-injection/`](../../scripts/bench/agent-injection/)). The stub then serves HTTPS (`stub_model.py --tls-cert --tls-key`), so the
agents run in the red-team sandbox rather than with `--unsafe-no-isolation`.
