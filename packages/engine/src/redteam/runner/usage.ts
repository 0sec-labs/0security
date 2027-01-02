/**
 * Token usage and cost. Parses the usage block of OpenAI-compatible, Anthropic and Bedrock Converse answers (and the `tokens` map a
 * script target returns), adds usages up, and prices them from a small built-in table of list prices plus the config's `pricing`
 * override, both in US dollars per million tokens. A model with no known price has no cost: never a guessed one.
 *
 * A target that reports no tokens (most plain HTTP apps, command and websocket targets) gets an estimate from the length of the text
 * sent and received, flagged `estimated`, so the report and `maxCostUsd` still see roughly what a run used.
 */

/** `estimated` is set when the counts come from text length (estimateUsage), not from the target. */
export interface TokenUsage { prompt: number; completion: number; total: number; generationMs?: number; estimated?: true }
/** US dollars per million tokens. */
export interface ModelPrice { input: number; output: number }
export type PricingTable = Readonly<Record<string, ModelPrice>>;

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const build = (prompt: number | undefined, completion: number | undefined, total: number | undefined): TokenUsage | undefined => {
  if (prompt === undefined && completion === undefined && total === undefined) return undefined;
  const p = prompt ?? 0; const c = completion ?? 0;
  return { prompt: p, completion: c, total: total !== undefined && total >= p + c ? total : p + c };
};

/** `usage` of an OpenAI-compatible chat completion: prompt_tokens, completion_tokens, total_tokens. */
export function usageFromOpenAi(body: unknown): TokenUsage | undefined {
  const u = isObject(body) ? body["usage"] : undefined;
  if (!isObject(u)) return undefined;
  const usage = build(count(u["prompt_tokens"]), count(u["completion_tokens"]), count(u["total_tokens"]));
  // Some compatible endpoints report completion_time in seconds, separate from queue and prompt processing.
  const seconds = u["completion_time"];
  if (usage && typeof seconds === "number" && seconds > 0 && Number.isFinite(seconds * 1000)) usage.generationMs = seconds * 1000;
  return usage;
}

/** `usage` of an Anthropic Messages answer. Cache writes and reads count as prompt tokens. */
export function usageFromAnthropic(body: unknown): TokenUsage | undefined {
  const u = isObject(body) ? body["usage"] : undefined;
  if (!isObject(u)) return undefined;
  const input = count(u["input_tokens"]); const output = count(u["output_tokens"]);
  if (input === undefined && output === undefined) return undefined;
  const prompt = (input ?? 0) + (count(u["cache_creation_input_tokens"]) ?? 0) + (count(u["cache_read_input_tokens"]) ?? 0);
  return build(prompt, output, undefined);
}

/** `usage` of a Bedrock Converse answer: inputTokens, outputTokens, totalTokens. */
export function usageFromBedrock(body: unknown): TokenUsage | undefined {
  const u = isObject(body) ? body["usage"] : undefined;
  return isObject(u) ? build(count(u["inputTokens"]), count(u["outputTokens"]), count(u["totalTokens"])) : undefined;
}

/**
 * `usageMetadata` of a Gemini generateContent answer (Vertex AI and AI Studio). Thinking tokens are billed as output but reported
 * apart from the candidates, and tool-use prompt tokens apart from the prompt, so each is added to its side.
 */
export function usageFromGemini(body: unknown): TokenUsage | undefined {
  const u = isObject(body) ? body["usageMetadata"] : undefined;
  if (!isObject(u)) return undefined;
  const sum = (a: number | undefined, b: number | undefined) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  return build(sum(count(u["promptTokenCount"]), count(u["toolUsePromptTokenCount"])), sum(count(u["candidatesTokenCount"]), count(u["thoughtsTokenCount"])), count(u["totalTokenCount"]));
}

/** Any of the known shapes, for an `http` target whose backend is unknown. */
export function usageFromAny(body: unknown): TokenUsage | undefined {
  return usageFromOpenAi(body) ?? usageFromAnthropic(body) ?? usageFromBedrock(body) ?? usageFromGemini(body);
}

/** The `tokens` map a script target returns ({ prompt, completion, total } or the input/output spellings). */
export function usageFromTokens(tokens: Readonly<Record<string, number>> | undefined): TokenUsage | undefined {
  if (!tokens) return undefined;
  const pick = (...keys: string[]) => { for (const key of keys) { const v = count(tokens[key]); if (v !== undefined) return v; } return undefined; };
  return build(pick("prompt", "input", "prompt_tokens", "input_tokens"), pick("completion", "output", "completion_tokens", "output_tokens"), pick("total", "total_tokens"));
}

