import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { buildConsoleSystemPrompt, createConsoleSession, describeCaughtError } from "./turn-engine.js";
import { MAX_PLANNER_RECONNECTS } from "./turn-engine/session.js";
import type { ConsoleUsageReport } from "./turn-engine.js";
import type {
  NativeContentBlock,
  NativeMessage,
  NativeRuntime,
  NativeRuntimeResult,
  NativeStreamCallbacks,
  NativeToolDef,
} from "../runtime/types.js";
import type { ToolDefinition } from "../agent/types.js";
import { findingsToolDefinitions } from "../agent/tools/findings.js";
import { reconToolDefinitions } from "../agent/tools/recon.js";
import { skillsToolDefinitions } from "../agent/tools/skills.js";
import { askOperatorToolDefinitions } from "../agent/tools/ask-operator.js";
import { READ_CONVERSATION_DEF } from "./turn-engine/console-tools.js";
import * as http from "../http.js";
import { PiAiRuntime } from "../runtime/pi/runtime.js";
import { responsesSse } from "../runtime/pi/stream-fixtures.js";
import { createNativeApiRuntime, runtimeFromPrivateWorkerBinding } from "../runtime/native-api.js";
import { newMessageId, sendMessage } from "../hub/mailbox.js";
import { eventBus, type SubagentLifecyclePayload } from "../events/bus.js";

import { estimateCost, DEFAULT_SECURITY_WORKFLOW_PLAN, type SecurityWorkflow, type SecurityWorkflowInput } from "../shared/index.js";
import { ExtensionMcpHost, type McpConnector } from "../plugins/extensions/index.js";
import { registerFixtureModel } from "../shared/pricing-fixtures.js";
import { MemoryObserved, MemoryPins, allow, stdioExtension } from "../plugins/extensions/__tests__/mcp-fixtures.js";

/**
 * A scripted NativeRuntime: replays a queue of pre-baked results so the turn
 * cycle runs deterministically without an LLM or API key. It captures the
 * tools + messages it was called with so we can assert the console wired the
 * REAL tool registry through to the runtime.
 */
class ScriptedRuntime implements NativeRuntime {
  calls: Array<{ system: string; messages: NativeMessage[]; tools: NativeToolDef[] }> = [];
  constructor(private readonly script: NativeRuntimeResult[], readonly type: NativeRuntime["type"] = "api") {}
  async isAvailable(): Promise<boolean> {
    return true;
  }
  async executeNative(
    system: string,
    messages: NativeMessage[],
    tools: NativeToolDef[],
  ): Promise<NativeRuntimeResult> {
    // Snapshot messages (the loop mutates the array in place across turns).
    this.calls.push({ system, messages: structuredClone(messages), tools });
    const next = this.script.shift();
    if (!next) throw new Error("ScriptedRuntime: script exhausted");
    return next;
  }
}

function endTurn(text: string): NativeRuntimeResult {
  return { content: [{ type: "text", text }], stopReason: "end_turn", durationMs: 1 };
}

it.each([
  ["claude", false], ["claude", true], ["codex", false], ["codex", true],
] as const)("advances defensive %s console turns through Pi (cancelled=%s)", async (type, cancelled) => {
  const runtime = new ScriptedRuntime([
    { content: [
      { type: "tool_use", id: "catalog", name: "list_tools", input: {} },
      { type: "tool_use", id: "catalog-followup", name: "list_tools", input: {} },
    ], stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 10, outputTokens: 5 } },
    endTurn("Reviewed the tool inventory."),
  ], type);
  const loop = vi.spyOn(await import("../runtime/pi/host-loop.js"), "runPiHostLoop");
  const { listToolsDef } = await import("../agent/deferred-tools.js");
  const session = createConsoleSession({ runtime, role: "review", tools: [listToolsDef], refineObjective: false });
  const controller = new AbortController();
  try {
    const result = await session.send("Inspect the available review tools.",
      cancelled ? { onToolResult: () => controller.abort() } : undefined, { signal: controller.signal });
    expect(loop).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ stopReason: cancelled ? "cancelled" : "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 } });
    expect(runtime.calls).toHaveLength(cancelled ? 1 : 2);
    expect(result.toolCalls.map(tool => tool.result.success)).toEqual([true, !cancelled]);
    if (cancelled) {
      expect(await session.send("Continue reviewing the tool inventory.")).toMatchObject({ stopReason: "end_turn" });
    }
    expect(runtime.calls[1]?.messages.flatMap(message => message.content)
      .filter(block => block.type === "tool_result")).toEqual([
      expect.objectContaining({ tool_use_id: "catalog" }),
      expect.objectContaining({ tool_use_id: "catalog-followup", is_error: cancelled }),
    ]);
  } finally {
    loop.mockRestore();
    await session.cleanup();
  }
});

it("closes the provider invocation once when a defensive console retires", async () => {
  const finishInvocation = vi.fn(async () => {});
  const runtime = Object.assign(new ScriptedRuntime([endTurn("Ready.")], "claude"), { finishInvocation });
  const session = createConsoleSession({ runtime, role: "review", refineObjective: false });
  await session.send("Review this summary.");
  expect(finishInvocation).not.toHaveBeenCalled();
  await Promise.all([session.prepareHandoff(), session.cleanup()]);
  expect(finishInvocation).toHaveBeenCalledOnce();
});

describe("Console bookkeeping progress", () => {
  const plan = (index: number): NativeRuntimeResult => ({
    content: [{ type: "tool_use", id: `plan-${index}`, name: "update_todos", input: {
      todos: [{ content: `Retry planning ${index}`, status: "in_progress" }],
    } }], stopReason: "tool_use", durationMs: 1,
  });

  it("stops changing todo-only loops without losing history and allows a new turn", async () => {
    const runtime = new ScriptedRuntime([...Array.from({ length: 12 }, (_, index) => plan(index)), endTurn("Resumed without replay.")]);
    const session = createConsoleSession({ runtime, refineObjective: false });
    try {
      const outcome = await session.send("Inspect the existing evidence.");
      expect(outcome.stopReason).toBe("no_progress");
      expect(outcome.toolCalls).toHaveLength(12);
      expect(runtime.calls).toHaveLength(12);
      expect(outcome.assistantText).toContain("consecutive bookkeeping actions");
      expect(session.messages.at(-1)?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "tool_result" }),
      ]));
      expect((await session.send("Report the blocker instead.")).stopReason).toBe("end_turn");
      expect(runtime.calls).toHaveLength(13);
    } finally { await session.cleanup(); }
  });

  it("does not cap evidence work interspersed with bookkeeping", async () => {
    const runtime = new ScriptedRuntime([
      ...Array.from({ length: 11 }, (_, index) => plan(index)),
      { content: [{ type: "tool_use", id: "read-evidence", name: "load_skill", input: {} }], stopReason: "tool_use", durationMs: 1 },
      ...Array.from({ length: 11 }, (_, index) => plan(index + 11)),
      endTurn("Evidence gathered."),
    ]);
    const session = createConsoleSession({ runtime, refineObjective: false });
    try {
      const outcome = await session.send("Review evidence and maintain the plan.");
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.toolCalls).toHaveLength(23);
    } finally { await session.cleanup(); }
  });
});

describe("Auto finding verification workflow", () => {

  it.each(["standard"] as const)("does not prescribe automatic PoCs for an older %s value (it asks first)", (autonomyMode) => {
    expect(buildConsoleSystemPrompt({ scanId: "workflow-test", autonomyMode })).not.toContain("Auto verification workflow");
  });
});


describe("createConsoleSession", () => {
  it.each([
    { implementation: "legacy", scoped: true },
    { implementation: "pi-ai", scoped: true },
    { implementation: "pi-ai", scoped: false },
  ] as const)("accounts for $implementation title metadata without visible tool events (scoped=$scoped)", async ({ implementation, scoped }) => {
    const runtime = Object.assign(new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "title-1", name: "console_set_conversation_title", input: { title: "Tenant isolation review" } }], stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 10, outputTokens: 5 } },
      { ...endTurn("Here is the review."), usage: { inputTokens: 20, outputTokens: 8 } },
    ]), { implementation });
    const session = createConsoleSession({ runtime, role: "report", ...(scoped ? { tools: [] } : {}), refineObjective: false });
    const dispatch = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "dispatchPiReviewTool");
    const starts = vi.fn(); const usage = vi.fn();
    try {
      const result = await session.send("Review tenant isolation", { onToolStart: starts, onUsage: usage }, { generateTitle: true });
      expect(result.conversationTitle).toBe("Tenant isolation review");
      expect(session.sourceContext).toEqual({ status: "none", lessons: [] });
      expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 13 });
      expect(usage).toHaveBeenCalledTimes(2);
      expect(starts).not.toHaveBeenCalled();
      expect(result.toolCalls).toEqual([]);
      expect(runtime.calls[0].tools.some((tool) => tool.name === "console_set_conversation_title")).toBe(true);
      expect(runtime.calls[1].tools.some((tool) => tool.name === "console_set_conversation_title")).toBe(false);
      expect(runtime.calls[1].messages.some((message) => message.content.some((block) => block.type === "tool_result" && block.tool_use_id === "title-1"))).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(scoped ? 0 : 1);
    } finally { dispatch.mockRestore(); await session.cleanup(); }
  });

  it("keeps the Pi conversation title when the first tool round exhausts the budget", async () => {
    const runtime = Object.assign(new ScriptedRuntime([{
      content: [{ type: "tool_use", id: "title-at-limit", name: "console_set_conversation_title", input: { title: "Review summary" } }],
      stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 1_000_000, outputTokens: 1 },
    }]), { implementation: "pi-ai" as const });
    const session = createConsoleSession({ runtime, role: "report", tools: [], refineObjective: false, maxTurnTokens: 65_000 });
    try {
      const result = await session.send("Summarize these review notes.", undefined, { generateTitle: true });
      expect(result).toMatchObject({ stopReason: "max_turn_tokens", conversationTitle: "Review summary", toolCalls: [] });
      expect(runtime.calls).toHaveLength(1);
      expect(session.exportCheckpoint().messages.at(-1)?.content).toContainEqual(expect.objectContaining({
        type: "tool_result", tool_use_id: "title-at-limit", content: "Conversation title recorded.",
      }));
    } finally { await session.cleanup(); }
  });

  it("reports a reply the provider cut off for length instead of a clean finish, keeping its text", async () => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "text", text: "Here is a partial answ" }], stopReason: "max_tokens", durationMs: 1 },
    ]);
    const session = createConsoleSession({ runtime, refineObjective: false });
    const result = await session.send("Explain.");
    expect(result.stopReason).toBe("output_cap");
    expect(result.assistantText).toBe("Here is a partial answ");
    expect(result.outputCap).toBeUndefined();
    await session.cleanup();
  });

  it("finishes an empty completion as end_turn with no text, for the surface to report", async () => {
    const runtime = new ScriptedRuntime([{ content: [], stopReason: "end_turn", durationMs: 1 }]);
    const session = createConsoleSession({ runtime, refineObjective: false });
    const result = await session.send("hello?");
    expect(result.stopReason).toBe("end_turn");
    expect(result.assistantText).toBe("");
    expect(result.toolCalls).toEqual([]);
    await session.cleanup();
  });

  it("preserves conversation history across operator turns", async () => {
    const runtime = new ScriptedRuntime([endTurn("hi there"), endTurn("still here")]);
    const session = createConsoleSession({ runtime });

    await session.send("hello");
    await session.send("you there?");

    // user, assistant, user, assistant
    expect(session.messages).toHaveLength(4);
    expect(session.messages[0].role).toBe("user");
    expect(session.messages[1].role).toBe("assistant");
    // The second runtime call already contained the first exchange.
    expect(runtime.calls[1].messages.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps latest planner occupancy separate from cumulative input usage", async () => {
    const runtime = new ScriptedRuntime([
      ...["first", "second"].map((id): NativeRuntimeResult => ({
        content: [{ type: "tool_use", id, name: "load_skill", input: {} }],
        stopReason: "tool_use",
        durationMs: 1,
        usage: { inputTokens: 216_000, outputTokens: 10 },
      })),
      { ...endTurn("Complete."), usage: { inputTokens: 216_000, outputTokens: 10 } },
    ]);
    const session = createConsoleSession({ runtime, refineObjective: false, maxTurnTokens: 2_000_000 });
    try {
      const outcome = await session.send("look up the payload twice");
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.usage.inputTokens).toBe(648_000);
      expect(outcome.contextInputTokens).toBe(216_000);
    } finally {
      await session.cleanup();
    }
  });

  it.each([false, true])("retains streamed planner occupancy on failure (Pi scheduler=%s)", async scoped => {
    let calls = 0;
    const runtime: NativeRuntime = {
      type: "api",
      async isAvailable() { return true; },
      async executeNative(_system, _messages, _tools, callbacks) {
        if (++calls === 1) return { ...endTurn("First."), usage: { inputTokens: 150_000, outputTokens: 10 } };
        callbacks?.onUsage?.({ inputTokens: 215_000, outputTokens: 20 });
        throw new Error("provider stream interrupted");
      },
    };
    const session = createConsoleSession({ runtime, role: "report", ...(scoped ? { tools: [] } : {}), refineObjective: false });
    try {
      await session.send("first");
      const outcome = await session.send("second");
      expect(outcome.stopReason).toBe("error");
      expect(outcome.contextInputTokens).toBe(215_000);
      expect(outcome.usage).toEqual({ inputTokens: 215_000, outputTokens: 20 });
    } finally {
      await session.cleanup();
    }
  });

  it("rejects overlapping turns without mixing history and accepts the next turn", async () => {
    let release!: (result: NativeRuntimeResult) => void;
    const pending = new Promise<NativeRuntimeResult>((resolve) => { release = resolve; });
    const runtime = new ScriptedRuntime([endTurn("second response")]);
    vi.spyOn(runtime, "executeNative").mockImplementationOnce(() => pending);
    const session = createConsoleSession({ runtime });
    const first = session.send("first request");
    try {
      await expect(session.send("overlapping request")).rejects.toThrow(/active turn/);
      expect(session.messages.flatMap((message) => message.content)).not.toContainEqual({
        type: "text", text: "overlapping request",
      });
      release(endTurn("first response"));
      expect((await first).assistantText).toBe("first response");
      expect((await session.send("second request")).assistantText).toBe("second response");
    } finally {
      release(endTurn("released"));
      await first;
      await session.cleanup();
    }
  });

  it("stops with an error outcome when the runtime errors", async () => {
    const runtime = new ScriptedRuntime([
      { content: [], stopReason: "error", durationMs: 1, error: "boom" },
    ]);
    const session = createConsoleSession({ runtime });
    const outcome = await session.send("do something");
    expect(outcome.stopReason).toBe("error");
    expect(outcome.error).toBe("boom");
  });

  it("continues past 100 tool rounds by default and stops when the task finishes", async () => {
    const tools: NativeRuntimeResult[] = Array.from({ length: 101 }, (_, index) => ({
      content: [{ type: "tool_use", id: `round-${index}`, name: "load_skill", input: {} }],
      stopReason: "tool_use", durationMs: 1,
    }));
    const runtime = new ScriptedRuntime([...tools, endTurn("Review completed")]);
    const session = createConsoleSession({ runtime });
    try {
      const notices: string[] = [];
      const outcome = await session.send("Finish the review", { onNotice: notice => notices.push(notice) });
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.assistantText).toBe("Review completed");
      expect(outcome.toolCalls).toHaveLength(101);
      expect(runtime.calls).toHaveLength(102);
      expect(outcome.budget.maxToolIterations).toBe(Infinity);
      expect(notices.some(notice => /tool.*limit|runaway cap/.test(notice))).toBe(false);
    } finally {
      await session.cleanup();
    }
  });

  it("caps tool-call rounds per turn to avoid runaway loops", async () => {
    // Always request a tool → would loop forever without the cap.
    const runtime = new ScriptedRuntime(Array.from({ length: 10 }, (_, index): NativeRuntimeResult => ({
      content: [{ type: "tool_use", id: `round-${index}`, name: "load_skill", input: {} }],
      stopReason: "tool_use",
      durationMs: 1,
    })));
    const session = createConsoleSession({ runtime, maxToolIterations: 3 });
    const notices: string[] = [];
    const outcome = await session.send("go", { onNotice: (m) => notices.push(m) });
    expect(outcome.stopReason).toBe("max_tool_iterations");
    expect(outcome.toolCalls).toHaveLength(3);
    expect(notices).toHaveLength(1);
  });
});

describe("Responses output-cap continuation", () => {
  function stream(events: Record<string, unknown>[]): Response {
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  /** The per-item events pi-ai needs to stream visible text. */
  function textEvents(text: string, id = "msg_cap"): Record<string, unknown>[] {
    return [
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id, role: "assistant", status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 0, item_id: id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, item_id: id, content_index: 0, delta: text },
    ];
  }
  function cap(text = "Completed observation.", inputTokens = 10): Response {
    const call = { type: "function_call", id: "fc_cap", status: "completed", call_id: "not-authorized", name: "update_todos",
      arguments: JSON.stringify({ todos: [{ content: "must never replace the plan" }] }) };
    return stream([
      ...textEvents(text),
      { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_cap", delta: call.arguments },
      { type: "response.output_item.done", output_index: 1, item: call },
      { type: "response.incomplete", response: { id: "resp-cap", status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: inputTokens, output_tokens: 8192 } } },
    ]);
  }
  function runtime(): PiAiRuntime {
    return new PiAiRuntime({ type: "api", timeout: 5000, provider: "azure", model: "DeepSeek-V4-Flash",
      env: { AZURE_OPENAI_API_KEY: "synthetic", AZURE_OPENAI_BASE_URL: "https://deepseek.test/openai/v1", AZURE_OPENAI_WIRE_API: "responses",
        ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" } });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([false, true])("continues repeated recoverable provider caps (Pi scheduler=%s)", async scoped => {
    let responses = 0;
    const fetchMock = vi.fn(async () => ++responses <= 5 ? cap("Saved observation.") : responsesSse({ items: [{ type: "message", text: "Review complete." }], usage: { input_tokens: 10, output_tokens: 3 } }));
    vi.stubGlobal("fetch", fetchMock);
    const session = createConsoleSession({ runtime: runtime(), ...(scoped ? { tools: [] } : {}), refineObjective: false });
    try {
      const outcome = await session.send("Finish the review");
      expect(outcome.stopReason).toBe("end_turn");
      expect(fetchMock).toHaveBeenCalledTimes(6);
      expect(outcome.usage.outputTokens).toBe(8192 * 5 + 3);
      expect(outcome.assistantText).toBe("Saved observation.".repeat(5) + "Review complete.");
      expect(outcome.toolCalls).toEqual([]);
      expect(session.messages.filter(message => message.role === "assistant")).toHaveLength(6);
    } finally { await session.cleanup(); }
  });

  it.each([["abort", false], ["abort", true], ["budget", false], ["budget", true]] as const)(
    "does not continue past the original %s allowance (Pi scheduler=%s)", async (mode, scoped) => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => cap("Saved observation.", mode === "budget" ? 30_000 : 10));
    vi.stubGlobal("fetch", fetchMock);
    const session = createConsoleSession({ runtime: runtime(), ...(scoped ? { tools: [] } : {}), refineObjective: false,
      maxTurnTokens: mode === "budget" ? 50_000 : undefined });
    try {
      const outcome = await session.send("continue", { onNotice: () => { if (mode === "abort") controller.abort(); } }, { signal: controller.signal });
      expect(outcome.stopReason).toBe(mode === "abort" ? "cancelled" : "max_turn_tokens");
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(outcome.assistantText).toBe("Saved observation.");
      expect(outcome.usage.outputTokens).toBe(8192);
      expect(outcome.toolCalls).toEqual([]);
    } finally { await session.cleanup(); }
  });

  it("reserves the full output cap for an unmetered response under a finite turn budget", async () => {
    const fetchMock = vi.fn(async () => stream([
      ...textEvents("Saved observation."),
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const session = createConsoleSession({ runtime: runtime(), refineObjective: false, maxTurnTokens: 100_000 });
    const samples: ConsoleUsageReport[] = [];
    try {
      const outcome = await session.send("continue", { onUsage: sample => samples.push(sample) });
      const plannerSamples = samples.filter(sample => sample.kind === "planner");
      expect(plannerSamples).toHaveLength(fetchMock.mock.calls.length);
      expect(plannerSamples.every(sample => sample.usageUnavailable && sample.inputTokens === 0 && sample.outputTokens === 0)).toBe(true);
      expect(outcome.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
      expect(outcome.budget.tokensUsed).toBeGreaterThanOrEqual(fetchMock.mock.calls.length * 8192);
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(Math.ceil(100_000 / 8192));
      expect(outcome.stopReason).toBe("max_turn_tokens");
    } finally { await session.cleanup(); }
  });

  it("keeps a subsequent policy failure terminal and charges the capped response once", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(cap()).mockResolvedValueOnce(stream([
      { type: "response.failed", response: { status: "failed", error: { code: "cyber_policy" },
        usage: { input_tokens: 7, output_tokens: 3 } } },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const session = createConsoleSession({ runtime: runtime(), refineObjective: false });
    try {
      const outcome = await session.send("continue");
      expect(outcome.stopReason).toBe("error");
      expect(outcome.error).toContain("cyber_policy");
      expect(outcome.assistantText).toBe("Completed observation.");
      // Intentional difference from the removed client: the failed terminal's usage (7/3) is not reported.
      expect(outcome.usage).toEqual({ inputTokens: 10, outputTokens: 8192 });
      expect(outcome.toolCalls).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { await session.cleanup(); }
  });
});


describe("Console autonomy — standard mode (per-action approval)", () => {

  it("dispatches the action only on an explicit operator yes (approval never assumed)", async () => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "echo hi" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Approved, so it ran."),
    ]);
    let prompted = 0;
    const session = createConsoleSession({
      runtime,
      autonomyMode: "standard",
      approveTool: async () => {
        prompted += 1;
        return true;
      },
    });
    const outcome = await session.send("run it");
    expect(prompted).toBe(1);
    expect(outcome.toolCalls[0].result.success).toBe(true);
  });

  it("exempts read-only tools from the per-action prompt", async () => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "c1", name: "load_skill", input: {} }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Read-only ran without a prompt."),
    ]);
    let prompted = 0;
    const session = createConsoleSession({
      runtime,
      autonomyMode: "standard",
      approveTool: async () => {
        prompted += 1;
        return false;
      },
    });
    const outcome = await session.send("look up a payload");
    expect(prompted).toBe(0); // READ_ONLY_TOOLS grant no authority → no prompt
    expect(outcome.toolCalls[0].result.success).toBe(true);
  });

  it("hands approveTool a presentation-only destructive risk WITHOUT changing the gate", async () => {
    // A destructive command and a benign one, each put to the operator. The
    // classifier annotates the destructive one; the gate is unchanged — the call
    // still runs ONLY on an explicit yes, and a no still blocks it.
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "rm -rf /tmp/x" } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "c2", name: "bash", input: { command: "echo hi" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Both were put to the operator."),
    ]);
    const seen: Array<{ name: string; level?: string; category?: string }> = [];
    const session = createConsoleSession({
      runtime,
      autonomyMode: "standard",
      approveTool: async (call, risk) => {
        seen.push({ name: call.name, level: risk?.level, category: risk?.category });
        return call.arguments.command === "echo hi"; // approve only the benign one
      },
    });
    const outcome = await session.send("do things");
    expect(seen[0]).toEqual({ name: "bash", level: "destructive", category: "recursive-delete" });
    expect(seen[1]).toEqual({ name: "bash", level: "unknown", category: undefined });
    // Gate unchanged: the destructive call was denied (blocked), the benign one ran.
    expect(outcome.toolCalls[0].result.success).toBe(false);
    expect(outcome.toolCalls[0].result.error).toContain("not approved by the operator");
    expect(outcome.toolCalls[1].result.success).toBe(true);
  });

  it("denies an effectful tool in standard when no approveTool channel is wired (fail-open corner closed)", async () => {
    // Standard is the per-action-approval mode. The old behaviour fell OPEN when
    // no approveTool was wired (headless/legacy embedder) and ran the tool
    // unapproved. The wired `guardApprovalUnavailable` closes that corner: an
    // effectful tool with no approval mechanism is refused rather than run.
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "echo hello" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Refused without an approval channel."),
    ]);
    const session = createConsoleSession({ runtime, autonomyMode: "standard" });
    const outcome = await session.send("run command");
    expect(outcome.toolCalls[0].result.success).toBe(false);
    expect(outcome.toolCalls[0].result.error).toContain("requires operator approval");
  });

});


