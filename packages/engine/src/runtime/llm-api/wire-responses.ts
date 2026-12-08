import { features } from "../../config/features.js";
import { type NativeMessage, type NativeToolDef, type RuntimeResult } from "../types.js";
import { defaultReasoningEffort, type ApiProvider, type WireApi } from "./provider-config.js";
import { readResponsesUsage } from "./usage-parsing.js";

export function buildLegacyResponsesBody(input: {
  provider: ApiProvider;
  model: string;
  completionLimit: number;
  systemPrompt: string;
  prompt: string;
}): string {
  // Azure Responses API format
  const bodyInput: Array<Record<string, unknown>> = [];
  if (input.systemPrompt) {
    bodyInput.push({
      role: "system",
      content: [{ type: "input_text", text: input.systemPrompt }],
    });
  }
  bodyInput.push({
    role: "user",
    content: [{ type: "input_text", text: input.prompt }],
  });

  const isCodex = input.provider === "chatgpt-codex";
  return JSON.stringify({
    model: input.model,
    input: bodyInput,
    ...(isCodex ? { store: false } : { max_output_tokens: input.completionLimit }),
    ...(input.provider === "chatgpt-plan" ? { store: false, stream: true } : {}),
  });
}

export function parseLegacyResponsesResponse(json: Record<string, unknown>): { text: string; usage?: RuntimeResult["usage"] } {
  const text =
    typeof json.output_text === "string" && json.output_text.trim()
      ? json.output_text
      : Array.isArray(json.output)
        ? json.output
            .flatMap((item: Record<string, unknown>) => Array.isArray(item.content) ? item.content : [])
            .filter((block: Record<string, unknown>) => block.type === "output_text")
            .map((block: Record<string, unknown>) => String(block.text ?? ""))
            .join("\n")
        : "";
  const usage = json.usage ? readResponsesUsage(json.usage) : undefined;
  return { text, usage };
}

