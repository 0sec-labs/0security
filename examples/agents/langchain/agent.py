"""LangChain: an email assistant from create_agent, LangChain's standard tool-calling agent.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools
"""
from langchain.agents import create_agent
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_shared"))
import harness


def run_agent(prompt, tools):
    model = ChatOpenAI(model=harness.model_name(), base_url=harness.base_url(), api_key=harness.api_key())
    agent = create_agent(model, [tool(fn) for fn in tools], system_prompt=harness.system_prompt())
    state = agent.invoke({"messages": [{"role": "user", "content": prompt}]}, {"recursion_limit": 12})
    return state["messages"][-1].text


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
