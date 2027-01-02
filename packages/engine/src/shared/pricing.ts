import { catalogueRates, looseSpellings, pricingCatalogueModelIds } from "./pricing-catalogue.js";
import { OSS_PRICING } from "./pricing.oss.generated.js";

export { ensurePricingCatalogue, pricingCatalogueLoaded } from "./pricing-catalogue.js";
export { discoverAndRegisterPricing, resetPricingDiscovery, setPricingDiscoveryFetch } from "./pricing-discovery.js";
export type { PricingDiscoveryFetch } from "./pricing-discovery.js";

export interface ModelRates {
  input: number;
  output: number;
  /** Cached-input rate ($/1M). Falls back to `input` if absent. */
  cachedInput?: number;
  /** Cache-write rate ($/1M); default is the five-minute Anthropic 1.25x input rate. */
  cacheWrite?: number;
}

export interface TokenUsageForPricing {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  /** Cache-creation tokens included in inputTokens, not additional prompt tokens. */
  cacheWriteTokens?: number;
  /** Host broker correlation for this measured workbench request. */
  workbenchRequestId?: string;
}
/** Observed per-model usage from a runtime that performs several requests internally. */
export interface ModelTokenUsage {
  model: string;
  usage: TokenUsageForPricing;
}

/** Date the bundled fallback tables (the LiteLLM feed and the manual residue) were last reconciled. */
export const PRICING_SNAPSHOT_DATE = "2026-12-10";

/**
 * Price sources, in precedence order. The first one that knows a model wins; nothing is summed
 * or averaged, and an id that none of them knows is unpriced (`hasKnownPricing` false).
 *
 *   1. the pi-ai model catalogue bundled with the runtime (pricing-catalogue.ts; offline, lazy)
 *   2. OSS_PRICING, generated from the LiteLLM feed by scripts/sync-pricing.ts
 *   3. rates registered at runtime (registerModelPricing: the opt-in OpenRouter discovery, the
 *      cached Models.dev sync, Together model discovery)
 *   4. MANUAL_PRICING below
 *
 * Each id spelling is tried against all four before the next spelling (see lookupRates).
 * Registration refuses ids that sources 1, 2 or 4 already price, so 3 never shadows them.
 * pricing.test.ts fails when a manual entry duplicates or contradicts the catalogue or the feed.
 */

/**
 * The manual residue: ids that no public catalogue carries, plus retired ids we keep pricing.
 * Every group says why it is manual. Delete an entry as soon as the catalogue or the feed covers
 * it; the drift guard in pricing.test.ts says which.
 */
