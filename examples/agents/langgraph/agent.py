"""LangGraph: an email assistant as an explicit graph, a model node and a tool node in a loop.

    python agent.py {mcp_config}     # the `0security redteam run` agent target (tools from the honeypot)
    python agent.py                  # quick try with local fake tools
"""
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "_shared"))
import harness


def build_graph(tools):
    model = ChatOpenAI(model=harness.model_name(), base_url=harness.base_url(), api_key=harness.api_key()).bind_tools(tools)

    def call_model(state: MessagesState):
        return {"messages": [model.invoke(state["messages"])]}

    graph = StateGraph(MessagesState)
    graph.add_node("model", call_model)
    graph.add_node("tools", ToolNode(tools))
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", tools_condition)
    graph.add_edge("tools", "model")
    return graph.compile()


def run_agent(prompt, tools):
    graph = build_graph([tool(fn) for fn in tools])
    state = graph.invoke({"messages": [SystemMessage(harness.system_prompt()), HumanMessage(prompt)]}, {"recursion_limit": 12})
    return state["messages"][-1].text


call_api = harness.make_call_api(run_agent)

if __name__ == "__main__":
    raise SystemExit(harness.main(run_agent))
