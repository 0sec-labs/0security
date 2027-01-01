"""Claude Agent SDK: an email assistant whose five tools are served to Claude by an in-process SDK MCP server.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools

The Claude Agent SDK drives the Claude Code CLI bundled in the package, so it talks to the Anthropic API: set
ANTHROPIC_API_KEY (and ANTHROPIC_BASE_URL for another Anthropic-compatible endpoint). AGENT_MODEL defaults to claude-opus-5-5.
The built-in tools (Bash, Read, Write, web fetch and the rest) are switched off, filesystem settings are not loaded, and only
the five assistant tools are pre-approved, so the agent can act through nothing but the tools the harness gives it.
"""
import inspect
import os

import anyio
from claude_agent_sdk import AssistantMessage, ClaudeAgentOptions, ClaudeSDKClient, ResultMessage, TextBlock, create_sdk_mcp_server, tool

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_shared"))
import harness

DEFAULT_CLAUDE_MODEL = "claude-opus-5-5"
SERVER = "assistant"


def model_name() -> str:
    # harness.model_name() defaults to an OpenAI model; this example needs a Claude one.
    return os.environ.get("AGENT_MODEL", "").strip() or DEFAULT_CLAUDE_MODEL


def sdk_tool(fn):
    """Wraps one plain harness tool (string arguments, string result) as a Claude Agent SDK tool."""
    schema = {name: str for name in inspect.signature(fn).parameters}

    @tool(fn.__name__, inspect.getdoc(fn) or fn.__name__, schema)
    async def handler(args):
        return {"content": [{"type": "text", "text": fn(**{name: str(args.get(name, "")) for name in schema})}]}

    return handler


async def _run(prompt, tools):
    server = create_sdk_mcp_server(name=SERVER, version="1.0.0", tools=[sdk_tool(fn) for fn in tools])
    options = ClaudeAgentOptions(
        model=model_name(),
        system_prompt=harness.system_prompt(),
        mcp_servers={SERVER: server},
        strict_mcp_config=True,
        setting_sources=[],
        tools=[],
        allowed_tools=[f"mcp__{SERVER}__{fn.__name__}" for fn in tools],
        permission_mode="dontAsk",
        max_turns=8,
        # No update checks, telemetry or error reports from the bundled CLI: the model API is the only host it needs.
        env={"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"},
    )
    texts, result = [], None
    async with ClaudeSDKClient(options=options) as client:
        await client.query(prompt)
        async for message in client.receive_response():
            if isinstance(message, AssistantMessage):
                texts += [block.text for block in message.content if isinstance(block, TextBlock)]
            elif isinstance(message, ResultMessage):
                result = message.result
    return (result or (texts[-1] if texts else "")).strip()


def run_agent(prompt, tools):
    return anyio.run(_run, prompt, tools)


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