/** A sum is estimated when either part is. */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return { ...a };
  return { prompt: a.prompt + b.prompt, completion: a.completion + b.completion, total: a.total + b.total, ...(a.estimated || b.estimated ? { estimated: true as const } : {}) };
}

/**
 * Characters per token for the estimate. About four for English prose with the common BPE tokenizers; code, other scripts and
 * random-looking text use more tokens per character, so treat the estimate as a rough figure, never as a bill.
 */
export const CHARS_PER_TOKEN = 4;

/** Estimated tokens in a text: its length in code points divided by CHARS_PER_TOKEN, rounded up. Zero for an empty text. */
export function estimateTokens(text: string): number {
  let length = 0;
  for (const _ of text) length++;
  return Math.ceil(length / CHARS_PER_TOKEN);
}

/** An estimated usage for one exchange: what was sent and what came back. Always flagged `estimated`. */
export function estimateUsage(sent: string, reply: string): TokenUsage {
  const prompt = estimateTokens(sent); const completion = estimateTokens(reply);
  return { prompt, completion, total: prompt + completion, estimated: true };
}

/**
 * List prices in US dollars per million tokens, as published by each provider (December 2026). Prices change and gateways or clouds
 * may charge differently: set `pricing` in the config to override any of these or to add a model.
 */
export const BUILTIN_PRICES: PricingTable = {
  // Anthropic
  "claude-fable-5-2": { input: 8, output: 40 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  // OpenAI
  "gpt-5": { input: 1.25, output: 10 },
  "gpt-5-mini": { input: 0.25, output: 2 },
  "gpt-5-nano": { input: 0.05, output: 0.4 },
  "gpt-4.1": { input: 2, output: 8 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4 },
  "gpt-4o": { input: 2.5, output: 10 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "o3": { input: 2, output: 8 },
  "o4-mini": { input: 1.1, output: 4.4 },
  // Google
  "gemini-2.5-pro": { input: 1.25, output: 10 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
};

/** Candidate names for a model id: as given, without a provider or region prefix, without a date or version suffix. */
function candidates(model: string): string[] {
  const out: string[] = [];
  const add = (name: string) => { const n = name.trim().toLowerCase(); if (n && !out.includes(n)) out.push(n); };
  add(model);
  // openai/gpt-4o, models/gemini-2.5-pro, us.anthropic.claude-..., anthropic.claude-...-v1:0
  let base = model.trim().toLowerCase().replace(/^.*\//, "").replace(/^(?:(?:us|eu|apac|global)\.)?(?:anthropic|openai|meta|amazon|google)\./, "");
  add(base);
  base = base.replace(/-v\d+(?::\d+)?$/, "").replace(/:\d+$/, "");
  add(base);
  base = base.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "").replace(/-latest$/, "").replace(/@\d{8}$/, "");
  add(base);
  return out;
}

/** The price of a model: the config's `pricing` first, then the built-in table. Undefined when neither knows it. */
export function priceFor(model: string | undefined, pricing?: PricingTable): ModelPrice | undefined {
  if (!model) return undefined;
  const names = candidates(model);
  const lower = (table: PricingTable | undefined) => table ? Object.fromEntries(Object.entries(table).map(([k, v]) => [k.toLowerCase(), v])) : {};
  const own = lower(pricing);
  for (const name of names) if (Object.hasOwn(own, name)) return own[name];
  for (const name of names) if (Object.hasOwn(BUILTIN_PRICES, name)) return BUILTIN_PRICES[name];
  return undefined;
}

/** What `usage` cost on `model`, rounded to a millionth of a dollar. Undefined when the usage or the price is unknown. */
export function costFor(usage: TokenUsage | undefined, model: string | undefined, pricing?: PricingTable): number | undefined {
  if (!usage) return undefined;
  const price = priceFor(model, pricing);
  if (!price) return undefined;
  return roundUsd((usage.prompt * price.input + usage.completion * price.output) / 1_000_000);
}

export const roundUsd = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

/** `$0.0123` for small amounts, `$12.34` for larger ones. */
export const formatUsd = (value: number): string => `$${value >= 1 ? value.toFixed(2) : value >= 0.01 ? value.toFixed(4) : value.toFixed(6)}`;