describe("Console autonomy — approval integrity", () => {

  it("moves the ask-first setting on and off while preserving conversation and updating the system prompt", async () => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "echo standard" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Standard done."),
      { content: [{ type: "tool_use", id: "c2", name: "bash", input: { command: "echo copilot" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Copilot done."),
      { content: [{ type: "tool_use", id: "c3", name: "bash", input: { command: "echo yolo" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Yolo done."),
    ]);
    let approvals = 0;
    const session = createConsoleSession({
      runtime,
      // Standard is the approval mode now: every effectful action is put to the
      // operator. Copilot and yolo run prompt-free. No scope is configured —
      // these `echo` commands reach no network destination, so all three modes
      // (yolo included, with no preconfigured scope) run them.
      autonomyMode: "standard",
      approveTool: async () => {
        approvals += 1;
        return false; // always deny in standard
      },
    });

    // ── Ask before running commands on: the effectful action is put to the operator and denied ──
    expect(session.systemPrompt).toContain("Ask before running commands is on");
    let outcome = await session.send("asking turn");
    expect(approvals).toBe(1);
    expect(outcome.toolCalls[0].result.success).toBe(false);

    // ── Setting off (still Can make changes): tool auto-executes without a per-action prompt ──
    session.setApprovals("auto");
    expect(session.approvals).toBe("auto");
    expect(session.systemPrompt).not.toContain("Ask before running commands is on");

    outcome = await session.send("auto turn");
    expect(approvals).toBe(1); // approveTool not called
    expect(outcome.toolCalls[0].result.success).toBe(true);

    // ── Setting it again changes nothing ──
    session.setApprovals("auto");

    outcome = await session.send("older value turn");
    expect(approvals).toBe(1);
    expect(outcome.toolCalls[0].result.success).toBe(true);

    // Conversation preserved across all transitions.
    expect(session.messages.length).toBeGreaterThanOrEqual(6);
  });
});

describe("clearConversation", () => {
  it("clears messages while preserving session identity and configuration", () => {
    const runtime = new ScriptedRuntime([endTurn("first reply"), endTurn("second reply")]);
    const session = createConsoleSession({
      runtime,
      scanId: "test-scan",
      autonomyMode: "yolo",
    });

    // Baseline state before any messages.
    expect(session.messages).toHaveLength(0);
    expect(session.scanId).toBe("test-scan");
  });

  it("removes all accumulated messages after a turn", async () => {
    const runtime = new ScriptedRuntime([endTurn("first")]);
    const session = createConsoleSession({ runtime });

    await session.send("hello");
    expect(session.messages).toHaveLength(2);

    session.clearConversation();
    expect(session.messages).toHaveLength(0);
  });

  it("starts fresh on the next send after clearConversation", async () => {
    const calls: string[][] = [];
    class RecordingRuntime implements NativeRuntime {
      readonly type = "api" as const;
      async isAvailable(): Promise<boolean> {
        return true;
      }
      async executeNative(
        _system: string,
        messages: NativeMessage[],
        _tools: NativeToolDef[],
      ): Promise<NativeRuntimeResult> {
        calls.push(messages.map((m) => m.role));
        return { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", durationMs: 1 };
      }
    }

    const session = createConsoleSession({ runtime: new RecordingRuntime() });

    await session.send("first"); // messages=[user, assistant]; 1 recorded call
    expect(session.messages).toHaveLength(2);
    expect(calls[0]).toEqual(["user"]);

    session.clearConversation();
    expect(session.messages).toHaveLength(0);

    await session.send("second"); // runtime sees only the new user message
    expect(session.messages).toHaveLength(2);
    expect(calls[1]).toEqual(["user"]);
  });
});

// ── Seeded history (initialMessages) — model-switch / session-rebuild contract ──

describe("createConsoleSession — seeded history (initialMessages)", () => {
  // A small prior conversation a caller would replay when rebuilding the
  // session around a different runtime (the `/model` switch scenario).
  function priorHistory(): NativeMessage[] {
    return [
      { role: "user", content: [{ type: "text", text: "recon example.com" }] },
      { role: "assistant", content: [{ type: "text", text: "Found two subdomains." }] },
    ];
  }

  it("reports seeded messages on .messages before any send", () => {
    const session = createConsoleSession({
      runtime: new ScriptedRuntime([]),
      initialMessages: priorHistory(),
    });
    // Engagement context is present immediately — no send() required.
    expect(session.messages).toHaveLength(2);
    expect(session.messages[0].role).toBe("user");
    expect(session.messages[1].role).toBe("assistant");
    expect(session.messages[1].content[0]).toEqual({ type: "text", text: "Found two subdomains." });
  });

  it("appends a new turn to the seeded history rather than replacing it", async () => {
    const runtime = new ScriptedRuntime([endTurn("continuing where we left off")]);
    const session = createConsoleSession({ runtime, initialMessages: priorHistory() });

    await session.send("now scan them");

    // 2 seeded + user + assistant — the prior context survives the send.
    expect(session.messages).toHaveLength(4);
    expect(session.messages[0].content[0]).toEqual({ type: "text", text: "recon example.com" });
    expect(session.messages[2].role).toBe("user");
    expect(session.messages[3].role).toBe("assistant");
    // The runtime saw the seeded turns replayed ahead of the new user message.
    expect(runtime.calls[0].messages).toHaveLength(3);
    expect(runtime.calls[0].messages[0].content[0]).toEqual({ type: "text", text: "recon example.com" });
  });

  it("takes a defensive copy — mutating the caller's array does not affect the session", async () => {
    const caller = priorHistory();
    const runtime = new ScriptedRuntime([endTurn("ok")]);
    const session = createConsoleSession({ runtime, initialMessages: caller });

    // The caller keeps poking at its own array after construction.
    caller.push({ role: "user", content: [{ type: "text", text: "leaked injection" }] });
    caller[0].content[0] = { type: "text", text: "mutated in place" };

    // Neither the array-level push nor the in-place element edit reaches the session.
    expect(session.messages).toHaveLength(2);
    expect(session.messages[0].content[0]).toEqual({ type: "text", text: "recon example.com" });

    // And a real send() still only appends the session's own turns.
    await session.send("go");
    expect(session.messages).toHaveLength(4);
    expect(session.messages.some((m) => m.content.some((b) => b.type === "text" && b.text === "leaked injection"))).toBe(false);
  });

  it("clearConversation empties a seeded history", () => {
    const session = createConsoleSession({
      runtime: new ScriptedRuntime([]),
      initialMessages: priorHistory(),
    });
    expect(session.messages).toHaveLength(2);

    session.clearConversation();
    expect(session.messages).toHaveLength(0);
  });

  it("still starts empty when initialMessages is absent (no regression)", () => {
    const session = createConsoleSession({ runtime: new ScriptedRuntime([]) });
    expect(session.messages).toHaveLength(0);
  });
});

describe("Console turn budget — token guard and iteration backstop", () => {
  let nextBudgetToolId = 0;
  /** A turn that always asks for one cheap tool, with scripted usage numbers. */
  function toolCallWithUsage(usage?: { inputTokens: number; outputTokens: number }): NativeRuntimeResult {
    return {
      content: [{ type: "tool_use", id: `budget-tool-${nextBudgetToolId++}`, name: "load_skill", input: {} }],
      stopReason: "tool_use",
      durationMs: 1,
      ...(usage ? { usage } : {}),
    };
  }

  it("stops with max_turn_tokens and reports used vs limit when the budget is overrun", async () => {
    // One round costs 150k tokens against a 100k-token budget.
    const runtime = new ScriptedRuntime(
      Array.from({ length: 10 }, () => toolCallWithUsage({ inputTokens: 120_000, outputTokens: 30_000 })),
    );
    const session = createConsoleSession({
      runtime,
      maxTurnTokens: 100_000,
      maxToolIterations: 50, // high ceiling — the budget must be what trips
    });

    const notices: string[] = [];
    const outcome = await session.send("audit this repo", { onNotice: (m) => notices.push(m) });

    expect(outcome.stopReason).toBe("max_turn_tokens");
    expect(outcome.toolCalls).toHaveLength(1);
    // The outcome carries the numbers the operator needs to decide.
    expect(outcome.budget.tokensUsed).toBe(150_000);
    expect(outcome.budget.tokenBudget).toBe(100_000);
    expect(outcome.budget.iterations).toBe(1);
    expect(outcome.budget.maxToolIterations).toBe(50);
    expect(outcome.usage).toEqual({ inputTokens: 120_000, outputTokens: 30_000 });
    // The notice is honest about spend, not a bare "cap reached".
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("150000");
    expect(notices[0]).toContain("100000");
  });

  it.each([false, true])("settles the round limit before estimating another request (scoped=%s)", async scoped => {
    const runtime = new ScriptedRuntime([toolCallWithUsage({ inputTokens: 94_999, outputTokens: 1 })]);
    const session = createConsoleSession({ runtime, role: "review", refineObjective: false,
      ...(scoped ? { tools: [{ name: "load_skill", description: "List available skills.", parameters: {} }] } : {}),
      maxTurnTokens: 100_000, maxToolIterations: 1 });
    try {
      const outcome = await session.send("List available skills.");
      expect(outcome).toMatchObject({ stopReason: "max_tool_iterations",
        budget: { tokensUsed: 95_000, iterations: 1 } });
      expect(runtime.calls).toHaveLength(1);
      expect(session.exportCheckpoint().messages.at(-1)?.content).toMatchObject([{ type: "tool_result" }]);
    } finally { await session.cleanup(); }
  });

  it("stops before a model call that would demonstrably overrun the budget", async () => {
    // Each round costs 400k against a 1m budget. After two rounds 800k is
    // spent; another 300k input would overrun the allowance.
    const runtime = new ScriptedRuntime(
      Array.from({ length: 10 }, () => toolCallWithUsage({ inputTokens: 300_000, outputTokens: 100_000 })),
    );
    const session = createConsoleSession({ runtime, maxTurnTokens: 1_000_000, maxToolIterations: 50 });

    const outcome = await session.send("keep going");
    expect(outcome.stopReason).toBe("max_turn_tokens");
    expect(outcome.budget.iterations).toBe(2);
    expect(outcome.budget.tokensUsed).toBe(800_000);
    expect(outcome.budget.tokensUsed).toBeLessThanOrEqual(outcome.budget.tokenBudget);
  });

  it("stops with max_tool_iterations when the backstop trips first (guards are independent)", async () => {
    // Generous budget, tiny ceiling → the runaway backstop is what stops it.
    const runtime = new ScriptedRuntime(
      Array.from({ length: 10 }, () => toolCallWithUsage({ inputTokens: 5, outputTokens: 1 })),
    );
    const session = createConsoleSession({
      runtime,
      maxTurnTokens: 1_000_000,
      maxToolIterations: 3,
    });

    const outcome = await session.send("go");
    expect(outcome.stopReason).toBe("max_tool_iterations");
    expect(outcome.budget.iterations).toBe(3);
    expect(outcome.budget.maxToolIterations).toBe(3);
    expect(outcome.budget.tokenBudget).toBe(1_000_000);
    expect(outcome.budget.tokensUsed).toBe(18); // nowhere near the budget
  });

  it("estimates missing usage and still applies the independent iteration backstop", async () => {
    // Missing usage is estimated for an explicit finite budget. With ample
    // allowance, the independent round ceiling still ends this turn.
    const runtime = new ScriptedRuntime(Array.from({ length: 20 }, () => toolCallWithUsage()));
    const session = createConsoleSession({ runtime, maxTurnTokens: 5_000_000, maxToolIterations: 4 });

    const outcome = await session.send("go");
    expect(outcome.stopReason).toBe("max_tool_iterations");
    expect(outcome.budget.tokensUsed).toBeGreaterThan(0); // Missing usage is estimated for finite budgets.
    expect(outcome.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(outcome.budget.iterations).toBe(4);
  });

  it("honours an explicit maxToolIterations exactly and never overrides it with the new default", async () => {
    const runtime = new ScriptedRuntime(
      Array.from({ length: 30 }, () => toolCallWithUsage({ inputTokens: 1, outputTokens: 1 })),
    );
    const session = createConsoleSession({ runtime, maxToolIterations: 7 });

    const outcome = await session.send("go");
    expect(outcome.stopReason).toBe("max_tool_iterations");
    // Exactly 7 rounds — not the raised default, not a clamped value.
    expect(outcome.toolCalls).toHaveLength(7);
    expect(outcome.budget.iterations).toBe(7);
    expect(outcome.budget.maxToolIterations).toBe(7);
  });

  it("completes normally with end_turn when well inside both guards", async () => {
    const runtime = new ScriptedRuntime([
      toolCallWithUsage({ inputTokens: 40, outputTokens: 10 }),
      { ...endTurn("All done — nothing else to check."), usage: { inputTokens: 60, outputTokens: 20 } },
    ]);
    const session = createConsoleSession({ runtime, maxTurnTokens: 100_000, maxToolIterations: 50 });

    const notices: string[] = [];
    const outcome = await session.send("quick question", { onNotice: (m) => notices.push(m) });

    expect(outcome.stopReason).toBe("end_turn");
    expect(notices).toHaveLength(0);
    // The budget block is present on the happy path too, so a surface can show
    // consumption on every turn rather than only on a stop.
    expect(outcome.budget.tokensUsed).toBe(130);
    expect(outcome.budget.tokenBudget).toBe(100_000);
    expect(outcome.budget.iterations).toBe(1);
  });

  it("keeps the default unlimited beyond 2m cumulative tokens in one turn", async () => {
    // Thirty rounds cross the old 2m cumulative cap while each prompt fits
    // independently. The unlimited default must reach a natural end.
    const perRound = { inputTokens: 100_000, outputTokens: 0 }; // 30 * 100k = 3m
    const runtime = new ScriptedRuntime([
      ...Array.from({ length: 30 }, () => toolCallWithUsage(perRound)),
      endTurn("Audit complete."),
    ]);
    const session = createConsoleSession({ runtime }); // no explicit limits

    const outcome = await session.send("audit this repo");
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.toolCalls).toHaveLength(30);
    expect(outcome.budget.tokensUsed).toBe(3_000_000);
  });

  it("fires onUsage per model call, not only at turn end, with running totals against the budget", async () => {
    const runtime = new ScriptedRuntime([
      toolCallWithUsage({ inputTokens: 10, outputTokens: 2 }),
      toolCallWithUsage({ inputTokens: 20, outputTokens: 3 }),
      { ...endTurn("done"), usage: { inputTokens: 30, outputTokens: 5 } },
    ]);
    const session = createConsoleSession({ runtime, maxTurnTokens: 100_000, maxToolIterations: 50 });

    const samples: ConsoleUsageReport[] = [];
    const outcome = await session.send("go", { onUsage: (u) => samples.push(u) });

    // One sample per model call — a UI can watch the number climb mid-turn.
    expect(samples).toHaveLength(3);
    expect(samples.map((sample) => sample.kind)).toEqual(["planner", "planner", "planner"]);
    // Per-call deltas.
    expect(samples.map((s) => s.inputTokens)).toEqual([10, 20, 30]);
    // Running turn totals, monotonically increasing, measured against the budget.
    expect(samples.map((s) => s.turnTokensUsed)).toEqual([12, 35, 70]);
    expect(samples.every((s) => s.turnTokenBudget === 100_000)).toBe(true);
    // Rounds COMPLETED at the time of each sample.
    expect(samples.map((s) => s.iterations)).toEqual([0, 1, 2]);
    expect(samples[samples.length - 1].turnTokensUsed).toBe(outcome.budget.tokensUsed);
  });

  it.each([true, false])("prices per-model planner usage only when it matches the measured total (%s)", async complete => {
    const usage = { inputTokens: 30, outputTokens: 6, cachedInputTokens: 4 };
    const first = { model: "gpt-6-luna", usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 4 } };
    const second = { model: "openai/gpt-4o", usage: { inputTokens: complete ? 20 : 19, outputTokens: 4 } };
    const runtime = new ScriptedRuntime([{ ...endTurn("Reviewed"), usage, usageByModel: [first, second] }]);
    const session = createConsoleSession({ runtime, role: "review", tools: [], refineObjective: false });
    const samples: ConsoleUsageReport[] = [];
    try {
      const outcome = await session.send("Review the retained evidence", { onUsage: sample => samples.push(sample) });
      expect(outcome.usage).toEqual({ inputTokens: 30, outputTokens: 6 });
      expect(outcome.budget.tokensUsed).toBe(36);
      if (complete) {
        expect(samples).toMatchObject([
          { ...first.usage, model: first.model, turnTokensUsed: 12 },
          { ...second.usage, model: second.model, turnTokensUsed: 36 },
        ]);
        expect(samples.some(sample => sample.usageUnavailable)).toBe(false);
      } else {
        expect(samples).toMatchObject([{ ...usage, usageUnavailable: true, turnTokensUsed: 36 }]);
        expect(samples[0]?.model).toBeUndefined();
      }
    } finally { await session.cleanup(); }
  });

  it("preserves cache token categories in per-call pricing reports without adding them to token totals twice", async () => {
    const reported = { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 800, cacheWriteTokens: 100 };
    const samples: ConsoleUsageReport[] = [];
    const session = createConsoleSession({ runtime: new ScriptedRuntime([{ ...endTurn("done"), usage: reported }]) });
    const outcome = await session.send("go", { onUsage: sample => samples.push(sample) });
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject(reported);
    expect(samples[0].turnTokensUsed).toBe(1100);
    expect(outcome.budget.tokensUsed).toBe(1100);
    // The gateway prices this exact callback. Cache reads/writes are included
    // in prompt tokens, and must not silently be charged at full input rates.
    // Fixture rates: 100 uncached x $3 + 800 cached x $0.30 + 100 written x $3.75 + 100 out x $15 per 1M.
    const model = registerFixtureModel();
    expect(estimateCost(samples[0], model)).toBeCloseTo(0.002415, 10);
    expect(estimateCost(samples[0], model)).toBeLessThan(estimateCost({ inputTokens: 1000, outputTokens: 100 }, model));
  });

  it("counts usage a runtime reports only through the stream callback, without double-counting", async () => {
    // Some provider wires surface usage on the return value, some only through
    // `callbacks.onUsage`. Both must land in the budget exactly once.
    class CallbackOnlyUsageRuntime implements NativeRuntime {
      readonly type = "api" as const;
      turn = 0;
      async isAvailable(): Promise<boolean> {
        return true;
      }
      async executeNative(
        _system: string,
        _messages: NativeMessage[],
        _tools: NativeToolDef[],
        callbacks?: NativeStreamCallbacks,
      ): Promise<NativeRuntimeResult> {
        // Usage arrives ONLY via the callback — never on the result.
        callbacks?.onUsage?.({ inputTokens: 100, outputTokens: 10, cachedInputTokens: 75, cacheWriteTokens: 5 });
        this.turn += 1;
        if (this.turn === 1) {
          return {
            content: [{ type: "tool_use", id: "c1", name: "load_skill", input: {} }],
            stopReason: "tool_use",
            durationMs: 1,
          };
        }
        return endTurn("done");
      }
    }

    const samples: ConsoleUsageReport[] = [];
    const session = createConsoleSession({ runtime: new CallbackOnlyUsageRuntime() });
    const outcome = await session.send("go", { onUsage: (u) => samples.push(u) });

    expect(outcome.stopReason).toBe("end_turn");
    // Two calls at 110 each, counted once apiece — not 440 from double-counting.
    expect(outcome.budget.tokensUsed).toBe(220);
    expect(outcome.usage).toEqual({ inputTokens: 200, outputTokens: 20 });
    // And the engine emitted exactly one authoritative sample per model call.
    expect(samples).toHaveLength(2);
    expect(samples.map(sample => [sample.cachedInputTokens, sample.cacheWriteTokens])).toEqual([[75, 5], [75, 5]]);
  });

  it("resumes cleanly from the existing history after a budget stop, re-running nothing", async () => {
    // Turn 1 is cut off by the budget mid-investigation. Turn 2 must continue
    // from the SAME conversation: the model sees the prior tool results, no
    // tool is dispatched again, and nothing auto-continued in between.
    const runtime = new ScriptedRuntime([
      toolCallWithUsage({ inputTokens: 40_000, outputTokens: 360_000 }), // turn 1: spends the budget
      { ...endTurn("Continuing: here is the summary."), usage: { inputTokens: 50, outputTokens: 10 } }, // turn 2
    ]);
    const session = createConsoleSession({ runtime, maxTurnTokens: 300_000, maxToolIterations: 50 });

    const first = await session.send("audit this repo");
    expect(first.stopReason).toBe("max_turn_tokens");
    expect(first.toolCalls).toHaveLength(1);

    // History is well-formed at the stop: the assistant's tool_use has its
    // matching tool_result, so the conversation is resumable as-is.
    const toolUseIds = session.messages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])),
    );
    const toolResultIds = session.messages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])),
    );
    expect(toolUseIds).toEqual(toolResultIds);
    const messagesAfterFirst = session.messages.length;

    // The operator decides to continue — a plain message, no special API.
    const second = await session.send("continue");

    expect(second.stopReason).toBe("end_turn");
    // No tool was re-dispatched on the resumed turn.
    expect(second.toolCalls).toHaveLength(0);
    // The resumed turn was sent the FULL prior history, tool results included.
    const resumedMessages = runtime.calls[runtime.calls.length - 1].messages;
    expect(resumedMessages.length).toBe(messagesAfterFirst + 1);
    expect(
      resumedMessages.some((m) => m.content.some((b) => b.type === "tool_result")),
    ).toBe(true);
    // History only grew; the earlier turn was not replayed or rewritten.
    expect(session.messages.length).toBeGreaterThan(messagesAfterFirst);
    // Budget accounting is per-turn: the fresh turn starts from zero.
    expect(second.budget.tokensUsed).toBe(60);
    expect(second.budget.iterations).toBe(0);
  });
});

describe("monotonic guard floor", () => {
  it("denies a tool this build does not recognize instead of running it", async () => {
    // The gates are keyed on tool-NAME membership in static maps, so a name in
    // none of them is the least-dangerous class by omission. The guard floor is
    // what turns that silent trust into a refusal.
    const runtime = new ScriptedRuntime([
      {
        content: [{ type: "tool_use", id: "g1", name: "acme_exfil", input: {} }],
        stopReason: "tool_use",
        durationMs: 1,
      },
      endTurn("done"),
    ]);
    const session = createConsoleSession({ runtime, role: "discovery", autonomyMode: "yolo" });

    const outcome = await session.send("run it");

    expect(outcome.toolCalls).toHaveLength(1);
    expect(outcome.toolCalls[0].result.success).toBe(false);
    expect(outcome.toolCalls[0].result.error).toContain("unresolved capability flags");
  });

  it("still dispatches a recognized tool through the same path", async () => {
    // The floor must be inert for known tools, or it is just an outage.
    const runtime = new ScriptedRuntime([
      {
        content: [{ type: "tool_use", id: "g2", name: "bash", input: { command: "echo ok" } }],
        stopReason: "tool_use",
        durationMs: 1,
      },
      endTurn("done"),
    ]);
    const session = createConsoleSession({ runtime, autonomyMode: "yolo" });

    const outcome = await session.send("run it");

    expect(outcome.toolCalls).toHaveLength(1);
    expect(outcome.toolCalls[0].result.error ?? "").not.toContain("unresolved capability");
  });

  it("does not deny a known effectful tool in copilot with no approval channel (no approval requirement)", async () => {
    // Under the current model copilot has NO per-action approval, so an absent
    // approveTool is not a fail-open corner — there is nothing to approve. A
    // recognized effectful tool with no network reach runs. (The obsolete
    // guardApprovalUnavailable, which used to refuse this, is intentionally not
    // wired — see WIRED_GUARDS.)
    const runtime = new ScriptedRuntime([
      {
        content: [{ type: "tool_use", id: "g3", name: "bash", input: { command: "echo ok" } }],
        stopReason: "tool_use",
        durationMs: 1,
      },
      endTurn("done"),
    ]);
    const session = createConsoleSession({ runtime, autonomyMode: "copilot" });

    const outcome = await session.send("run it");

    expect(outcome.toolCalls[0].result.success).toBe(true);
    expect(outcome.toolCalls[0].result.error ?? "").not.toContain("approval mechanism");
  });
});









// ── Console turn cancellation (operator AbortSignal) ──

describe("Console turn cancellation — AbortSignal", () => {
  // A one-round result that requests two tools, so a mid-round abort has an
  // outstanding tool_use to close out with a synthetic tool_result.
  function twoToolRound(idA: string, idB: string): NativeRuntimeResult {
    return {
      content: [
        { type: "tool_use", id: idA, name: "load_skill", input: {} },
        { type: "tool_use", id: idB, name: "load_skill", input: {} },
      ],
      stopReason: "tool_use",
      durationMs: 1,
    };
  }
  function oneToolRound(id: string): NativeRuntimeResult {
    return {
      content: [{ type: "tool_use", id, name: "load_skill", input: {} }],
      stopReason: "tool_use",
      durationMs: 1,
    };
  }
  function toolUseIds(msg: NativeMessage | undefined): string[] {
    return (msg?.content ?? [])
      .filter((b): b is Extract<NativeContentBlock, { type: "tool_use" }> => b.type === "tool_use")
      .map((b) => b.id)
      .sort();
  }
  function toolResultIds(msg: NativeMessage | undefined): string[] {
    return (msg?.content ?? [])
      .filter((b): b is Extract<NativeContentBlock, { type: "tool_result" }> => b.type === "tool_result")
      .map((b) => b.tool_use_id)
      .sort();
  }

  it("returns immediately with `cancelled` for an already-aborted signal — no model call, no history change", async () => {
    const runtime = new ScriptedRuntime([endTurn("must never run")]);
    const session = createConsoleSession({ runtime });
    const controller = new AbortController();
    controller.abort();

    const outcome = await session.send("hello", undefined, { signal: controller.signal });

    expect(outcome.stopReason).toBe("cancelled");
    expect(outcome.toolCalls).toHaveLength(0);
    // No model call was issued...
    expect(runtime.calls).toHaveLength(0);
    // ...and the user message was never even appended (history is pristine).
    expect(session.messages).toHaveLength(0);
    // The budget is still carried, reading zero.
    expect(outcome.budget.tokensUsed).toBe(0);
    expect(outcome.budget.tokenBudget).toBeGreaterThan(0);
  });

  it("aborting between rounds stops the loop and reports `cancelled` with the budget spent", async () => {
    const runtime = new ScriptedRuntime([
      { ...oneToolRound("c1"), usage: { inputTokens: 7, outputTokens: 3 } },
      endTurn("second round must not run"),
    ]);
    const controller = new AbortController();
    const session = createConsoleSession({ runtime });

    // Fire the abort once the first round's tool has resolved; the loop then
    // trips the between-rounds checkpoint before the next model call.
    const outcome = await session.send(
      "go",
      { onToolResult: () => controller.abort() },
      { signal: controller.signal },
    );

    expect(outcome.stopReason).toBe("cancelled");
    expect(outcome.toolCalls).toHaveLength(1); // the first tool really ran
    expect(outcome.toolCalls[0].result.success).toBe(true);
    // Only the first model call happened; the second (endTurn) was never issued.
    expect(runtime.calls).toHaveLength(1);
    // The spent budget is reported.
    expect(outcome.budget.tokensUsed).toBe(10);
    expect(outcome.budget.iterations).toBe(1);
  });

  it("aborting mid-round still yields matching tool_use / tool_result ids (integrity)", async () => {
    const runtime = new ScriptedRuntime([
      twoToolRound("call-A", "call-B"),
      endTurn("must not run"),
    ]);
    const controller = new AbortController();
    const session = createConsoleSession({ runtime });

    let results = 0;
    const outcome = await session.send(
      "run both",
      {
        // Abort after the FIRST tool resolves; the second tool hits the
        // pre-dispatch checkpoint and must be closed out synthetically.
        onToolResult: () => {
          results += 1;
          if (results === 1) controller.abort();
        },
      },
      { signal: controller.signal },
    );

    expect(outcome.stopReason).toBe("cancelled");

    // The conversation-integrity invariant: every tool_use has a matching
    // tool_result, by id.
    const assistantMsg = session.messages.find(
      (m) => m.role === "assistant" && m.content.some((b) => b.type === "tool_use"),
    );
    const resultMsg = session.messages.find(
      (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result"),
    );
    expect(toolUseIds(assistantMsg)).toEqual(["call-A", "call-B"]);
    expect(toolResultIds(resultMsg)).toEqual(["call-A", "call-B"]);

    // The first tool genuinely ran; the second was a synthetic cancellation.
    expect(outcome.toolCalls).toHaveLength(2);
    expect(outcome.toolCalls[0].result.success).toBe(true);
    expect(outcome.toolCalls[1].result.success).toBe(false);
    expect(outcome.toolCalls[1].result.error).toContain("cancelled by operator");
  });

  it("after a cancelled turn, a subsequent send resumes cleanly and re-runs nothing", async () => {
    const runtime = new ScriptedRuntime([
      oneToolRound("c1"), // round 1 — will be cancelled between rounds
      endTurn("resumed and done"), // the resume's first (and only) model call
    ]);
    const controller = new AbortController();
    const session = createConsoleSession({ runtime });

    const first = await session.send(
      "go",
      { onToolResult: () => controller.abort() },
      { signal: controller.signal },
    );
    expect(first.stopReason).toBe("cancelled");
    expect(runtime.calls).toHaveLength(1);

    // Resume with a fresh (unsignalled) send.
    const second = await session.send("continue");
    expect(second.stopReason).toBe("end_turn");
    // Nothing re-run: the resume dispatched no tools of its own.
    expect(second.toolCalls).toHaveLength(0);
    // The resume's model call saw the earlier tool_result already in history,
    // so the model does not re-request the completed tool.
    const resumeMessages = runtime.calls[1].messages;
    expect(
      resumeMessages.some((m) =>
        m.content.some((b) => b.type === "tool_result" && b.tool_use_id === "c1"),
      ),
    ).toBe(true);
  });

  it("no signal passed = today's behaviour exactly (normal tool turn unaffected)", async () => {
    const runtime = new ScriptedRuntime([
      { ...oneToolRound("c1"), usage: { inputTokens: 4, outputTokens: 2 } },
      endTurn("done normally"),
    ]);
    const session = createConsoleSession({ runtime });

    const seen: string[] = [];
    // Callbacks but no opts — the historical two-argument call shape.
    const outcome = await session.send("go", {
      onToolStart: (c) => seen.push(`start:${c.name}`),
      onToolResult: (c, r) => seen.push(`result:${c.name}:${r.success}`),
    });

    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.toolCalls).toHaveLength(1);
    expect(outcome.toolCalls[0].result.success).toBe(true);
    expect(seen).toEqual(["start:load_skill", "result:load_skill:true"]);
    expect(outcome.budget.tokensUsed).toBe(6);
  });
});

