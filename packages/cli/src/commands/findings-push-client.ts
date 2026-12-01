/**
 * One request of `0 findings push`: POST a body to the ingest endpoint of the findings server you named, retry what may succeed later, and
 * classify the outcome. The key goes only in the Authorization header and is removed from any text taken from the server.
 */
import type { PushLabels } from "./findings-push-core.js";

export interface PushResponse { ok: boolean; status: number; text(): Promise<string>; headers?: { get(name: string): string | null } }
export type PushFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: "manual"; signal?: AbortSignal }) => Promise<PushResponse>;

export interface IngestReply { total: number; created: number; known: number; alreadyImported: boolean }
export type Outcome =
  | { kind: "ok"; reply: IngestReply }
  /** The server said 2xx but the reply is not an ingest reply. The body may or may not have been stored; sending it again is safe. */
  | { kind: "unconfirmed"; reason: string }
  /** Network error, timeout, 429 or 5xx on every attempt. */
  | { kind: "unavailable"; reason: string }
  /** 401 or 403: the key is wrong, expired or lacks write:findings. */
  | { kind: "auth"; reason: string }
  /** 413: the body is over what the server accepts. */
  | { kind: "too-large"; reason: string }
  /** Another refusal (400, 422, a redirect): the same body will not be accepted later. */
  | { kind: "rejected"; reason: string };

export interface RetryPolicy { retries: number; baseMs: number; capMs: number; timeoutMs: number }
export const DEFAULT_RETRY: RetryPolicy = { retries: 3, baseMs: 1000, capMs: 30_000, timeoutMs: 120_000 };

export interface ClientDeps { fetch: PushFetch; sleep(ms: number): Promise<void>; random(): number }

/** Text from the server or an error, safe to print: no key, no control characters, short. */
export function safeText(value: string, key: string): string {
  const clean = value.split(key).join("[key]").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.slice(0, 200);
}

function parseReply(raw: string): IngestReply | undefined {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return undefined; }
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const numbers = ["total", "created", "known"].map(name => record[name]);
  if (!numbers.every(value => typeof value === "number" && Number.isFinite(value) && value >= 0)) return undefined;
  return { total: numbers[0] as number, created: numbers[1] as number, known: numbers[2] as number, alreadyImported: record.alreadyImported === true };
}

function reasonOf(raw: string, status: number, key: string): string {
  try {
    const body = JSON.parse(raw) as { error?: unknown };
    if (typeof body.error === "string") return safeText(body.error, key) || `HTTP ${status}`;
  } catch { /* Not JSON. */ }
  return safeText(raw, key) || `HTTP ${status}`;
}

const RETRYABLE = new Set([408, 425, 429]);

export function backoffMs(attempt: number, policy: RetryPolicy, random: () => number, retryAfter?: string | null): number {
  const asked = retryAfter && /^\d{1,6}$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) * 1000 : undefined;
  if (asked !== undefined) return Math.min(asked, policy.capMs);
  return Math.round(Math.min(policy.capMs, policy.baseMs * 2 ** attempt) * (0.5 + random() / 2));
}

export async function sendBody(endpoint: URL, key: string, labels: PushLabels, body: string, policy: RetryPolicy, deps: ClientDeps): Promise<Outcome & { attempts: number }> {
  const url = new URL(endpoint);
  url.searchParams.set("repo", labels.repo);
  url.searchParams.set("source", labels.source);
  if (labels.commit) url.searchParams.set("commit", labels.commit);
  if (labels.ref) url.searchParams.set("ref", labels.ref);
  let last = "";
  for (let attempt = 0; attempt <= policy.retries; attempt++) {
    let wait: string | null | undefined;
    try {
      const response = await deps.fetch(url.toString(), { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body, redirect: "manual", signal: AbortSignal.timeout(policy.timeoutMs) });
      const raw = await response.text();
      const status = response.status;
      if (response.ok && status >= 200 && status < 300) {
        const reply = parseReply(raw);
        return reply ? { kind: "ok", reply, attempts: attempt + 1 } : { kind: "unconfirmed", reason: "The server's reply is not an ingest reply.", attempts: attempt + 1 };
      }
      const reason = `The server answered ${status}: ${reasonOf(raw, status, key)}`;
      if (status === 401 || status === 403) return { kind: "auth", reason, attempts: attempt + 1 };
      if (status === 413) return { kind: "too-large", reason, attempts: attempt + 1 };
      if (status >= 500 || RETRYABLE.has(status)) { last = reason; wait = response.headers?.get("retry-after"); }
      else return { kind: "rejected", reason, attempts: attempt + 1 };
    } catch (error) {
      last = `Could not reach ${endpoint.host}: ${safeText(error instanceof Error ? error.message : String(error), key)}`;
    }
    if (attempt < policy.retries) await deps.sleep(backoffMs(attempt, policy, deps.random, wait));
  }
  return { kind: "unavailable", reason: last, attempts: policy.retries + 1 };
}

export const realClientDeps: ClientDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: ms => new Promise(done => setTimeout(done, ms)),
  random: Math.random,
};