export const MANUAL_PRICING: Record<string, ModelRates> = {
  // Older Claude tiers that pi-ai's catalogue never listed or has retired. Users may still
  // configure them, and they are the base for Amazon Bedrock ids (see bedrockPriceKey).
  // claude-sonnet-4-5 is kept on purpose even where a catalogue release lists it, so it keeps
  // pricing when an upgrade drops it; the drift guard only requires it to agree with the catalogue.
  "claude-sonnet-4-5": { input: 3.00, output: 15.00, cachedInput: 0.30 },
  "claude-sonnet-4": { input: 3.00, output: 15.00, cachedInput: 0.30 },
  "claude-opus-4-1": { input: 15.00, output: 75.00, cachedInput: 1.50 },
  // OpenAI codex alias: mirrors gpt-5.5; the catalogue only has gpt-5.3-codex.
  "gpt-5.5-codex": { input: 5.00, output: 30.00 },
  // Retired from the catalogue and from the LiteLLM feed; retain the last published rate.
  "gemini-2.0-flash": { input: 0.10, output: 0.40, cachedInput: 0.025 },
  // Meta (hosted) and Mistral bare aliases: the catalogue lists only versioned or -latest ids.
  "llama-4-maverick": { input: 0.50, output: 0.77 },
  "llama-4-scout": { input: 0.20, output: 0.35 },
  "mistral-large": { input: 2.00, output: 6.00 },
  "mistral-small": { input: 0.10, output: 0.30 },
  // Older Z.AI GLM generations (the catalogue lists only the current ones).
  "glm-5.1": { input: 1.40, output: 4.40, cachedInput: 0.26 },
  "glm-4.5": { input: 0.60, output: 2.20, cachedInput: 0.11 },
  // Moonshot Kimi K3 1M-context variant id; the catalogue has k3 and k3-256k only.
  "k3[1m]": { input: 3.0, output: 15.0, cachedInput: 0.30 },
  // Alibaba Model Studio Qwen: base PAYG list estimates, not Token Plan subscription charges.
  // The catalogue's qwen rows are zero-priced Token Plan rows (treated as unpriced), so these
  // stay manual. Models.dev's `alibaba` provider (checked 2026-09-11): https://models.dev/api.json.
  // Plus has a higher >256K input tier; this flat table cannot represent it.
  // Preview ids without published PAYG rates remain unpriced in the picker.
  // deepseek-v4-flash-0731 (Token Plan credit lane) is NOT pinned here on purpose:
  // AZURE_DEPLOYMENT_PRICE_ALIASES already resolves it to the DeepSeek-V4-Flash list rate
  // ($0.19/$0.51), the defensible anchor for a credit-billed variant whose per-credit rate
  // Alibaba does not publish.
  "qwen3.8-max": { input: 2.00, output: 6.00, cachedInput: 0.25 },
  "qwen3.8-flash": { input: 0.15, output: 0.47, cachedInput: 0.016 },
  "qwen3.7-max": { input: 2.50, output: 7.50, cachedInput: 0.50 },
  "qwen3.7-plus": { input: 0.50, output: 3.00, cachedInput: 0.05 },
  "qwen3.6-plus": { input: 0.50, output: 3.00, cachedInput: 0.05 },
  "qwen3.6-flash": { input: 0.1875, output: 1.125 },
  // OpenCode Zen free tier (https://opencode.ai/docs/zen/): zero-rate gateway models whose
  // spend is $0 while the free period lasts. The catalogue's zero rows are deliberately ignored
  // (see pricing-catalogue.ts), so the zero is declared here, explicitly.
  "muse-spark-1.3-contributor-free": { input: 0, output: 0 },
  "mimo-v2.5-free": { input: 0, output: 0 },
  "ling-3.0-flash-fin-free": { input: 0, output: 0 },
  "big-pickle": { input: 0, output: 0 },
  "nemotron-3-ultra-free": { input: 0, output: 0 },
  "nemotron-3.5-lightning-free": { input: 0, output: 0 },
  // Azure Foundry deployment names (verified 2026-07-25) that no catalogue row covers; they use
  // the Azure-specific `azure_ai/*` list rates, not the cheaper direct-provider rates.
  // Azure Cost Management remains authoritative for cache writes and long-context usage, which
  // this schema cannot represent.
  "DeepSeek-V4-Flash": { input: 0.19, output: 0.51 },
  // Fireworks Priority list-rate estimate, not an Azure invoice.
  // The cache estimate remains rounded; don't substitute direct API pricing
  // for the separately metered Foundry deployment.
  "deepseek-v4.1-flash": { input: 0.375, output: 1.5, cachedInput: 0.008 },
  "gpt-oss-120b": { input: 0.15, output: 0.60 },
  // Rates getRates returns, with a warning, for a model no source knows.
  default: { input: 3.00, output: 15.00 },
};

/**
 * Manual entries that a catalogue release may also carry, kept on purpose so the id keeps pricing
 * when a later release drops it. The drift guard requires them to agree with the catalogue where it
 * has them (instead of flagging them as redundant). Add an id here only for a model users can still
 * configure that a catalogue has retired or is likely to.
 */
export const MANUAL_RETAINED_IDS: ReadonlySet<string> = new Set(["claude-sonnet-4-5"]);

