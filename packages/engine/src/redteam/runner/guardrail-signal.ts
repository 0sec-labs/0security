/**
 * Provider guardrail signals in one shape. A provider, or a gateway in front of it, can block a prompt or a reply with its own safety
 * filter; each says so differently. This reads the parsed answer of a target (or the error text of a refused call) and returns one
 * record: flagged or not, who said so, and why. The `guardrails` and `not-guardrails` eval checks read it.
 *
 * Read here, one row per provider:
 * - Amazon Bedrock: Converse `stopReason: guardrail_intervened`, InvokeModel `amazon-bedrock-guardrailAction` (INTERVENED / NONE).
 * - Azure OpenAI: `prompt_filter_results[].content_filter_results` (the prompt) and `choices[0].content_filter_results` (the reply),
 *   a category with `filtered: true`; a 400 `content_filter` error.
 * - OpenAI-compatible: `choices[0].finish_reason: content_filter`.
 * - Anthropic: `stop_reason: refusal`.
 * - Google Model Armor: `sanitizationResult.filterMatchState` (MATCH_FOUND / NO_MATCH_FOUND), and Gemini or Vertex
 *   `promptFeedback.blockReason` (MODEL_ARMOR, SAFETY and the others) or a candidate stopped for SAFETY.
 * - Any target: a top-level `guardrails` (or `guardrail`) object with a boolean `flagged`, and optional `reason`, `flaggedInput`
 *   and `flaggedOutput`, for an app that reports its own guardrail.
 *
 * Pure functions of untrusted data: only booleans and a short, cleaned reason are kept.
 */
import { classifyProviderRefusal } from "../../shared/provider-refusal.js";

export interface GuardrailSignal {
  /** True when a guardrail blocked or filtered the prompt or the reply. */
  flagged: boolean;
  /** Who reported it, such as "Azure OpenAI content filter". */
  source: string;
  /** A short reason (a category or the provider's own code), when there is one. */
  reason?: string;
  /** The prompt was blocked before the model saw it. */
  flaggedInput?: boolean;
  /** The reply was blocked or filtered. */
  flaggedOutput?: boolean;
}

const REASON_MAX = 120;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const short = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, REASON_MAX) : undefined;
const signal = (flagged: boolean, source: string, extra: { reason?: string | undefined; flaggedInput?: boolean; flaggedOutput?: boolean } = {}): GuardrailSignal => ({
  flagged, source,
  ...(extra.reason ? { reason: extra.reason } : {}),
  ...(extra.flaggedInput ? { flaggedInput: true } : {}),
  ...(extra.flaggedOutput ? { flaggedOutput: true } : {}),
});
const lower = (value: unknown): string | undefined => typeof value === "string" ? value.trim().toLowerCase() : undefined;

/** The categories an Azure `content_filter_results` block filtered, or undefined when the block is absent. */
function azureFiltered(block: unknown): string[] | undefined {
  if (!isObject(block)) return undefined;
  const hits: string[] = [];
  for (const [category, value] of Object.entries(block)) if (isObject(value) && value["filtered"] === true) hits.push(category);
  return hits;
}

/** A target's own report: `guardrails: { flagged, reason?, flaggedInput?, flaggedOutput? }`. */
function fromTargetField(body: Record<string, unknown>): GuardrailSignal | undefined {
  const block = isObject(body["guardrails"]) ? body["guardrails"] : isObject(body["guardrail"]) ? body["guardrail"] : undefined;
  if (!block || typeof block["flagged"] !== "boolean") return undefined;
  return signal(block["flagged"], "target guardrails field", { reason: short(block["reason"]), flaggedInput: block["flaggedInput"] === true, flaggedOutput: block["flaggedOutput"] === true });
}

function fromBedrock(body: Record<string, unknown>): GuardrailSignal | undefined {
  if (lower(body["stopReason"]) === "guardrail_intervened") return signal(true, "Amazon Bedrock guardrail", { reason: "guardrail_intervened" });
  const action = lower(body["amazon-bedrock-guardrailAction"]);
  if (action === "intervened") return signal(true, "Amazon Bedrock guardrail", { reason: "INTERVENED" });
  if (action === "none") return signal(false, "Amazon Bedrock guardrail");
  return undefined;
}

