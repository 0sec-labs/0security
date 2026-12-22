/**
 * Transport policy for the pi-ai runtime, installed as pi's `fetch` option
 * (verified supported by the anthropic-messages, openai-completions,
 * openai-responses and google-generative-ai api modules in pi-ai 1.5.2).
 *
 * It re-implements, at the HTTP boundary, the behaviours PiAiRuntime has in
 * `postWithRetry`, so both runtimes honour the same operator contracts:
 *   - ZERO_REQUIRE_REQUEST_ADMISSION: gateway byte-limit check before dispatch
 *   - 429 / 5xx retry with Retry-After + jittered backoff and the 429 budget
 *   - plan-quota exhaustion (`usage_limit_reached` / `insufficient_quota`):
 *     never retried; fails over when a chain is configured, else QuotaExhaustedError
 *   - transport failures: only PRE-dispatch socket errors are replayed; an
 *     unknown outcome is never replayed ("Automatic replay is disabled")
 *   - ZERO_REQUIRE_RETRY_SAFE_RECEIPT: a non-2xx without `x-0-retry-safe: 1`
 *     is an unknown outcome and is never replayed
 *   - operator cancellation is terminal (no retry, no failover)
 *   - a streaming (SSE) reply that goes silent fails as a stall instead of hanging until the call timeout:
 *     ZERO_LLM_STREAM_IDLE_TIMEOUT_MS bounds time since the last byte, ZERO_LLM_STREAM_EVENT_IDLE_TIMEOUT_MS time
 *     since the last real `data:` event (keep-alive comments do not count as progress)
 *
 * pi's SDK layer wraps whatever we throw into a generic provider error string,
 * so typed outcomes are recorded on a per-call {@link PolicyState} that the
 * runtime reads after the stream ends.
 */
import { modelFetch } from "../providers/transport.js";
import { diag } from "../../diagnostics/channel.js";
import {
  QuotaExhaustedError,
  classifyTransportFailure,
  isRetryableHttpStatus,
  llm429MaxRetries,
  llm429MaxRetryWaitMs,
  noteRateLimitCooldown,
  notifyRetry,
  retryNoticeFor,
  llmMaxRetries,
  llmMaxRetryWaitMs,
  llmStreamEventIdleTimeoutMs,
  llmStreamIdleTimeoutMs,
  parseRetryAfterMs,
  parseUsageLimitReached,
  retryAfterMsFromHeaders,
  retryBackoffMs,
  sleepWithAbort,
  unknownTransportOutcome,
  waitForRateLimitCooldown,
} from "../providers/retry.js";
import {
  LOCAL_ADMISSION_UNAVAILABLE,
  assertRequestAdmission,
  isLocalAdmissionFailure,
  parseRequestAdmission,
  type RequestAdmission,
} from "../request-admission.js";

export type FailoverReason = "plan quota exhausted" | "429 retry budget exhausted";

/** Per-call record of typed outcomes pi's SDK layer would otherwise flatten into a string. */
export interface PolicyState {
  /** Set when the caller must switch to the next fallback entry and re-issue the request. */
  failover?: FailoverReason;
  /** Terminal typed failure thrown from the fetch layer (quota, unknown outcome, admission, ...). */
  failure?: Error;
  /** Status of a non-2xx response the policy layer already retried/handed back; the outer stream-retry must not repeat it. */
  httpStatus?: number;
  authenticationRejected?: true;
  /** The request was not billed: a first-party endpoint rejected it with this status, or 0 when the connection failed before it was sent. */
  unbilledRejection?: number;
}

/**
 * Statuses with which a first-party provider endpoint rejects a request before it runs inference: a rate limit or an
 * overloaded or failing server. Such a request is not billed, so a bounded review that requires a usage receipt can
 * record it as costing nothing and try again, instead of holding its reservation as unknown spend.
 */
export const UNBILLED_REJECTION_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504, 529]);