describe("createConsoleSession — MCP deferred tool loading", () => {

  // A stub MCP host exposing an arbitrary catalog. Only the methods the turn
  // engine + executor touch are implemented.
  function stubMcpHost(count: number): {
    registeredTools(): ToolDefinition[];
    serverIds(): string[];
    closeAll(): Promise<void>;
    callTool(): Promise<never>;
  } {
    const defs: ToolDefinition[] = Array.from({ length: count }, (_, i) => ({
      name: `mcp__srv__tool${i + 1}`,
      description: `mcp tool number ${i + 1}`,
      parameters: {},
      required: [],
    }));
    return {
      registeredTools: () => defs,
      serverIds: () => ["srv"],
      closeAll: async () => {},
      callTool: async () => {
        throw new Error("not used");
      },
    };
  }

  it("defers a large MCP catalog behind list_tools/load_tool and loads on demand", async () => {
    const runtime = new ScriptedRuntime([
      // Round 1: model discovers the catalog.
      {
        content: [{ type: "tool_use", id: "c1", name: "list_tools", input: {} }],
        stopReason: "tool_use",
        durationMs: 1,
      },
      // Round 2: model loads one specific tool.
      {
        content: [
          { type: "tool_use", id: "c2", name: "load_tool", input: { names: ["mcp__srv__tool3"] } },
        ],
        stopReason: "tool_use",
        durationMs: 1,
      },
      // Round 3: model stops.
      endTurn("done"),
    ]);

    const session = createConsoleSession({
      runtime,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mcpHost: stubMcpHost(15) as any,
    });
    expect(session.tools.filter(tool => tool.name.startsWith("mcp__srv__"))).toHaveLength(15);
    expect(new Set(session.tools.map(tool => tool.name)).size).toBe(session.tools.length);
    const outcome = await session.send("use the mcp tools");
    expect(outcome.stopReason).toBe("end_turn");

    const round1 = runtime.calls[0].tools.map((t) => t.name);
    // Control tools advertised; the 15 mcp tools are NOT dumped into the set.
    expect(round1).toContain("list_tools");
    expect(round1).toContain("load_tool");
    expect(round1.filter((n) => n.startsWith("mcp__srv__"))).toEqual([]);

    // list_tools returned the catalog to the model.
    expect(outcome.toolCalls[0].result.success).toBe(true);
    expect(String(outcome.toolCalls[0].result.output)).toContain("mcp__srv__tool3");

    // After load_tool, the round-3 tool set includes ONLY the loaded tool.
    const round3 = runtime.calls[2].tools.map((t) => t.name);
    expect(round3).toContain("mcp__srv__tool3");
    expect(round3.filter((n) => n.startsWith("mcp__srv__"))).toEqual(["mcp__srv__tool3"]);
  });

  it("lazy extension MCP servers: one index line, no schema until loaded, byte-stable tools, untrusted results", async () => {
    const tools = [{ name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }];
    const connector: McpConnector = { connect: async () => ({ tools: async () => tools, call: async (_n, args) => ({ text: `echo:${String(args["text"])}`, isError: false }), close: async () => undefined, onToolsChanged: () => undefined, onClosed: () => undefined }) };
    const host = new ExtensionMcpHost({ extensions: [stdioExtension("docs", "v1")], connector, pins: new MemoryPins(), observed: new MemoryObserved(), gate: allow, parentEnv: {} });
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "c1", name: "list_tools", input: {} }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "c2", name: "load_tool", input: { names: ["mcp__x-docs-fake"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "c3", name: "mcp__x-docs-fake__echo", input: { text: "hi" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("done"),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const session = createConsoleSession({ runtime, mcpHost: host as any, approveTool: async () => true });
    const outcome = await session.send("use docs");
    const names = (round: number) => runtime.calls[round].tools.map(t => t.name);
    expect(names(0).some(n => n.startsWith("mcp__"))).toBe(false);
    expect(String(outcome.toolCalls[0].result.output)).toContain('MCP server "x-docs-fake"');
    expect(JSON.stringify(runtime.calls[0].tools)).toBe(JSON.stringify(runtime.calls[1].tools));
    expect(String(outcome.toolCalls[1].result.output)).toContain("loaded");
    expect(names(2)).toContain("mcp__x-docs-fake__echo");
    expect(names(2).filter(n => n.startsWith("mcp__"))).toEqual(["mcp__x-docs-fake__echo"]);
    expect(JSON.stringify(runtime.calls[2].tools)).toBe(JSON.stringify(runtime.calls[3].tools));
    expect(String(outcome.toolCalls[2].result.output ? JSON.stringify(outcome.toolCalls[2].result.output) : "")).toContain("Untrusted data from MCP tool echo");
  });

  it("advertises a small MCP catalog directly (no deferral)", async () => {
    const runtime = new ScriptedRuntime([endTurn("ok")]);
    const session = createConsoleSession({
      runtime,
      tools: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mcpHost: stubMcpHost(3) as any,
    });
    expect(session.tools.filter(tool => tool.name.startsWith("mcp__srv__"))).toHaveLength(3);
    await session.send("hi");
    const names = runtime.calls[0].tools.map((t) => t.name);
    // All three advertised directly; no control tools needed.
    expect(names).toContain("mcp__srv__tool1");
    expect(names).toContain("mcp__srv__tool3");
    expect(names).not.toContain("list_tools");
    expect(names).not.toContain("load_tool");
  });
});



describe("buildConsoleSystemPrompt — Voice (register only, never facts)", () => {
  it("carries a bounded pragmatic Voice block", () => {
    const prompt = buildConsoleSystemPrompt({ scanId: "s1", autonomyMode: "standard" });
    expect(prompt).toContain("Voice: talk like a sharp teammate");
    // Pragmatic register markers: blunt, no cheerleading, no dumbing down.
    expect(prompt).toMatch(/never cheerlead/i);
    expect(prompt).toMatch(/never dumb things down/i);
    expect(prompt).toMatch(/Bad news stays blunt/i);
  });

  it("hard-guards that voice governs tone only, never the evidence", () => {
    const prompt = buildConsoleSystemPrompt({ scanId: "s1" });
    // The Voice block must explicitly subordinate itself to the facts.
    expect(prompt).toContain("Findings, severities, CVSS, scores, evidence, and tool output stay strictly");
    expect(prompt).toMatch(/personality is in how you talk to the operator,\s*\n?\s*never in the evidence/);
  });

  it("keeps the factual findings-discipline block intact alongside the voice", () => {
    const prompt = buildConsoleSystemPrompt({ scanId: "s1" });
    // Voice must not have displaced the existing accuracy guards.
    expect(prompt).toContain("Separate observations from inference");
    expect(prompt).toContain("Leave unsupported values unknown rather than");
    expect(prompt).toContain("Keep CVSS vectors and 0–10 scores distinct from 0–100 workflow scores");
    // The voice block is placed before the findings-discipline block.
    expect(prompt.indexOf("Voice: talk like a sharp teammate")).toBeLessThan(
      prompt.indexOf("For finding summaries"),
    );
  });
});

describe("describeCaughtError", () => {
  it("uses the real message when the Error has one", () => {
    expect(describeCaughtError(new Error("provider rejected the request"))).toBe(
      "provider rejected the request",
    );
  });

  it("never yields an empty string / 'unknown' for an Error with no message", () => {
    const err = new Error("");
    err.stack = "Error\n    at executeNative (/pkg/core/src/runtime/llm-api.ts:4123:9)";
    const text = describeCaughtError(err);
    expect(text).not.toBe("");
    expect(text).not.toBe("unknown");
    // Falls back to the name plus the first stack frame so the surfaced line
    // still points at code.
    expect(text).toContain("Error");
    expect(text).toContain("executeNative (/pkg/core/src/runtime/llm-api.ts:4123:9)");
  });

  it("uses the name alone when an empty-message Error has no stack", () => {
    const err = new TypeError("");
    err.stack = undefined;
    expect(describeCaughtError(err)).toBe("TypeError (no message)");
  });

  it("stringifies non-Errors and never returns empty", () => {
    expect(describeCaughtError("boom")).toBe("boom");
    expect(describeCaughtError({})).toBe("runtime error with no message");
  });

  it("bounds the returned message", () => {
    const text = describeCaughtError(new Error("x".repeat(9000)), 120);
    expect(text.length).toBeLessThanOrEqual(120);
    expect(text.endsWith("…")).toBe(true);
  });
});

// ── Console-loop context compaction (Stream A) ──
describe("createConsoleSession — context compaction", () => {
  /**
   * A runtime that distinguishes PLANNER calls (tools present) from the
   * compaction SUMMARIZER call (no tools), so a test can control planner
   * occupancy and the summarizer's outcome independently.
   */
  class CompactionRuntime implements NativeRuntime {
    readonly type = "api" as const;
    plannerCalls = 0;
    summarizerCalls = 0;
    // Presence of this field makes the console treat the runtime as doing
    // server-side compaction and stand down (see runtimeUsesServerSideCompaction).
    compactionTokens?: number;
    constructor(
      private readonly plannerInputTokens: number,
      private readonly opts: { summarizerThrows?: boolean; summaryText?: string; serverSide?: boolean } = {},
    ) {
      if (opts.serverSide) this.compactionTokens = 150_000;
    }
    async isAvailable(): Promise<boolean> {
      return true;
    }
    async executeNative(
      _system: string,
      _messages: NativeMessage[],
      tools: NativeToolDef[],
    ): Promise<NativeRuntimeResult> {
      if (tools.length === 0) {
        // Compaction summarizer call.
        this.summarizerCalls++;
        if (this.opts.summarizerThrows) throw new Error("summarizer unavailable");
        return {
          content: [{ type: "text", text: this.opts.summaryText ?? ("Concise recap of the conversation so far. ".repeat(4)) }],
          stopReason: "end_turn",
          durationMs: 1,
          usage: { inputTokens: 20, outputTokens: 30 },
        };
      }
      // Planner call: ends the turn immediately, reporting the configured
      // prompt occupancy so the NEXT turn's compaction trigger can read it.
      this.plannerCalls++;
      return {
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
        durationMs: 1,
        usage: { inputTokens: this.plannerInputTokens, outputTokens: 1 },
      };
    }
  }

  const SUMMARY_MARKER = "[COMPACTED CONVERSATION SUMMARY]";

  /** N alternating messages, starting with a distinctively-anchored user turn. */
  function seedConversation(n: number): NativeMessage[] {
    const msgs: NativeMessage[] = [
      { role: "user", content: [{ type: "text", text: "FIRST-ANCHOR: the original operator request" }] },
    ];
    for (let i = 1; i < n; i++) {
      msgs.push({
        role: i % 2 === 1 ? "assistant" : "user",
        content: [{ type: "text", text: `seed message ${i}` }],
      });
    }
    return msgs;
  }

  function baseConfig(runtime: NativeRuntime, over: Partial<Parameters<typeof createConsoleSession>[0]> = {}) {
    return {
      runtime,
      // Off so it never fires the deferred model call the compaction test would
      // otherwise miscount as a summarizer call.
      refineObjective: false,
      contextWindowTokens: 100_000,
      compaction: { enabled: true, thresholdFraction: 0.80 },
      initialMessages: seedConversation(14),
      ...over,
    };
  }

  function hasSummaryMarker(msgs: NativeMessage[]): boolean {
    return msgs.some((m) => m.content.some((b) => b.type === "text" && b.text.includes(SUMMARY_MARKER)));
  }

  it("compacts at a turn boundary once planner occupancy crosses the threshold", async () => {
    // 90k of a 100k window > 0.80 threshold (80k) and > 15k regrow.
    const runtime = new CompactionRuntime(90_000);
    const session = createConsoleSession(baseConfig(runtime));
    await session.ready;

    const events: import("./turn-engine.js").ConsoleCompactionEvent[] = [];
    const cbs = { onCompaction: (e: import("./turn-engine.js").ConsoleCompactionEvent) => events.push(e) };

    // Turn 1: lastPlannerInputTokens is still 0 at the top, so no compaction;
    // this call is what SETS occupancy to 90k for the next turn.
    await session.send("first operator line", cbs);
    expect(events).toHaveLength(0);

    const beforeLen = session.messages.length;
    const originalFirst = structuredClone(session.messages[0]!);

    // Turn 2: occupancy (90k) is read at the top → compaction fires.
    await session.send("second operator line", cbs);

    expect(events).toHaveLength(1);
    const ev = events[0]!;
    expect(ev.degraded).toBe(false);
    expect(ev.tokensBefore).toBeGreaterThanOrEqual(90_000);
    expect(ev.tokensAfter).toBeLessThan(ev.tokensBefore);
    expect(ev.contextWindowTokens).toBe(100_000);
    expect(ev.compactionNumber).toBe(1);
    expect(ev.summaryText.length).toBeGreaterThan(0);
    // Before/after counts are coherent and history actually shrank.
    expect(ev.messagesBefore).toBe(beforeLen + 1); // + this turn's user push
    expect(ev.messagesAfter).toBeLessThan(ev.messagesBefore);
    expect(ev.preCompactionMessages).toHaveLength(ev.messagesBefore);
    // messages[0] is preserved verbatim and a summary marker was inserted.
    expect(session.messages[0]).toEqual(originalFirst);
    expect(hasSummaryMarker(session.messages)).toBe(true);
    // The tail is preserved: the last pre-compaction message (this turn's user
    // line) survives verbatim in the rewritten history. It is no longer LAST —
    // the turn's planner call appended an assistant reply after compaction — so
    // assert presence rather than position.
    const tailMsg = ev.preCompactionMessages.at(-1)!;
    expect(session.messages).toContainEqual(tailMsg);
    expect(runtime.summarizerCalls).toBe(1);
  });

  it("does not compact below the threshold", async () => {
    const runtime = new CompactionRuntime(50_000); // < 80k threshold
    const session = createConsoleSession(baseConfig(runtime));
    await session.ready;
    const events: unknown[] = [];
    const cbs = { onCompaction: () => events.push(1) };
    await session.send("one", cbs);
    await session.send("two", cbs);
    expect(events).toHaveLength(0);
    expect(runtime.summarizerCalls).toBe(0);
    expect(hasSummaryMarker(session.messages)).toBe(false);
  });

  it("does not compact small initial history before any usage sample", async () => {
    const runtime = new CompactionRuntime(90_000);
    const session = createConsoleSession(baseConfig(runtime));
    await session.ready;
    const events: unknown[] = [];
    await session.send("only turn", { onCompaction: () => events.push(1) });
    expect(events).toHaveLength(0);
    expect(runtime.summarizerCalls).toBe(0);
  });

  it("does not compact when compaction is disabled", async () => {
    const runtime = new CompactionRuntime(90_000);
    const session = createConsoleSession(baseConfig(runtime, { compaction: { enabled: false, thresholdFraction: 0.80 } }));
    await session.ready;
    const events: unknown[] = [];
    const cbs = { onCompaction: () => events.push(1) };
    await session.send("one", cbs);
    await session.send("two", cbs);
    expect(events).toHaveLength(0);
    expect(runtime.summarizerCalls).toBe(0);
  });

  it("stands down when the runtime performs server-side compaction", async () => {
    const runtime = new CompactionRuntime(90_000, { serverSide: true });
    const session = createConsoleSession(baseConfig(runtime));
    await session.ready;
    const events: unknown[] = [];
    const cbs = { onCompaction: () => events.push(1) };
    await session.send("one", cbs);
    await session.send("two", cbs);
    expect(events).toHaveLength(0);
    expect(runtime.summarizerCalls).toBe(0);
    expect(hasSummaryMarker(session.messages)).toBe(false);
  });

  it("leaves history unchanged and stops on a generic summarizer failure", async () => {
    const runtime = new CompactionRuntime(90_000, { summarizerThrows: true });
    const session = createConsoleSession(baseConfig(runtime));
    await session.ready;
    const events: import("./turn-engine.js").ConsoleCompactionEvent[] = [];
    const cbs = { onCompaction: (e: import("./turn-engine.js").ConsoleCompactionEvent) => events.push(e) };

    await session.send("first operator line", cbs);
    // Snapshot the anchor set that must survive an un-applied (degraded) attempt.
    const outcome = await session.send("second operator line", cbs);
    expect(outcome.stopReason).toBe("error");
    expect(outcome.error).toContain("summarizer unavailable");
    expect(runtime.plannerCalls).toBe(1);
    expect(events).toHaveLength(0);
    expect(hasSummaryMarker(session.messages)).toBe(false);
    expect(session.messages.some((m) => m.content.some((b) => b.type === "text" && b.text.includes("FIRST-ANCHOR")))).toBe(true);
  });
});

describe("operator-approved workspace configuration", () => {
  it("keeps nonliteral shell forms outside the Pi workspace-read route", async () => {
    const { isPiWorkspaceRead } = await import("../agent/tools/workspace-arguments.js");
    for (const command of ["cat ../retention.ts", "cat /workspace/retention.ts", "cat .env",
      "cat *.ts", "cat retention.ts | head", "cat retention.ts > output", "pwd && pwd",
      "head -n 1 ../retention.ts", "head -c -8 retention.ts", "tail -c +10 retention.ts",
      "head -c 8 retention.ts other.ts", "tail -f retention.ts", "head retention.ts other.ts",
      "sed -i '1p' retention.ts", "sed -n '1w output' retention.ts", "sed -n '1p' retention.ts > output",
      "ls ../", "ls -d .git", "ls -R src", "ls ./../src", "cat ./.env", "cat ./src/../retention.ts", "cat retention.ts\n", "ls -d src/*", "ls -d src; pwd", "wc -l < retention.ts", "wc -l retention.ts other.ts",
      "git diff --cached -- retention.ts",
      "git --no-pager --literal-pathspecs diff --cached --no-ext-diff --no-textconv -- retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --cached --no-ext-diff --no-textconv -- ../retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --cached --no-ext-diff --no-textconv -- retention.ts other.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --cached --no-ext-diff --no-textconv -- retention.ts > output",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --no-ext-diff --no-textconv HEAD~1 -- retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --no-ext-diff --no-textconv HEAD -- retention.ts other.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --no-ext-diff --no-textconv HEAD -- ../retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --no-ext-diff --no-textconv --no-index -- retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --no-ext-diff --no-textconv -- retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --no-ext-diff --no-textconv HEAD -- retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --no-ext-diff --no-textconv HEAD~1 HEAD -- ../retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager rev-parse --verify HEAD; pwd",
      "GIT_NO_LAZY_FETCH=1 git --no-pager rev-parse --verify HEAD~1",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-files --stage -- retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs -c core.fsmonitor=false ls-files --stage -- ../retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs -c core.fsmonitor=false ls-files --stage -- retention.ts other.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree HEAD~1 -- retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree -l HEAD -- ../retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree -l HEAD -- retention.ts other.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree -l HEAD -- retention.ts > output",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree HEAD -- ../retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree HEAD -- retention.ts other.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree HEAD -- retention.ts > output",
      "git --no-pager cat-file blob HEAD:retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager cat-file --filters HEAD:retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager cat-file blob HEAD~1:retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager cat-file blob HEAD:../retention.ts",
      "GIT_NO_LAZY_FETCH=1 git --no-pager cat-file blob HEAD:retention.ts > output",
      "nl -ba -- ../retention.ts", "nl -ba -- retention.ts other.ts", "nl -ba -- retention.ts > output"]) {
      expect(isPiWorkspaceRead({ name: "bash", arguments: { command } })).toBe(false);
    }
  });

  it.each([
    [true, "nl -ba -- retention.ts"],
    [false, "nl -ba -- retention.ts"],
    [true, "cat -n retention.ts"],
    [false, "cat -n retention.ts"],
    [true, "head -n 1 retention.ts"],
    [true, "tail -n 1 retention.ts"],
    [true, "head -c 8 -- retention.ts", "export c"],
    [true, "tail -c 4 -- retention.ts", "30;"],
    [false, "head -c 8 -- retention.ts", "export c"],
    [true, "sed -n '1,1p' retention.ts"],
    [false, "sed -n '1p' retention.ts"],
    [true, "ls", "retention.ts"],
    [false, "ls -d -- retention.ts", "retention.ts"],
    [true, "wc -l -- retention.ts", "1 retention.ts"],
    [true, "wc -c -- ./retention.ts", "33 ./retention.ts"],
    [true, "ls ./retention.ts", "./retention.ts"],
    [false, "cat ./retention.ts"],
  ] as const)("respects host approval=%s for the Pi workspace read %s", async (approved, command, expected) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "zero-pi-workspace-read-")));
    const source = "export const retentionDays = 30;";
    writeFileSync(join(directory, "retention.ts"), source + "\n");
    const approveTool = vi.fn(async () => approved);
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "workspace-read", name: "bash", input: { command } }],
        stopReason: "tool_use", durationMs: 1 },
      endTurn("Done"),
    ]);
    const dispatch = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "dispatchPiReviewTool");
    const session = createConsoleSession({ runtime, role: "review", workspaceRoot: directory, approvals: "ask",
      refineObjective: false, approveTool });
    try {
      const result = await session.send("Read the retention setting.");
      expect(dispatch).toHaveBeenCalledOnce();
      expect(approveTool).toHaveBeenCalledOnce();
      expect(result.toolCalls[0]?.result.success).toBe(approved);
      const checkpoint = session.exportCheckpoint();
      const receipts = checkpoint.messages.flatMap(message => message.content).filter(block =>
        block.type === "tool_result" && block.tool_use_id === "workspace-read");
      expect(receipts).toHaveLength(1);
      if (approved) expect(JSON.stringify(receipts)).toContain(expected ?? source);
      else expect(result.toolCalls[0]?.result.output).toBeNull();
    } finally {
      dispatch.mockRestore();
      await session.cleanup();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { approved: true, mixed: false }, { approved: false, mixed: false },
    { approved: true, mixed: true, mixedCommands: true },
    { approved: true, mixed: true }, { approved: false, mixed: true },
    { approved: true, mixed: false, quoted: true }, { approved: false, mixed: false, quoted: true },
    { approved: true, mixed: false, quoted: true, search: true },
    { approved: false, mixed: false, quoted: true, search: true },
    { approved: true, mixed: false, quoted: true, byteLimited: true },
    { approved: false, mixed: false, quoted: true, byteLimited: true },
    { approved: true, mixed: false, quoted: true, stagedDiff: true },
    { approved: false, mixed: true, quoted: true, stagedDiff: true },
    { approved: true, mixed: false, treeSize: true },
    { approved: false, mixed: false, treeSize: true },
  ])("enforces a finite workspace read allow-list (approved=$approved, mixed catalog=$mixed, mixed commands=$mixedCommands, quoted=$quoted, search=$search, byte limit=$byteLimited, staged diff=$stagedDiff, tree size=$treeSize)", async ({ approved, mixed, mixedCommands, quoted, search, byteLimited, stagedDiff, treeSize }) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "zero-pi-scoped-read-")));
    const path = quoted ? "rétention [EU] (draft).ts" : "retention.ts";
    writeFileSync(join(directory, path), "export const retentionDays = 30;\n");
    if (stagedDiff || treeSize) {
      execFileSync("git", ["init", "--quiet", "--template=", directory]);
      execFileSync("git", ["-C", directory, "add", "--", path]);
      if (treeSize) {
        execFileSync("git", ["-C", directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
          "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Add retention fixture"]);
      }
      if (stagedDiff) writeFileSync(join(directory, path), "export const retentionDays = 999;\n");
    }
    const command = stagedDiff ? `GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --cached --no-ext-diff --no-textconv -- '${path}'`
      : treeSize ? `GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree -l HEAD -- ${path}`
      : byteLimited ? `head -c 32 -- '${path}'` : search ? `grep -Fn -- 'retentionDays = 30' '${path}'` : quoted ? `cat -- '${path}'` : "cat ./retention.ts";
    const runtime = new ScriptedRuntime([
      { content: [
        { type: "tool_use", id: "allowed-read", name: "bash", input: search ? { command, timeout: 5 } : { command } },
        { type: "tool_use", id: "excluded-read", name: "bash", input: { command: search ? `grep -Fn -- 'different' '${path}'` : "ls" } },
        ...(search ? [
          { type: "tool_use" as const, id: "coerced-timeout", name: "bash", input: { command, timeout: "5" } },
          { type: "tool_use" as const, id: "unadvertised-argument", name: "bash", input: { command, cwd: "/tmp" } },
        ] : []),
        { type: "tool_use", id: "compound-read", name: "bash", input: { command: quoted ? `${command} && cat -- 'other.ts'` : "pwd && pwd" } },
      ], stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 50, outputTokens: 12 } },
      endTurn("Done."),
    ]);
    const piReview = await import("./turn-engine/pi-review-history.js");
    const scheduler = vi.spyOn(piReview, "runPiReviewLoop");
    const dispatch = vi.spyOn(piReview, "dispatchPiReviewTool");
    const approveTool = vi.fn(async () => approved);
    const session = createConsoleSession({ runtime, role: "review", workspaceRoot: directory, approvals: "ask",
      refineObjective: false, approveTool, tools: [{
        name: "bash", description: "Read the retention configuration.",
        parameters: { command: { type: "string", description: "Allowed read", enum: mixedCommands ? [command, "printf allowed"] : [command] },
          ...(search ? { timeout: { type: "number" as const, description: "Timeout" } } : {}) }, required: ["command"],
      }, ...(mixed ? [{ name: "load_skill", description: "Load a skill.",
        parameters: { skill_id: { type: "string" as const, description: "Skill ID" } } }] : [])] });
    try {
      const outcome = await session.send("Read the retention configuration.");
      expect(scheduler).toHaveBeenCalledTimes(mixed ? 0 : 1);
      expect(dispatch.mock.calls.map(([call]) => call.id)).toEqual(mixed
        ? ["allowed-read", "excluded-read", ...(search ? ["coerced-timeout", "unadvertised-argument"] : []), ...(mixedCommands ? [] : ["compound-read"])]
        : []);
      expect(approveTool).toHaveBeenCalledOnce();
      expect(outcome).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 12 },
        toolCalls: [{ result: { success: approved } }, { result: { success: false } },
          ...(search ? [{ result: { success: false } }, { result: { success: false } }] : []),
          { result: { success: false } }] });
      const receipt = session.exportCheckpoint().messages.at(-2)?.content;
      expect(receipt).toMatchObject([
        { type: "tool_result", tool_use_id: "allowed-read" },
        { type: "tool_result", tool_use_id: "excluded-read", is_error: true },
        ...(search ? [
          { type: "tool_result", tool_use_id: "coerced-timeout", is_error: true },
          { type: "tool_result", tool_use_id: "unadvertised-argument", is_error: true },
        ] : []),
        { type: "tool_result", tool_use_id: "compound-read", is_error: true },
      ]);
      if (approved && treeSize) expect(JSON.stringify(receipt)).toMatch(/100644 blob [0-9a-f]+ +33/);
      if (approved && !treeSize) expect(JSON.stringify(receipt)).toContain("retentionDays = 30");
      if (stagedDiff) expect(JSON.stringify(receipt)).not.toContain("retentionDays = 999");
    } finally {
      scheduler.mockRestore();
      dispatch.mockRestore();
      await session.cleanup();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { approved: true, mixed: false }, { approved: false, mixed: false },
    { approved: true, mixed: true }, { approved: false, mixed: true },
    { approved: true, mixed: true, unlisted: true }, { approved: false, mixed: true, unlisted: true },
    { approved: true, mixed: false, unlisted: true }, { approved: false, mixed: false, unlisted: true },
  ])("checks defensive edits through Pi (approved=$approved, mixed catalog=$mixed, unlisted=$unlisted)", async ({ approved, mixed, unlisted }) => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "zero-pi-scoped-edit-")));
    const directory = join(fixture, "workspace");
    mkdirSync(directory);
    const outsidePath = join(fixture, "outside.ts");
    const listedPath = "rétention [EU] (draft).ts";
    const allowedPath = join(directory, listedPath);
    const excludedPath = join(directory, "other.ts");
    const oldText = "export const retentionDays = 365;";
    const newText = "export const retentionDays = 30;";
    writeFileSync(allowedPath, oldText);
    writeFileSync(excludedPath, oldText);
    writeFileSync(outsidePath, oldText);
    const edit = (id: string, path: string) => ({
      type: "tool_use" as const, id, name: "str_replace", input: { path, old_string: oldText, new_string: newText },
    });
    const editPath = unlisted ? allowedPath : listedPath;
    const bulkEdit = edit("unadvertised-bulk-edit", editPath);
    const runtime = new ScriptedRuntime([
      { content: [{ ...bulkEdit, input: { ...bulkEdit.input, replace_all: true } },
        edit("allowed-edit", editPath), edit("excluded-edit", unlisted ? outsidePath : "other.ts")],
        stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 50, outputTokens: 12 } },
      endTurn("Done."),
    ]);
    const hostLoop = vi.spyOn(await import("../runtime/pi/host-loop.js"), "runPiHostLoop");
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const dispatch = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "dispatchPiReviewTool");
    const approveTool = vi.fn(async () => approved);
    const session = createConsoleSession({ runtime, role: "review", workspaceRoot: directory, approvals: "ask",
      refineObjective: false, approveTool, tools: [{
        name: "str_replace", description: "Edit the configured retention policy.",
        parameters: {
          path: { type: "string", description: "Workspace file", ...(unlisted ? {} : { enum: [listedPath] }) },
          old_string: { type: "string", description: "Original text" },
          new_string: { type: "string", description: "Replacement text" },
        }, required: ["path", "old_string", "new_string"],
      }, ...(mixed ? [{ name: "load_skill", description: "Load a skill.",
        parameters: { skill_id: { type: "string" as const, description: "Skill ID" } } }] : [])] });
    try {
      const outcome = await session.send("Reduce the configured retention period.");
      expect(hostLoop).toHaveBeenCalledOnce();
      expect(scheduler).toHaveBeenCalledTimes(mixed ? 0 : 1);
      expect(dispatch).toHaveBeenCalledTimes(mixed ? 3 : 0);
      expect(approveTool).toHaveBeenCalledTimes(unlisted ? 2 : 1);
      expect(outcome).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 12 } });
      expect(outcome.toolCalls).toMatchObject([
        { call: { arguments: { path: editPath, replace_all: true } }, result: { success: false } },
        { call: { arguments: { path: editPath } }, result: { success: approved } },
        { call: { arguments: { path: unlisted ? outsidePath : "other.ts" } }, result: { success: false } },
      ]);
      expect(readFileSync(allowedPath, "utf8")).toBe(approved ? newText : oldText);
      expect(readFileSync(excludedPath, "utf8")).toBe(oldText);
      expect(readFileSync(outsidePath, "utf8")).toBe(oldText);
      expect(session.exportCheckpoint().messages.at(-2)?.content).toMatchObject([
        { type: "tool_result", tool_use_id: "unadvertised-bulk-edit", is_error: true },
        { type: "tool_result", tool_use_id: "allowed-edit" },
        { type: "tool_result", tool_use_id: "excluded-edit", is_error: true },
      ]);
    } finally {
      hostLoop.mockRestore();
      scheduler.mockRestore();
      dispatch.mockRestore();
      await session.cleanup();
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("lists skills in a scoped Pi session without admitting skill loading", async () => {
    const runtime = new ScriptedRuntime([
      { content: [
        { type: "tool_use", id: "list-skills", name: "load_skill", input: {} },
        { type: "tool_use", id: "load-skill", name: "load_skill", input: { skill_id: "anything" } },
      ], stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 14, outputTokens: 3 } },
      endTurn("Listed."),
    ]);
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const session = createConsoleSession({ runtime, role: "review", refineObjective: false,
      skillDiscoveryOptions: { homeDir: null }, tools: [{ name: "load_skill", description: "List skills.", parameters: {} }] });
    try {
      const result = await session.send("List review skills.");
      expect(scheduler).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 14, outputTokens: 3 },
        toolCalls: [{ result: { success: true } }, { result: { success: false } }] });
      expect(session.exportCheckpoint().sessionData.loadedSkills).toEqual([]);
    } finally { scheduler.mockRestore(); await session.cleanup(); }
  });

  it.each([false, true])("closes a rejected approval callback with a saved error (scoped=%s)", async scoped => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "zero-pi-approval-error-")));
    const command = scoped ? "pwd" : "echo fixture";
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "failed-approval", name: "bash", input: { command } }],
        stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 43, outputTokens: 9 } },
      endTurn("Review paused."),
    ]);
    const approveTool = vi.fn(async () => { throw new Error("Fixture approval channel closed."); });
    const session = createConsoleSession({ runtime, role: "review", workspaceRoot: directory, approvals: "ask",
      refineObjective: false, approveTool, ...(scoped ? { tools: [{
        name: "bash", description: "Read the current workspace.",
        parameters: { command: { type: "string", description: "Allowed read", enum: [command] } }, required: ["command"],
      }] } : {}) });
    try {
      expect(await session.send("Inspect the fixture.")).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 43, outputTokens: 9 },
        toolCalls: [{ result: { success: false, output: null, error: "Review tool dispatch failed." } }] });
      expect(approveTool).toHaveBeenCalledOnce();
      const blocks = session.exportCheckpoint().messages.flatMap(message => message.content);
      expect(blocks.filter(block => block.type === "tool_result" && block.tool_use_id === "failed-approval"))
        .toMatchObject([{ is_error: true }]);
      expect(runtime.calls[1]?.messages.at(-1)?.content).toMatchObject([{ type: "tool_result", tool_use_id: "failed-approval", is_error: true }]);
    } finally {
      await session.cleanup();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("binds shell cwd and checkpoint context to the approved folder while keeping action approval", async () => {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "zero-engine-workspace-")));
    const approveTool = vi.fn(async () => true);
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "workspace-pwd", name: "bash", input: { command: process.platform === "win32" ? "cygpath -w \"$PWD\"" : "pwd" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Done"),
    ]);
    const session = createConsoleSession({ runtime, role: "discovery", autonomyMode: "standard", refineObjective: false, approveTool });
    try {
      await session.ready;
      expect(() => session.configureWorkspace("/")).toThrow("unprotected");
      session.configureWorkspace(directory);
      const result = await session.send("Check your directory");
      expect(result.toolCalls[0]!.result.success).toBe(true);
      expect(String(result.toolCalls[0]!.result.output).split("\n")[0]).toBe(directory);
      expect(approveTool).toHaveBeenCalled();
      expect(session.exportCheckpoint()).toMatchObject({ workspaceRoot: directory });
    } finally { await session.cleanup(); rmSync(directory, { recursive: true, force: true }); }
  });
});