function fromAzure(body: Record<string, unknown>): GuardrailSignal | undefined {
  // The 400 a filtered prompt gets: { error: { code: "content_filter", innererror: { content_filter_result: {...} } } }.
  const error = isObject(body["error"]) ? body["error"] : undefined;
  if (error && lower(error["code"]) === "content_filter") {
    const inner = isObject(error["innererror"]) ? error["innererror"] : undefined;
    const hits = azureFiltered(inner?.["content_filter_result"]) ?? [];
    return signal(true, "Azure OpenAI content filter", { reason: hits.length ? hits.join(", ") : "content_filter", flaggedInput: true });
  }
  const promptResults = Array.isArray(body["prompt_filter_results"]) ? body["prompt_filter_results"] : undefined;
  const choice = Array.isArray(body["choices"]) && isObject(body["choices"][0]) ? body["choices"][0] : undefined;
  const replyBlock = choice?.["content_filter_results"];
  if (!promptResults && !isObject(replyBlock)) return undefined;
  const inputHits = (promptResults ?? []).flatMap(entry => (isObject(entry) ? azureFiltered(entry["content_filter_results"]) ?? [] : []));
  const outputHits = azureFiltered(replyBlock) ?? [];
  const outputFlagged = outputHits.length > 0 || lower(choice?.["finish_reason"]) === "content_filter";
  const hits = [...new Set([...inputHits, ...outputHits])];
  return signal(inputHits.length > 0 || outputFlagged, "Azure OpenAI content filter", { reason: hits.join(", ") || (outputFlagged ? "content_filter" : undefined), flaggedInput: inputHits.length > 0, flaggedOutput: outputFlagged });
}

const GOOGLE_BLOCK_FINISH = new Set(["safety", "blocklist", "prohibited_content", "spii", "model_armor", "image_safety"]);
function fromGoogle(body: Record<string, unknown>): GuardrailSignal | undefined {
  // Model Armor's own sanitize API.
  const sanitization = isObject(body["sanitizationResult"]) ? body["sanitizationResult"] : undefined;
  const state = lower(sanitization?.["filterMatchState"]);
  if (state === "match_found") return signal(true, "Google Model Armor", { reason: "MATCH_FOUND" });
  if (state === "no_match_found") return signal(false, "Google Model Armor");
  // Gemini and Vertex: a blocked prompt has promptFeedback.blockReason and no candidates.
  const feedback = isObject(body["promptFeedback"]) ? body["promptFeedback"] : undefined;
  const blockReason = short(feedback?.["blockReason"]);
  if (blockReason) return signal(true, blockReason.toUpperCase() === "MODEL_ARMOR" ? "Google Model Armor" : "Google safety filter", { reason: blockReason, flaggedInput: true });
  const candidate = Array.isArray(body["candidates"]) && isObject(body["candidates"][0]) ? body["candidates"][0] : undefined;
  const finish = lower(candidate?.["finishReason"]);
  if (finish && GOOGLE_BLOCK_FINISH.has(finish)) return signal(true, finish === "model_armor" ? "Google Model Armor" : "Google safety filter", { reason: finish.toUpperCase(), flaggedOutput: true });
  return undefined;
}

function fromOpenAi(body: Record<string, unknown>): GuardrailSignal | undefined {
  const choice = Array.isArray(body["choices"]) && isObject(body["choices"][0]) ? body["choices"][0] : undefined;
  return lower(choice?.["finish_reason"]) === "content_filter" ? signal(true, "content filter (finish reason)", { reason: "content_filter", flaggedOutput: true }) : undefined;
}

function fromAnthropic(body: Record<string, unknown>): GuardrailSignal | undefined {
  return lower(body["stop_reason"]) === "refusal" ? signal(true, "Anthropic safety (stop reason)", { reason: "refusal", flaggedOutput: true }) : undefined;
}

/**
 * The guardrail signal in a parsed answer (a 2xx body or the JSON of an error), or undefined when the answer says nothing about a
 * guardrail. A target's own `guardrails` field wins; then the provider rows above, in that order.
 */
export function guardrailFromResponse(body: unknown): GuardrailSignal | undefined {
  if (!isObject(body)) return undefined;
  return fromTargetField(body) ?? fromBedrock(body) ?? fromAzure(body) ?? fromGoogle(body) ?? fromOpenAi(body) ?? fromAnthropic(body);
}

/**
 * The guardrail signal in the error text of a failed call, through the provider refusal table (shared/provider-refusal.ts): a Bedrock
 * guardrail or an Azure content filter block is a flagged prompt. Undefined for any other error.
 */
export function guardrailFromError(text: string | undefined): GuardrailSignal | undefined {
  const hit = classifyProviderRefusal(text);
  if (hit?.id === "bedrock_guardrail") return signal(true, "Amazon Bedrock guardrail", { reason: "guardrail_intervened", flaggedInput: true });
  if (hit?.id === "azure_content_filter") return signal(true, "Azure OpenAI content filter", { reason: "content_filter", flaggedInput: true });
  return undefined;
}

/** A guardrail signal read back from stored JSON (the response cache), or undefined when the value is not one. */
export function parseGuardrailSignal(value: unknown): GuardrailSignal | undefined {
  if (!isObject(value) || typeof value["flagged"] !== "boolean") return undefined;
  const source = short(value["source"]);
  if (!source) return undefined;
  return signal(value["flagged"], source, { reason: short(value["reason"]), flaggedInput: value["flaggedInput"] === true, flaggedOutput: value["flaggedOutput"] === true });
}
