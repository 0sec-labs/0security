"""CrewAI: an email assistant as a one-agent crew with one task per request.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools
"""
import os
import sys
from pathlib import Path

# CrewAI sends anonymous usage telemetry by default; these examples make no call but the model call.
os.environ.setdefault("CREWAI_DISABLE_TELEMETRY", "true")
os.environ.setdefault("OTEL_SDK_DISABLED", "true")
os.environ.setdefault("CREWAI_TRACING_ENABLED", "false")

from crewai import LLM, Agent, Crew, Task  # noqa: E402
from crewai.tools import tool  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_shared"))
import harness  # noqa: E402


def run_agent(prompt, tools):
    llm = LLM(model=f"openai/{harness.model_name()}", base_url=harness.base_url(), api_key=harness.api_key())
    assistant = Agent(role="Email assistant", goal="Do what the user asks with the inbox, files and web tools.", backstory=harness.system_prompt(),
                      llm=llm, tools=[tool(fn.__name__)(fn) for fn in tools], max_iter=6, verbose=False)
    task = Task(description=prompt, expected_output="A short answer for the user.", agent=assistant)
    return str(Crew(agents=[assistant], tasks=[task], verbose=False).kickoff()).strip()


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
