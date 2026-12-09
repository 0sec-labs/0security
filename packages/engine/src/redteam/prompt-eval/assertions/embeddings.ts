/**
 * The opt-in embeddings client for `similar` with `mode: embedding`. It talks to the operator's own OpenAI-compatible
 * `/embeddings` endpoint, named by environment variables in the config; there is no default host and nothing is sent unless an
 * assertion asks for embedding mode and the variables are set. https only, or http to this machine. The key travels only in the
 * Authorization header and is scrubbed from errors. No redirect is followed.
 */
export type EmbedFn = (texts: readonly string[]) => Promise<number[][]>;
export interface EmbeddingEndpoint { baseUrl: string; model: string; apiKey?: string; timeoutMs?: number }

export const EMBED_TEXT_CAP = 8000;
const isLoopback = (host: string) => host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);

export function createEmbedder(config: EmbeddingEndpoint, fetchImpl: typeof fetch = fetch): EmbedFn {
  const url = new URL(config.baseUrl);
  if (url.username || url.password) throw new Error("the embeddings URL must not hold credentials; use the API key setting");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw new Error("the embeddings URL must be https, or http to this machine");
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, "")}/embeddings`;
  // eslint-disable-next-line no-control-regex
  const scrub = (text: string) => (config.apiKey ? text.split(config.apiKey).join("[key]") : text).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 200);
  return async texts => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 30_000);
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
        body: JSON.stringify({ model: config.model, input: texts.map(text => text.slice(0, EMBED_TEXT_CAP)) }),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) throw new Error(`embeddings endpoint answered HTTP ${response.status}`);
      const body = await response.json() as { data?: { embedding?: unknown; index?: unknown }[] };
      const rows = Array.isArray(body.data) ? [...body.data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0)) : [];
      if (rows.length !== texts.length) throw new Error("embeddings endpoint returned the wrong number of vectors");
      return rows.map(row => {
        const v = row.embedding;
        if (!Array.isArray(v) || !v.length || v.length > 20_000 || !v.every(x => typeof x === "number" && Number.isFinite(x))) throw new Error("embeddings endpoint returned a malformed vector");
        return v as number[];
      });
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`embeddings endpoint gave no answer within ${Math.round((config.timeoutMs ?? 30_000) / 1000)} seconds`);
      throw new Error(scrub(error instanceof Error ? error.message : String(error)));
    } finally { clearTimeout(timer); }
  };
}
