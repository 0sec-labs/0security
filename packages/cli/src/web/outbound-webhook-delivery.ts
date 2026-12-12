/**
 * Sends one signed webhook event to one endpoint, retrying with backoff. Used by the console's webhook subscriptions
 * (outbound-webhooks.ts) and by `redteam run --config` (the `webhooks:` key). Nothing here runs unless the operator configured an
 * endpoint: there is no default destination.
 *
 * Each try is signed afresh (X-0-Timestamp, X-0-Signature-256 over "<timestamp>.<body>"); the body and X-0-Delivery stay the
 * same, so a receiver can drop a duplicate. Retried: network errors and timeouts, 408, 425, 429 and 5xx (a Retry-After of up to a
 * minute is honoured). Not retried: any other answer, including redirects, which are never followed.
 */
import { signWebhookBody, WEBHOOK_HEADERS, type WebhookEnvelope } from "@0/engine";
import { VERSION } from "@0/engine/shared";

export const WEBHOOK_DELIVERY_DEFAULTS = { attempts: 4, timeoutMs: 10_000, baseDelayMs: 1_000, maxDelayMs: 60_000 } as const;
/** An event body larger than this is not sent. */
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

export interface WebhookTarget { url: string; secret: string; attempts?: number; timeoutMs?: number }
export interface DeliveryDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 0..1, for the backoff jitter. */
  random?: () => number;
}
export interface DeliveryAttempt { at: string; status?: number; error?: string; durationMs: number }
export interface DeliveryOutcome { ok: boolean; attempts: DeliveryAttempt[] }

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Checks an endpoint URL. Returns the problem, or undefined when it is fine. Plain http only to this machine: the body carries findings. */
export function webhookUrlProblem(raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "must be an http or https URL";
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) return "must be https (plain http only to localhost)";
  if (url.username || url.password) return "must not contain a user name or password";
  if (raw.length > 2048) return "is longer than 2048 characters";
  return undefined;
}

/** The URL as it may be shown and logged: scheme, host and path. A query string often carries a token, so it is dropped. */
export function displayUrl(raw: string): string {
  try { const url = new URL(raw); return `${url.origin}${url.pathname}${url.search ? "?…" : ""}`; } catch { return "(invalid URL)"; }
}

const RETRY_STATUS = (status: number): boolean => status === 408 || status === 425 || status === 429 || status >= 500;

function retryAfterMs(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

/** Wait before try `n` (2 is the first retry): 1 s, 4 s, 16 s ... capped at a minute, with up to 20% jitter. */
export function backoffMs(n: number, random: () => number = Math.random): number {
  const base = Math.min(WEBHOOK_DELIVERY_DEFAULTS.maxDelayMs, WEBHOOK_DELIVERY_DEFAULTS.baseDelayMs * 4 ** Math.max(0, n - 2));
  return Math.round(base * (1 + 0.2 * random()));
}

const errorText = (error: unknown): string => {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timed out";
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error instanceof Error ? error.message : String(error)}${cause}`.replace(/[\r\n]+/g, " ").slice(0, 300);
};

export async function deliverWebhook(target: WebhookTarget, envelope: WebhookEnvelope<unknown>, deps: DeliveryDeps = {}): Promise<DeliveryOutcome> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const now = deps.now ?? Date.now;
  const tries = Math.max(1, target.attempts ?? WEBHOOK_DELIVERY_DEFAULTS.attempts);
  const timeoutMs = target.timeoutMs ?? WEBHOOK_DELIVERY_DEFAULTS.timeoutMs;
  const body = JSON.stringify(envelope);
  const attempts: DeliveryAttempt[] = [];
  if (Buffer.byteLength(body) > WEBHOOK_MAX_BODY_BYTES) return { ok: false, attempts: [{ at: new Date(now()).toISOString(), error: "event is larger than 1 MB, not sent", durationMs: 0 }] };
  for (let n = 1; n <= tries; n++) {
    const started = now();
    const timestamp = Math.floor(started / 1000);
    let wait: number | undefined;
    try {
      const response = await doFetch(target.url, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeoutMs), body,
        headers: {
          "content-type": "application/json", "user-agent": `0security-webhook/${VERSION}`,
          [WEBHOOK_HEADERS.event]: envelope.type, [WEBHOOK_HEADERS.delivery]: envelope.id,
          [WEBHOOK_HEADERS.timestamp]: String(timestamp), [WEBHOOK_HEADERS.signature]: signWebhookBody(target.secret, timestamp, body),
        },
      });
      // The answer is not used; drop it without reading it.
      await response.body?.cancel().catch(() => undefined);
      attempts.push({ at: new Date(started).toISOString(), status: response.status, durationMs: now() - started });
      if (response.status >= 200 && response.status < 300) return { ok: true, attempts };
      if (!RETRY_STATUS(response.status)) return { ok: false, attempts };
      wait = retryAfterMs(response.headers.get("retry-after"), now());
    } catch (error) {
      attempts.push({ at: new Date(started).toISOString(), error: errorText(error), durationMs: now() - started });
    }
    if (n < tries) await sleep(Math.min(WEBHOOK_DELIVERY_DEFAULTS.maxDelayMs, wait ?? backoffMs(n + 1, deps.random)));
  }
  return { ok: false, attempts };
}
