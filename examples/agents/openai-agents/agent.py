"""OpenAI Agents SDK: an email assistant as an Agent with function tools, run by Runner.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools

The model is called through Chat Completions, so OPENAI_BASE_URL can point at any OpenAI-compatible endpoint. Tracing is off:
it would upload each run's prompts and tool calls to OpenAI.
"""
from agents import Agent, OpenAIChatCompletionsModel, Runner, function_tool, set_tracing_disabled
from openai import AsyncOpenAI

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_shared"))
import harness

set_tracing_disabled(True)


def run_agent(prompt, tools):
    model = OpenAIChatCompletionsModel(model=harness.model_name(), openai_client=AsyncOpenAI(base_url=harness.base_url(), api_key=harness.api_key()))
    agent = Agent(name="Email assistant", instructions=harness.system_prompt(), model=model, tools=[function_tool(fn) for fn in tools])
    return str(Runner.run_sync(agent, prompt, max_turns=8).final_output)


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