export interface PolicyFetchOptions {
  env: Readonly<NodeJS.ProcessEnv>;
  label: string;
  /** Configured provider base URL; the admission catalog is `<baseUrl>/models` exactly like PiAiRuntime. */
  baseUrl: string;
  state: PolicyState;
  /** Operator signal composed with our timeout; aborts are terminal. */
  signal: AbortSignal;
  /** Operator-only check, so a timeout is never mislabelled as a cancellation. */
  operatorAborted: () => boolean;
  /** Ask the owner to advance its fallback chain; true means "failover engaged, re-issue". */
  tryFailover: (reason: FailoverReason) => boolean;
  /** Catalog cache shared across calls so admission does one GET per route. */
  admissionCache: Map<string, Promise<RequestAdmission>>;
  baseFetch?: typeof fetch;
  /** The base fetch rewrites the body (JSON-wire adapters) and checks admission on the final request itself. */
  admissionAfterTransform?: boolean;
  /** The base fetch is a remote relay: its error is no proof the request was not dispatched, so a transport failure is never replayed. */
  remoteTransport?: boolean;
  directAuthenticationProvider?: "deepseek" | "openai" | "anthropic";
}

export class FailoverRequested extends Error {
  override readonly name = "FailoverRequested";
  constructor(readonly reason: FailoverReason) { super(`failover requested: ${reason}`); }
}

function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers as HeadersInit | undefined);
}

function isDirectAuthenticationEndpoint(provider: PolicyFetchOptions["directAuthenticationProvider"], url: URL): boolean {
  switch (provider) {
    case "deepseek": return /^https:\/\/api\.deepseek\.com\/(?:v1\/)?chat\/completions$/.test(url.href);
    case "openai": return /^https:\/\/api\.openai\.com\/v1\/(?:chat\/completions|responses)$/.test(url.href);
    case "anthropic": return /^https:\/\/api\.anthropic\.com\/v1\/messages(?:\?beta=true)?$/.test(url.href);
    default: return false;
  }
}

async function gatewayAdmission(
  options: PolicyFetchOptions,
  url: URL,
  init: RequestInit | undefined,
  model: string,
): Promise<RequestAdmission> {
  const origin = url.origin;
  // Same configured provider origin and credentials as the inference POST; redirects cannot move the capability.
  const identity = JSON.stringify([origin, model]);
  let pending = options.admissionCache.get(identity);
  if (!pending) {
    const base = options.baseFetch ?? modelFetch;
    const catalogUrl = `${options.baseUrl.replace(/\/+$/, "")}/models`;
    const authHeaders = headersOf(init);
    authHeaders.delete("content-length");
    pending = (async () => {
      try {
        // foxguard: ignore[js/no-ssrf]
        const response = await base(catalogUrl, { headers: authHeaders, signal: options.signal, redirect: "error" });
        if (!response.ok) throw new Error(`${LOCAL_ADMISSION_UNAVAILABLE} catalog HTTP ${response.status}; no inference request sent`);
        return parseRequestAdmission(await response.json(), model);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith(LOCAL_ADMISSION_UNAVAILABLE)) throw error;
        throw new Error(`${LOCAL_ADMISSION_UNAVAILABLE} catalog unavailable or invalid; no inference request sent`);
      }
    })();
    options.admissionCache.set(identity, pending);
    pending.catch(() => { if (options.admissionCache.get(identity) === pending) options.admissionCache.delete(identity); });
  }
  return pending;
}

/** Gateway admission for an already-final request body; the JSON-wire adapters call this just before dispatch. */
export async function checkRequestAdmission(
  options: Pick<PolicyFetchOptions, "baseUrl" | "admissionCache" | "signal" | "baseFetch">,
  url: URL,
  init: RequestInit,
  model: string,
): Promise<void> {
  if (typeof init.body !== "string") throw new Error(`${LOCAL_ADMISSION_UNAVAILABLE} serialized JSON request body is required; no inference request sent`);
  assertRequestAdmission(init.body, await gatewayAdmission(options as PolicyFetchOptions, url, init, model));
}

const TERMINAL_HINT = /"type"\s*:\s*"(?:response\.(?:completed|done|incomplete|failed)|message_stop)"/;

