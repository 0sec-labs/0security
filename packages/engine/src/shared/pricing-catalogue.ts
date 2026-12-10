import type { ModelRates } from "./pricing.js";

/**
 * Offline price source: the model catalogue that ships inside `@earendil-works/pi-ai`
 * (the same data `createModels().getModel(provider, id)` serves to the runtime).
 * It is the FIRST source `getRates` consults; see the precedence note in pricing.ts.
 *
 * - Lazy: nothing is imported until `ensurePricingCatalogue()` runs. The runtime and the
 *   cost-bounded entry points await it before they price, so commands that never price
 *   never pay for it. `getRates` itself stays synchronous and reads whatever is loaded.
 * - Offline: the JSON data is bundled with the package (and with `dist/0.js`); no network.
 * - Deterministic: one provider order, first provider that carries an id wins.
 */

type CatalogueModel = { id: string; type?: string; cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } };
type ModelList = Readonly<Record<string, CatalogueModel>>;

/**
 * Provider rows consulted, in precedence order. Only the model vendor's own rows (plus Azure and
 * Bedrock, whose public list prices we also bill against). Aggregators and resellers (opencode,
 * together, fireworks, openrouter, ...) and subscription plans (qwen-token-plan, *-cn) are left out
 * on purpose: they re-price the same id, and plan rows are zero.
 */
const PROVIDER_LOADERS: ReadonlyArray<readonly [string, () => Promise<ModelList>]> = [
  ["anthropic", async () => (await import("@earendil-works/pi-ai/providers/anthropic.models")).ANTHROPIC_MODELS],
  ["openai", async () => (await import("@earendil-works/pi-ai/providers/openai.models")).OPENAI_MODELS],
  ["google", async () => (await import("@earendil-works/pi-ai/providers/google.models")).GOOGLE_MODELS],
  ["xai", async () => (await import("@earendil-works/pi-ai/providers/xai.models")).XAI_MODELS],
  ["deepseek", async () => (await import("@earendil-works/pi-ai/providers/deepseek.models")).DEEPSEEK_MODELS],
  ["mistral", async () => (await import("@earendil-works/pi-ai/providers/mistral.models")).MISTRAL_MODELS],
  ["zai", async () => (await import("@earendil-works/pi-ai/providers/zai.models")).ZAI_MODELS],
  ["moonshotai", async () => (await import("@earendil-works/pi-ai/providers/moonshotai.models")).MOONSHOTAI_MODELS],
  ["kimi-coding", async () => (await import("@earendil-works/pi-ai/providers/kimi-coding.models")).KIMI_CODING_MODELS],
  ["meta", async () => (await import("@earendil-works/pi-ai/providers/meta.models")).META_MODELS],
  ["minimax", async () => (await import("@earendil-works/pi-ai/providers/minimax.models")).MINIMAX_MODELS],
  ["azure", async () => (await import("@earendil-works/pi-ai/providers/azure.models")).AZURE_MODELS],
  ["amazon-bedrock", async () => (await import("@earendil-works/pi-ai/providers/amazon-bedrock.models")).AMAZON_BEDROCK_MODELS],
];

/** Bedrock ids price as the bare wrapped model; regional premiums (eu., apac., ...) are not modelled. */
const BEDROCK_ID = /^(?:(?:global|us)\.)?amazon\.([a-z0-9.-]+?)(?:-v\d+(?::\d+)?)?$/;

const DATED_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

const index = new Map<string, Readonly<ModelRates>>();
/** Ids worth offering in a model picker: no dated snapshots and no moving `-latest` aliases. */
const listed = new Map<string, string>();
let loading: Promise<void> | undefined;
let loaded = false;

/** The catalogue's flat rates for one model, or undefined when it has no usable price. */
function ratesOf(model: CatalogueModel): ModelRates | undefined {
  const cost = model.cost;
  const { input, output, cacheRead, cacheWrite } = cost ?? {};
  if (!Number.isFinite(input) || !Number.isFinite(output) || input! < 0 || output! < 0) return undefined;
  // A zero input AND output is "no published price" (subscription or preview rows), never a real tariff:
  // treating it as known would let a paid model run unmetered against --budget.
  if (input === 0 && output === 0) return undefined;
  const rates: ModelRates = { input: input!, output: output! };
  // Catalogue zeros for cache rows mean "not billed separately / not published"; leave them unset so
  // estimateCost falls back to the conservative input-rate defaults instead of pricing cache at $0.
  if (Number.isFinite(cacheRead) && cacheRead! > 0) rates.cachedInput = cacheRead!;
  if (Number.isFinite(cacheWrite) && cacheWrite! > 0) rates.cacheWrite = cacheWrite!;
  return rates;
}

function addAll(provider: string, models: ModelList): void {
  for (const model of Object.values(models)) {
    if (typeof model.id !== "string" || (model.type !== undefined && model.type !== "chat")) continue;
    const rates = ratesOf(model);
    if (!rates) continue;
    let id = model.id.toLowerCase();
    if (provider === "amazon-bedrock") {
      const match = BEDROCK_ID.exec(id);
      if (!match) continue;
      id = match[1]!;
    }
    // First provider in PROVIDER_LOADERS order wins, regardless of which import resolved first.
    if (!index.has(id)) index.set(id, Object.freeze(rates));
    if (!DATED_SUFFIX.test(id) && !id.endsWith("-latest")) {
      // Keep the vendor's own spelling (some APIs are case-sensitive); the first provider's spelling wins.
      if (!listed.has(id)) listed.set(id, provider === "amazon-bedrock" ? id : model.id);
    }
  }
}

/** Load the bundled catalogue once (single-flight). Never throws: a failure leaves the fallbacks in charge and is retried next call. */
export function ensurePricingCatalogue(): Promise<void> {
  if (loaded) return Promise.resolve();
  loading ??= (async () => {
    const lists = await Promise.all(PROVIDER_LOADERS.map(([, load]) => load()));
    PROVIDER_LOADERS.forEach(([provider], i) => addAll(provider, lists[i]!));
    loaded = true;
  })().catch(() => { loading = undefined; index.clear(); listed.clear(); });
  return loading;
}

export function pricingCatalogueLoaded(): boolean {
  return loaded;
}

/** Catalogue ids a model picker should offer (lowercase, Bedrock ids reduced to the bare model). Empty until loaded. */
export function pricingCatalogueModelIds(): string[] {
  return [...listed.values()];
}

/** Every priced catalogue id including dated snapshots and aliases. Empty until loaded. */
export function pricingCatalogueIds(): string[] {
  return [...index.keys()];
}

/** Catalogue exact match for `key` (case-insensitive). */
export function catalogueRates(key: string): ModelRates | undefined {
  return index.get(key.toLowerCase());
}

/**
 * Looser spellings of `key` to retry when the exact id is unknown: without a dated suffix
 * (-20250929 / -2025-09-29) and, for Claude ids only, dots written as hyphens
 * (claude-sonnet-5.5 -> claude-sonnet-5-5). Never includes `key` itself.
 */
export function looseSpellings(key: string): string[] {
  const lower = key.toLowerCase();
  const undated = lower.replace(DATED_SUFFIX, "");
  const out = undated !== lower ? [undated] : [];
  for (const spelling of [lower, ...out]) {
    if (spelling.startsWith("claude-") && spelling.includes(".")) out.push(spelling.replaceAll(".", "-"));
  }
  return out;
}

/** Test hook: drop the loaded catalogue. */
export function resetPricingCatalogue(): void {
  index.clear();
  listed.clear();
  loading = undefined;
  loaded = false;
}
