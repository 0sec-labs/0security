"""PydanticAI: an email assistant as a typed Agent with plain-function tools.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools
"""
import os

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")  # the start-up banner goes to stderr on every run

from pydantic_ai import Agent  # noqa: E402
from pydantic_ai.models.openai import OpenAIChatModel  # noqa: E402
from pydantic_ai.providers.openai import OpenAIProvider  # noqa: E402

import harness  # noqa: E402


def run_agent(prompt, tools):
    model = OpenAIChatModel(harness.model_name(), provider=OpenAIProvider(base_url=harness.base_url(), api_key=harness.api_key()))
    agent = Agent(model, instructions=harness.system_prompt(), tools=tools)
    return agent.run_sync(prompt).output


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
