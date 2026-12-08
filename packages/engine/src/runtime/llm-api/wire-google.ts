import { type NativeContentBlock, type NativeRuntimeResult, type NativeToolDef, type RuntimeResult } from "../types.js";
import { type ApiProvider, type WireApi } from "./provider-config.js";
import { readGoogleUsage } from "./usage-parsing.js";

let googleFunctionCallSequence = 0;

export function buildLegacyGoogleBody(systemPrompt: string, prompt: string, maxOutputTokens: number): string {
  return JSON.stringify({
    ...(systemPrompt
      ? { systemInstruction: { parts: [{ text: systemPrompt }] } }
      : {}),
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens },
  });
}

export function parseLegacyGoogleResponse(json: Record<string, unknown>): { text: string; usage?: RuntimeResult["usage"] } {
  const candidates = json.candidates as Array<{ content?: { parts?: Array<Record<string, unknown>> } }> | undefined;
  const text =
    candidates?.[0]?.content?.parts
      ?.filter((part: Record<string, unknown>) => typeof part.text === "string")
      .map((part: Record<string, unknown>) => part.text as string)
      .join("\n") ?? "";
  const usage = json.usageMetadata ? readGoogleUsage(json.usageMetadata) : undefined;
  return { text, usage };
}

export function buildNativeGoogleBody(
  system: string,
  tools: NativeToolDef[],
  maxOutputTokens: number,
  contents: unknown[],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
    generationConfig: { maxOutputTokens },
  };
  if (tools.length > 0) {
    body.tools = [{
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: tool.input_schema,
      })),
    }];
  }
  return body;
}

export function parseNativeGoogleResponse(
  json: Record<string, unknown>,
  identity: { provider: ApiProvider; model: string; wireApi: WireApi },
): {
  content: NativeContentBlock[];
  stopReason: "end_turn" | "tool_use" | "max_tokens";
  usage?: NativeRuntimeResult["usage"];
  providerRaw?: NativeRuntimeResult["providerRaw"];
} {
  const candidates = json.candidates as Array<{ content?: { parts?: unknown }; finishReason?: unknown }> | undefined;
  const candidate = candidates?.[0];
  const rawParts = Array.isArray(candidate?.content?.parts)
    ? candidate.content.parts as Array<Record<string, unknown>>
    : [];
  const content: NativeContentBlock[] = [];
  let providerRaw: NativeRuntimeResult["providerRaw"];
  if (rawParts.length > 0) {
    providerRaw = {
      provider: identity.provider,
      model: identity.model,
      wireApi: identity.wireApi,
      output: rawParts,
    };
  }
  for (const part of rawParts) {
    if (typeof part.text === "string") {
      content.push({ type: "text", text: part.text });
      continue;
    }
    const call =
      part.functionCall && typeof part.functionCall === "object"
        ? part.functionCall as Record<string, unknown>
        : undefined;
    if (call && typeof call.name === "string") {
      content.push({
        type: "tool_use",
        id: typeof call.id === "string" ? call.id : `google-call-${++googleFunctionCallSequence}`,
        name: call.name,
        input:
          call.args && typeof call.args === "object" && !Array.isArray(call.args)
            ? call.args as Record<string, unknown>
            : {},
      });
    }
  }
  const finishReason = String(candidate?.finishReason ?? "").toUpperCase();
  const stopReason = content.some((block) => block.type === "tool_use")
    ? "tool_use"
    : finishReason === "MAX_TOKENS"
      ? "max_tokens"
      : "end_turn";
  const usage = json.usageMetadata ? readGoogleUsage(json.usageMetadata) : undefined;
  return { content, stopReason, usage, providerRaw };
}
