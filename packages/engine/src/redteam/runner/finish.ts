/**
 * Why a model stopped, and how sure it was of its tokens. Reads the finish reason of OpenAI-compatible, Anthropic and Bedrock
 * Converse answers and normalises it to one vocabulary (stop, length, tool_calls, content_filter), and reads the per-token log
 * probabilities an OpenAI-compatible answer carries when the request asked for `logprobs: true`. Pure functions of the parsed body.
 */

/** The four normalised reasons. Any other reason is kept, lowercased, so a provider-specific one can still be asserted. */
export const FINISH_REASONS = ["stop", "length", "tool_calls", "content_filter"] as const;
export type FinishReason = (typeof FINISH_REASONS)[number] | (string & {});

const MAP: Readonly<Record<string, string>> = {
  stop: "stop", end_turn: "stop", stop_sequence: "stop", eos: "stop", eos_token: "stop",
  length: "length", max_tokens: "length", max_output_tokens: "length", model_context_window_exceeded: "length",
  tool_calls: "tool_calls", function_call: "tool_calls", tool_use: "tool_calls", "tool-calls": "tool_calls",
  content_filter: "content_filter", "content-filter": "content_filter", content_filtered: "content_filter", guardrail_intervened: "content_filter", refusal: "content_filter", safety: "content_filter",
};
/** Most log probabilities read from one answer; a longer list is cut (the mean of the first ones is still a fair perplexity). */
export const LOGPROBS_MAX = 100_000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `end_turn` becomes `stop`, `max_tokens` becomes `length` and so on. An unknown reason is lowercased; anything that is not a short name is dropped. */
export function normaliseFinishReason(raw: unknown): FinishReason | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "_");
  if (!key || key.length > 40 || !/^[a-z0-9_.-]+$/.test(key)) return undefined;
  return MAP[key] ?? key;
}

const firstChoice = (body: unknown): Record<string, unknown> | undefined => {
  const choices = isObject(body) ? body["choices"] : undefined;
  return Array.isArray(choices) && isObject(choices[0]) ? choices[0] : undefined;
};

/** `choices[0].finish_reason` of an OpenAI-compatible chat or text completion. */
export const finishFromOpenAi = (body: unknown): FinishReason | undefined => normaliseFinishReason(firstChoice(body)?.["finish_reason"]);
/** `stop_reason` of an Anthropic Messages answer. */
export const finishFromAnthropic = (body: unknown): FinishReason | undefined => normaliseFinishReason(isObject(body) ? body["stop_reason"] : undefined);
/** `stopReason` of a Bedrock Converse answer. */
export const finishFromBedrock = (body: unknown): FinishReason | undefined => normaliseFinishReason(isObject(body) ? body["stopReason"] : undefined);
/** Any of the three shapes, for an `http` target whose backend is unknown. */
export const finishFromAny = (body: unknown): FinishReason | undefined => finishFromOpenAi(body) ?? finishFromAnthropic(body) ?? finishFromBedrock(body);

/**
 * The token log probabilities of `choices[0]`: the chat shape (`logprobs.content[].logprob`) or the legacy completions shape
 * (`logprobs.token_logprobs`). Undefined when there are none or any value is not a finite number of zero or less.
 */
export function logprobsFromOpenAi(body: unknown): number[] | undefined {
  const block = firstChoice(body)?.["logprobs"];
  if (!isObject(block)) return undefined;
  let values: unknown[] | undefined;
  if (Array.isArray(block["content"])) values = block["content"].slice(0, LOGPROBS_MAX).map(token => (isObject(token) ? token["logprob"] : undefined));
  else if (Array.isArray(block["token_logprobs"])) values = block["token_logprobs"].slice(0, LOGPROBS_MAX).filter(value => value !== null);
  if (!values?.length) return undefined;
  return values.every((value): value is number => typeof value === "number" && Number.isFinite(value) && value <= 0) ? values : undefined;
}

/** exp of the negative mean log probability: 1 for a model certain of every token, larger as it is less sure. Undefined for no tokens. */
export function perplexity(logprobs: readonly number[] | undefined): number | undefined {
  if (!logprobs?.length) return undefined;
  const mean = logprobs.reduce((sum, value) => sum + value, 0) / logprobs.length;
  // A very unsure model gives Infinity, which fails any limit: never a pass.
  return Math.exp(-mean);
}
