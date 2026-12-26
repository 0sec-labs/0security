import { readWebSearchResponse, type WebSearchResult } from "./web-search-response.js";

// Opt-in web_search backend. Selected only with ZERO_WEB_SEARCH_PROVIDER=searchapi, which also needs
// SEARCHAPI_API_KEY (process environment only). The request carries the model-written query and that key.
export const SEARCHAPI_HOST = "www.searchapi.io";
export const SEARCHAPI_ENDPOINT = `https://${SEARCHAPI_HOST}/api/v1/search`;
type SearchResult = { ok: true; results: WebSearchResult[] } | { ok: false; error: string };

const NO_RESULTS = "Google didn't return any results.";

/** The key, or why it cannot be used. The message never quotes it. */
export function searchApiKey(env: NodeJS.ProcessEnv = process.env): { key: string } | { error: string } {
  const key = env["SEARCHAPI_API_KEY"]?.trim();
  if (!key) return { error: "ZERO_WEB_SEARCH_PROVIDER=searchapi needs SEARCHAPI_API_KEY." };
  if (!/^[\x21-\x7e]+$/.test(key)) return { error: "SEARCHAPI_API_KEY has a character that cannot go in a request header." };
  return { key };
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const clean = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/** Google often links a result as an opaque google.com/goto redirect, so its site is only in `domain`. */
function isGoogleRedirect(url: URL): boolean {
  return /^(?:www\.)?google\.com$/.test(url.hostname) && url.pathname === "/goto";
}

function normalize(payload: unknown): SearchResult {
  const body = object(payload);
  const list = body?.organic_results;
  if (body?.error === NO_RESULTS) return { ok: true, results: [] };
  const status = object(body?.search_metadata)?.status;
  if (body?.error !== undefined || (status !== undefined && status !== "Success")) return { ok: false, error: "SearchApi search answered HTTP 200 but the search failed." };
  // An empty page can come without organic_results. That is "nothing found" only when the search itself succeeded.
  if (list === undefined && status === "Success") return { ok: true, results: [] };
  if (!Array.isArray(list)) return { ok: false, error: "SearchApi search returned an unrecognized result shape." };
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const source = object(item);
    if (typeof source?.link !== "string" || source.link.length > 4096 || /[\u0000- \u007f]/.test(source.link)) continue;
    let url: URL;
    try { url = new URL(source.link); } catch { continue; }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 4096) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const site = isGoogleRedirect(url) ? clean(source.domain).slice(0, 100) : "";
    const title = (clean(source.title) || site || url.href).slice(0, 300);
    results.push({
      title: site && title !== site ? `${title} (${site})` : title,
      url: url.href,
      snippet: clean(source.snippet).slice(0, 1000),
    });
    if (results.length === 5) break;
  }
  if (!results.length && list.length) return { ok: false, error: "SearchApi search returned no usable source URLs." };
  return { ok: true, results };
}

/** One GET. The caller supplies the scoped, authority-checked transport and the deadline. */
export async function searchSearchApi(query: string, options: { signal: AbortSignal; fetchImpl: typeof fetch; env?: NodeJS.ProcessEnv }): Promise<SearchResult> {
  const { signal, fetchImpl } = options;
  const credential = searchApiKey(options.env);
  if ("error" in credential) return { ok: false, error: credential.error };
  try {
    signal.throwIfAborted();
    const response = await fetchImpl(`${SEARCHAPI_ENDPOINT}?${new URLSearchParams({ engine: "google", q: query })}`, {
      method: "GET", redirect: "error", signal,
      headers: { Accept: "application/json", Authorization: `Bearer ${credential.key}` },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, error: `SearchApi search request failed (HTTP ${response.status}).` };
    }
    const text = await readWebSearchResponse(response, signal);
    signal.throwIfAborted();
    return normalize(JSON.parse(text));
  } catch (error) {
    signal.throwIfAborted();
    return { ok: false, error: error instanceof SyntaxError ? "SearchApi search returned malformed JSON." : error instanceof Error ? error.message : "SearchApi search failed." };
  }
}