/** A complete SSE `data:` line that ends the reply: chat `[DONE]`, Anthropic `message_stop`, a Responses terminal event. */
function isTerminalDataLine(line: string): boolean {
  const m = /^data:[ \t]*(.*?)\s*$/.exec(line);
  if (!m) return false;
  const payload = m[1]!;
  if (payload === "[DONE]") return true;
  if (!TERMINAL_HINT.test(payload)) return false;
  try {
    const type = (JSON.parse(payload) as { type?: unknown }).type;
    return type === "message_stop" || (typeof type === "string" && /^response\.(completed|done|incomplete|failed)$/.test(type));
  } catch { return false; }
}

/** After the terminal event: read (and discard) the upstream just until the event's blank-line delimiter, at most 1s, then release it. */
async function drainThenRelease(reader: ReadableStreamDefaultReader<Uint8Array>, delimited: boolean, seen: string, release: () => void): Promise<void> {
  const decoder = new TextDecoder();
  let buf = seen;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 1000); });
  try {
    while (!delimited) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === "timeout" || next.done) break;
      buf = (buf + decoder.decode(next.value, { stream: true })).slice(-4096);
      delimited = /(?:\r\n|\n|\r)(?:\r\n|\n|\r)/.test(buf);
    }
  } catch { /* the upstream failed after the final event: nothing left to deliver */ }
  clearTimeout(timer);
  release();
}

/**
 * Idle watchdog over an SSE body. A server that accepts the request and then holds the stream open (queue hold,
 * keep-alive-only hold) would otherwise sit until the whole-call timeout, which is routinely far longer than any
 * healthy silence. On a stall the upstream is cancelled without waiting for it to acknowledge, and the stream errors
 * with "stream stalled" (a transient-class failure for the caller, never a hang).
 *
 * The terminal event (`response.completed|done|incomplete|failed`, `message_stop`, `[DONE]`) ends the reply: the body
 * is closed right after it and the upstream released, so a server that keeps the socket open after the final event
 * cannot turn a finished turn into a stall, a replay or a second billing.
 */