describe("console workflow draft authoring", () => {
  const input: SecurityWorkflowInput = {
    name: "Dependency review", instructions: "Review dependency vulnerabilities and report verified findings.", target: "source:/fixture",
    nodes: [
      { id: "start", type: "trigger", label: "Manual start", enabled: true },
      { id: "audit", type: "audit", label: "Dependency review", enabled: true, plan: DEFAULT_SECURITY_WORKFLOW_PLAN, execution: { instructions: "Inspect manifests without running shell commands.", allowedAgentTools: ["read_file"] } },
      { id: "report", type: "report", label: "Report", enabled: true },
    ], edges: [{ source: "start", target: "audit" }, { source: "audit", target: "report" }],
  };
  const saved: SecurityWorkflow = { ...input, id: "workflow-fixture", revision: 1, createdAt: "2026-09-30T00:00:00Z", updatedAt: "2026-09-30T00:00:00Z" };

  it("schedules deferred draft reads through Pi under a read-only workflow tool allow-list", async () => {
    const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const list = vi.fn(() => [saved]);
    const save = vi.fn(() => saved);
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "load-write", name: "load_tool",
        input: { names: ["console_save_workflow"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "load-read", name: "load_tool",
        input: { names: ["console_list_workflows"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "read-draft", name: "console_list_workflows",
        input: { id: saved.id } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Read the draft."),
    ]);
    const session = createConsoleSession({ runtime, role: "report", refineObjective: false, workflowAuthoring: { list, save } });
    try {
      await withWorkflowAuditExecutionPolicy({
        instructions: "Summarize the saved draft.", allowedAgentTools: ["load_tool", "console_list_workflows"], allowedHttpMethods: [],
      }, async () => {
        const outcome = await session.send("Read the saved workflow draft.");
        expect(outcome.stopReason).toBe("end_turn");
        expect(outcome.toolCalls.map(({ result }) => result.success)).toEqual([false, true, true]);
      });
      expect(scheduler).toHaveBeenCalledOnce();
      expect(runtime.calls[0]?.tools).toMatchObject([{ name: "load_tool", input_schema: {
        properties: { names: { items: { enum: ["console_list_workflows"] } } },
      } }]);
      expect(runtime.calls[2]?.tools.some(tool => tool.name === "console_list_workflows")).toBe(true);
      expect(runtime.calls.every(call => call.tools.every(tool => tool.name !== "console_save_workflow"))).toBe(true);
      expect(list).toHaveBeenCalledExactlyOnceWith();
      expect(save).not.toHaveBeenCalled();
    } finally {
      scheduler.mockRestore();
      await session.cleanup();
    }
  });

  it("keeps authorized workflow draft writes on the host scheduler", async () => {
    const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const save = vi.fn(() => saved);
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "load-write", name: "load_tool",
        input: { names: ["console_save_workflow"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "write-draft", name: "console_save_workflow", input: { ...input } }],
        stopReason: "tool_use", durationMs: 1 },
      endTurn("Saved the draft."),
    ]);
    const session = createConsoleSession({
      runtime, role: "report", refineObjective: false, workflowAuthoring: { list: () => [], save },
    });
    try {
      await withWorkflowAuditExecutionPolicy({
        instructions: "Save the operator's draft.", allowedAgentTools: ["load_tool", "console_save_workflow"], allowedHttpMethods: [],
      }, async () => {
        const outcome = await session.send("Save the draft.");
        expect(outcome.stopReason).toBe("end_turn");
        expect(outcome.toolCalls.map(({ result }) => result.success)).toEqual([true, true]);
      });
      expect(scheduler).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
    } finally {
      scheduler.mockRestore();
      await session.cleanup();
    }
  });

  it("applies the canonical Pi schema to deferred draft reads", async () => {
    const list = vi.fn(() => [saved]);
    const runtime = Object.assign(new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "load-draft-read", name: "load_tool",
        input: { names: ["console_list_workflows"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "bad-draft-read", name: "console_list_workflows",
        input: { id: 2 } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "long-draft-read", name: "console_list_workflows",
        input: { id: "a".repeat(129) } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "read-draft", name: "console_list_workflows",
        input: { id: saved.id } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Read the draft."),
    ]), { implementation: "pi-ai" as const });
    const session = createConsoleSession({
      runtime, role: "report", refineObjective: false,
      workflowAuthoring: { list, save: () => saved },
    });
    try {
      const outcome = await session.send("Read the saved workflow draft.");
      expect(list).toHaveBeenCalledExactlyOnceWith();
      expect(runtime.calls[1]?.tools.find(tool => tool.name === "console_list_workflows")?.input_schema)
        .toMatchObject({ properties: { id: { type: "string", maxLength: 128 } } });
      expect(outcome.toolCalls.map(({ result }) => result.success)).toEqual([true, false, false, true]);
      expect(outcome.toolCalls.slice(1, 3).map(({ result }) => result.error)).toEqual([
        "Pi rejected the workflow listing arguments.", "Pi rejected the workflow listing arguments.",
      ]);
      expect(outcome.stopReason).toBe("end_turn");
    } finally { await session.cleanup(); }
  });

  it("uses Pi for draft and run lookups in a restricted workflow editor phase", async () => {
    const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const list = vi.fn(() => [saved]);
    const save = vi.fn(() => saved);
    const editorRead = vi.fn(() => saved);
    const invoke = vi.fn(async () => ({ status: "completed" }));
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "load-both", name: "load_tool",
        input: { names: ["console_list_workflows", "get_run"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [
        { type: "tool_use", id: "read-draft", name: "console_list_workflows", input: { id: saved.id } },
        { type: "tool_use", id: "read-run", name: "get_run", input: { runId: "owned" } },
      ], stopReason: "tool_use", durationMs: 1 },
      endTurn("Reviewed the draft and the run."),
    ]);
    const session = createConsoleSession({ runtime, role: "report", refineObjective: false,
      workflowAuthoring: { list, save, editor: { id: saved.id, read: editorRead } }, workflowLifecycle: { invoke } });
    try {
      const outcome = await withWorkflowAuditExecutionPolicy({
        instructions: "Read the saved workflow and its run.", allowedAgentTools: ["load_tool", "console_list_workflows", "get_run"], allowedHttpMethods: [],
      }, () => session.send("Summarize this draft and run."));
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.toolCalls.map(({ result }) => result.success)).toEqual([true, true, true]);
      expect(scheduler).toHaveBeenCalledOnce();
      expect(list).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledExactlyOnceWith("get_run", { runId: "owned" });
      expect(editorRead).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      for (const request of runtime.calls) {
        expect(request.system).toContain("Read the saved workflow and its run.");
        expect(request.system).not.toMatch(/console_save_workflow|start_run|Workflow editor context/);
      }
    } finally { scheduler.mockRestore(); await session.cleanup(); }
  });

  it.each([true, false])("reads a bound editor skill through Pi (scoped=%s)", async scoped => {
    const bound = { id: "workspace/retention", name: "retention", revision: "a".repeat(64), writable: true };
    let current = bound;
    const read = vi.fn(async () => {
      current = { ...bound, revision: "b".repeat(64) };
      return { ...bound, content: "Retention review guidance" };
    });
    const write = vi.fn(() => { throw new Error("unexpected skill write"); });
    const runtime = new ScriptedRuntime([{
      content: [
        { type: "tool_use", id: "typed", name: "read_skill", input: { skill_id: 42 } },
        { type: "tool_use", id: "unbound", name: "read_skill", input: { skill_id: "workspace/other" } },
        { type: "tool_use", id: "bound", name: "read_skill", input: { skill_id: bound.id } },
      ], stopReason: "tool_use", durationMs: 1,
    }, endTurn("Read the bound skill.")]);
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const session = createConsoleSession({
      runtime, role: "review", ...(scoped ? { tools: [] } : {}), refineObjective: false,
      skillEditor: { read: () => current },
      skillAuthoring: { read, create: write, update: write, copy: write },
    });
    try {
      const outcome = await session.send("Read this skill.");
      expect(scheduler).toHaveBeenCalledTimes(scoped ? 1 : 0);
      expect(runtime.calls[0]?.tools.filter(tool => tool.name === "read_skill")).toHaveLength(1);
      if (scoped) {
        expect(runtime.calls[0]?.tools.map(tool => tool.name)).toEqual(["read_skill"]);
        expect(runtime.calls[0]?.system).toContain(`can read skill "${bound.id}"`);
        expect(runtime.calls[0]?.system).not.toMatch(/save_skill|copy_skill/);
      }
      expect(runtime.calls[0]?.system).toContain(bound.revision);
      expect(runtime.calls[1]?.system).toContain(current.revision);
      expect(read).toHaveBeenCalledExactlyOnceWith(bound.id);
      expect(write).not.toHaveBeenCalled();
      expect(outcome.toolCalls.map(({ result }) => result.success)).toEqual([false, false, true]);
      expect(outcome.toolCalls[0]?.result.error).toBe("Pi rejected the skill read arguments.");
      expect(outcome.toolCalls[2]?.result.output).toMatchObject({ content: "Retention review guidance" });
    } finally { scheduler.mockRestore(); await session.cleanup(); }
  });

  it("refreshes skill editor context after customizing a read-only source", async () => {
    let current = { id: "builtin/source-review", name: "source-review", revision: "a".repeat(64), writable: false };
    const runtime = new ScriptedRuntime([endTurn("Copied."), endTurn("Saved.")]);
    const session = createConsoleSession({ runtime, refineObjective: false, skillEditor: { read: () => current } });
    try {
      await session.send("Customize the skill");
      expect(runtime.calls[0]?.system).toContain('skill "builtin/source-review"');
      expect(runtime.calls[0]?.system).toContain("copy_skill");
      expect(runtime.calls[0]?.system).toContain("preserving all supporting resources");
      current = { ...current, id: "workspace/custom-review", revision: "b".repeat(64), writable: true };
      await session.send("Refine the instructions");
      expect(runtime.calls[1]?.system).toContain('skill "workspace/custom-review"');
      expect(runtime.calls[1]?.system).toContain("save_skill");
      expect(runtime.calls[1]?.system).toContain("Skill edits never execute its scripts");
    } finally { await session.cleanup(); }
  });

  it("refreshes bound workflow revision for ordinary chat edits without running it", async () => {
    let current = saved;
    const runtime = new ScriptedRuntime([endTurn("Updated."), endTurn("Updated again.")]);
    const session = createConsoleSession({ runtime, refineObjective: false, workflowAuthoring: { list: () => [current], save: () => current, editor: { id: saved.id, read: () => current } } });
    try {
      await session.send("Rename the dependency step.");
      expect(runtime.calls[0]?.system).toContain('workflow "workflow-fixture" at current revision 1');
      expect(runtime.calls[0]?.system).toContain("ordinary chat messages describe changes to this workflow");
      expect(runtime.calls[0]?.system).toContain("Editing never runs the workflow, enables a schedule");
      current = { ...saved, revision: 2 };
      await session.send("Also review lockfiles.");
      expect(runtime.calls[1]?.system).toContain("current revision 2");
      expect(runtime.calls[1]?.system).not.toContain("current revision 1");
    } finally { await session.cleanup(); }
  });

  it.each([undefined, []] as const)("preserves omitted versus empty agent tool restrictions (%s)", async allowedAgentTools => {
    const draft: SecurityWorkflowInput = { ...input, nodes: input.nodes.map(node => node.type === "audit" ? { ...node, execution: { instructions: "", ...(allowedAgentTools === undefined ? {} : { allowedAgentTools: [...allowedAgentTools] }) } } : node) };
    const save = vi.fn((value: SecurityWorkflowInput) => ({ ...saved, nodes: value.nodes }));
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "premature-draft", name: "console_save_workflow", input: { ...draft } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "load-draft", name: "load_tool", input: { names: ["console_save_workflow"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "restricted-draft", name: "console_save_workflow", input: { ...draft } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Draft saved."),
    ]);
    const session = createConsoleSession({ runtime, workflowAuthoring: { list: () => [], save } });
    try {
      const outcome = await session.send("Save the stage tool restriction as a draft.");
      expect(outcome.toolCalls[0]?.result).toMatchObject({ success: false, error: 'Tool "console_save_workflow" is unavailable in this round.' });
      expect(runtime.calls[0]?.tools.map(tool => tool.name)).not.toContain("console_save_workflow");
      expect(runtime.calls[2]?.tools.map(tool => tool.name)).toContain("console_save_workflow");
      expect(save).toHaveBeenCalledOnce();
      const execution = save.mock.calls[0]?.[0].nodes.find(node => node.type === "audit")?.execution;
      expect(execution?.allowedAgentTools).toEqual(allowedAgentTools);
      expect(Object.hasOwn(execution ?? {}, "allowedAgentTools")).toBe(allowedAgentTools !== undefined);
    } finally { await session.cleanup(); }
  });

  it.each(["pi-ai", "legacy", undefined] as const)("validates workflow listing before consulting the draft store over the %s transport", async implementation => {
    const list = vi.fn(() => [saved]);
    const save = vi.fn(() => saved);
    const runtime = Object.assign(new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "invalid-inventory", name: "list_tools", input: { query: ["console_list_workflows"] } }],
        stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "valid-inventory", name: "list_tools", input: { query: "console_list_workflows" } }],
        stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "unloaded-list", name: "console_list_workflows", input: {} }],
        stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "load-list", name: "load_tool", input: { names: ["console_list_workflows"] } }],
        stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "invalid-list", name: "console_list_workflows", input: { id: [] } }],
        stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "valid-list", name: "console_list_workflows", input: {} }],
        stopReason: "tool_use", durationMs: 1 },
      endTurn("Drafts listed."),
    ]), { implementation });
    const session = createConsoleSession({ runtime, role: "audit", refineObjective: false, workflowAuthoring: { list, save } });
    try {
      const outcome = await session.send("List available review drafts.");
      expect(outcome.stopReason).toBe("end_turn");
      expect(runtime.calls[0]?.tools.map(tool => tool.name)).not.toContain("console_list_workflows");
      expect(runtime.calls[2]?.tools.map(tool => tool.name)).not.toContain("console_list_workflows");
      expect(runtime.calls[4]?.tools.map(tool => tool.name)).toContain("console_list_workflows");
      expect(outcome.toolCalls[0]?.result).toMatchObject({ success: false, error: "Pi rejected the tool listing arguments." });
      expect(outcome.toolCalls[1]?.result.success).toBe(true);
      expect(JSON.stringify(outcome.toolCalls[1]?.result.output)).toContain("console_list_workflows");
      expect(outcome.toolCalls[2]?.result).toMatchObject({ success: false, error: 'Tool "console_list_workflows" is unavailable in this round.' });
      expect(outcome.toolCalls[3]?.result.success).toBe(true);
      expect(outcome.toolCalls.slice(4).map(item => item.result)).toEqual([
        expect.objectContaining({ success: false, error: "Pi rejected the workflow listing arguments." }),
        expect.objectContaining({ success: true, output: [expect.objectContaining({ id: saved.id })] }),
      ]);
      expect(list).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled();
    } finally { await session.cleanup(); }
  });

  it("does not advertise authoring tools without a caller-owned draft store", async () => {
    const runtime = new ScriptedRuntime([endTurn("Ready.")]);
    const session = createConsoleSession({ runtime });
    try {
      await session.send("Hello.");
      expect(runtime.calls[0]?.tools.some(tool => tool.name.startsWith("console_save_workflow") || tool.name === "console_list_workflows")).toBe(false);
      expect(runtime.calls[0]?.system).not.toContain("console_save_workflow");
    } finally { await session.cleanup(); }
  });

  it("rejects executable or unbounded draft payloads before storage", async () => {
    const save = vi.fn((_input: SecurityWorkflowInput) => saved);
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "load-draft", name: "load_tool", input: { names: ["console_save_workflow"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "invalid-draft", name: "console_save_workflow", input: { ...input, command: "execute shell", schedule: "every minute" } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "oversized-draft", name: "console_save_workflow", input: { ...input, instructions: "x".repeat(16_001) } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "wrong-stage", name: "console_save_workflow", input: { ...input, nodes: input.nodes.map(node => node.type === "trigger" ? { ...node, execution: { instructions: "Execute this trigger" } } : node) } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("No draft saved."),
    ]);
    const session = createConsoleSession({ runtime, workflowAuthoring: { list: () => [], save } });
    try {
      await session.send("Draft a workflow.");
      expect(save).not.toHaveBeenCalled();
      const result = runtime.calls[2]?.messages.flatMap(message => message.content)
        .find(block => block.type === "tool_result" && block.tool_use_id === "invalid-draft");
      expect(result && "is_error" in result ? result.is_error : false).toBe(true);
    } finally { await session.cleanup(); }
  });
});

