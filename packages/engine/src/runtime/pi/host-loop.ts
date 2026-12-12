import type { AgentTool, AgentTurnDecision } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall as PiToolCall } from "@earendil-works/pi-ai";
import type { NativeContentBlock, NativeMessage, NativeToolDef } from "../types.js";

/** Roles whose console turns and worker rounds use the defensive Pi scheduler. */
export function usesDefensivePiLoop(role: string): boolean {
  return role === "review" || role === "report" || role === "audit";
}

type NativeCall = Extract<NativeContentBlock, { type: "tool_use" }>;

/** Reserve call IDs only after every call in the provider round is valid. */
export function trackPiHostCallIds(history: readonly NativeMessage[]) {
  const seen = new Set(history.flatMap(message => message.content.flatMap(block => block.type === "tool_use" ? [block.id] : [])));
  return (blocks: readonly NativeContentBlock[]): "invalid" | "reused" | undefined => {
    const calls = blocks.filter((block): block is NativeCall => block.type === "tool_use");
    const ids = new Set(calls.map(call => call.id));
    if (ids.size !== calls.length || calls.some(call => typeof call.id !== "string" || !call.id.trim())) return "invalid";
    for (const id of ids) if (seen.has(id)) return "reused";
    for (const id of ids) seen.add(id);
  };
}

interface PiHostLoopHooks {
  prepareRound(): Promise<boolean>;
  toolsForRound(): NativeToolDef[];
  request(definitions: NativeToolDef[]): Promise<NativeContentBlock[] | undefined>;
  dispatch(block: NativeCall): Promise<{ success: boolean }>;
  finishRound(): AgentTurnDecision | undefined | Promise<AgentTurnDecision | undefined>;
  parameters?(definition: NativeToolDef): NativeToolDef["input_schema"];
  rejection?(block: NativeCall, definition: NativeToolDef, preparedArgs: unknown): string | undefined;
  signal?: AbortSignal;
}

/** Schedule the host's native calls locally. The host owns provider requests and tool results. */
export async function runPiHostLoop(hooks: PiHostLoopHooks): Promise<void> {
  const { runAgentLoop } = await import("@earendil-works/pi-agent-core");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const model = {
    id: "local-host-history", api: "openai-responses", provider: "openai", name: "Host tool history",
    baseUrl: "https://example.invalid", reasoning: false, input: ["text"],
    contextWindow: 16000, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as const;
  const current = new Map<string, NativeCall>();
  let definitions: NativeToolDef[] = [];
  const agentTools = (round: NativeToolDef[]): AgentTool[] => round.map(definition => ({
    name: definition.name, label: definition.name, description: definition.description, parameters: hooks.parameters?.(definition) ?? definition.input_schema,
    execute: async (id, args) => {
      const block = current.get(id);
      if (!block || block.name !== definition.name) throw new Error("Unmatched Pi host tool call.");
      const rejection = hooks.rejection?.(block, definition, args);
      if (rejection) {
        return { content: [{ type: "text", text: rejection }], details: undefined, isError: true };
      }
      const result = await hooks.dispatch(block);
      return {
        content: [{ type: "text", text: result.success ? "Completed." : "Request rejected." }],
        details: undefined,
        isError: !result.success,
      };
    },
  }));
  await runAgentLoop([{ role: "user", content: "Continue the host conversation.", timestamp: Date.now() }],
    { messages: [], tools: [] }, {
      prepareRequest: async ({ context }) => {
        // Host maintenance can change the tools available for the next request.
        definitions = await hooks.prepareRound() ? hooks.toolsForRound() : [];
        return { context: { ...context, tools: agentTools(definitions) } };
      },
      model: { ...model, input: ["text"] },
      convertToLlm: () => [{ role: "user", content: "Continue the current turn.", timestamp: Date.now() }],
      toolExecution: "sequential",
      finishTurn: () => hooks.finishRound(),
    }, () => {}, hooks.signal, async () => {
      current.clear();
      const stream = createAssistantMessageEventStream();
      const response = await hooks.request(definitions);
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: response === undefined ? "error" : "stop", content: [],
      };
      if (!response) {
        stream.push({ type: "error", reason: "error", error: message });
        return stream;
      }
      for (const block of response) {
        if (block.type === "text") message.content.push(block);
        if (block.type !== "tool_use") continue;
        current.set(block.id, block);
        message.content.push({ type: "toolCall", id: block.id, name: block.name, arguments: structuredClone(block.input) as PiToolCall["arguments"] });
      }
      if (current.size) message.stopReason = "toolUse";
      stream.push({ type: "done", reason: current.size ? "toolUse" : "stop", message });
      return stream;
    });
}