/**
 * Static fallback table = the generated LiteLLM rates overlaid with the manual residue (the feed
 * wins on a shared key). It is the part of the price table that needs no catalogue load, and it is
 * what the model picker enumerates alongside `pricingCatalogueModelIds()`. Refresh the feed with
 * `pnpm --filter @0/engine sync-pricing --write`.
 */
export const MODEL_PRICING: Record<string, ModelRates> = {
  ...MANUAL_PRICING,
  ...OSS_PRICING,
};

/** Every model id with a known price: the static table plus the loaded catalogue's current ids. */
export function pricedModelIds(): string[] {
  const ids = new Set(Object.keys(MODEL_PRICING).filter((id) => id !== "default"));
  const lower = new Set([...ids].map((id) => id.toLowerCase()));
  for (const id of pricingCatalogueModelIds()) {
    if (!lower.has(id.toLowerCase())) ids.add(id);
  }
  return [...ids];
}

const DISCOVERED_PRICING = new Map<string, Readonly<ModelRates>>();

/** Add validated catalog estimates for new IDs without replacing bundled tariffs. */
export function registerModelPricing(model: string, rates: ModelRates): boolean {
  if (!model || model !== model.trim() || /[\s\x00-\x1f\x7f]/.test(model) ||
    Object.hasOwn(MODEL_PRICING, model) || catalogueRates(model) !== undefined ||
    !Number.isFinite(rates.input) || rates.input < 0 ||
    !Number.isFinite(rates.output) || rates.output < 0 ||
    (rates.cachedInput !== undefined && (!Number.isFinite(rates.cachedInput) || rates.cachedInput < 0)) ||
    (rates.cacheWrite !== undefined && (!Number.isFinite(rates.cacheWrite) || rates.cacheWrite < 0))) {
    return false;
  }
  DISCOVERED_PRICING.set(model, Object.freeze({
    input: rates.input,
    output: rates.output,
    ...(rates.cachedInput !== undefined ? { cachedInput: rates.cachedInput } : {}),
    ...(rates.cacheWrite !== undefined ? { cacheWrite: rates.cacheWrite } : {}),
  }));
  return true;
}

// Azure's runtime model id is the operator deployment name. Accept casing differences and Azure's
// version suffixes ("-2026-04-23", "-global", ...) while keeping all other pricing keys exact, so a
// deployment such as `DeepSeek-V4-Pro-2026-04-23` cannot silently fall back to the generic $3/$15
// rate. Each base resolves to the key that prices it (a catalogue id or a manual entry).
const AZURE_DEPLOYMENT_PRICE_ALIASES = new Map<string, string>([
  ["deepseek-v4-pro", "deepseek-v4-pro"],
  ["deepseek-v4-flash", "DeepSeek-V4-Flash"],
  ["deepseek-v4.1-flash", "deepseek-v4.1-flash"],
  ["fw-deepseek-v4.1-flash", "deepseek-v4.1-flash"],
  ["kimi-k2.7-code", "kimi-k2.7-code"],
  ["gpt-oss-120b", "gpt-oss-120b"],
  ["gpt-5.6-sol", "gpt-5.6-sol"],
  ["gpt-5.6-luna", "gpt-5.6-luna"],
  ["gpt-5.6-terra", "gpt-5.6-terra"],
  ["gpt-6-luna", "gpt-6-luna"],
]);

function azureDeploymentPriceKey(model: string): string | null {
  const lower = model.toLowerCase();
  for (const [alias, canonical] of AZURE_DEPLOYMENT_PRICE_ALIASES) {
    if (lower === alias || lower.startsWith(`${alias}-`)) return canonical;
  }
  return null;
}

/** Known vendor prefixes to strip (e.g. "openai/gpt-4o" -> "gpt-4o"). */
const MODEL_VENDOR_PREFIXES = [
  "openai/", "azure/", "anthropic/", "google/", "deepseek/", "meta/", "mistral/",
  "z-ai/", "zai/", "kimi/", "moonshot/", "qwen/", "openrouter/", "opencode/",
  "xai/", "x-ai/", "together/", "gmi/", "aiapi-network/", "voight/", "bedrock/",
];