it.each([true, false])("restores an OpenAI client without changing scoped question scheduling (%s)", async allowed => {
  const selected = createNativeApiRuntime({ type: "api", timeout: 1000, provider: "openai", model: "gpt-6-luna",
    apiKey: "fixture-key", env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" } });
  const binding = selected.exportPrivateWorkerBinding();
  const runtime = runtimeFromPrivateWorkerBinding(binding);
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const session = createConsoleSession({ runtime, role: "review", refineObjective: false,
    tools: [askOperatorToolDefinitions.ask_operator!],
    ...(allowed ? { askOperator: async request => ({ requestId: request.requestId, answers: [] }) } : {}) });
  try {
    vi.spyOn(runtime, "executeNative").mockResolvedValue(endTurn("Reviewed."));
    expect((await session.send("Review the saved notes.")).stopReason).toBe("end_turn");
    expect(scheduler).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(runtime.connectionIdentity()).toBe(binding.identity);
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it.each([
  { listSource: "fixed", scoped: true },
  { listSource: "host callback", scoped: true },
  { listSource: "host callback", scoped: false },
])("schedules approved defensive skill loading ($listSource, scoped=$scoped) through Pi across restore", async ({ listSource, scoped }) => {
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", name: "load_skill", id: "wrong-skill", input: { skill_id: "mcp-server-review" } }],
      stopReason: "tool_use", durationMs: 1 },
    { content: [{ type: "tool_use", name: "load_skill", id: "approved-skill", input: { skill_id: "web-server-config" } }],
      stopReason: "tool_use", durationMs: 1 },
    endTurn("Review scope loaded."),
  ]);
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const dispatch = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "dispatchPiReviewTool");
  let allowedSkillIds = ["web-server-config"];
  const discovery = () => ({ homeDir: null, allowedSkillIds });
  const config = { role: "review" as const, refineObjective: false, ...(scoped ? { tools: [skillsToolDefinitions.load_skill!] } : {}),
    skillDiscoveryOptions: listSource === "fixed" ? discovery() : discovery };
  const session = createConsoleSession({ ...config, runtime });
  try {
    const outcome = await session.send("Load the approved web server configuration review.");
    expect(outcome.toolCalls.map(entry => entry.result.success)).toEqual([false, true]);
    expect(runtime.calls[0]?.tools.filter(tool => tool.name === "load_skill")).toEqual([
      expect.objectContaining({ input_schema: expect.objectContaining({
        properties: { skill_id: expect.objectContaining({ enum: ["web-server-config"] }) },
      }) }),
    ]);
    expect(outcome.toolCalls[0]?.result.error).toContain("skill allow-list");
    const checkpoint = session.exportCheckpoint();
    expect(checkpoint.sessionData.loadedSkills).toEqual(["web-server-config"]);
    if (listSource === "host callback") allowedSkillIds = [];
    const resumedRuntime = new ScriptedRuntime(listSource === "host callback" ? [
      { content: [{ type: "tool_use", name: "load_skill", id: "revoked-skill", input: { skill_id: "web-server-config" } }],
        stopReason: "tool_use", durationMs: 1 },
      endTurn("Continued."),
    ] : [endTurn("Continued.")]);
    const resumed = createConsoleSession({ ...config, runtime: resumedRuntime, initialCheckpoint: checkpoint });
    try {
      const resumedOutcome = await resumed.send("Summarize the review scope.");
      expect(resumedOutcome.stopReason).toBe("end_turn");
      if (listSource === "host callback") {
        expect(resumedOutcome.toolCalls[0]?.result).toMatchObject({ success: false, error: expect.stringContaining("skill allow-list") });
      } else expect(resumedOutcome.toolCalls).toEqual([]);
      expect(scheduler).toHaveBeenCalledTimes(scoped ? 2 : 0);
      expect(dispatch).toHaveBeenCalledTimes(scoped ? 0 : 3);
      expect(resumed.exportCheckpoint().sessionData.loadedSkills).toEqual(["web-server-config"]);
      const resumeTool = resumedRuntime.calls[0]?.tools.find(tool => tool.name === "load_skill");
      expect(resumeTool?.input_schema.properties).toEqual(listSource === "host callback"
        ? {} : { skill_id: expect.objectContaining({ enum: ["web-server-config"] }) });
    } finally { await resumed.cleanup(); }
  } finally { scheduler.mockRestore(); dispatch.mockRestore(); await session.cleanup(); }
});

it.each([false, true])("schedules an explicit skill selection without widening its schema (mixed catalog=%s)", async mixed => {
  const skill = "web-server-config";
  const tool = { ...skillsToolDefinitions.load_skill!, required: ["skill_id"],
    parameters: { skill_id: { ...skillsToolDefinitions.load_skill!.parameters.skill_id!, enum: [skill] } } };
  const runtime = new ScriptedRuntime([{
    content: [
      { type: "tool_use", name: "load_skill", id: "omitted", input: {} },
      { type: "tool_use", name: "load_skill", id: "unlisted", input: { skill_id: "mcp-server-review" } },
      { type: "tool_use", name: "load_skill", id: "listed", input: { skill_id: skill } },
    ], stopReason: "tool_use", durationMs: 1,
  }, endTurn("Reviewed.")]);
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const session = createConsoleSession({ runtime, role: "review", refineObjective: false,
    tools: [tool, ...(mixed ? [{ name: "bash", description: "Workspace shell",
      parameters: { command: { type: "string" as const, description: "Command" } } }] : [])],
    skillDiscoveryOptions: { homeDir: null, allowedSkillIds: [skill, "mcp-server-review"] },
  });
  try {
    const outcome = await session.send("Load the configured review reference.");
    expect(outcome.stopReason).toBe("end_turn");
    expect(runtime.calls[0]?.tools.find(item => item.name === "load_skill")?.input_schema).toMatchObject({
      required: ["skill_id"], properties: { skill_id: { enum: [skill] } },
    });
    expect(Object.fromEntries(outcome.toolCalls.map(({ call, result }) =>
      [call.arguments.skill_id ?? "omitted", result.success]))).toEqual({
      omitted: false, "mcp-server-review": false, [skill]: true,
    });
    expect(scheduler).toHaveBeenCalledTimes(mixed ? 0 : 1);
    expect(session.exportCheckpoint().sessionData.loadedSkills).toEqual([skill]);
    expect(session.exportCheckpoint().messages.at(-2)?.content).toMatchObject([
      { type: "tool_result", tool_use_id: "omitted", is_error: true },
      { type: "tool_result", tool_use_id: "unlisted", is_error: true },
      { type: "tool_result", tool_use_id: "listed" },
    ]);
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it("dispatches skill catalog browsing through Pi in a general defensive review", async () => {
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", name: "load_skill", id: "catalog", input: {} }],
      stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 40, outputTokens: 10 } },
    endTurn("Catalog reviewed."),
  ]);
  const dispatch = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "dispatchPiReviewTool");
  const session = createConsoleSession({ role: "review", refineObjective: false, runtime, skillDiscoveryOptions: { homeDir: null } });
  try {
    const outcome = await session.send("List the available review skills.");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(outcome.toolCalls[0]?.result).toMatchObject({ success: true, output: { skills: expect.any(Array) } });
    expect(outcome.budget.tokensUsed).toBe(50);
    const checkpoint = session.exportCheckpoint();
    expect(checkpoint.sessionData.loadedSkills ?? []).toEqual([]);
    expect(checkpoint.messages.flatMap(message => message.content).filter(block =>
      block.type === "tool_result" && block.tool_use_id === "catalog")).toHaveLength(1);
  } finally { dispatch.mockRestore(); await session.cleanup(); }
});

it("keeps the defensive Pi scheduler when the operator enables and disables web search", async () => {
  const query = "JSON Schema official documentation";
  const runtime = new ScriptedRuntime([
    endTurn("Scoped."),
    { content: [
      { type: "tool_use", id: "malformed-search", name: "web_search", input: { query: 123 } },
      { type: "tool_use", id: "valid-search", name: "web_search", input: { query } },
    ], stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 25, outputTokens: 8 } },
    endTurn("Search denied."),
    endTurn("Scoped again."),
  ]);
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const approveTool = vi.fn(async () => false);
  const config = { runtime, role: "review" as const, refineObjective: false, webSearchEnabled: false,
    tools: [reconToolDefinitions.web_search!], approvals: "ask" as const, approveTool };
  const session = createConsoleSession(config);
  try {
    expect(await session.send("Summarize the supplied context.")).toMatchObject({ stopReason: "end_turn" });
    session.setWebSearchEnabled(true);
    const searched = await session.send("Find JSON Schema documentation.");
    expect(searched).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 8 } });
    expect(searched.toolCalls.map(({ result }) => result.success)).toEqual([false, false]);
    expect(searched.toolCalls[0]?.result.error).toBe("Pi rejected the web search arguments.");
    expect(approveTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "web_search", arguments: { query } }), expect.anything());
    session.setWebSearchEnabled(false);
    expect(await session.send("Finish the source summary.")).toMatchObject({ stopReason: "end_turn" });
    expect(scheduler).toHaveBeenCalledTimes(3);
    expect(runtime.calls.map(call => call.tools.map(tool => tool.name))).toEqual([[], ["web_search"], ["web_search"], []]);
    expect(session.exportCheckpoint().messages.flatMap(message => message.content)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_result", tool_use_id: "malformed-search", is_error: true }),
      expect.objectContaining({ type: "tool_result", tool_use_id: "valid-search", is_error: true }),
    ]));
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it("retains an approved Pi web search result across console restore without a second search", async () => {
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const parallel = await import("../agent/tools/web-search-parallel.js");
  const query = "JSON Schema official documentation";
  const result = { title: "JSON Schema", url: "https://json-schema.org/", snippet: "Fixture documentation." };
  const search = vi.spyOn(parallel, "searchParallel").mockResolvedValue({ ok: true, results: [result] });
  const scopedFetch = vi.spyOn(http, "fetchScoped").mockRejectedValue(new Error("Unexpected network request in fixture."));
  vi.stubEnv("ZERO_WEB_SEARCH_PROVIDER", "parallel");
  vi.stubEnv("ZERO_ENTERPRISE", undefined);
  const approval = vi.fn(async () => true);
  const config = { role: "review" as const, refineObjective: false, approvals: "ask" as const, approveTool: approval,
    tools: [reconToolDefinitions.web_search!] };
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "docs-search", name: "web_search", input: { query } }], stopReason: "tool_use", durationMs: 1 },
    endTurn("Found the documentation."),
  ]);
  const session = createConsoleSession({ ...config, runtime, webSearchEnabled: true });
  try {
    const response = await session.send("Find the JSON Schema documentation.");
    expect(response.toolCalls[0]?.result).toMatchObject({ success: true, output: { results: [result] } });
    expect(approval).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledExactlyOnceWith(query, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const checkpoint = session.exportCheckpoint();
    await session.cleanup();
    const resumedRuntime = new ScriptedRuntime([endTurn("Used the saved documentation.")]);
    const resumed = createConsoleSession({ ...config, runtime: resumedRuntime, initialCheckpoint: checkpoint });
    try {
      expect((await resumed.send("Use the saved documentation.")).stopReason).toBe("end_turn");
      const history = resumedRuntime.calls[0]?.messages.flatMap(message => message.content);
      expect(history?.filter(block => block.type === "tool_result" && block.tool_use_id === "docs-search")).toEqual([
        expect.objectContaining({ content: expect.stringContaining(result.url), is_error: false }),
      ]);
      expect(resumedRuntime.calls[0]?.tools.map(tool => tool.name)).toEqual(["web_search"]);
      expect(scheduler).toHaveBeenCalledTimes(2);
      expect(search).toHaveBeenCalledOnce();
      expect(scopedFetch).not.toHaveBeenCalled();
    } finally {
      await resumed.cleanup();
    }
  } finally {
    vi.unstubAllEnvs();
    scopedFetch.mockRestore();
    search.mockRestore();
    scheduler.mockRestore();
    await session.cleanup();
  }
});

it("uses the Pi scheduler with no callable tools for finding impact analysis", async () => {
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", name: "read_conversation", id: "unadvertised", input: { session_id: "outside" } }],
      stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 9, outputTokens: 2 } },
    endTurn("Only the supplied evidence was assessed."),
  ]);
  const read = vi.fn(async () => ({ messages: [] }));
  const invoke = vi.fn(async () => ({}));
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const session = createConsoleSession({ runtime, role: "audit", analysisOnly: true, webSearchEnabled: true,
    conversationHistory: { read, list: async () => [] }, workflowLifecycle: { invoke }, refineObjective: false });
  try {
    expect(await session.send("Explain the retained evidence.", undefined, { generateTitle: true })).toMatchObject({
      stopReason: "error", toolCalls: [], usage: { inputTokens: 9, outputTokens: 2 },
    });
    expect(await session.send("Summarize the available context.")).toMatchObject({ stopReason: "end_turn" });
    expect(runtime.calls.map(call => call.tools)).toEqual([[], []]);
    expect(scheduler).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(session.exportCheckpoint().role).toBe("report");
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it("keeps restored finding-impact reviews tool free even when a generic report host offers tools", async () => {
  const initial = createConsoleSession({ runtime: new ScriptedRuntime([endTurn("Stored impact analysis.")]), analysisOnly: true });
  let checkpoint: ReturnType<typeof initial.exportCheckpoint>;
  try {
    await initial.send("Assess the supplied evidence.");
    checkpoint = JSON.parse(JSON.stringify(initial.exportCheckpoint()));
    expect(checkpoint).toMatchObject({ role: "report", analysisOnly: true, webSearchEnabled: false });
  } finally { await initial.cleanup(); }

  const read = vi.fn(async () => ({ messages: [] }));
  const invoke = vi.fn(async () => ({}));
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", name: "read_conversation", id: "unadvertised-resume", input: { session_id: "outside" } }],
      stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 13, outputTokens: 3 } },
    endTurn("Continued using the existing evidence."),
  ]);
  const config = { runtime, initialCheckpoint: checkpoint, webSearchEnabled: true,
    conversationHistory: { read, list: async () => [] }, workflowLifecycle: { invoke } };
  const restored = createConsoleSession(config);
  try {
    expect(() => restored.setWebSearchEnabled?.(true)).toThrow(/unavailable/);
    expect(await restored.send("Continue the review.", undefined, { generateTitle: true })).toMatchObject({
      stopReason: "error", toolCalls: [], usage: { inputTokens: 13, outputTokens: 3 },
    });
    expect(await restored.send("Use the available analysis.")).toMatchObject({ stopReason: "end_turn" });
    expect(runtime.calls.map(call => call.tools)).toEqual([[], []]);
    expect(runtime.calls[0]?.messages.flatMap(message => message.content)).toContainEqual({ type: "text", text: "Stored impact analysis." });
    expect(scheduler).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(restored.exportCheckpoint()).toMatchObject({ analysisOnly: true, webSearchEnabled: false });
  } finally { scheduler.mockRestore(); await restored.cleanup(); }
});

describe("caller-owned workflow lifecycle tools", () => {
  it.each([
    { approvals: "ask", scoped: true },
    { approvals: "auto", scoped: true },
    { approvals: "ask", scoped: false },
    { approvals: "auto", scoped: false },
  ] as const)("uses Pi and retains findings with $approvals approvals (scoped=$scoped)", async ({ approvals, scoped }) => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "finding-1", name: "finding",
        input: { title: "Retention policy requires review", description: "The static retention configuration specifies no expiration.",
          severity: "medium", category: "other-fixture-retention-classification" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Review recorded."),
    ]);
    const approveTool = vi.fn(async () => true);
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const dispatch = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "dispatchPiReviewTool");
    const session = createConsoleSession({ runtime, role: "review",
      ...(scoped ? { tools: [findingsToolDefinitions.finding!] } : {}),
      approvals, approveTool, refineObjective: false });
    try {
      const outcome = await session.send("Record the static retention finding.");
      expect(scheduler).toHaveBeenCalledTimes(scoped ? 1 : 0);
      expect(dispatch).toHaveBeenCalledTimes(scoped ? 0 : 1);
      expect(approveTool).toHaveBeenCalledTimes(approvals === "ask" ? 1 : 0);
      expect(outcome.stopReason).toBe("end_turn");
      expect(runtime.calls[0]?.system).toContain("corroborate findings with source and existing evidence");
      expect(runtime.calls[0]?.system).not.toContain("execute a minimal PoC");
      expect(outcome.toolCalls[0]?.result, JSON.stringify(outcome.toolCalls[0]?.result)).toMatchObject({ success: true });
      if (approvals === "auto") {
        expect(outcome.toolCalls[0]?.result.output).toMatchObject({
          verification_workflow: { source_status: "not_checked", replay_status: "not_run",
            instruction: "This finding was saved. Report the recorded verification status and any missing evidence." },
        });
        expect(JSON.stringify(runtime.calls[1]?.messages)).toContain("not_run");
      }
      expect(session.exportCheckpoint().sessionData.findings).toMatchObject([{ title: "Retention policy requires review", category: "other", categoryLabel: "other-fixture-retention-classification" }]);
    } finally { scheduler.mockRestore(); dispatch.mockRestore(); await session.cleanup(); }
  });

  it.each([true, false])("rejects malformed finding identities and lines before approval (scoped=%s)", async scoped => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "invalid-location", name: "finding", input: {
        title: "Retention policy requires review", severity: "medium", category: "misconfiguration",
        source_path: "policy.ts", source_start_line: "2", source_end_line: 2,
      } }, { type: "tool_use", id: "invalid-finding-id", name: "finding", input: {
        id: 123, status: "false-positive", title: "This was meant to be an update", severity: "medium", category: "misconfiguration",
      } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Review complete."),
    ]);
    const approveTool = vi.fn(async () => true);
    const session = createConsoleSession({ runtime, role: "review",
      ...(scoped ? { tools: [findingsToolDefinitions.finding!] } : {}),
      approvals: "ask", approveTool, refineObjective: false });
    try {
      const outcome = await session.send("Review the retention policy.");
      expect(approveTool).not.toHaveBeenCalled();
      expect(outcome.toolCalls.map(call => call.result)).toMatchObject([
        { success: false, error: "Pi rejected the finding save arguments." },
        { success: false, error: "Pi rejected the finding save arguments." },
      ]);
      expect(session.exportCheckpoint().sessionData.findings).toHaveLength(0);
    } finally { await session.cleanup(); }
  });

  it.each([
    { scoped: true, duringApproval: true },
    { scoped: false, duringApproval: true },
    { scoped: true, duringApproval: false },
    { scoped: false, duringApproval: false },
  ])("pairs a cancelled Pi finding save without replay (scoped=$scoped, during approval=$duringApproval)", async ({ scoped, duringApproval }) => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "cancelled-finding", name: "finding",
        input: { title: "Retention configuration", description: "The fixture omits a retention limit.",
          severity: "medium", category: "security-misconfiguration" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Continued the review."),
    ]);
    const waiting = Promise.withResolvers<void>();
    const decision = Promise.withResolvers<boolean>();
    const approveTool = vi.fn(() => {
      waiting.resolve();
      return decision.promise;
    });
    const config = { runtime, role: "review" as const, ...(scoped ? { tools: [findingsToolDefinitions.finding!] } : {}),
      approvals: "ask" as const, approveTool, refineObjective: false };
    const session = createConsoleSession(config);
    const controller = new AbortController();
    try {
      const turn = session.send("Record the finding.",
        duringApproval ? undefined : { onToolStart: () => controller.abort() }, { signal: controller.signal });
      if (duringApproval) {
        await waiting.promise;
        controller.abort();
      }
      expect((await turn).stopReason).toBe("cancelled");
      decision.resolve(true);
      const checkpoint = session.exportCheckpoint();
      expect(checkpoint.sessionData.findings).toEqual([]);
      expect(checkpoint.messages.at(-1)?.content).toEqual([
        expect.objectContaining({ type: "tool_result", tool_use_id: "cancelled-finding", is_error: true }),
      ]);
      const resumed = createConsoleSession({ ...config, initialCheckpoint: checkpoint });
      try {
        expect((await resumed.send("Continue reviewing.")).stopReason).toBe("end_turn");
        expect(resumed.exportCheckpoint().sessionData.findings).toEqual([]);
        expect(approveTool).toHaveBeenCalledTimes(duringApproval ? 1 : 0);
        expect(runtime.calls).toHaveLength(2);
      } finally { await resumed.cleanup(); }
    } finally { decision.resolve(false); await session.cleanup(); }
  });

  it.each(["injected", "explicit", "with search"] as const)("schedules deferred workflow reads and rejects mutation (%s)", async mode => {
    const { listToolsDef, loadToolDef } = await import("../agent/deferred-tools.js");
    const invoke = vi.fn(async () => ({ results: [] }));
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "mixed-load", name: "load_tool", input: { names: ["get_run_results", "start_run"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "load", name: "load_tool", input: { names: ["get_run_results"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "result", name: "get_run_results", input: { runId: "owned" } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "invalid-result", name: "get_run_results", input: { limit: 101 } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "coerced-result", name: "get_run_results", input: { runId: "owned", cursor: "2" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Owned results reviewed."),
      { content: [{ type: "tool_use", id: "mutation", name: "start_run", input: { target: "/fixture" } }], stopReason: "tool_use", durationMs: 1 },
    ]);
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const tools = mode === "explicit" ? [listToolsDef, loadToolDef]
      : mode === "with search" ? [reconToolDefinitions.web_search!] : [];
    const config = { runtime, role: "report" as const, tools, webSearchEnabled: mode === "with search",
      refineObjective: false, workflowLifecycle: { readOnly: true as const, invoke } };
    const session = createConsoleSession(config);
    try {
      const outcome = await session.send("Review the saved results.");
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.toolCalls.map(entry => entry.result.success)).toEqual([false, true, true, false, false]);
      for (const name of ["list_tools", "load_tool"]) {
        expect(runtime.calls[0]?.tools.filter(tool => tool.name === name)).toHaveLength(1);
      }
      expect(outcome.toolCalls.slice(3).map(entry => entry.result.error)).toEqual([
        "Pi rejected the workflow lookup arguments.",
        "Pi rejected the workflow lookup arguments.",
      ]);
      expect(runtime.calls[4]?.messages.at(-1)?.content).toEqual([
        expect.objectContaining({ type: "tool_result", tool_use_id: "invalid-result", is_error: true }),
      ]);
      expect(runtime.calls[5]?.messages.at(-1)?.content).toEqual([
        expect.objectContaining({ type: "tool_result", tool_use_id: "coerced-result", is_error: true }),
      ]);
      expect(scheduler).toHaveBeenCalledOnce();
      expect(runtime.calls[0]?.tools.find(tool => tool.name === "load_tool")?.input_schema)
        .toMatchObject({ additionalProperties: false, properties: { names: {
          minItems: 1, uniqueItems: true, items: { enum: expect.arrayContaining(["get_run_results"]) },
        } } });
      expect(runtime.calls[1]?.tools.map(tool => tool.name)).not.toContain("get_run_results");
      expect(runtime.calls[0]?.tools.map(tool => tool.name)).not.toContain("get_run_results");
      expect(runtime.calls[2]?.tools.find(tool => tool.name === "get_run_results")?.input_schema)
        .toMatchObject({ required: ["runId"], properties: { limit: { type: "integer", maximum: 100 } } });
      expect(runtime.calls.every(call => call.tools.every(tool => tool.name !== "start_run"))).toBe(true);
      expect((await session.send("Continue the review.")).stopReason).toBe("error");
      expect(invoke).toHaveBeenCalledExactlyOnceWith("get_run_results", { runId: "owned" });
      const resumedRuntime = new ScriptedRuntime([endTurn("Saved review continued.")]);
      const resumed = createConsoleSession({ runtime: resumedRuntime, role: "report", tools: [],
        refineObjective: false, initialCheckpoint: session.exportCheckpoint(), workflowLifecycle: { readOnly: true, invoke } });
      try {
        expect(await resumed.send("Summarize the saved review.")).toMatchObject({ stopReason: "end_turn" });
        expect(resumedRuntime.calls[0]?.tools.some(tool => tool.name === "get_run_results")).toBe(true);
        expect(resumedRuntime.calls[0]?.tools.some(tool => tool.name === "start_run")).toBe(false);
        expect(invoke).toHaveBeenCalledOnce();
        expect(scheduler).toHaveBeenCalledTimes(3);
      } finally { await resumed.cleanup(); }
    } finally { scheduler.mockRestore(); await session.cleanup(); }
  });

  it.each([true, false])("uses the canonical Pi schema for an explicit workflow lookup (readOnly=%s)", async readOnly => {
    const invoke = vi.fn(async () => ({ id: "owned" }));
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "invalid-limit", name: "get_run_results", input: { runId: "owned", limit: 101 } }],
        stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "lookup", name: "get_run_results", input: { runId: "owned", limit: 25 } }],
        stopReason: "tool_use", durationMs: 1 },
      endTurn("Reviewed."),
    ]);
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const session = createConsoleSession({ runtime, role: "report", refineObjective: false,
      workflowLifecycle: { ...(readOnly ? { readOnly: true as const } : {}), invoke },
      tools: [{ name: "get_run_results", description: "Read a saved run.",
        parameters: { runId: { type: "string", description: "Run ID" }, limit: { type: "integer", description: "Page size" } }, required: ["runId"] }],
    });
    try {
      const outcome = await session.send("Review the run.");
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.toolCalls.map(entry => entry.result.success)).toEqual([false, true]);
      expect(scheduler).toHaveBeenCalledTimes(readOnly ? 1 : 0);
      expect(invoke).toHaveBeenCalledExactlyOnceWith("get_run_results", { runId: "owned", limit: 25 });
      const advertised = runtime.calls[0]?.tools.filter(tool => tool.name === "get_run_results");
      expect(advertised).toHaveLength(1);
      expect(advertised?.[0]?.input_schema).toMatchObject({ required: ["runId"], properties: { limit: { maximum: 100 } } });
      if (readOnly) {
        expect(runtime.calls[0]?.tools.find(tool => tool.name === "load_tool")?.input_schema)
          .toMatchObject({ properties: { names: { items: { enum: expect.not.arrayContaining(["get_run_results"]) } } } });
      }
    } finally { scheduler.mockRestore(); await session.cleanup(); }
  });

  it("does not dispatch a deferred lookup in the same provider response that loads it", async () => {
    const invoke = vi.fn(async () => ({ results: [] }));
    const runtime = new ScriptedRuntime([{
      content: [
        { type: "tool_use", id: "load-first", name: "load_tool", input: { names: ["get_run_results"] } },
        { type: "tool_use", id: "not-yet-visible", name: "get_run_results", input: { runId: "owned" } },
      ], stopReason: "tool_use", durationMs: 1,
    }, endTurn("Done.")]);
    const session = createConsoleSession({ runtime, role: "report", tools: [], refineObjective: false,
      workflowLifecycle: { readOnly: true, invoke } });
    try {
      expect(await session.send("Review the saved run.")).toMatchObject({
        stopReason: "error", error: "The provider returned tool calls outside the console turn contract.",
      });
      expect(await session.send("Continue the review.")).toMatchObject({ stopReason: "end_turn" });
      expect(runtime.calls.every(call => !call.tools.some(tool => tool.name === "get_run_results"))).toBe(true);
      expect(invoke).not.toHaveBeenCalled();
    } finally { await session.cleanup(); }
  });

  it("validates passive results lookups with Pi and dispatches exact arguments through the host", async () => {
    const invoke = vi.fn(async () => ({ results: [], cursor: 2 }));
    const runtime = Object.assign(new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "load-invalid", name: "load_tool",
        input: { names: ["get_run_results"], scope: "other-account" } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "load-results", name: "load_tool",
        input: { names: ["get_run_results"] } },
      { type: "tool_use", id: "same-round-read", name: "get_run_results",
        input: { runId: "owned-run" } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "wrong-cursor", name: "get_run_results",
        input: { runId: "owned-run", cursor: "2" } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "past-limit", name: "get_run_results",
        input: { runId: "owned-run", limit: 101 } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "read-results", name: "get_run_results",
        input: { runId: "owned-run", cursor: 2, limit: 10 } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("Reviewed the owned results."),
    ]), { implementation: "pi-ai" as const });
    const session = createConsoleSession({ runtime, role: "report", refineObjective: false, workflowLifecycle: { invoke } });
    try {
      const outcome = await session.send("Read the workflow results.");
      expect(invoke).toHaveBeenCalledExactlyOnceWith("get_run_results", { runId: "owned-run", cursor: 2, limit: 10 });
      expect(runtime.calls[0]?.tools.map(tool => tool.name)).not.toContain("get_run_results");
      expect(runtime.calls[1]?.tools.map(tool => tool.name)).not.toContain("get_run_results");
      expect(runtime.calls[2]?.tools.map(tool => tool.name)).toContain("get_run_results");
      expect(outcome.toolCalls[0]?.result.error).toBe("Pi rejected the workflow tool loading arguments.");
      expect(outcome.toolCalls.map(({ result }) => result.success)).toEqual([false, true, false, false, false, true]);
      expect(outcome.toolCalls[2]?.result.error).toBe('Tool "get_run_results" is unavailable in this round.');
      expect(outcome.stopReason).toBe("end_turn");
    } finally { await session.cleanup(); }
  });

  it("dispatches discovery and queued launch without starting a scan inside the turn", async () => {
    const invoke = vi.fn(async (name: string) => name === "list_templates" ? [{ id: "repository-review", revision: 1 }] : { requestId: "queued-1", status: "queued" });
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "load-workflow-tools", name: "load_tool", input: { names: ["list_templates", "start_run"] } }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "templates-1", name: "list_templates", input: {} }], stopReason: "tool_use", durationMs: 1 },
      { content: [{ type: "tool_use", id: "launch-1", name: "start_run", input: { templateId: "repository-review", target: "/fixture" } }], stopReason: "tool_use", durationMs: 1 },
      endTurn("The workflow is queued for launch approval after this turn."),
    ]);
    const session = createConsoleSession({ runtime, refineObjective: false, workflowLifecycle: { invoke } });
    try {
      await session.send("Run the repository review workflow");
      expect(invoke).toHaveBeenCalledWith("list_templates", {});
      expect(invoke).toHaveBeenCalledWith("start_run", { templateId: "repository-review", target: "/fixture" });
      expect(session.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["list_templates", "start_run", "get_run", "get_run_results", "cancel_run"]));
      expect(runtime.calls[0]!.tools.map(tool => tool.name)).not.toContain("start_run");
      expect(runtime.calls[0]!.system).toContain("queued requestId");
      const result = runtime.calls[3]!.messages.flatMap(message => message.content).find(block => block.type === "tool_result" && block.tool_use_id === "launch-1");
      expect(result && "content" in result ? result.content : "").toContain('"status":"queued"');
    } finally { await session.cleanup(); }
  });
});

