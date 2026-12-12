import { isDeepStrictEqual } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall as PiToolCall } from "@earendil-works/pi-ai";
import type { NativeContentBlock, NativeToolDef } from "../types.js";

type NativeCall = Extract<NativeContentBlock, { type: "tool_use" }>;

/** Pi schedules the call. The host owns authorization, original arguments, and the actual result. */
export async function runPiHostTool<T extends { success: boolean }>(
  block: NativeCall,
  definition: NativeToolDef,
  parameters: NativeToolDef["input_schema"],
  dispatch: () => Promise<T>,
  options: { rejected: string; failed: string; preserveArguments?: boolean },
  signal?: AbortSignal,
): Promise<T | { success: false; output: null; error: string }> {
  const { runToolCall } = await import("@earendil-works/pi-agent-core");
  let result: T | undefined;
  let started = false;
  const tool: AgentTool = {
    name: definition.name, label: definition.name, description: definition.description, parameters,
    execute: async (_id, args) => {
      if (options.preserveArguments && !isDeepStrictEqual(block.input, args)) {
        return { content: [{ type: "text", text: options.rejected }], details: undefined, isError: true };
      }
      started = true;
      result = await dispatch();
      return { content: [{ type: "text", text: result.success ? "Completed." : "Request rejected." }], details: undefined, isError: !result.success };
    },
  };
  const call: PiToolCall = { type: "toolCall", id: block.id, name: block.name, arguments: structuredClone(block.input) as PiToolCall["arguments"] };
  const assistantMessage: AssistantMessage = {
    role: "assistant", api: "openai-responses", provider: "openai", model: "local-tool-dispatch",
    content: [call], stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  await runToolCall(call, { assistantMessage, tools: [tool], context: { tools: [tool], messages: [assistantMessage] }, signal });
  return result ?? { success: false, output: null, error: started ? options.failed
    : signal?.aborted ? "Tool call cancelled before dispatch." : options.rejected };
}
