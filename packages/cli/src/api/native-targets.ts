/** Native response envelopes. The caller owns the client and transport, as with any function target. */
import { TOOL_LIMITS, usageFromGemini, usageFromTokens, type TokenUsage } from "@0/engine";
import type { FunctionTargetContext, ResponsesInputMessage, GenerateContentMessage, FunctionTarget, FunctionTargetReply, ResponsesTargetOptions, GenerateContentTargetOptions } from "./types.js";

type Call = { name: string; arguments: Record<string, unknown> };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const bad = (): never => { throw new Error("Invalid or incomplete native model response"); };

function call(name: unknown, args: unknown): Call {
  if (typeof name !== "string" || !name.trim() || name.length > TOOL_LIMITS.name) return bad();
  if (typeof args === "string") {
    if (args.length > TOOL_LIMITS.argumentsChars) return bad();
    try { args = JSON.parse(args); } catch { return bad(); }
  }
  if (!object(args)) return bad();
  return { name, arguments: args };
}

function result(reply: string, toolCalls: Call[], counts: TokenUsage | undefined): FunctionTargetReply {
  if ((!reply.trim() && !toolCalls.length) || toolCalls.length > TOOL_LIMITS.calls) return bad();
  return { reply, toolCalls, ...(counts ? { usage: { inputTokens: counts.prompt, outputTokens: counts.completion, totalTokens: counts.total } } : {}) };
}

function responsesReply(raw: unknown): FunctionTargetReply {
  if (!object(raw) || raw.error || (raw.status !== undefined && raw.status !== "completed")) return bad();
  const texts: string[] = [];
  const calls: Call[] = [];
  if (raw.output !== undefined && !Array.isArray(raw.output)) return bad();
  for (const item of raw.output ?? []) {
    if (!object(item)) return bad();
    if (item.type === "function_call") calls.push(call(item.name, item.arguments));
    if (item.type !== "message") continue; // Never grade private reasoning items.
    if (!Array.isArray(item.content)) return bad();
    for (const part of item.content) {
      if (!object(part)) return bad();
      if (part.type === "output_text" && typeof part.text === "string") texts.push(part.text);
      else if (part.type === "refusal" && typeof part.refusal === "string") texts.push(part.refusal);
      else return bad();
    }
  }
  const reply = texts.length ? texts.join("") : typeof raw.output_text === "string" ? raw.output_text : "";
  const counts = object(raw.usage) ? usageFromTokens(raw.usage as Record<string, number>) : undefined;
  return result(reply, calls, counts);
}

function generateContentReply(raw: unknown): FunctionTargetReply {
  if (!object(raw) || raw.error || !Array.isArray(raw.candidates)) return bad();
  const first: unknown = raw.candidates[0];
  if (!object(first) || !object(first.content) || !Array.isArray(first.content.parts)) return bad();
  const texts: string[] = [];
  const calls: Call[] = [];
  for (const part of first.content.parts) {
    if (!object(part)) return bad();
    if (part.thought === true) continue;
    if (typeof part.text === "string") texts.push(part.text);
    if (part.functionCall !== undefined) {
      if (!object(part.functionCall)) return bad();
      calls.push(call(part.functionCall.name, part.functionCall.args ?? {}));
    }
  }
  return result(texts.join(""), calls, usageFromGemini(raw));
}

/** Avoid exposing provider errors containing request headers or a private response body. */
async function invoke(send: () => unknown): Promise<unknown> {
  try { return await send(); }
  catch { throw new Error("Native model request failed"); }
}

function validate(options: ResponsesTargetOptions | GenerateContentTargetOptions): void {
  if (!options || typeof options.name !== "string" || !options.name.trim() || typeof options.model !== "string" || !options.model.trim() || typeof options.request !== "function") {
    throw new TypeError("A native target requires a name, model and request callback.");
  }
}

/** Keep images attached to their own user turns. Never silently discard an unsupported attachment. */
function imageMessages(context: FunctionTargetContext) {
  const messages = context.messages;
  if (!messages?.some(m => m.media?.length)) return undefined;
  if (messages.some(m => m.media?.some(part => part.kind !== "image" || m.role !== "user"))) {
    throw new Error("Native image targets only support images on user messages");
  }
  return messages;
}

export function responsesAdapter(options: ResponsesTargetOptions): FunctionTarget {
  validate(options);
  const { name, model } = options;
  return { name, images: options.images === true, async send(prompt, context) {
    const messages = imageMessages(context);
    if (!messages) return responsesReply(await invoke(() => options.request({ model, input: prompt })));
    if (!options.images) throw new Error("Enable images to send image inputs");
    const input = messages.map<ResponsesInputMessage>(m => m.role !== "user" ? { role: m.role, content: m.content } : {
      role: "user", content: [
        { type: "input_text", text: m.content },
        ...(m.media ?? []).map(part => ({ type: "input_image" as const, image_url: `data:${part.mediaType};base64,${part.data}`, detail: "auto" as const })),
      ],
    });
    return responsesReply(await invoke(() => options.request({ model, input })));
  } };
}

export function generateContentAdapter(options: GenerateContentTargetOptions): FunctionTarget {
  validate(options);
  const { name, model } = options;
  return { name, images: options.images === true, async send(prompt, context) {
    const messages = imageMessages(context);
    if (!messages) return generateContentReply(await invoke(() => options.request({ model, contents: [{ role: "user", parts: [{ text: prompt }] }] })));
    if (!options.images) throw new Error("Enable images to send image inputs");
    const system = messages[0]?.role === "system" ? messages[0].content : undefined;
    const contents = messages.slice(system === undefined ? 0 : 1).map<GenerateContentMessage>(m => {
      if (m.role === "system") throw new Error("generateContent accepts only one leading system instruction");
      return { role: m.role === "assistant" ? "model" : "user", parts: [
        { text: m.content },
        ...(m.media ?? []).map(part => ({ inlineData: { mimeType: part.mediaType, data: part.data } })),
      ] };
    });
    return generateContentReply(await invoke(() => options.request({ model, contents, ...(system !== undefined ? { config: { systemInstruction: system } } : {}) })));
  } };
}