export function buildNativeResponsesBody(params: {
  provider: ApiProvider;
  model: string;
  wireApi: WireApi;
  reasoningEffort?: string;
  serverCompactionTokens?: number;
  completionLimit: number;
  system: string;
  messages: NativeMessage[];
  tools: NativeToolDef[];
}): Record<string, unknown> {
  // Responses API uses a flat list of items, not role-based messages.
  // function_call and function_call_output are top-level items, not nested
  // inside content arrays. See: developers.openai.com/docs/api-reference/responses
  //
  // ChatGPT Codex backend deviates: the system/developer prompt MUST
  // travel as the top-level `instructions` body field, not as a
  // role:"system" item inside `input`. A request without `instructions`
  // gets a 400 `{"detail":"Instructions are required"}` regardless of
  // what's in `input`. Send the prompt as `instructions` for codex and
  // skip the in-input system message.
  const isCodexProvider = params.provider === "chatgpt-codex" || params.provider === "chatgpt-plan";
  const input: Array<Record<string, unknown>> = isCodexProvider
    ? []
    : [
      {
        role: "system",
        content: [{ type: "input_text", text: params.system }],
      },
    ];

  for (const m of params.messages) {
    // ── Retained reasoning ──
    // When this assistant turn carries the provider's own item array AND
    // it was produced by exactly this provider+model+wireApi, replay it
    // verbatim. That is the only supported way to return encrypted
    // reasoning on this backend: `previous_response_id` is unsupported,
    // and a field-by-field reconstruction cannot honour "a reasoning item
    // must be immediately followed by the item it produced" — the flush
    // below emits pending text as a `{role, content}` message BEFORE the
    // function_call, which would land a message between the two and 400
    // with `Item 'rs_…' … without its required following item`.
    //
    // The `continue` is load-bearing: falling through would emit the raw
    // items AND their reconstructed twins.
    //
    // Any identity mismatch degrades to today's exact behaviour, which is
    // also the model-switch strip point — encrypted reasoning is bound to
    // the model that produced it. That covers the ensemble runtime
    // (`openrouter.ts`), which hands ONE shared messages array to N models
    // and appends the winner's turn back: every non-producing model sees a
    // mismatch and reconstructs, instead of 400-ing on a sibling's items.
    if (
      features.retainedReasoning
      && m.role === "assistant"
      && m.providerRaw
      && m.providerRaw.provider === params.provider
      && m.providerRaw.model === params.model
      && m.providerRaw.wireApi === params.wireApi
      && m.providerRaw.output.length > 0
    ) {
      input.push(...(m.providerRaw.output as Array<Record<string, unknown>>));
      continue;
    }

    // Collect text blocks into a role-based message. The OpenAI Responses
    // API distinguishes text content by producer: user/system/developer
    // roles use `input_text`, but the assistant role must use
    // `output_text` (or `refusal`). Sending `input_text` on an assistant
    // message yields a 400 on Azure with:
    //   "Invalid value: 'input_text'. Supported values are:
    //    'output_text' and 'refusal'."
    // The agent loop replays the assistant's prior text replies on every
    // turn, so this bug used to kill every multi-turn scan on Azure
    // starting at turn 2 — the error was misdiagnosed as a "max turns
    // without completion" because each retry failed with the same 400.
    const assistantText = m.role === "assistant";
    const textType = assistantText ? "output_text" : "input_text";
    const textBlocks: Array<Record<string, unknown>> = [];
    for (const block of m.content) {
      if (block.type === "text") {
        textBlocks.push({ type: textType, text: block.text });
      } else if (block.type === "image") {
        textBlocks.push({ type: "input_image", image_url: `data:${block.mediaType};base64,${block.data}` });
      } else if (block.type === "tool_use") {
        // Flush any pending text blocks first
        if (textBlocks.length > 0) {
          input.push({ role: m.role, content: [...textBlocks] });
          textBlocks.length = 0;
        }
        // Assistant tool_use → top-level function_call item
        input.push({
          type: "function_call",
          call_id: block.id,
          ...(params.provider === "chatgpt-plan" ? { namespace: "zero" } : {}),
          name: block.name,
          arguments: JSON.stringify(block.input),
        });
      } else if (block.type === "tool_result") {
        // Flush any pending text blocks first
        if (textBlocks.length > 0) {
          input.push({ role: m.role, content: [...textBlocks] });
          textBlocks.length = 0;
        }
        // Tool result → top-level function_call_output item
        input.push({
          type: "function_call_output",
          call_id: block.tool_use_id,
          output: block.content,
        });
      }
    }
    // Flush remaining text blocks
    if (textBlocks.length > 0) {
      input.push({ role: m.role, content: textBlocks });
    }
  }

  const reasoningEffort = params.reasoningEffort ?? defaultReasoningEffort(params.model);
  // Codex backend rejects `max_output_tokens` set explicitly +
  // expects `store: false` to stay stateless (opencode
  // transform.ts:1056-1063 sets these for every Responses
  // request). For the public Platform API path keep the
  // explicit cap so we stay budget-bounded. Diff is per-key,
  // not per-shape — same body otherwise.
  const isCodex = params.provider === "chatgpt-codex";
  const body: Record<string, unknown> = {
    model: params.model,
    ...(params.provider === "chatgpt-plan" ? { store: false, stream: true } : {}),
    input,
    ...(isCodex || params.provider === "chatgpt-plan"
      ? { store: false, instructions: params.system }
      : { max_output_tokens: params.completionLimit }),
    ...(reasoningEffort
      ? {
        reasoning: {
          effort: reasoningEffort,
          summary: "auto",
        },
        include: ["reasoning.encrypted_content"],
      }
      : {}),
    // Server-side compaction, opt-in per runtime. ZDR-friendly: it works
    // with `store: false`, so nothing is retained server-side between
    // requests. Only the loops with no context strategy of their own ask
    // for it — the native loop compacts client-side and must not be
    // compacted twice.
    //
    // SHAPE IS LOAD-BEARING and was verified live against
    // chatgpt.com/backend-api/codex/responses, because this backend
    // rejects unknown and mis-typed body fields rather than ignoring
    // them (a bogus field returns
    // `400 Unsupported parameter: <name>`):
    //   [{"type":"compaction","compact_threshold":N}]  → 200
    //   {"compaction":{"compact_threshold":N}}         → 400 expected an
    //                                                    array of objects
    //   [{"compaction":{...}}]                         → 400 missing
    //                                                    'context_management[0].type'
    //   []                                             → 400 minimum
    //                                                    length 1
    // The object form is what the public Responses docs show; it is not
    // what this backend takes. Never emit the key with an empty array —
    // that is a hard 400, hence the guard rather than a `.filter()`.
    //
    // Only the two stages that opt in send this, and they run on the
    // Codex backend. The shape is UNVERIFIED on plain OpenAI / Azure
    // Responses; if a caller ever enables it there, verify with a live
    // request before trusting it.
    ...(params.serverCompactionTokens
      ? {
        context_management: [
          { type: "compaction", compact_threshold: params.serverCompactionTokens },
        ],
      }
      : {}),
  };

  if (params.tools.length > 0) {
    body.tools = params.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      // Codex backend's Responses API expects `strict` alongside
      // parameters. `false` keeps schema enforcement off so a model
      // that drifts on argument shape still emits the call instead
      // of failing it server-side. The public OpenAI Responses
      // schema tolerates the extra field.
      strict: false,
      parameters: t.input_schema,
    }));
    if (params.provider === "chatgpt-plan") body.tools = [{ type: "namespace", name: "zero", description: "0 local investigation tools", tools: body.tools }];
    if (isCodex) {
      // Every reference Codex client (openai/codex,
      // glowbom/glowby) sets these. Omitting them shouldn't be
      // fatal — the backend doesn't 400 — but it leaves the
      // tool-invocation policy implicit. Setting them explicitly
      // matches the canonical client behaviour and rules out a
      // server-side default that gates tool use.
      body.tool_choice = "auto";
      body.parallel_tool_calls = true;
    }
  }

  return body;
}