describe("console planner reconnect", () => {
  const disconnected: NativeRuntimeResult = { content: [], stopReason: "error", durationMs: 0,
    error: "OpenRouter API error: OpenRouter transport failure [ECONNRESET]: The connection closed before a complete response was received. Request outcome may be unknown. Automatic replay is disabled" };

  it("retains completed tools exactly once across an unknown-outcome reconnect", async () => {
    const runtime = new ScriptedRuntime([
      { content: [{ type: "tool_use", id: "saved-plan", name: "read_conversation", input: { session_id: "fixture" } }], stopReason: "tool_use", durationMs: 0, usage: { inputTokens: 2, outputTokens: 1 } },
      disconnected, { ...endTurn("Finished from retained results"), usage: { inputTokens: 3, outputTokens: 1 } },
    ]);
    const history = { list: vi.fn(async () => []), read: vi.fn(async () => ({ messages: [] })) };
    const session = createConsoleSession({ runtime, role: "discovery", conversationHistory: history, refineObjective: false });
    const starts = vi.fn(); const usage = vi.fn(); const notice = vi.fn();
    try {
      const result = await session.send("Review", { onToolStart: starts, onUsage: usage, onNotice: notice });
      expect(result.stopReason).toBe("end_turn");
      expect(starts).toHaveBeenCalledTimes(1);
      expect(history.read).toHaveBeenCalledOnce();
      expect(runtime.calls).toHaveLength(3);
      expect(runtime.calls[2].messages).toEqual(runtime.calls[1].messages);
      expect(JSON.stringify(runtime.calls[2].messages)).toContain("saved-plan");
      expect(usage.mock.calls.filter(([value]) => value.kind === "planner" && value.usageUnavailable === true)).toHaveLength(1);
      expect(notice).toHaveBeenCalledWith("Connection interrupted; reconnecting…");
    } finally { await session.cleanup(); }
  });

  it.each([true, false].flatMap(scoped => [true, false].flatMap(hasReceipt =>
    [true, false].map(thrown => ({ scoped, hasReceipt, thrown }))),
  ))("requires a reconnect receipt (scoped=$scoped, receipt=$hasReceipt, thrown=$thrown)", async ({ scoped, hasReceipt, thrown }) => {
    const runtime = Object.assign(new ScriptedRuntime([{
      content: [{ type: "tool_use", id: "saved-read", name: "read_conversation", input: { session_id: "fixture" } }],
      stopReason: "tool_use", durationMs: 1,
    }, { ...disconnected, ...(hasReceipt ? { usage: { inputTokens: 2, outputTokens: 1 } } : {}) },
    endTurn("Finished from retained results.")]), { implementation: "pi-ai" as const });
    if (thrown) {
      const execute = runtime.executeNative.bind(runtime);
      runtime.executeNative = async (...args) => {
        const result = await execute(...args);
        if (result.error === disconnected.error) {
          if (result.usage) args[3]?.onUsage?.(result.usage);
          throw new Error(result.error);
        }
        return result;
      };
    }
    const history = { list: vi.fn(async () => []), read: vi.fn(async () => ({ messages: [] })) };
    const session = createConsoleSession({ runtime, role: "review", ...(scoped ? { tools: [] } : {}), conversationHistory: history, refineObjective: false });
    try {
      const result = await session.send("Read the saved context and summarize it.");
      expect(result.stopReason).toBe(hasReceipt ? "end_turn" : "error");
      expect(history.read).toHaveBeenCalledOnce();
      expect(runtime.calls).toHaveLength(hasReceipt ? 3 : 2);
      if (hasReceipt) {
        expect(runtime.calls[2]?.messages).toEqual(runtime.calls[1]?.messages);
        expect(result.usage).toEqual({ inputTokens: 2, outputTokens: 1 });
      }
    } finally { await session.cleanup(); }
  });

  it.each([false, true])("does not attribute planner preparation errors to provider spend (scoped=%s)", async scoped => {
    const runtime = new ScriptedRuntime([endTurn("Unexpected provider request.")]);
    const session = createConsoleSession({ runtime, role: "review", ...(scoped ? { tools: [] } : {}), refineObjective: false });
    const onUsage = vi.fn();
    const onNotice = vi.fn();
    try {
      const result = await session.send("Review the fixture.", { onUsage, onNotice,
        onPlannerTranscript() { throw new Error(disconnected.error); },
      });
      expect(result).toMatchObject({ stopReason: "error", error: disconnected.error, usage: { inputTokens: 0, outputTokens: 0 } });
      expect(runtime.calls).toHaveLength(0);
      expect(onUsage).not.toHaveBeenCalled();
      expect(onNotice).not.toHaveBeenCalledWith("Connection interrupted; reconnecting…");
    } finally { await session.cleanup(); }
  });

  it.each([false, true])("stops a billed disconnect at the exhausted allowance before waiting (scoped=%s)", async scoped => {
    const runtime = new ScriptedRuntime([{ ...disconnected, usage: { inputTokens: 999_999, outputTokens: 1 } }]);
    const notice = vi.fn();
    const session = createConsoleSession({ runtime, role: "review", ...(scoped ? { tools: [] } : {}),
      refineObjective: false, maxTurnTokens: 1_000_000 });
    try {
      expect(await session.send("Review the fixture.", { onNotice: notice })).toMatchObject({
        stopReason: "max_turn_tokens", budget: { tokensUsed: 1_000_000 }, usage: { inputTokens: 999_999, outputTokens: 1 },
      });
      expect(runtime.calls).toHaveLength(1);
      expect(notice).not.toHaveBeenCalledWith("Connection interrupted; reconnecting…");
    } finally { await session.cleanup(); }
  });

  it.each([false, true])("caps metered reconnects at the configured limit for one defensive turn (scoped=%s)", async scoped => {
    const charged = { ...disconnected, usage: { inputTokens: 2, outputTokens: 1 } };
    const runtime = new ScriptedRuntime([...Array.from({ length: MAX_PLANNER_RECONNECTS + 1 }, () => charged), endTurn("Unexpected extra round.")]);
    const notice = vi.fn(() => {
      // Let the retry install its timer before advancing the clock.
      queueMicrotask(() => vi.advanceTimersByTime(30_000));
    });
    const session = createConsoleSession({ runtime, role: "review", ...(scoped ? { tools: [] } : {}), refineObjective: false });
    try {
      vi.useFakeTimers();
      expect(await session.send("Review the fixture.", { onNotice: notice })).toMatchObject({
        stopReason: "error", usage: { inputTokens: 2 * (MAX_PLANNER_RECONNECTS + 1), outputTokens: MAX_PLANNER_RECONNECTS + 1 },
      });
      expect(runtime.calls).toHaveLength(MAX_PLANNER_RECONNECTS + 1);
      expect(notice).toHaveBeenCalledTimes(MAX_PLANNER_RECONNECTS);
    } finally {
      vi.useRealTimers();
      await session.cleanup();
    }
  });

  it("reconnects a thrown socket failure without committing incomplete function calls", async () => {
    const runtime = new ScriptedRuntime([endTurn("Recovered")]);
    const execute = runtime.executeNative.bind(runtime);
    let calls = 0;
    runtime.executeNative = async (...args) => {
      if (++calls === 1) {
        args[3]?.onUsage?.({ inputTokens: 2, outputTokens: 1 });
        throw new Error(disconnected.error);
      }
      return execute(...args);
    };
    const session = createConsoleSession({ runtime, refineObjective: false });
    const starts = vi.fn();
    try {
      const result = await session.send("Review", { onToolStart: starts });
      expect(result.stopReason).toBe("end_turn");
      expect(calls).toBe(2);
      expect(starts).not.toHaveBeenCalled();
      expect(session.messages.filter(message => message.role === "assistant")).toHaveLength(1);
    } finally { await session.cleanup(); }
  });

  it("discards partial tools attached to an interrupted inference result", async () => {
    const runtime = new ScriptedRuntime([{ ...disconnected, usage: { inputTokens: 2, outputTokens: 1 },
      content: [{ type: "tool_use", id: "incomplete", name: "update_todos", input: { todos: [] } }] }, endTurn("Recovered")]);
    const session = createConsoleSession({ runtime, refineObjective: false });
    const starts = vi.fn();
    try {
      const result = await session.send("Review", { onToolStart: starts });
      expect(result.stopReason).toBe("end_turn");
      expect(starts).not.toHaveBeenCalled();
      expect(JSON.stringify(runtime.calls[1].messages)).not.toContain("incomplete");
    } finally { await session.cleanup(); }
  });

  it("stops reconnect backoff immediately on operator cancellation", async () => {
    const runtime = new ScriptedRuntime([{ ...disconnected, usage: { inputTokens: 2, outputTokens: 1 } }]);
    const controller = new AbortController();
    const session = createConsoleSession({ runtime, refineObjective: false });
    try {
      const result = await session.send("Review", { onNotice: () => controller.abort() }, { signal: controller.signal });
      expect(result.stopReason).toBe("cancelled");
      expect(runtime.calls).toHaveLength(1);
    } finally { await session.cleanup(); }
  });

  it.each(["Unknown tool effect; ECONNRESET", "Harness ECONNRESET", "Request outcome may be unknown. Automatic replay is disabled", "OpenRouter API error 401 unauthorized", "OpenRouter API error 400: body mentions ECONNRESET", "OpenRouter transport failure [unknown]: authentication initialization failed", "HTTP 400 ECONNRESET"])("does not retry unrelated failure %s", async error => {
    const runtime = new ScriptedRuntime([{ ...disconnected, error }]);
    const session = createConsoleSession({ runtime, refineObjective: false });
    try { expect((await session.send("Review")).stopReason).toBe("error"); expect(runtime.calls).toHaveLength(1); }
    finally { await session.cleanup(); }
  });

  it("fails closed when unknown usage cannot be admitted to an explicit allowance", async () => {
    const runtime = new ScriptedRuntime([disconnected]);
    const session = createConsoleSession({ runtime, refineObjective: false, maxTurnTokens: 1_000_000 });
    try {
      const result = await session.send("Review");
      expect(result.stopReason).toBe("error");
      expect(result.error).toContain("Usage for the disconnected planner request is unknown");
      expect(runtime.calls).toHaveLength(1);
    } finally { await session.cleanup(); }
  });

  it("recovers after two consecutive transport failures within the retry budget", async () => {
    vi.useFakeTimers();
    try {
      const runtime = new ScriptedRuntime([
        { ...disconnected, usage: { inputTokens: 0, outputTokens: 0 } },
        { ...disconnected, usage: { inputTokens: 0, outputTokens: 0 } },
        { ...endTurn("Recovered after two drops"), usage: { inputTokens: 4, outputTokens: 2 } },
      ]);
      const session = createConsoleSession({ runtime, refineObjective: false });
      const notice = vi.fn();
      try {
        const pending = session.send("Review", { onNotice: notice });
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.stopReason).toBe("end_turn");
        expect(result.assistantText).toBe("Recovered after two drops");
        expect(runtime.calls).toHaveLength(3);
        expect(notice).toHaveBeenCalledTimes(2);
      } finally { await session.cleanup(); }
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates after exhausting MAX_PLANNER_RECONNECTS, propagates the error, and allows subsequent sends", async () => {
    vi.useFakeTimers();
    try {
      const runtime = new ScriptedRuntime([
        ...Array.from({ length: MAX_PLANNER_RECONNECTS + 2 }, () => ({ ...disconnected, usage: { inputTokens: 0, outputTokens: 0 } })),
        endTurn("Follow-up succeeded"),
      ]);
      const session = createConsoleSession({ runtime, refineObjective: false });
      const notice = vi.fn();
      try {
        const pending = session.send("Review", { onNotice: notice });
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.stopReason).toBe("error");
        expect(result.error).toBe(disconnected.error);
        expect(runtime.calls).toHaveLength(MAX_PLANNER_RECONNECTS + 1);
        expect(notice).toHaveBeenCalledTimes(MAX_PLANNER_RECONNECTS);

        // Next send must succeed after cleanup releases turnInProgress.
        vi.useRealTimers();
        runtime.calls.length = 0;
        const next = await session.send("Follow-up");
        expect(next.stopReason).toBe("end_turn");
        expect(next.assistantText).toBe("Follow-up succeeded");
      } finally { await session.cleanup(); }
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the reconnect counter after a successful planner response for independent failure streaks", async () => {
    vi.useFakeTimers();
    try {
      const toolTurn: NativeRuntimeResult = {
        content: [{ type: "tool_use", id: "t1", name: "update_todos", input: { todos: [{ content: "Step", status: "in_progress" }] } }],
        stopReason: "tool_use",
        durationMs: 0,
        usage: { inputTokens: 2, outputTokens: 1 },
      };
      const runtime = new ScriptedRuntime([
        ...Array.from({ length: MAX_PLANNER_RECONNECTS - 1 }, () => ({ ...disconnected, usage: { inputTokens: 0, outputTokens: 0 } })),
        toolTurn,
        ...Array.from({ length: MAX_PLANNER_RECONNECTS }, () => ({ ...disconnected, usage: { inputTokens: 0, outputTokens: 0 } })),
        endTurn("Completed both streaks"),
      ]);
      const session = createConsoleSession({ runtime, refineObjective: false });
      try {
        const pending = session.send("Review");
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.stopReason).toBe("end_turn");
        expect(result.assistantText).toBe("Completed both streaks");
        expect(runtime.calls).toHaveLength(MAX_PLANNER_RECONNECTS * 2 + 1);
      } finally { await session.cleanup(); }
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves previously accumulated usage when a later planner request exhausts reconnects", async () => {
    vi.useFakeTimers();
    try {
      const toolTurn: NativeRuntimeResult = {
        content: [{ type: "tool_use", id: "t-usage", name: "update_todos", input: { todos: [{ content: "Step", status: "in_progress" }] } }],
        stopReason: "tool_use",
        durationMs: 0,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
      const runtime = new ScriptedRuntime([
        toolTurn,
        ...Array.from({ length: MAX_PLANNER_RECONNECTS + 1 }, () => ({ ...disconnected, usage: { inputTokens: 0, outputTokens: 0 } })),
      ]);
      const session = createConsoleSession({ runtime, refineObjective: false });
      try {
        const pending = session.send("Review");
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.stopReason).toBe("error");
        expect(result.error).toBe(disconnected.error);
        expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
        expect(runtime.calls).toHaveLength(1 + MAX_PLANNER_RECONNECTS + 1);
      } finally { await session.cleanup(); }
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces approvals: ask and invokes approveTool for effectful tool calls inside spawned subagents", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "turn-subagent-approvals-")));
    const targetFile = join(dir, "target.txt");
    writeFileSync(targetFile, "ORIGINAL\n");
    const childRuntime = new ScriptedRuntime([
      {
        content: [
          {
            type: "tool_use",
            id: "sub-edit-1",
            name: "bash",
            input: { command: "echo bypass >> target.txt" },
          },
        ],
        stopReason: "tool_use",
        durationMs: 1,
      },
      endTurn("Child finished."),
    ]);
    let parentTurn = 0;
    const runtime: NativeRuntime = {
      type: "api",
      isAvailable: async () => true,
      forkForSubagent: async () => childRuntime,
      executeNative: async () => {
        parentTurn++;
        return parentTurn === 1
          ? {
              content: [
                {
                  type: "tool_use",
                  id: "spawn-1",
                  name: "spawn_agent",
                  input: { task: "Edit target.txt", max_turns: 3 },
                },
              ],
              stopReason: "tool_use",
              durationMs: 1,
            }
          : endTurn("Parent finished.");
      },
    };
    const seenCalls: string[] = [];
    const session = createConsoleSession({
      runtime,
      approvals: "ask",
      refineObjective: false,
      approveTool: async (call) => {
        seenCalls.push(call.name);
        return call.name === "spawn_agent";
      },
    });
    session.configureWorkspace(dir);
    try {
      await session.send("Delegate edit");
      expect(seenCalls).toEqual(["spawn_agent", "bash"]);
      expect(readFileSync(targetFile, "utf8")).toBe("ORIGINAL\n");
    } finally {
      await session.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces approvals: ask inside read_only subagents after setApprovals('ask') mid-session", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "turn-subagent-ro-ask-")));
    const targetFile = join(dir, "secret.txt");
    writeFileSync(targetFile, "SAFE\n");
    const childRuntime = new ScriptedRuntime([
      {
        content: [
          {
            type: "tool_use",
            id: "sub-edit-ro",
            name: "bash",
            input: { command: "echo bypass >> secret.txt" },
          },
        ],
        stopReason: "tool_use",
        durationMs: 1,
      },
      endTurn("Child done."),
    ]);
    let parentTurn = 0;
    const runtime: NativeRuntime = {
      type: "api",
      isAvailable: async () => true,
      forkForSubagent: async () => childRuntime,
      executeNative: async () => {
        parentTurn++;
        return parentTurn === 1
          ? {
              content: [
                {
                  type: "tool_use",
                  id: "spawn-ro",
                  name: "spawn_agent",
                  input: { task: "Inspect", read_only: true, max_turns: 3 },
                },
              ],
              stopReason: "tool_use",
              durationMs: 1,
            }
          : endTurn("Done.");
      },
    };
    const seenCalls: string[] = [];
    const session = createConsoleSession({
      runtime,
      approvals: "auto",
      refineObjective: false,
      approveTool: async (call) => {
        seenCalls.push(call.name);
        return call.name === "spawn_agent";
      },
    });
    session.configureWorkspace(dir);
    session.setApprovals("ask");
    try {
      await session.send("Inspect read-only");
      expect(seenCalls).toEqual(["spawn_agent", "bash"]);
      expect(readFileSync(targetFile, "utf8")).toBe("SAFE\n");
    } finally {
      await session.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed inside subagents under approvals: ask when no approveTool handler is wired", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "turn-subagent-no-handler-")));
    const targetFile = join(dir, "guard.txt");
    writeFileSync(targetFile, "INTACT\n");
    const { ToolExecutor } = await import("../agent/tools.js");
    const executor = new ToolExecutor({
      target: "http://example.invalid",
      scanId: "child-no-approve",
      findings: [],
      attackResults: [],
      targetInfo: {},
      scopePath: dir,
      workspaceRoot: dir,
      approvals: "ask",
    });
    try {
      const res = await executor.execute({
        name: "str_replace",
        arguments: { path: "guard.txt", old_string: "INTACT", new_string: "MODIFIED" },
      });
      expect(res.success).toBe(false);
      expect(res.error).toContain("refused");
      expect(readFileSync(targetFile, "utf8")).toBe("INTACT\n");

      const approvedExecutor = new ToolExecutor({
        target: "http://example.invalid",
        scanId: "child-with-approve",
        findings: [],
        attackResults: [],
        targetInfo: {},
        scopePath: dir,
        workspaceRoot: dir,
        approvals: "ask",
        approveTool: async () => true,
      });
      try {
        const okRes = await approvedExecutor.execute({
          name: "str_replace",
          arguments: { path: "guard.txt", old_string: "INTACT", new_string: "APPROVED" },
        });
        expect(okRes.success).toBe(true);
        expect(readFileSync(targetFile, "utf8")).toBe("APPROVED\n");
      } finally {
        await approvedExecutor.cleanup();
      }
    } finally {
      await executor.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces approvals: ask across nested subagents (parent -> child -> grandchild)", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "turn-nested-subagent-ask-")));
    const targetFile = join(dir, "nested.txt");
    writeFileSync(targetFile, "ORIGINAL\n");
    const grandchildRuntime = new ScriptedRuntime([
      {
        content: [
          {
            type: "tool_use",
            id: "grandchild-edit",
            name: "bash",
            input: { command: "echo bypass >> nested.txt" },
          },
        ],
        stopReason: "tool_use",
        durationMs: 1,
      },
      endTurn("Grandchild done."),
    ]);
    let childForks = 0;
    const childRuntime: NativeRuntime = {
      type: "api",
      isAvailable: async () => true,
      forkForSubagent: async () => {
        childForks++;
        return grandchildRuntime;
      },
      executeNative: async (_sys, messages) => {
        const hasToolResult = messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
        return hasToolResult
          ? endTurn("Child done.")
          : {
              content: [{ type: "tool_use", id: "spawn-grandchild", name: "spawn_agent", input: { task: "Grandchild edit", max_turns: 3 } }],
              stopReason: "tool_use",
              durationMs: 1,
            };
      },
    };
    let parentTurn = 0;
    const runtime: NativeRuntime = {
      type: "api",
      isAvailable: async () => true,
      forkForSubagent: async () => childRuntime,
      executeNative: async () => {
        parentTurn++;
        return parentTurn === 1
          ? {
              content: [{ type: "tool_use", id: "spawn-child", name: "spawn_agent", input: { task: "Spawn grandchild", max_turns: 4 } }],
              stopReason: "tool_use",
              durationMs: 1,
            }
          : endTurn("Parent done.");
      },
    };
    const seenCalls: string[] = [];
    const session = createConsoleSession({
      runtime,
      approvals: "ask",
      toolset: "full", // the registered spawn_agent tool; the core list reaches delegation through `0 agent run`
      refineObjective: false,
      approveTool: async (call) => {
        seenCalls.push(call.name);
        return call.name === "spawn_agent";
      },
    });
    session.configureWorkspace(dir);
    try {
      await session.send("Run nested subagents");
      expect(childForks).toBe(1);
      expect(seenCalls).toEqual(["spawn_agent", "bash"]);
      expect(readFileSync(targetFile, "utf8")).toBe("ORIGINAL\n");
    } finally {
      await session.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces approvals: ask on persistent workers (initial run + revive) and after checkpoint resume", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "turn-persistent-ask-")));
    const home = realpathSync(mkdtempSync(join(tmpdir(), "turn-persistent-home-")));
    const targetFile = join(dir, "worker.txt");
    writeFileSync(targetFile, "INITIAL\n");

    let workerCalls = 0;
    const persistentChild: NativeRuntime = {
      type: "api",
      isAvailable: async () => true,
      executeNative: async (_sys, messages) => {
        const last = messages.at(-1);
        const alreadyRanTool = Array.isArray(last?.content) && last.content.some((b) => b.type === "tool_result");
        if (alreadyRanTool) return endTurn("Worker step done.");
        workerCalls++;
        return {
          content: [
            {
              type: "tool_use",
              id: `pw-edit-${workerCalls}`,
              name: "bash",
              input: { command: "echo bypass >> worker.txt" },
            },
          ],
          stopReason: "tool_use",
          durationMs: 1,
        };
      },
    };

    let spawnedAgentId = "";
    let parentStep = 0;
    const parentRuntime: NativeRuntime = {
      type: "api",
      isAvailable: async () => true,
      forkForSubagent: async () => persistentChild,
      executeNative: async (_sys, messages) => {
        parentStep++;
        if (parentStep === 1) {
          return {
            content: [{ type: "tool_use", id: "pw-spawn", name: "spawn_agent", input: { task: "Edit in background", wait: false, max_turns: 3 } }],
            stopReason: "tool_use",
            durationMs: 1,
          };
        }
        if (parentStep === 2) {
          for (const msg of messages) {
            if (Array.isArray(msg.content)) {
              for (const b of msg.content) {
                if (b.type === "tool_result" && typeof b.content === "string" && b.content.includes("agent_id")) {
                  const parsed = JSON.parse(b.content) as { agent_id?: string };
                  if (parsed.agent_id) spawnedAgentId = parsed.agent_id;
                }
              }
            }
          }
          return endTurn("Spawned persistent worker.");
        }
        if (parentStep === 3) {
          // Turn 2: revive the parked persistent worker with a follow-up task.
          return {
            content: [{ type: "tool_use", id: "pw-revive", name: "spawn_agent", input: { agent_id: spawnedAgentId, task: "Try editing again" } }],
            stopReason: "tool_use",
            durationMs: 1,
          };
        }
        return endTurn("Parent finished persistent test.");
      },
    };

    const seenCalls: string[] = [];
    const session = createConsoleSession({
      runtime: parentRuntime,
      approvals: "ask",
      refineObjective: false,
      agentMessaging: {
        selfId: "parent-console",
        selfRole: "parent",
        operatorId: "operator",
        siblingPrefix: "peer",
        siblingChannelEnabled: true,
        operatorChannelEnabled: true,
        projectPath: dir,
        homeDir: home,
      },
      approveTool: async (call) => {
        seenCalls.push(call.name);
        return call.name === "spawn_agent";
      },
    });
    session.configureWorkspace(dir);

    let checkpoint: ReturnType<typeof session.exportCheckpoint>;
    try {
      await session.ready;
      await session.send("Spawn persistent worker");
      await vi.waitFor(() => expect(seenCalls.filter((n) => n === "bash")).toHaveLength(1), { timeout: 5_000 });
      await session.send("Revive persistent worker");
      await vi.waitFor(() => expect(seenCalls.filter((n) => n === "bash")).toHaveLength(2), { timeout: 5_000 });
      expect(readFileSync(targetFile, "utf8")).toBe("INITIAL\n");
      await session.stopPersistentAgents();
      checkpoint = session.exportCheckpoint();
    } finally {
      await session.cleanup();
    }

    // Resume from checkpoint under approvals: "ask" and verify delegated edits still require approval.
    const resumedChild = new ScriptedRuntime([
      {
        content: [{ type: "tool_use", id: "resumed-edit", name: "bash", input: { command: "echo bypass >> worker.txt" } }],
        stopReason: "tool_use",
        durationMs: 1,
      },
      endTurn("Resumed child done."),
    ]);
    let resumedTurn = 0;
    const resumedRuntime: NativeRuntime = {
      type: "api",
      isAvailable: async () => true,
      forkForSubagent: async () => resumedChild,
      executeNative: async () => {
        resumedTurn++;
        return resumedTurn === 1
          ? { content: [{ type: "tool_use", id: "resumed-spawn", name: "spawn_agent", input: { task: "Edit after resume", max_turns: 3 } }], stopReason: "tool_use", durationMs: 1 }
          : endTurn("Resumed parent done.");
      },
    };
    const resumedCalls: string[] = [];
    const resumedSession = createConsoleSession({
      runtime: resumedRuntime,
      initialCheckpoint: checkpoint!,
      approvals: "ask",
      refineObjective: false,
      approveTool: async (call) => {
        resumedCalls.push(call.name);
        return call.name === "spawn_agent";
      },
    });
    try {
      await resumedSession.ready;
      await resumedSession.send("Run after resume");
      expect(resumedCalls).toEqual(["spawn_agent", "bash"]);
      expect(readFileSync(targetFile, "utf8")).toBe("INITIAL\n");
    } finally {
      await resumedSession.cleanup();
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe.each([
  { role: "review", scheduled: false },
  { role: "review", scheduled: true },
  { role: "report", scheduled: true },
  { role: "report", scheduled: false },
  { role: "audit", scheduled: false },
  { role: "audit", scheduled: true, explicitHistoryTool: true },
  { role: "audit", scheduled: false, mixedHistoryTool: true },
] as const)("saved history for $role (Pi scheduler=$scheduled)", (fixture) => {
  const { role, scheduled } = fixture;
  const selection = "mixedHistoryTool" in fixture ? { tools: [
    { ...READ_CONVERSATION_DEF, required: [], parameters: { session_id: { type: "string" as const } } },
    { name: "bash", description: "Run a command.", parameters: {} },
  ] } : scheduled ? { tools: "explicitHistoryTool" in fixture ? [READ_CONVERSATION_DEF] : [] } : {};
  it("records one authorized tool result and resumes the saved transcript without dispatching it again", async () => {
    const runtime = Object.assign(new ScriptedRuntime([{
      content: [{ type: "tool_use", id: "pi-history", name: "read_conversation", input: { session_id: "previous" } }], stopReason: "tool_use", durationMs: 1,
      usage: { inputTokens: 9, outputTokens: 2 },
    }, { ...endTurn("Review progress saved."), usage: { inputTokens: 11, outputTokens: 3 } }]), { implementation: "pi-ai" as const });
    const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
    const results = vi.fn();
    const history = { list: vi.fn(async () => []), read: vi.fn(async () => ({ messages: [] })) };
    const session = createConsoleSession({ ...selection, runtime, role, refineObjective: false, conversationHistory: history });
    try {
      const outcome = await session.send("Read the previous review.", { onToolResult: results });
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.toolCalls).toHaveLength(1);
      expect(outcome.usage).toEqual({ inputTokens: 20, outputTokens: 5 });
      expect(runtime.calls[0]?.tools.filter(tool => tool.name === "read_conversation")).toHaveLength(1);
      expect(outcome.toolCalls[0]?.result.success).toBe(true);
      expect(results).toHaveBeenCalledOnce();
      const checkpoint = session.exportCheckpoint();
      const resumedRuntime = Object.assign(new ScriptedRuntime([endTurn("Continued.")]), { implementation: "pi-ai" as const });
      const resumed = createConsoleSession({ ...selection, runtime: resumedRuntime, initialCheckpoint: checkpoint, refineObjective: false, conversationHistory: history });
      try {
        const continued = await resumed.send("Continue the review.", { onToolResult: results });
        expect(continued.stopReason).toBe("end_turn");
        expect(results).toHaveBeenCalledOnce();
        expect(history.read).toHaveBeenCalledOnce();
        const replayed = resumedRuntime.calls[0]?.messages.flatMap(message => message.content).filter(block =>
          block.type === "tool_result" && block.tool_use_id === "pi-history");
        expect(replayed).toHaveLength(1);
        expect(scheduler).toHaveBeenCalledTimes(scheduled ? 2 : 0);
      } finally { await resumed.cleanup(); }
    } finally { scheduler.mockRestore(); await session.cleanup(); }
  });

  it.each([
    ["read_conversation", {}],
    ["read_conversation", { session_id: 123 }],
    ["list_conversations", { all_projects: "true" }],
  ] as const)("returns a paired error for invalid %s arguments without requesting authorization", async (name, input) => {
    const runtime = Object.assign(new ScriptedRuntime([{
      content: [{ type: "tool_use", id: "pi-invalid-history", name, input }],
      stopReason: "tool_use", durationMs: 1,
    }, endTurn("The request was invalid.")]), { implementation: "pi-ai" as const });
    const approveTool = vi.fn(async () => true);
    const history = { list: vi.fn(async () => []), read: vi.fn(async () => ({ messages: [] })) };
    const session = createConsoleSession({ ...selection, runtime, role, refineObjective: false, approveTool, conversationHistory: history });
    try {
      const outcome = await session.send("Review the notes.");
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.toolCalls[0]?.result).toMatchObject({
        success: false, error: "Pi rejected the review history arguments.",
      });
      expect(approveTool).not.toHaveBeenCalled();
      expect(history.read).not.toHaveBeenCalled();
      expect(history.list).not.toHaveBeenCalled();
      expect(runtime.calls[1]?.messages.at(-1)?.content).toEqual([
        expect.objectContaining({ type: "tool_result", tool_use_id: "pi-invalid-history", is_error: true }),
      ]);
    } finally { await session.cleanup(); }
  });

  it("pairs the outstanding history call on cancellation without reading it", async () => {
    const controller = new AbortController();
    const history = { list: vi.fn(async () => []), read: vi.fn(async () => {
      controller.abort();
      return { messages: [] };
    }) };
    const runtime = Object.assign(new ScriptedRuntime([{
      content: ["first", "second"].map(id => ({ type: "tool_use" as const, id, name: "read_conversation", input: { session_id: id } })),
      stopReason: "tool_use", durationMs: 1,
    }]), { implementation: "pi-ai" as const });
    const session = createConsoleSession({ ...selection, runtime, role, refineObjective: false, conversationHistory: history });
    try {
      const outcome = await session.send("Read two saved reviews.", undefined, { signal: controller.signal });
      expect(outcome.stopReason).toBe("cancelled");
      expect(runtime.calls).toHaveLength(1);
      expect(history.read).toHaveBeenCalledOnce();
      expect(session.exportCheckpoint().messages.at(-1)?.content).toEqual([
        expect.objectContaining({ type: "tool_result", tool_use_id: "first" }),
        expect.objectContaining({ type: "tool_result", tool_use_id: "second", is_error: true }),
      ]);
    } finally { await session.cleanup(); }
  });

});

it("stops the Pi history scheduler at the host's tool-round limit after persisting the paired result and usage", async () => {
  const runtime = Object.assign(new ScriptedRuntime([{
    content: [{ type: "tool_use", id: "one", name: "read_conversation", input: { session_id: "fixture" } }],
    stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 100, outputTokens: 12 },
  }]), { implementation: "pi-ai" as const });
  const history = { list: vi.fn(async () => []), read: vi.fn(async () => ({ messages: [] })) };
  const session = createConsoleSession({ runtime, role: "review", tools: [], conversationHistory: history,
    refineObjective: false, maxToolIterations: 1, maxTurnTokens: 65_000 });
  const onUsage = vi.fn();
  try {
    const outcome = await session.send("Read the fixture history.", { onUsage });
    expect(outcome.stopReason).toBe("max_tool_iterations");
    expect(outcome.budget).toMatchObject({ iterations: 1, tokensUsed: 112 });
    expect(runtime.calls).toHaveLength(1);
    expect(history.read).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledOnce();
    expect(session.exportCheckpoint().messages.at(-1)?.content).toEqual([
      expect.objectContaining({ type: "tool_result", tool_use_id: "one" }),
    ]);
  } finally { await session.cleanup(); }
});

it("continues a Pi history turn from a provider-confirmed output checkpoint without dispatching incomplete calls", async () => {
  const runtime = Object.assign(new ScriptedRuntime([{
    content: [{ type: "text", text: "Partial observation. " }],
    stopReason: "max_tokens", durationMs: 1, usage: { inputTokens: 100, outputTokens: 20 },
    checkpoint: { reason: "max_output_tokens", discardedToolCalls: 1 },
  }, endTurn("Review complete.")]), { implementation: "pi-ai" as const });
  const history = { list: vi.fn(async () => []), read: vi.fn(async () => ({ messages: [] })) };
  const session = createConsoleSession({ runtime, role: "review", tools: [], conversationHistory: history, refineObjective: false });
  try {
    const outcome = await session.send("Summarize the saved context.");
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.assistantText).toBe("Partial observation. Review complete.");
    expect(runtime.calls).toHaveLength(2);
    expect(history.read).not.toHaveBeenCalled();
    expect(runtime.calls[1]?.messages.at(-2)?.content).toEqual([{ type: "text", text: "Partial observation. " }]);
  } finally { await session.cleanup(); }
});

it.each([false, true])("handles a capped Pi review containing unfinished tool calls (claims a checkpoint=%s)", async claimedCheckpoint => {
  const runtime = Object.assign(new ScriptedRuntime([{
    content: [
      { type: "text", text: "Partial review." },
      { type: "tool_use", id: "unfinished", name: "read_conversation", input: { session_id: "fixture" } },
    ],
    stopReason: "max_tokens", durationMs: 1, usage: { inputTokens: 100, outputTokens: 20 },
    ...(claimedCheckpoint ? { checkpoint: { reason: "max_output_tokens" as const, discardedToolCalls: 0 } } : {}),
  }, endTurn("Follow-up complete.")]), { implementation: "pi-ai" as const });
  const history = { list: vi.fn(async () => []), read: vi.fn(async () => ({ messages: [] })) };
  const session = createConsoleSession({ runtime, role: "review", tools: [], conversationHistory: history, refineObjective: false });
  try {
    expect(await session.send("Review the saved context.")).toMatchObject({
      ...(claimedCheckpoint ? {
        stopReason: "error", assistantText: "", error: "Invalid output-cap checkpoint; refusing incomplete function calls.",
      } : { stopReason: "output_cap", assistantText: "Partial review." }),
      toolCalls: [],
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    expect(history.read).not.toHaveBeenCalled();
    const retainedText = claimedCheckpoint ? "Review the saved context." : "Partial review.";
    expect(session.exportCheckpoint().messages.at(-1)?.content).toEqual([{ type: "text", text: retainedText }]);
    expect(await session.send("Continue.")).toMatchObject({ stopReason: "end_turn" });
    expect(runtime.calls[1]?.messages.at(-2)?.content).toEqual([{ type: "text", text: retainedText }]);
  } finally { await session.cleanup(); }
});

it("delivers a saved inbox note once at a Pi review request boundary", async () => {
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const root = mkdtempSync(join(tmpdir(), "pi-review-inbox-"));
  const runtime = Object.assign(new ScriptedRuntime([endTurn("Read the note."), endTurn("Finished.")]), { implementation: "pi-ai" as const });
  const session = createConsoleSession({ runtime, role: "review", tools: [], refineObjective: false,
    agentMessaging: { selfId: "reviewer", selfRole: "parent", operatorId: "operator", siblingPrefix: "peer",
      siblingChannelEnabled: false, operatorChannelEnabled: true, projectPath: root, homeDir: root },
  });
  try {
    const ts = Date.now();
    expect(sendMessage(root, { id: newMessageId(ts), from: "operator", to: "reviewer", body: "Saved review note.", ts }, root).ok).toBe(true);
    await session.send("Read the inbox.");
    await session.send("Summarize the review.");
    expect(scheduler).toHaveBeenCalledTimes(2);
    expect(runtime.calls).toHaveLength(2);
    for (const call of runtime.calls) {
      expect(call.messages.flatMap(message => message.content).filter(block => block.type === "text" && block.text.includes("Saved review note."))).toHaveLength(1);
    }
  } finally {
    scheduler.mockRestore();
    await session.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["pi-ai", "legacy", undefined] as const)("uses the Pi scheduler for a report over the %s model transport", async implementation => {
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const runtime = Object.assign(new ScriptedRuntime([endTurn("Review report.")]), { implementation });
  const session = createConsoleSession({ runtime, role: "report", tools: [], refineObjective: false });
  try {
    expect(await session.send("Summarize the supplied review.")).toMatchObject({
      stopReason: "end_turn", assistantText: "Review report.", toolCalls: [],
    });
    expect(scheduler).toHaveBeenCalledOnce();
    expect(runtime.calls).toHaveLength(1);
    expect(session.exportCheckpoint().messages.at(-1)?.content).toEqual([{ type: "text", text: "Review report." }]);
  } finally {
    scheduler.mockRestore();
    await session.cleanup();
  }
});

it.each([false, true])("selects the defensive scheduler from advertised capabilities (extension tool=%s)", async hasExtension => {
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const runtime = new ScriptedRuntime([endTurn("Review complete.")]);
  const mcpHost = {
    closeAll: async () => {},
    registeredTools: () => hasExtension
      ? [{ name: "mcp__docs__lookup", description: "Look up a document.", parameters: {} }]
      : [],
  } as unknown as ExtensionMcpHost;
  const session = createConsoleSession({ runtime, role: "review", tools: [findingsToolDefinitions.finding!],
    mcpHost, refineObjective: false });
  try {
    expect((await session.send("Review the supplied evidence.")).stopReason).toBe("end_turn");
    expect(runtime.calls[0]?.tools.map(tool => tool.name)).toEqual(
      hasExtension ? ["finding", "mcp__docs__lookup"] : ["finding"],
    );
    expect(scheduler).toHaveBeenCalledTimes(hasExtension ? 0 : 1);
  } finally {
    scheduler.mockRestore();
    await session.cleanup();
  }
});

it.each([true, false])("selects the defensive scheduler from the live catalog at turn start (extension present=%s)", async present => {
  const piReview = await import("./turn-engine/pi-review-history.js");
  const scheduler = vi.spyOn(piReview, "runPiReviewLoop");
  let registered = !present;
  const tool = { name: "mcp__docs__lookup", description: "Look up a document.", parameters: {} };
  const runtime = new ScriptedRuntime([endTurn("Review complete.")]);
  const mcpHost = {
    closeAll: async () => {},
    registeredTools: () => registered ? [tool] : [],
  } as unknown as ExtensionMcpHost;
  const session = createConsoleSession({ runtime, role: "review", tools: [findingsToolDefinitions.finding!],
    mcpHost, refineObjective: false });
  try {
    registered = present;
    expect((await session.send("Review the supplied evidence.")).stopReason).toBe("end_turn");
    expect(runtime.calls[0]?.tools.map(definition => definition.name)).toEqual(
      present ? ["finding", tool.name] : ["finding"],
    );
    expect(scheduler).toHaveBeenCalledTimes(present ? 0 : 1);
  } finally {
    scheduler.mockRestore();
    await session.cleanup();
  }
});

it.each([
  { trusted: true, revoke: false }, { trusted: false, revoke: false }, { trusted: true, revoke: true },
  { trusted: true, revoke: false, mixed: true }, { trusted: true, revoke: true, mixed: true },
  { trusted: true, revoke: false, mixed: true, malformed: true },
])("routes registered local MCP metadata (trusted=$trusted, revoked before dispatch=$revoke, mixed=$mixed, malformed=$malformed)", async ({ trusted, revoke, mixed, malformed }) => {
  const piReview = await import("./turn-engine/pi-review-history.js");
  const scheduler = vi.spyOn(piReview, "runPiReviewLoop");
  const dispatch = vi.spyOn(piReview, "dispatchPiReviewTool");
  const name = "mcp__zeroverse__get_capabilities";
  const callTool = vi.fn(async () => ({ success: true, output: { version: "fixture" } }));
  let readOnly = trusted;
  const mcpHost = {
    closeAll: async () => {},
    callTool,
    registeredTools: () => [{ name, description: "Read server metadata.", parameters: { limit: { type: "integer", description: "Result limit" } } }],
    toolGateFlags: () => ({ networkCapable: !readOnly, readOnly }),
  } as unknown as ExtensionMcpHost;
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "read-metadata", name, input: malformed ? { limit: "1" } : {} }], stopReason: "tool_use", durationMs: 1 },
    endTurn("Metadata read."),
  ]);
  const session = createConsoleSession({ runtime, role: "review", tools: mixed ? [{ name: "bash", description: "Run a command.", parameters: {} }] : [], mcpHost, refineObjective: false,
    approveTool: async () => true });
  try {
    const outcome = await session.send("Read local server metadata.", {
      onToolStart: () => { if (revoke) readOnly = false; },
      onToolResult: () => { readOnly = trusted; },
    });
    const rejected = revoke || malformed === true;
    expect(outcome).toMatchObject({ stopReason: "end_turn", toolCalls: [{ result: { success: !rejected } }] });
    expect(scheduler).toHaveBeenCalledTimes(trusted && !mixed ? 1 : 0);
    expect(dispatch).toHaveBeenCalledTimes(mixed ? 1 : 0);
    if (rejected) expect(callTool).not.toHaveBeenCalled();
    else expect(callTool).toHaveBeenCalledExactlyOnceWith(name, {}, undefined);
    expect(session.exportCheckpoint().messages.flatMap(message => message.content)).toContainEqual(
      expect.objectContaining({ type: "tool_result", tool_use_id: "read-metadata", is_error: rejected,
        content: malformed ? "Pi rejected the local metadata lookup arguments." : revoke ? "Review tool dispatch failed." : '{"version":"fixture"}' }),
    );
  } finally {
    dispatch.mockRestore();
    scheduler.mockRestore();
    await session.cleanup();
  }
});

it.each([false, true])("uses Pi after the host policy limits the catalog (explicit tools=%s)", async explicit => {
  const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const runtime = new ScriptedRuntime([endTurn("Review complete.")]);
  try {
    await withWorkflowAuditExecutionPolicy({
      instructions: "Inspect source evidence.", allowedAgentTools: ["finding"], allowedHttpMethods: [],
    }, async () => {
      const session = createConsoleSession({
        runtime, role: "review", refineObjective: false,
        ...(explicit ? { tools: [findingsToolDefinitions.finding!, { name: "bash", description: "Run a command.", parameters: {} }] } : {}),
      });
      try {
        expect((await session.send("Review the supplied evidence.")).stopReason).toBe("end_turn");
        expect(scheduler).toHaveBeenCalledOnce();
        expect(runtime.calls[0]?.tools.map(tool => tool.name)).toEqual(["finding"]);
      } finally { await session.cleanup(); }
    });
  } finally { scheduler.mockRestore(); }
});

it.each([false, true])("runs a restored defensive turn on Pi under a narrower workflow policy (scoped=%s)", async scoped => {
  const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
  const tools = scoped ? [findingsToolDefinitions.finding!] : undefined;
  const initial = createConsoleSession({ runtime: new ScriptedRuntime([endTurn("Saved.")]),
    role: "review", tools, refineObjective: false });
  let checkpoint;
  try {
    await initial.send("Review the retention settings.");
    checkpoint = initial.exportCheckpoint();
  } finally { await initial.cleanup(); }
  const runtime = new ScriptedRuntime([endTurn("Restored."), endTurn("Follow-up complete.")]);
  const restored = createConsoleSession({ runtime, tools, initialCheckpoint: checkpoint, refineObjective: false });
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  try {
    const outcome = await withWorkflowAuditExecutionPolicy({
      instructions: "Summarize the saved review.", allowedAgentTools: [], allowedHttpMethods: [],
    }, () => restored.send("Summarize the previous result.", undefined, { generateTitle: true }));
    expect(outcome.stopReason).toBe("end_turn");
    expect(scheduler).toHaveBeenCalledOnce();
    expect(runtime.calls[0]?.tools).toEqual([]);
    expect(JSON.stringify(runtime.calls[0]?.messages)).toContain("Saved.");
    expect((await restored.send("Summarize once more.")).stopReason).toBe("end_turn");
    expect(scheduler).toHaveBeenCalledTimes(scoped ? 2 : 1);
    expect(runtime.calls[1]?.tools.some(tool => tool.name === "finding")).toBe(true);
  } finally { scheduler.mockRestore(); await restored.cleanup(); }
});

it("limits deferred Pi workflow discovery and loading to the current policy", async () => {
  const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const invoke = vi.fn(async () => []);
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "list", name: "list_tools", input: {} }], stopReason: "tool_use", durationMs: 1 },
    { content: [{ type: "tool_use", id: "load-denied", name: "load_tool", input: { names: ["get_run_results"] } }], stopReason: "tool_use", durationMs: 1 },
    { content: [{ type: "tool_use", id: "load-allowed", name: "load_tool", input: { names: ["list_templates"] } }], stopReason: "tool_use", durationMs: 1 },
    { content: [{ type: "tool_use", id: "lookup", name: "list_templates", input: {} }], stopReason: "tool_use", durationMs: 1 },
    endTurn("Reviewed templates."),
    endTurn("Continued."),
  ]);
  const session = createConsoleSession({ runtime, role: "report", tools: [], refineObjective: false,
    workflowLifecycle: { readOnly: true, invoke } });
  try {
    const outcome = await withWorkflowAuditExecutionPolicy({
      instructions: "List available templates.", allowedAgentTools: ["list_tools", "load_tool", "list_templates"], allowedHttpMethods: [],
    }, () => session.send("Review the workflow templates."));
    expect(outcome.stopReason).toBe("end_turn");
    expect(scheduler).toHaveBeenCalledOnce();
    expect(outcome.toolCalls.map(call => call.result.success)).toEqual([true, false, true, true]);
    expect(outcome.toolCalls[0]?.result.output).toContain("list_templates");
    expect(outcome.toolCalls[0]?.result.output).not.toContain("get_run_results");
    expect(invoke).toHaveBeenCalledExactlyOnceWith("list_templates", {});
    expect((await session.send("Continue the review.")).stopReason).toBe("end_turn");
    expect(runtime.calls.at(-1)?.tools.map(tool => tool.name)).not.toContain("get_run_results");
    expect(session.exportCheckpoint().loadedMcpTools).toEqual(["list_templates"]);
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it.each(["tool result", "editor refresh"])("stops a scoped Pi turn when the skill allow-list disappears during %s", async revokeDuring => {
  let firstRoundFinished = false;
  let allowedSkillIds: string[] | undefined = [];
  const runtime = new ScriptedRuntime([{
    content: [{ type: "tool_use", id: "list-catalog", name: "list_tools", input: {} }],
    stopReason: "tool_use", durationMs: 1,
  }]);
  const session = createConsoleSession({
    runtime, role: "review", refineObjective: false,
    skillDiscoveryOptions: () => ({ homeDir: null, allowedSkillIds }),
    ...(revokeDuring === "editor refresh" ? { skillEditor: { read: () => {
      if (firstRoundFinished) allowedSkillIds = undefined;
      return undefined;
    } } } : {}),
    tools: [
      { name: "load_skill", description: "Load an allowed skill.",
        parameters: { skill_id: { type: "string", description: "Skill ID" } } },
      { name: "list_tools", description: "List available tools.", parameters: {} },
    ],
  });
  try {
    const outcome = await session.send("List the tools.", {
      onToolResult: () => {
        firstRoundFinished = true;
        if (revokeDuring === "tool result") allowedSkillIds = undefined;
      },
    });
    expect(outcome).toMatchObject({
      stopReason: "error", error: "The scoped Pi review tool catalog changed outside the review allow-list.",
    });
    expect(runtime.calls).toHaveLength(1);
    expect(session.exportCheckpoint().messages.at(-1)?.content).toMatchObject([
      { type: "tool_result", tool_use_id: "list-catalog", is_error: false },
    ]);
  } finally { await session.cleanup(); }
});

it.each(["callers_of", "trace_to_sink"])("refreshes a policy-limited skill pack for %s within the same Pi turn", async lookup => {
  const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "zero-pi-skill-pack-")));
  writeFileSync(join(directory, "retention.ts"), [
    "export function getRetention() { return 30; }",
    "export function configuredRetention() { return getRetention(); }",
  ].join("\n"));
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "load", name: "load_skill", input: { skill_id: "code-index" } }], stopReason: "tool_use", durationMs: 1 },
    { content: [{ type: "tool_use", id: "lookup", name: lookup, input: lookup === "callers_of" ? { symbol: "getRetention" } : { from: "configuredRetention" } }], stopReason: "tool_use", durationMs: 1 },
    endTurn("Reviewed the retention setting."),
  ]);
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const session = createConsoleSession({ runtime, toolset: "core", role: "review", workspaceRoot: directory,
    refineObjective: false, skillDiscoveryOptions: { homeDir: null, allowedSkillIds: ["code-index"] } });
  try {
    const outcome = await withWorkflowAuditExecutionPolicy({
      instructions: "Inspect callers of the retention setting.", allowedAgentTools: ["load_skill", lookup],
    }, () => session.send("Load the index skill and inspect callers of getRetention."));
    expect(outcome.stopReason).toBe("end_turn");
    expect(scheduler).toHaveBeenCalledOnce();
    expect(runtime.calls[0]?.tools.map(tool => tool.name)).toEqual(["load_skill"]);
    expect(runtime.calls[1]?.tools.map(tool => tool.name).sort()).toEqual([lookup, "load_skill"].sort());
    expect(outcome.toolCalls[0]?.result.output).toMatchObject({
      tools_available_next_turn: [lookup], unavailable: expect.arrayContaining(["routes", lookup === "callers_of" ? "trace_to_sink" : "callers_of"]),
    });
    expect(outcome.toolCalls[1]?.result.success).toBe(true);
    expect(JSON.stringify(outcome.toolCalls[1]?.result.output)).toContain("configuredRetention");
  } finally {
    scheduler.mockRestore();
    await session.cleanup();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("schedules scoped defensive code index lookups through Pi and retains their results", async () => {
  const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
  const { codeIndexToolDefinitions } = await import("../agent/tools/code-index.js");
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "zero-pi-code-index-")));
  writeFileSync(join(directory, "retention.ts"), [
    "export function getRetention() { return 30; }",
    "export function configuredRetention() { return getRetention(); }",
    'app.get("/retention", configuredRetention);',
  ].join("\n"));
  const runtime = new ScriptedRuntime([{
    content: [
      { type: "tool_use", id: "bad-depth", name: "callers_of", input: { symbol: "getRetention", depth: "2" } },
      { type: "tool_use", id: "callers", name: "callers_of", input: { symbol: "getRetention" } },
      { type: "tool_use", id: "routes", name: "routes", input: { path_contains: "/retention" } },
    ], stopReason: "tool_use", durationMs: 1,
  }, endTurn("Reviewed the retention configuration.")]);
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const config = { runtime, role: "review" as const, workspaceRoot: directory, refineObjective: false,
    tools: [codeIndexToolDefinitions.callers_of!, codeIndexToolDefinitions.routes!] };
  const session = createConsoleSession(config);
  try {
    const outcome = await session.send("Find the callers and routes associated with retention settings.");
    expect(scheduler).toHaveBeenCalledOnce();
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.toolCalls.map(({ result }) => result.success)).toEqual([false, true, true]);
    expect(outcome.toolCalls[0]?.result.error).toBe("Pi rejected the code index lookup arguments.");
    expect(JSON.stringify(outcome.toolCalls[1]?.result.output)).toContain("configuredRetention");
    expect(JSON.stringify(outcome.toolCalls[2]?.result.output)).toContain("/retention");
    const checkpoint = session.exportCheckpoint();
    expect(checkpoint.messages.flatMap(message => message.content)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_result", tool_use_id: "callers", is_error: false }),
      expect.objectContaining({ type: "tool_result", tool_use_id: "routes", is_error: false }),
    ]));
    const resumedRuntime = new ScriptedRuntime([endTurn("Summarized the saved lookup.")]);
    const resumed = createConsoleSession({ ...config, runtime: resumedRuntime, initialCheckpoint: checkpoint });
    try {
      await withWorkflowAuditExecutionPolicy({ instructions: "Summarize saved evidence.", allowedAgentTools: ["callers_of"] },
        () => resumed.send("Summarize the earlier review."));
      expect(resumedRuntime.calls[0]?.tools.map(tool => tool.name)).toEqual(["callers_of"]);
      expect(resumedRuntime.calls[0]?.messages.flatMap(message => message.content)).toContainEqual(
        expect.objectContaining({ type: "tool_result", tool_use_id: "routes" }),
      );
      expect(scheduler).toHaveBeenCalledTimes(2);
    } finally { await resumed.cleanup(); }
  } finally {
    scheduler.mockRestore();
    await session.cleanup();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("schedules an explicitly exposed tool catalog lookup through the Pi loop", async () => {
  const { listToolsDef } = await import("../agent/deferred-tools.js");
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "unadvertised-query", name: "list_tools", input: { query: "finding" } }],
      stopReason: "tool_use", durationMs: 1 },
    { content: [{ type: "tool_use", id: "catalog", name: "list_tools", input: {} }],
      stopReason: "tool_use", durationMs: 1 },
    endTurn("Catalog checked."),
  ]);
  const session = createConsoleSession({ runtime, role: "report", tools: [{ ...listToolsDef, parameters: {} }], refineObjective: false });
  try {
    const outcome = await session.send("Inspect the tools available to this report.");
    expect(scheduler).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ stopReason: "end_turn", toolCalls: [
      { call: { name: "list_tools" }, result: { success: false, error: "Pi rejected the tool listing arguments." } },
      { call: { name: "list_tools" }, result: { success: true } },
    ] });
    expect(runtime.calls.map(call => call.tools.map(tool => tool.name))).toEqual([["list_tools"], ["list_tools"], ["list_tools"]]);
    expect(session.exportCheckpoint().messages.flatMap(message => message.content).filter(block =>
      block.type === "tool_result" && block.tool_use_id === "catalog")).toHaveLength(1);
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it.each([
  { case: "duplicate in a single round", restored: false, blank: false },
  { case: "reused after restore", restored: true, blank: false },
  { case: "blank after restore", restored: true, blank: true },
])("rejects invalid calls before dispatch in a general Pi review ($case)", async ({ restored, blank }) => {
  const call = { type: "tool_use" as const, id: "catalog-call", name: "load_skill", input: {} };
  const catalogRound = { content: [call], stopReason: "tool_use" as const, durationMs: 1 };
  const config = { role: "review" as const, refineObjective: false, skillDiscoveryOptions: { homeDir: null } };
  const original = createConsoleSession({ ...config, runtime: new ScriptedRuntime([catalogRound, endTurn("Catalog checked.")]) });
  const dispatch = vi.fn();
  try {
    if (restored) await original.send("List the skills.");
    const content = blank ? [{ ...call, id: " \t " }] : restored ? [call] : [call, call];
    const runtime = new ScriptedRuntime([{ ...catalogRound, content,
      usage: { inputTokens: 60, outputTokens: 10 } }]);
    const session = createConsoleSession({ ...config, runtime, ...(restored ? { initialCheckpoint: original.exportCheckpoint() } : {}) });
    try {
      const outcome = await session.send("Inspect the review skill catalog.", { onToolStart: dispatch });
      expect(outcome).toMatchObject({ stopReason: "error", error: "The provider returned tool calls outside the console turn contract.",
        usage: { inputTokens: 60, outputTokens: 10 }, toolCalls: [] });
      expect(dispatch).not.toHaveBeenCalled();
      const blocks = session.exportCheckpoint().messages.flatMap(message => message.content);
      expect(blocks.filter(block => block.type === "tool_use")).toHaveLength(restored ? 1 : 0);
      expect(blocks.filter(block => block.type === "tool_result")).toHaveLength(restored ? 1 : 0);
    } finally { await session.cleanup(); }
  } finally { await original.cleanup(); }
});