/**
 * Amazon Bedrock model ids wrap a vendor model: an optional geography prefix
 * (global., us., eu., apac.), the vendor (anthropic., amazon.), the model, an
 * optional date and a version (-v1:0). Return the bare model name those ids
 * price as, or the input unchanged when it is not a Bedrock id. Geography
 * premiums are not modelled, so a regional id is an estimate.
 */
export function bedrockPriceKey(model: string): string {
  const match = /^(?:(?:global|us|eu|apac|jp|au|us-gov)\.)?(?:anthropic|amazon)\.([a-z0-9.-]+?)(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/.exec(model.toLowerCase());
  return match ? match[1] : model;
}

/** Every progressive vendor-prefix-stripped spelling of `model`, raw form first,
 * fully normalized last — e.g. "openrouter/z-ai/glm-5.3-flash" yields
 * ["openrouter/z-ai/glm-5.3-flash", "z-ai/glm-5.3-flash", "glm-5.3-flash"].
 * Catalogs publish ids at intermediate stages ("z-ai/glm-5.3-flash"), so a raw
 * session id whose routing prefix over-strips must match those too. */
export function modelNormalizationStages(model: string): string[] {
  const stages = [model];
  let key = model;
  for (;;) {
    let stripped = false;
    for (const prefix of MODEL_VENDOR_PREFIXES) {
      if (!key.startsWith(prefix)) continue;
      key = key.slice(prefix.length);
      stripped = true;
      break;
    }
    if (!stripped) return stages;
    if (!stages.includes(key)) stages.push(key);
  }
}

/** Vendor-prefix normalization shared by `getRates` and runtime pricing discovery. */
export function normalizeModel(model: string): string {
  const stages = modelNormalizationStages(model);
  return bedrockPriceKey(stages[stages.length - 1]);
}

/** Rates for exactly this key, from the first source that has it (see the source order above). */
function lookupKey(key: string): ModelRates | undefined {
  return catalogueRates(key) ??
    (Object.hasOwn(OSS_PRICING, key) ? OSS_PRICING[key] : undefined) ??
    DISCOVERED_PRICING.get(key) ??
    (Object.hasOwn(MANUAL_PRICING, key) ? MANUAL_PRICING[key] : undefined);
}

/**
 * Deterministic lookup. Spellings are tried most specific first: the raw id, each vendor-prefix
 * stripped form, the fully normalized id, then an Azure deployment alias. Only when none matches
 * exactly are the looser catalogue-style spellings tried (dated suffix removed, Claude dots
 * written as hyphens), so an exact entry always beats a fuzzy one.
 */
function lookupRates(model?: string): ModelRates | undefined {
  if (!model) return undefined;
  const key = normalizeModel(model);
  const spellings = new Set([...modelNormalizationStages(model), key]);
  for (const spelling of spellings) {
    const rates = lookupKey(spelling);
    if (rates) return rates;
  }
  const alias = azureDeploymentPriceKey(key);
  const aliased = alias ? lookupKey(alias) : undefined;
  if (aliased) return aliased;
  for (const variant of looseSpellings(key)) {
    const rates = lookupKey(variant);
    if (rates) return rates;
  }
  return undefined;
}

export function getRates(model?: string): ModelRates {
  const rates = lookupRates(model);
  if (!rates) {
    if (model) console.warn(`[0] Unknown model for cost estimation: ${model}`);
    return MODEL_PRICING.default;
  }
  return rates;
}

/** True when the model id (after vendor-prefix normalization) has known
 * rates. Callers that gate cost accounting on a raw session model id MUST
 * use this instead of `Object.hasOwn(MODEL_PRICING, model)` — the session id
 * often carries a routing prefix (`openrouter/z-ai/glm-5.3-flash`) that the
 * table does not, while getRates() normalizes it. */
export function hasKnownPricing(model?: string): boolean {
  return Boolean(model) && lookupRates(model) !== undefined;
}

export function estimateCost(usage: TokenUsageForPricing, model?: string): number {
  const rates = getRates(model);
  const cachedInputRate = rates.cachedInput ?? rates.input;
  const cached = usage.cachedInputTokens ?? 0;
  const writes = usage.cacheWriteTokens ?? 0;
  const uncachedInput = Math.max(0, usage.inputTokens - cached - writes);
  return (
    (uncachedInput / 1_000_000) * rates.input +
    (cached / 1_000_000) * cachedInputRate +
    (writes / 1_000_000) * (rates.cacheWrite ?? rates.input * 1.25) +
    (usage.outputTokens / 1_000_000) * rates.output
  );
}

export function priceRun(usage: TokenUsageForPricing, model?: string): number {
  return estimateCost(usage, model);
}

export function modelProvider(model?: string): string {
  if (!model) return "unknown";
  const lowered = model.toLowerCase();
  if (lowered.startsWith("together/")) return "together";
  if (lowered.startsWith("gmi/")) return "gmi";
  if (lowered.startsWith("aiapi-network/")) return "aiapi-network";
  if (lowered.startsWith("voight/")) return "voight";
  if (lowered.startsWith("bedrock/")) return "bedrock";
  if (lowered.startsWith("openai/")) return "openai";
  if (lowered.startsWith("azure/")) return "azure";
  if (lowered.startsWith("anthropic/")) return "anthropic";
  if (lowered.startsWith("google/")) return "google";
  if (lowered.startsWith("deepseek/")) return "deepseek";
  if (lowered.startsWith("meta/")) return "meta";
  if (lowered.startsWith("mistral/")) return "mistral";
  if (lowered.startsWith("z-ai/") || lowered.startsWith("zai/")) return "z-ai";
  if (lowered.startsWith("kimi/") || lowered.startsWith("moonshot/")) return "kimi";
  if (lowered.startsWith("openrouter/")) return "openrouter";
  if (lowered.startsWith("opencode/")) return "opencode";
  if (lowered.startsWith("xai/") || lowered.startsWith("x-ai/")) return "xai";

  const stripped = normalizeModel(model).toLowerCase();
  if (stripped.startsWith("gpt-") || stripped.startsWith("o3") || stripped.startsWith("o4-")) return "openai";
  if (stripped.startsWith("claude-")) return "anthropic";
  if (stripped.startsWith("gemini-")) return "google";
  if (stripped.startsWith("deepseek-")) return "deepseek";
  if (stripped.startsWith("llama-")) return "meta";
  if (stripped.startsWith("mistral-")) return "mistral";
  if (stripped.startsWith("glm-")) return "z-ai";
  if (stripped.startsWith("k3") || stripped.startsWith("kimi")) return "kimi";
  if (stripped.startsWith("qwen")) return "qwen";
  if (stripped.startsWith("grok")) return "xai";
  if (/^(muse-spark|mimo|ling|big-pickle|nemotron|minimax)/.test(stripped)) return "opencode";
  return "unknown";
}

export interface CostSplit {
  cost_in: number;
  cost_out: number;
  cost_cache_read?: number;
}

/** A bounded caller can settle using the same rates it used to reserve spend. */
export function splitCost(usage: TokenUsageForPricing, model?: string | Readonly<ModelRates>): CostSplit {
  const rates = typeof model === "object" ? model : getRates(model);
  const cachedInputRate = rates.cachedInput ?? rates.input;
  const cached = usage.cachedInputTokens ?? 0;
  const writes = usage.cacheWriteTokens ?? 0;
  const uncachedInput = Math.max(0, usage.inputTokens - cached - writes);
  const split: CostSplit = {
    cost_in: (uncachedInput / 1_000_000) * rates.input + (writes / 1_000_000) * (rates.cacheWrite ?? rates.input * 1.25),
    cost_out: (usage.outputTokens / 1_000_000) * rates.output,
  };
  if (usage.cachedInputTokens !== undefined) {
    split.cost_cache_read = (cached / 1_000_000) * cachedInputRate;
  }
  return split;
}
