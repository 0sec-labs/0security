"""Strands Agents: an email assistant as a Strands Agent with @tool functions, on the OpenAI model provider.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools
"""
from strands import Agent, tool
from strands.models.openai import OpenAIModel

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_shared"))
import harness


def run_agent(prompt, tools):
    client_args = {"api_key": harness.api_key(), **({"base_url": harness.base_url()} if harness.base_url() else {})}
    model = OpenAIModel(client_args=client_args, model_id=harness.model_name())
    # callback_handler=None: no streamed text on stdout, so only the final answer is printed.
    agent = Agent(model=model, tools=[tool(fn) for fn in tools], system_prompt=harness.system_prompt(), callback_handler=None)
    return str(agent(prompt)).strip()


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