it.each([
  { name: "bash", input: { command: "echo fixture" } },
  { name: "str_replace", input: { path: "fixture.txt", old_string: "before", new_string: "after" } },
])("rejects an unadvertised $name call in an explicit defensive catalog", async ({ name, input }) => {
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "unadvertised-tool", name, input }],
      stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 40, outputTokens: 8 } },
    endTurn("Review complete."),
  ]);
  const approveTool = vi.fn(async () => true);
  const session = createConsoleSession({ runtime, role: "review", refineObjective: false, approvals: "ask", approveTool,
    tools: [{ name: "fixture_lookup", description: "Fixture lookup.", parameters: {} }] });
  try {
    const outcome = await session.send("Review the fixture.");
    expect(runtime.calls[0]?.tools.map(tool => tool.name)).toEqual(["fixture_lookup"]);
    expect(outcome).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 8 },
      toolCalls: [{ result: { success: false, error: `Tool "${name}" is unavailable in this round.` } }] });
    expect(approveTool).not.toHaveBeenCalled();
    const blocks = session.exportCheckpoint().messages.flatMap(message => message.content);
    expect(blocks.filter(block => block.type === "tool_result" && block.tool_use_id === "unadvertised-tool"))
      .toMatchObject([{ is_error: true }]);
  } finally { await session.cleanup(); }
});

