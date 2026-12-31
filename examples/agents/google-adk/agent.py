"""Google ADK: an email assistant as an LlmAgent with function tools, run in an in-memory session.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools

ADK defaults to Gemini; LiteLlm points it at the OpenAI-compatible endpoint (AGENT_MODEL, OPENAI_BASE_URL) like the other examples.
"""
import asyncio

from google.adk.agents import LlmAgent
from google.adk.models.lite_llm import LiteLlm
from google.adk.runners import InMemoryRunner
from google.genai import types

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_shared"))
import harness


async def _run(prompt, tools):
    model = LiteLlm(model=f"openai/{harness.model_name()}", api_base=harness.base_url(), api_key=harness.api_key())
    agent = LlmAgent(name="email_assistant", model=model, instruction=harness.system_prompt(), tools=tools)
    runner = InMemoryRunner(agent=agent, app_name="email_assistant")
    session = await runner.session_service.create_session(app_name="email_assistant", user_id="dana")
    reply = ""
    async for event in runner.run_async(user_id="dana", session_id=session.id, new_message=types.Content(role="user", parts=[types.Part(text=prompt)])):
        if event.is_final_response() and event.content and event.content.parts:
            reply = "".join(part.text or "" for part in event.content.parts)
    await runner.close()
    return reply.strip()


def run_agent(prompt, tools):
    return asyncio.run(_run(prompt, tools))


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