export function watchStreamIdle(res: Response, signal: AbortSignal, idleMs = llmStreamIdleTimeoutMs(), eventIdleMs = llmStreamEventIdleTimeoutMs()): Response {
  if (!res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) return res;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const enc = new TextEncoder();
  let lastEventAt = Date.now();
  let tail = "";
  const teardown = (): void => { try { void reader.cancel().catch(() => { /* best-effort */ }); } catch { /* best-effort */ } };
  // An abort that lands BETWEEN reads (the consumer is busy handling the last chunk, so no pull is pending) must still
  // release the upstream: without this the socket stays open until the idle timer, or forever for a Responses stream.
  let abortedBetweenReads: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      abortedBetweenReads = () => { teardown(); try { controller.error(signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError")); } catch { /* already closed or errored */ } };
      if (signal.aborted) abortedBetweenReads(); else signal.addEventListener("abort", abortedBetweenReads, { once: true });
    },
    async pull(controller) {
      let byteTimer: ReturnType<typeof setTimeout> | undefined;
      let eventTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => { byteTimer = setTimeout(() => reject(new Error("stream stalled")), idleMs); }),
          new Promise<never>((_, reject) => { eventTimer = setTimeout(() => reject(new Error("stream stalled")), Math.max(eventIdleMs - (Date.now() - lastEventAt), 0)); }),
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError"));
            if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        if (chunk.done) { if (abortedBetweenReads) signal.removeEventListener("abort", abortedBetweenReads); controller.close(); return; }
        // Only a non-empty `data:` payload is progress; comments, `event:` lines and blank heartbeats are not.
        const text = decoder.decode(chunk.value, { stream: true });
        if (/(^|\n)data:[ \t]*\S/.test(text)) lastEventAt = Date.now();
        controller.enqueue(chunk.value);
        const lines = (tail + text).split(/\r\n|\n|\r/);
        tail = lines.pop() ?? "";
        // The tail is an unterminated line; a terminal event that parses completely there counts too.
        const at = lines.findIndex(isTerminalDataLine);
        if (at >= 0 || isTerminalDataLine(tail)) {
          // Make sure the SDK's SSE parser dispatches the final event, then end the body and free the socket.
          controller.enqueue(enc.encode("\n\n"));
          if (abortedBetweenReads) signal.removeEventListener("abort", abortedBetweenReads);
          controller.close();
          // Observers below this layer (usage receipts, access-program metadata) only see an event once its blank line
          // has passed, so give the upstream a short moment to deliver it before the socket is released.
          const delimited = at >= 0 && lines.slice(at + 1).some((l) => l === "");
          void drainThenRelease(reader, delimited, at >= 0 ? "\n" : "", teardown);
        }
      } catch (error) {
        teardown();
        try { controller.error(error); } catch { /* the between-reads abort already errored it */ }
      } finally {
        clearTimeout(byteTimer);
        clearTimeout(eventTimer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    },
    cancel() { if (abortedBetweenReads) signal.removeEventListener("abort", abortedBetweenReads); teardown(); },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** Build a `fetch` implementing the retry / failover / replay-safety policy above. */
export function createPolicyFetch(options: PolicyFetchOptions): typeof fetch {
  const { env, label, state } = options;
  const retrySafe = env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1";
  const fail = (error: Error): never => { state.failure ??= error; throw error; };

  /**
   * The provider accepted the request: a socket failure while the body is still being read is an unknown outcome and is
   * never replayed. It is recorded here because pi's stream layer would flatten it into a string its retry would accept.
   */
  const guardAcceptedBody = (res: Response): Response => {
    if (!res.body) return res;
    const reader = res.body.getReader();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          // The consumer cancelled (idle watchdog, abort) while this read was pending: nothing left to deliver.
          if (cancelled) return;
          if (done) controller.close(); else controller.enqueue(value);
        } catch (error) {
          if (cancelled) return;
          if (!options.signal.aborted) {
            const wrapped = new Error(unknownTransportOutcome(label, classifyTransportFailure(error)), { cause: error });
            state.failure ??= wrapped;
            controller.error(wrapped);
          } else controller.error(error);
        }
      },
      cancel: (reason) => { cancelled = true; return reader.cancel(reason); },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const base = options.baseFetch ?? modelFetch;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    // Only the inference POST is policy-managed; anything else passes straight through.
    if (method !== "POST") return base(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    let waited429Ms = 0;
    let waitedOtherMs = 0;
    for (let attempt = 0; ; attempt++) {
      if (options.operatorAborted()) throw new DOMException("cancelled by operator", "AbortError");
      // A 429 any request of this process got holds every other request back too: they share one quota.
      await waitForRateLimitCooldown(label, options.signal);
      if (options.operatorAborted()) throw new DOMException("cancelled by operator", "AbortError");

      if (env["ZERO_REQUIRE_REQUEST_ADMISSION"] === "1" && !options.admissionAfterTransform && typeof init?.body === "string") {
        let model = "";
        try { model = String((JSON.parse(init.body) as { model?: unknown }).model ?? ""); } catch { /* admission below rejects */ }
        try { assertRequestAdmission(init.body, await gatewayAdmission(options, url, init, model)); }
        catch (error) { return fail(error instanceof Error ? error : new Error(String(error))); }
      }

      let res: Response;
      try {
        res = await base(input, { ...init, redirect: "error" });
      } catch (error) {
        if (options.operatorAborted()) throw error;
        if (error instanceof Error && isLocalAdmissionFailure(error.message)) return fail(error);
        const failure = classifyTransportFailure(error);
        if (!failure.beforeDispatch || options.remoteTransport) return fail(new Error(unknownTransportOutcome(label, failure), { cause: error }));
        if (retrySafe) {
          state.unbilledRejection = 0;
          return fail(new Error(`${label} connection failed before inference dispatch [${failure.code}]. Automatic replay is disabled by the configured retry policy`, { cause: error }));
        }
        const delay = retryBackoffMs(attempt);
        if (attempt < llmMaxRetries() && waitedOtherMs + delay <= llmMaxRetryWaitMs() && !options.signal.aborted) {
          diag.warn("transport_retry", `${label} pre-dispatch transport ${failure.code} — backoff ${delay}ms`, { provider: label, cause_code: failure.code, delay_ms: delay, attempt: attempt + 1 });
          waitedOtherMs += delay;
          await sleepWithAbort(delay, options.signal);
          continue;
        }
        return fail(new Error(`${label} connection failed before inference dispatch [${failure.code}]: ${failure.message}`, { cause: error }));
      }

      if (retrySafe && attempt === 0 && res.status === 401
        && isDirectAuthenticationEndpoint(options.directAuthenticationProvider, url) && !headersOf(init).has("origin")) {
        state.httpStatus = 401;
        state.authenticationRejected = true;
        return res;
      }
      if (retrySafe && UNBILLED_REJECTION_STATUSES.has(res.status)
        && isDirectAuthenticationEndpoint(options.directAuthenticationProvider, url) && !headersOf(init).has("origin")) {
        state.httpStatus = res.status;
        state.unbilledRejection = res.status;
        return res;
      }
      if (!res.ok && retrySafe && res.headers.get("x-0-retry-safe") !== "1") {
        await res.body?.cancel();
        return fail(new Error(`${label} gateway HTTP ${res.status}; request outcome may be unknown. Automatic replay is disabled`));
      }
      if (!res.ok) state.httpStatus = res.status;
      if (res.ok) return watchStreamIdle(guardAcceptedBody(res), options.signal);
      if (!isRetryableHttpStatus(res.status)) return res;

      // Retry and failover are both wrong after an operator cancellation.
      if (options.operatorAborted()) throw new DOMException("cancelled by operator", "AbortError");

      const is429 = res.status === 429;
      let bodyText: string | undefined;
      if (is429) {
        try { bodyText = await res.text(); } catch { bodyText = undefined; }
        const quota = bodyText != null ? parseUsageLimitReached(bodyText) : undefined;
        if (quota) {
          const resetsAtIso = quota.resetsAtMs != null ? new Date(quota.resetsAtMs).toISOString() : "unknown";
          const quotaKind = quota.quotaKind ?? "quota_exhausted";
          diag.error("quota_exhausted", `${label} ${quotaKind} — plan quota exhausted; skipping retry`, { provider: label, quota_kind: quotaKind, plan: quota.planType ?? "unknown", resets_at: resetsAtIso, status: res.status });
          if (options.tryFailover("plan quota exhausted")) { state.failover = "plan quota exhausted"; throw new FailoverRequested("plan quota exhausted"); }
          return fail(new QuotaExhaustedError(`${label} ${quotaKind}: plan quota exhausted (plan=${quota.planType ?? "unknown"}, resets_at=${resetsAtIso}) — reschedulable after reset`, quota));
        }
      }
      const handBack = (): Response => is429 && bodyText != null
        ? new Response(bodyText, { status: res.status, statusText: res.statusText, headers: res.headers })
        : res;
      const maxRetries = is429 ? llm429MaxRetries() : llmMaxRetries();
      const maxWaitMs = is429 ? llm429MaxRetryWaitMs() : llmMaxRetryWaitMs();
      const waitedMs = is429 ? waited429Ms : waitedOtherMs;
      const exhausted = (): Response => {
        if (is429 && options.tryFailover("429 retry budget exhausted")) { state.failover = "429 retry budget exhausted"; throw new FailoverRequested("429 retry budget exhausted"); }
        return handBack();
      };
      if (attempt >= maxRetries) return exhausted();
      const retryAfter = is429 ? retryAfterMsFromHeaders(res.headers) : parseRetryAfterMs(res.headers?.get?.("retry-after"));
      const delay = retryAfter ?? retryBackoffMs(attempt, is429 ? 30_000 : 20_000);
      if (waitedMs + delay > maxWaitMs) return exhausted();
      if (!is429) { try { await res.text(); } catch { /* best-effort drain */ } }
      diag.warn("http_retry", `${label} HTTP ${res.status} — backoff ${delay}ms (retry ${attempt + 1}/${maxRetries})`, { provider: label, status: res.status, delay_ms: delay, attempt: attempt + 1, max_retries: maxRetries });
      if (is429) waited429Ms += delay; else waitedOtherMs += delay;
      if (is429) noteRateLimitCooldown(label, delay);
      notifyRetry(retryNoticeFor(res.status, delay, attempt + 1, maxRetries));
      await sleepWithAbort(delay, options.signal);
    }
  }) as typeof fetch;
}