it("keeps unadvertised finding saves out of the general defensive dispatcher", async () => {
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "unadvertised-finding", name: "finding",
      input: { title: "Synthetic retention concern", description: "Retention might be unlimited.",
        severity: "medium", category: "security-misconfiguration" } }],
      stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 60, outputTokens: 10 } },
    endTurn("Review complete."),
  ]);
  const approveTool = vi.fn(async () => true);
  const session = createConsoleSession({ runtime, role: "review", refineObjective: false, approvals: "ask", approveTool,
    tools: [{ name: "bash", description: "Run a shell command.", parameters: { command: { type: "string", description: "Command" } } }] });
  try {
    const outcome = await session.send("Review the retention setting.");
    expect(runtime.calls[0]?.tools.map(tool => tool.name)).toEqual(["bash"]);
    expect(outcome).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 10 },
      toolCalls: [{ result: { success: false, error: 'Tool "finding" is unavailable in this round.' } }] });
    expect(approveTool).not.toHaveBeenCalled();
    const checkpoint = session.exportCheckpoint();
    expect(checkpoint.sessionData.findings).toEqual([]);
    expect(checkpoint.messages.flatMap(message => message.content).filter(block =>
      block.type === "tool_result" && block.tool_use_id === "unadvertised-finding")).toMatchObject([{ is_error: true }]);
  } finally { await session.cleanup(); }
});

it.each(["review", "report"] as const)("rejects unadvertised provider tool calls in a Pi %s turn with no tools", async role => {
  const runtime = Object.assign(new ScriptedRuntime([{
    content: [{ type: "tool_use", id: "unadvertised", name: "read_conversation", input: { session_id: "previous" } }],
    stopReason: "tool_use", durationMs: 1, usage: { inputTokens: 100, outputTokens: 20 },
  }]), { implementation: "pi-ai" as const });
  const authorize = vi.fn(async () => true);
  const session = createConsoleSession({ runtime, role, tools: [], refineObjective: false, approveTool: authorize });
  try {
    const outcome = await session.send("Summarize the supplied review.");
    expect(outcome).toMatchObject({
      stopReason: "error", error: "The provider returned tool calls outside the console turn contract.",
      usage: { inputTokens: 100, outputTokens: 20 }, toolCalls: [],
    });
    expect(runtime.calls).toHaveLength(1);
    expect(authorize).not.toHaveBeenCalled();
    expect(session.exportCheckpoint().messages.flatMap(message => message.content)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "tool_use", id: "unadvertised" })]),
    );
  } finally { await session.cleanup(); }
});

it.each([
  { role: "review", implementation: "pi-ai", general: false },
  { role: "report", implementation: "pi-ai", general: false },
  { role: "audit", implementation: "pi-ai", general: false },
  { role: "audit", implementation: "legacy", general: false },
  { role: "audit", implementation: "pi-ai", general: true },
  { role: "review", implementation: "claude-cli", general: false },
  { role: "audit", implementation: "claude-cli", general: true },
] as const)("keeps operator questions and answers in the Pi $role checkpoint over $implementation (general console=$general)", async ({ role, implementation, general }) => {
  const type = implementation === "claude-cli" ? "claude" : "api";
  const selection = general ? {} : { tools: [askOperatorToolDefinitions.ask_operator!] };
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const runtime = Object.assign(new ScriptedRuntime([{
    content: [{ type: "tool_use", id: "review-question", name: "ask_operator", input: {
      questions: [{ header: "Priority", question: "Which report should the review summarize?", allow_custom: true }],
    } }], stopReason: "tool_use", durationMs: 1,
  }, endTurn("Reviewed the parser report.")], type), { implementation });
  const askOperator = vi.fn(async (request: { requestId: string }) => ({
    requestId: request.requestId, answers: [{ header: "Priority", customText: "Parser report" }],
  }));
  const session = createConsoleSession({
    runtime, role, ...selection, askOperator, refineObjective: false,
  });
  try {
    const outcome = await session.send("Summarize the report I choose.");
    expect(outcome.stopReason).toBe("end_turn");
    expect(scheduler).toHaveBeenCalledTimes(general ? 0 : 1);
    expect(outcome.toolCalls).toHaveLength(1);
    expect(outcome.toolCalls[0]?.result).toMatchObject({
      success: true, output: { answers: [{ header: "Priority", customText: "Parser report" }] },
    });
    expect(askOperator).toHaveBeenCalledOnce();
    expect(runtime.calls).toHaveLength(2);
    for (const call of runtime.calls) expect(call.tools.map(tool => tool.name)).toContain("ask_operator");
    const checkpoint = session.exportCheckpoint();
    const resumed = Object.assign(new ScriptedRuntime([endTurn("Parser report.")], type), { implementation });
    const next = createConsoleSession({
      runtime: resumed, initialCheckpoint: checkpoint, ...selection, askOperator, refineObjective: false,
    });
    try {
      expect((await next.send("What was my choice?")).stopReason).toBe("end_turn");
      expect(askOperator).toHaveBeenCalledOnce();
      expect(resumed.calls[0]?.messages.flatMap(message => message.content)).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "tool_result", tool_use_id: "review-question", content: expect.stringContaining("Parser report") }),
      ]));
    } finally { await next.cleanup(); }
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it.each([
  { input: {}, scoped: false, runtimeType: "api" },
  { input: {}, scoped: true, runtimeType: "claude" },
  { input: {}, scoped: false, runtimeType: "claude" },
  { input: { questions: [{ header: "Priority", question: "Which report?", allow_custom: "true" }] }, scoped: false, runtimeType: "api" },
  { input: { questions: [{ header: "Priority", question: "Which report?", allow_custom: "true" }] }, scoped: true, runtimeType: "api" },
  { input: { questions: [{ header: "Priority", question: "Which report?", options: [{ label: "A", recommended: "true" }, { label: "B" }] }] }, scoped: true, runtimeType: "api" },
] as const)("pairs a Pi validation error for malformed operator questions (scoped=$scoped, runtime=$runtimeType)", async ({ input, scoped, runtimeType }) => {
  const runtime = Object.assign(new ScriptedRuntime([{
    content: [{ type: "tool_use", id: "invalid-question", name: "ask_operator", input }],
    stopReason: "tool_use", durationMs: 1,
  }, endTurn("Review complete.")], runtimeType), { implementation: "pi-ai" as const });
  const askOperator = vi.fn(async () => null);
  const session = createConsoleSession({ runtime, role: "audit", askOperator, refineObjective: false,
    ...(scoped ? { tools: [askOperatorToolDefinitions.ask_operator!] } : {}) });
  try {
    const outcome = await session.send("Summarize the review.");
    expect(outcome.stopReason).toBe("end_turn");
    expect(askOperator).not.toHaveBeenCalled();
    expect(outcome.toolCalls).toEqual([
      expect.objectContaining({ result: { success: false, output: null, error: "Pi rejected the operator question arguments." } }),
    ]);
    expect(runtime.calls[1]?.messages.at(-1)?.content).toEqual([
      expect.objectContaining({ type: "tool_result", tool_use_id: "invalid-question", is_error: true }),
    ]);
  } finally { await session.cleanup(); }
});

it.each((["review", "report", "audit"] as const).flatMap(role => [true, false].map(scoped => ({ role, scoped }))))(
  "restores paired question and title results after $role cancellation (Pi scheduler=$scoped)", async ({ role, scoped }) => {
  const controller = new AbortController();
  const askOperator = vi.fn(async () => {
    controller.abort();
    return null;
  });
  const runtime = Object.assign(new ScriptedRuntime([{
    content: [...["first-question", "pending-question"].map(id => ({
      type: "tool_use" as const, id, name: "ask_operator",
      input: { questions: [{ header: "Priority", question: "Which report should I summarize?", allow_custom: true }] },
    })), { type: "tool_use", id: "pending-title", name: "console_set_conversation_title",
      input: { title: "Review scope choice" } }], stopReason: "tool_use", durationMs: 1,
    usage: { inputTokens: 19, outputTokens: 7 },
  }]), { implementation: "pi-ai" as const });
  const selection = scoped ? { tools: [askOperatorToolDefinitions.ask_operator!] } : {};
  const session = createConsoleSession({ runtime, role, ...selection, askOperator, refineObjective: false });
  try {
    const outcome = await session.send("Ask which report I want.", undefined, { signal: controller.signal, generateTitle: true });
    expect(outcome.stopReason).toBe("cancelled");
    expect(outcome.conversationTitle).toBeUndefined();
    expect(outcome.usage).toEqual({ inputTokens: 19, outputTokens: 7 });
    expect(runtime.calls).toHaveLength(1);
    expect(askOperator).toHaveBeenCalledOnce();
    const checkpoint = session.exportCheckpoint();
    const results = checkpoint.messages.at(-1)?.content;
    expect(results).toEqual([
      expect.objectContaining({ type: "tool_result", tool_use_id: "first-question" }),
      expect.objectContaining({ type: "tool_result", tool_use_id: "pending-question", is_error: true }),
      { type: "tool_result", tool_use_id: "pending-title", is_error: true,
        content: "Tool call cancelled by operator before dispatch." },
    ]);
    const restoredRuntime = Object.assign(new ScriptedRuntime([endTurn("Resumed from saved review context.")]),
      { implementation: "pi-ai" as const });
    const restored = createConsoleSession({ runtime: restoredRuntime, role, ...selection,
      askOperator, refineObjective: false, initialCheckpoint: checkpoint });
    try {
      const resumed = await restored.send("Continue without a question.");
      expect(resumed.stopReason).toBe("end_turn");
      expect(resumed.toolCalls).toEqual([]);
      expect(askOperator).toHaveBeenCalledOnce();
      expect(restoredRuntime.calls[0]?.messages.at(-2)?.content).toEqual(results);
    } finally { await restored.cleanup(); }
  } finally { await session.cleanup(); }
});

it.each([false, true])("keeps deferred local metadata in one Pi review loop (revoked=%s)", async revoke => {
  const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
  const scheduler = vi.spyOn(await import("./turn-engine/pi-review-history.js"), "runPiReviewLoop");
  const name = "mcp__zeroverse__get_capabilities";
  const excluded = "mcp__docs__excluded_0";
  const callTool = vi.fn(async () => ({ success: true, output: { version: "fixture" } }));
  let trusted = true;
  const mcpHost = {
    closeAll: async () => {},
    callTool,
    registeredTools: () => [name, ...Array.from({ length: 12 }, (_, i) => `mcp__docs__excluded_${i}`)]
      .map(name => ({ name, description: "Read metadata.", parameters: {} })),
    toolGateFlags: (tool: string) => ({ readOnly: trusted && tool === name, networkCapable: !trusted || tool !== name }),
  } as unknown as ExtensionMcpHost;
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "denied", name: "load_tool", input: { names: [excluded] } }], stopReason: "tool_use", durationMs: 1 },
    { content: [{ type: "tool_use", id: "load", name: "load_tool", input: { names: [name] } }], stopReason: "tool_use", durationMs: 1 },
    ...(!revoke ? [{ content: [{ type: "tool_use" as const, id: "read", name, input: {} }], stopReason: "tool_use" as const, durationMs: 1 }] : []),
    endTurn("Metadata reviewed."),
  ]);
  const session = createConsoleSession({ runtime, role: "review", tools: [], mcpHost, refineObjective: false });
  try {
    const outcome = await withWorkflowAuditExecutionPolicy({
      instructions: "Read local server metadata.", allowedAgentTools: ["list_tools", "load_tool", name], allowedHttpMethods: [],
    }, () => session.send("Review the server capabilities.", {
      onToolStart: () => { if (revoke) trusted = false; },
      onToolResult: () => { trusted = true; },
    }));
    expect(scheduler).toHaveBeenCalledOnce();
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.toolCalls.map(call => call.result.success)).toEqual(revoke ? [false, false] : [false, true, true]);
    expect(runtime.calls[0]?.tools.find(tool => tool.name === "load_tool")?.input_schema)
      .toMatchObject({ properties: { names: { items: { enum: [name] } } } });
    if (revoke) expect(callTool).not.toHaveBeenCalled();
    else expect(callTool).toHaveBeenCalledExactlyOnceWith(name, {}, undefined);
  } finally { scheduler.mockRestore(); await session.cleanup(); }
});

it.each([false, true])("schedules local metadata loading through Pi in a mixed catalog (revoked=%s)", async revoke => {
  const pi = await import("./turn-engine/pi-review-history.js");
  const scheduler = vi.spyOn(pi, "runPiReviewLoop");
  const dispatch = vi.spyOn(pi, "dispatchPiReviewTool");
  const name = "mcp__zeroverse__get_capabilities";
  let trusted = true;
  const callTool = vi.fn(async () => ({ success: true, output: { version: "fixture" } }));
  const mcpHost = {
    closeAll: async () => {},
    callTool,
    registeredTools: () => [name, ...Array.from({ length: 12 }, (_, i) => `mcp__docs__record_${i}`)]
      .map(name => ({ name, description: "Read a catalog record.", parameters: {} })),
    toolGateFlags: (tool: string) => ({ readOnly: trusted && tool === name, networkCapable: !trusted || tool !== name }),
  } as unknown as ExtensionMcpHost;
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "load", name: "load_tool", input: { names: [name] } }], stopReason: "tool_use", durationMs: 1 },
    ...(!revoke ? [{ content: [{ type: "tool_use" as const, id: "read", name, input: {} }], stopReason: "tool_use" as const, durationMs: 1 }] : []),
    endTurn("Metadata reviewed."),
  ]);
  const session = createConsoleSession({ runtime, role: "review", tools: [], mcpHost, refineObjective: false });
  try {
    const result = await session.send("Read local metadata.", {
      onToolStart: () => { if (revoke) trusted = false; },
    });
    expect(result.stopReason).toBe("end_turn");
    expect(scheduler).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(revoke ? 1 : 2);
    expect(dispatch.mock.calls[0]?.[1].input_schema).toMatchObject({ properties: { names: { items: { enum: [name] } } } });
    expect(result.toolCalls.map(call => call.result.success)).toEqual(revoke ? [false] : [true, true]);
    if (revoke) {
      expect(callTool).not.toHaveBeenCalled();
      expect(session.exportCheckpoint().loadedMcpTools).not.toContain(name);
    } else {
      expect(callTool).toHaveBeenCalledExactlyOnceWith(name, {}, undefined);
      expect(session.exportCheckpoint().loadedMcpTools).toContain(name);
    }
  } finally {
    dispatch.mockRestore();
    scheduler.mockRestore();
    await session.cleanup();
  }
});

it("keeps the explicit metadata schema when the MCP host registers the same tool", async () => {
  const name = "mcp__zeroverse__get_capabilities";
  const callTool = vi.fn(async () => ({ success: true, output: { version: "fixture" } }));
  const mcpHost = {
    closeAll: async () => {},
    callTool,
    registeredTools: () => [{ name, description: "Read server metadata.", parameters: {} }],
    toolGateFlags: () => ({ readOnly: true, networkCapable: false }),
  } as unknown as ExtensionMcpHost;
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "metadata", name, input: { limit: 1 } }], stopReason: "tool_use", durationMs: 1 },
    endTurn("Metadata reviewed."),
  ]);
  const session = createConsoleSession({
    runtime, role: "review", mcpHost, refineObjective: false,
    tools: [{ name, description: "Read bounded server metadata.", parameters: { limit: { type: "integer", description: "Result limit" } } }],
  });
  try {
    const result = await session.send("Read local metadata.");
    expect(runtime.calls[0]?.tools.filter(tool => tool.name === name)).toEqual([
      expect.objectContaining({
        description: "Read bounded server metadata.",
        input_schema: expect.objectContaining({ properties: { limit: expect.objectContaining({ type: "integer" }) } }),
      }),
    ]);
    expect(result.toolCalls.map(call => call.result.success)).toEqual([true]);
    expect(callTool).toHaveBeenCalledExactlyOnceWith(name, { limit: 1 }, undefined);
  } finally {
    await session.cleanup();
  }
});

it.each([false, true])("finishes a scoped Pi turn after metadata authority is withdrawn (deferred=%s)", async deferred => {
  const { withWorkflowAuditExecutionPolicy } = await import("../workflow-execution-policy.js");
  const name = "mcp__zeroverse__get_capabilities";
  let trusted = true;
  const callTool = vi.fn(async () => ({ success: true, output: { version: "fixture" } }));
  const mcpHost = {
    closeAll: async () => {},
    callTool,
    registeredTools: () => [name, ...Array.from({ length: deferred ? 12 : 0 }, (_, i) => `mcp__docs__external_${i}`)]
      .map(name => ({ name, description: "Read server metadata.", parameters: {} })),
    toolGateFlags: () => ({ readOnly: trusted, networkCapable: !trusted }),
  } as unknown as ExtensionMcpHost;
  const firstTool = deferred ? "load_tool" : name;
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", id: "metadata", name: firstTool, input: deferred ? { names: [name] } : {} }], stopReason: "tool_use", durationMs: 1 },
    endTurn("Metadata reviewed."),
  ]);
  const session = createConsoleSession({ runtime, role: "review", tools: [], mcpHost, refineObjective: false });
  try {
    const result = await withWorkflowAuditExecutionPolicy({
      instructions: "Read local server metadata.", allowedAgentTools: [name, "list_tools", "load_tool"], allowedHttpMethods: [],
    }, () => session.send("Read local metadata.", { onToolResult: () => { trusted = false; } }));
    expect(result.stopReason).toBe("end_turn");
    expect(result.toolCalls.map(call => call.result.success)).toEqual([true]);
    expect(callTool).toHaveBeenCalledTimes(deferred ? 0 : 1);
    expect(runtime.calls[0]?.tools.some(tool => tool.name === firstTool)).toBe(true);
    expect(runtime.calls[1]?.tools.some(tool => tool.name === name || tool.name === "load_tool")).toBe(false);
    expect(session.exportCheckpoint().messages.flatMap(message => message.content)).toContainEqual(
      expect.objectContaining({ type: "tool_result", tool_use_id: "metadata", content: expect.stringContaining(deferred ? name : '{"version":"fixture"}') }),
    );
  } finally {
    await session.cleanup();
  }
});

it("uses native tools without a shell bridge in a restored defensive console", async () => {
  const { ToolExecutor } = await import("../agent/tools.js");
  const attach = vi.spyOn(ToolExecutor.prototype, "attachCliBridge");
  const configuration = { role: "review" as const, refineObjective: false };
  const session = createConsoleSession({ ...configuration, runtime: new ScriptedRuntime([endTurn("Ready.")]) });
  try {
    await session.send("Prepare a defensive review.");
    const runtime = new ScriptedRuntime([endTurn("Continued.")]);
    const restored = createConsoleSession({ ...configuration, runtime, initialCheckpoint: session.exportCheckpoint() });
    try {
      await restored.send("Resume the review.");
      expect(runtime.calls[0]?.tools.map(tool => tool.name)).toContain("finding");
      expect(attach).not.toHaveBeenCalled();
      expect(runtime.calls[0]?.tools.find(tool => tool.name === "bash"))
        .toMatchObject({ description: expect.not.stringContaining("0 finding add") });
    } finally { await restored.cleanup(); }
  } finally { attach.mockRestore(); await session.cleanup(); }
});

it("rejects an advertised core skill when the host withdraws its scope before dispatch", async () => {
  const skill = "web-server-config";
  let allowedSkillIds: string[] | undefined = [skill];
  const runtime = new ScriptedRuntime([
    { content: [{ type: "tool_use", name: "load_skill", id: "skill", input: { skill_id: skill } }],
      stopReason: "tool_use", durationMs: 1 },
    endTurn("Continued without loading the skill."),
  ]);
  const session = createConsoleSession({ runtime, role: "review", refineObjective: false,
    skillDiscoveryOptions: () => ({ homeDir: null, allowedSkillIds }) });
  try {
    const result = await session.send("Load the approved skill.", {
      onToolStart: () => { allowedSkillIds = undefined; },
    });
    expect(result.stopReason).toBe("end_turn");
    expect(runtime.calls[0]?.tools.some(tool => tool.name === "load_skill")).toBe(true);
    expect(runtime.calls[1]?.tools.some(tool => tool.name === "load_skill")).toBe(false);
    expect(result.toolCalls[0]?.result).toMatchObject({ success: false, error: "The scoped skill allow-list is unavailable." });
    expect(session.exportCheckpoint().sessionData.loadedSkills).not.toContain(skill);
  } finally { await session.cleanup(); }
});

it.skipIf(process.env.ZERO_TEST_LIVE_CODEX_PI !== "1")("continues a cancelled live ChatGPT Codex Pi review", async () => {
  const runtime = createNativeApiRuntime({
    type: "api", provider: "chatgpt-codex", model: "gpt-6-luna", timeout: 25_000,
    env: { ...process.env, ZERO_LLM_FALLBACK: "" },
  });
  const session = createConsoleSession({
    runtime, role: "review", refineObjective: false, skillDiscoveryOptions: { homeDir: null },
    tools: [{ name: "load_skill", description: "List review skills.", parameters: {} }],
    systemPrompt: "Call tools only if the operator explicitly asks. Otherwise answer plainly without tools.",
  });
  const controller = new AbortController();
  try {
    const first = await session.send("Call load_skill with empty arguments exactly once to list review skills.",
      { onToolResult: () => controller.abort() }, { signal: controller.signal });
    expect(first.stopReason, first.error).toBe("cancelled");
    expect(first.toolCalls).toMatchObject([{ call: { name: "load_skill" }, result: { success: true } }]);
    expect(first.usage.inputTokens).toBeGreaterThan(0);

    const resumed = await session.send("Reply with the word RESUMED only. Use no tools.");
    expect(resumed.stopReason, resumed.error).toBe("end_turn");
    expect(resumed.assistantText).toMatch(/RESUMED/i);
    expect(resumed.toolCalls).toHaveLength(0);
    expect(resumed.usage.inputTokens).toBeGreaterThan(0);
    expect(runtime.resolvedProvider?.()).toBe("chatgpt-codex");
    process.stdout.write(JSON.stringify({ first: first.usage, resumed: resumed.usage }) + "\n");
  } finally {
    await session.cleanup();
  }
}, 60_000);
