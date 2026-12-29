import { readWebSearchResponse, type WebSearchResult } from "./web-search-response.js";
import { searchApiKey } from "./web-search-searchapi.js";

// Opt-in web_search backend. Selected only with ZERO_WEB_SEARCH_PROVIDER=keenable.
// The request carries the model-written query and, when the model wrote one, its objective. KEENABLE_API_KEY
// (process environment only) switches to the keyed endpoint for a higher rate limit.
export const KEENABLE_HOST = "api.keenable.ai";
export const KEENABLE_PUBLIC_ENDPOINT = `https://${KEENABLE_HOST}/v1/search/public`;
export const KEENABLE_KEYED_ENDPOINT = `https://${KEENABLE_HOST}/v1/search`;
type SearchResult = { ok: true; results: WebSearchResult[] } | { ok: false; error: string };

export type WebSearchProvider = "parallel" | "keenable" | "searchapi";

/**
 * What each provider accepts beyond the query. `supportsObjective` shows the optional `objective` argument of
 * web_search to the model and sends it with the request. A provider that does not declare it sees no change.
 */
export const WEB_SEARCH_PROVIDER_CAPABILITIES: Record<WebSearchProvider, { supportsObjective: boolean }> = {
  parallel: { supportsObjective: false },
  keenable: { supportsObjective: true },
  searchapi: { supportsObjective: false },
};

export const MAX_OBJECTIVE_CHARS = 1000;

/** Whether the provider chosen by ZERO_WEB_SEARCH_PROVIDER declares `supportsObjective`. An invalid choice declares nothing. */
export function activeProviderSupportsObjective(env: NodeJS.ProcessEnv = process.env): boolean {
  const selection = selectedWebSearchProvider(env);
  return "provider" in selection && WEB_SEARCH_PROVIDER_CAPABILITIES[selection.provider].supportsObjective;
}

/** The model-written objective, trimmed and capped; undefined when missing, not a string or blank. */
export function cleanObjective(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = Array.from(value.trim()).slice(0, MAX_OBJECTIVE_CHARS).join("");
  return text || undefined;
}

/** Unset or "parallel" keeps the default. Any other value, or "searchapi" without a usable key, is an error, never a silent choice. */
export function selectedWebSearchProvider(env: NodeJS.ProcessEnv = process.env): { provider: WebSearchProvider } | { error: string } {
  const raw = env["ZERO_WEB_SEARCH_PROVIDER"]?.trim().toLowerCase();
  if (!raw || raw === "parallel") return { provider: "parallel" };
  if (raw === "keenable") return { provider: "keenable" };
  if (raw === "searchapi") {
    const credential = searchApiKey(env);
    return "error" in credential ? credential : { provider: "searchapi" };
  }
  return { error: `Unknown ZERO_WEB_SEARCH_PROVIDER "${raw.slice(0, 40)}". Use "parallel", "keenable" or "searchapi", or unset it.` };
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const clean = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

function normalize(payload: unknown): SearchResult {
  const list = object(payload)?.results;
  if (!Array.isArray(list)) return { ok: false, error: "Keenable search returned an unrecognized result shape." };
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const source = object(item);
    if (typeof source?.url !== "string" || source.url.length > 4096 || /[\u0000- \u007f]/.test(source.url)) continue;
    let url: URL;
    try { url = new URL(source.url); } catch { continue; }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 4096) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    results.push({
      title: (clean(source.title) || url.href).slice(0, 300),
      url: url.href,
      snippet: (clean(source.snippet) || clean(source.description)).slice(0, 1000),
    });
    if (results.length === 5) break;
  }
  if (!results.length && list.length) return { ok: false, error: "Keenable search returned no usable source URLs." };
  return { ok: true, results };
}

/** One POST. The caller supplies the scoped, authority-checked transport and the deadline. */
export async function searchKeenable(query: string, options: { signal: AbortSignal; fetchImpl: typeof fetch; env?: NodeJS.ProcessEnv; objective?: string }): Promise<SearchResult> {
  const { signal, fetchImpl } = options;
  const env = options.env ?? process.env;
  const apiKey = env["KEENABLE_API_KEY"]?.trim();
  const objective = cleanObjective(options.objective);
  try {
    signal.throwIfAborted();
    const response = await fetchImpl(apiKey ? KEENABLE_KEYED_ENDPOINT : KEENABLE_PUBLIC_ENDPOINT, {
      method: "POST", redirect: "error", signal,
      headers: {
        "Content-Type": "application/json", Accept: "application/json", "X-Keenable-Title": "0security",
        ...(apiKey ? { "X-API-Key": apiKey } : {}),
      },
      body: JSON.stringify({ query, max_results: 5, ...(objective ? { objective } : {}) }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, error: `Keenable search request failed (HTTP ${response.status}).` };
    }
    const text = await readWebSearchResponse(response, signal);
    signal.throwIfAborted();
    return normalize(JSON.parse(text));
  } catch (error) {
    signal.throwIfAborted();
    return { ok: false, error: error instanceof SyntaxError ? "Keenable search returned malformed JSON." : error instanceof Error ? error.message : "Keenable search failed." };
  }
}
