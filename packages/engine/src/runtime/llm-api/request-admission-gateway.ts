import { diag } from "../../diagnostics/channel.js";
import { listSiwcModels, type SiwcConnection } from "../siwc-connection.js";
import { type RuntimeConfig } from "../types.js";
import { assertRequestAdmission, LOCAL_ADMISSION_UNAVAILABLE, parseRequestAdmission, type RequestAdmission } from "../request-admission.js";
import { appendNativeTrace } from "./startup-log.js";
import { modelFetch } from "../providers/transport.js";
import { QuotaExhaustedError, classifyTransportFailure, isRetryableHttpStatus, llm429MaxRetries, llm429MaxRetryWaitMs, llmMaxRetries, llmMaxRetryWaitMs, noteRateLimitCooldown, parseRetryAfterMs, parseUsageLimitReached, retryAfterMsFromHeaders, retryBackoffMs, retryNoticeFor, notifyRetry, sleepWithAbort, waitForRateLimitCooldown, type CallAbort, unknownTransportOutcome } from "../providers/retry.js";
import { normalizeModelForProvider, type ApiProvider, type WireApi } from "../providers/provider-config.js";
import { type ApiProviderConnection, type FallbackEntry } from "../providers/fallback.js";

/**
 * The runtime state the admission, failover and retry code reads and writes. The runtime passes a live view
 * (accessors onto its own fields) because failover switches provider, model, key, URL and wire, and the
 * admission cache and the ChatGPT catalog promise are updated in place.
 */
export interface RequestHost {
  config: RuntimeConfig;
  env: Readonly<NodeJS.ProcessEnv>;
  provider: ApiProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  wireApi: WireApi;
  requestAdmission?: Promise<RequestAdmission>;
  requestAdmissionIdentity?: string;
  siwcConnection?: SiwcConnection;
  siwcModels?: Promise<ReadonlySet<string>>;
  grantedProviderTransport?: RuntimeConfig["providerTransport"];
  workbenchProviderProxy?: { url: string; model: string };
  fallbackChain: Array<FallbackEntry & { credentials?: ApiProviderConnection }>;
  fallbackIndex: number;
  readonly providerLabel: string;
  assertAccessProgramRoute(): void;
  buildUrl(): string;
  ensureFreshHeaders(signal?: AbortSignal): Promise<Record<string, string>>;
  gatewayRequestAdmission(signal: AbortSignal): Promise<RequestAdmission>;
  _tryFailover(reason: "plan quota exhausted" | "429 retry budget exhausted"): boolean;
}

/**
 * POST to the provider endpoint and, on a retryable HTTP status
 * (429 rate-limit / transient 5xx), back off and retry — honoring a
 * `Retry-After` header when present, otherwise exponential backoff with
 * full jitter (so a burst of concurrent scans desynchronises instead of
 * hammering the limit in lockstep).
 *
 * Two 429 classes are handled differently:
 * - per-minute rate limit → retry with the wider 429 budget
 *   (ZERO_LLM_429_MAX_RETRIES attempts / ZERO_LLM_429_MAX_RETRY_WAIT_MS
 *   cumulative, defaults 12 / 5min) since the limiter resets every ~60s;
 *   `Retry-After` / `retry-after-ms` headers are honored up to a 120s cap.
 * - plan-quota exhaustion (`usage_limit_reached`, resets in hours/days) →
 *   skips retries and immediately advances `ZERO_LLM_FALLBACK`; if no
 *   configured fallback has credentials, it throws QuotaExhaustedError.
 *
 * Other retryable statuses (transient 5xx) keep the generic budget:
 * ZERO_LLM_MAX_RETRIES (attempts) and ZERO_LLM_MAX_RETRY_WAIT_MS
 * (cumulative backoff). On exhaustion it returns the last still-failing
 * Response with its body intact, so the caller's existing `!res.ok` branch
 * surfaces the clear "API error <status>" message — a rate-limit never
 * masquerades as silent no-work.
 *
 * Headers are re-resolved per attempt (via ensureFreshHeaders → OAuth
 * refresh) so a token that rotated during the wait is picked up. The body
 * is fixed across attempts.
 */
/**
 * Try the next fallback provider in the chain (ZERO_LLM_FALLBACK).
 * Updates `this.provider`, `this.model`, `this.apiKey`, `this.baseUrl`,
 * `this.wireApi` to match the next valid provider. Returns `true` when a
 * valid next provider was found and switched to, `false` when the chain is
 * exhausted.
 */
export function _tryFailover(
  this: RequestHost,
  reason: "plan quota exhausted" | "429 retry budget exhausted",
): boolean {
  if (this.config.cyberAccessProgram !== undefined) return false;
  while (this.fallbackIndex < this.fallbackChain.length) {
    const entry = this.fallbackChain[this.fallbackIndex]!;
    this.fallbackIndex++;
    const cfg = entry.credentials;
    if (!cfg) {
      diag.warn(
        "failover_provider_skipped",
        `ZERO_LLM_FALLBACK: skipping ${entry.provider} (auth env missing)`,
        { provider: entry.provider, model: entry.model, cause: "auth-env-missing" },
      );
      continue;
    }
    this.provider = entry.provider;
    this.model = normalizeModelForProvider(entry.provider, entry.model);
    this.apiKey = cfg.apiKey;
    this.baseUrl = cfg.baseUrl;
    this.wireApi = cfg.wireApi;
    diag.warn(
      "failover_engaged",
      `${reason} — failover to ${entry.provider} (${this.model})`,
      { reason, provider: entry.provider, model: this.model },
    );
    return true;
  }
  return false;
}

/**
 * POST to the provider endpoint and, on a retryable HTTP status
 * (429 rate-limit / transient 5xx), back off and retry — honoring a
 * `Retry-After` header when present, otherwise exponential backoff with
 * full jitter (so a burst of concurrent scans desynchronises instead of
 * hammering the limit in lockstep).
 *
 * Socket failures retry only when local transport metadata proves the POST
 * was not dispatched. Closed/reset connections with an unknown outcome never
 * replay, including through the separate native-stream retry loop.
 *
 * The body factory is valid only for the current provider and wire protocol.
 * A null result signals failover so the caller rebuilds the complete request
 * under its existing timeout/cancellation signal.
 * Retry + failover caps documented on `retryBackoffMs` / `llm429MaxRetries`.
 *
 * Headers are re-resolved per attempt (via ensureFreshHeaders → OAuth
 * refresh) so a token that rotated during the wait is picked up.
 */
export async function gatewayRequestAdmission(this: RequestHost, signal: AbortSignal): Promise<RequestAdmission> {
  if (this.workbenchProviderProxy) throw new Error(`${LOCAL_ADMISSION_UNAVAILABLE} gateway admission cannot use a workbench proxy; no inference request sent`);
  const model = this.model;
  const baseUrl = this.baseUrl;
  const identity = JSON.stringify([this.provider, baseUrl, model, this.wireApi]);
  if (!this.requestAdmission || this.requestAdmissionIdentity !== identity) {
    this.requestAdmissionIdentity = identity;
    const pending = (async () => {
      try {
        // Same configured provider origin and credentials; redirects cannot move the capability.
        // foxguard: ignore[js/no-ssrf]
        const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
          headers: await this.ensureFreshHeaders(signal), signal, redirect: "error",
        });
        if (!response.ok) throw new Error(`${LOCAL_ADMISSION_UNAVAILABLE} catalog HTTP ${response.status}; no inference request sent`);
        return parseRequestAdmission(await response.json(), model);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith(LOCAL_ADMISSION_UNAVAILABLE)) throw error;
        throw new Error(`${LOCAL_ADMISSION_UNAVAILABLE} catalog unavailable or invalid; no inference request sent`);
      }
    })();
    this.requestAdmission = pending;
    void pending.catch(() => {
      // An older failed GET must not erase a newer route's successful cache.
      if (this.requestAdmission === pending && this.requestAdmissionIdentity === identity) {
        this.requestAdmission = undefined;
        this.requestAdmissionIdentity = undefined;
      }
    });
  }
  return this.requestAdmission;
}

export async function postWithRetry(
  this: RequestHost,
  bodyFactory: () => string,
  signal: AbortSignal,
  abort?: CallAbort,
): Promise<Response | null> {
  let waited429Ms = 0;
  let waitedOtherMs = 0;
  for (let attempt = 0; ; attempt++) {
    // Operator cancellation is TERMINAL, checked before every attempt so a
    // signal that fired during a backoff wait, a body read or an OAuth
    // refresh never gets a request issued for it. `abort` is undefined for
    // every caller that passes no operator signal, making this a no-op.
    abort?.throwIfCancelled();
    // A 429 any request of this process got holds every other request back too: they share one quota.
    await waitForRateLimitCooldown(this.providerLabel, signal);
    abort?.throwIfCancelled();
    if (this.siwcConnection) {
      this.siwcModels ??= listSiwcModels(this.siwcConnection, fetch, signal).then(models => new Set(models.map(model => model.slug)));
      try {
        if (!(await this.siwcModels).has(this.model)) throw new Error("Selected model is not in this ChatGPT account's available catalog");
      } catch (error) { this.siwcModels = undefined; throw error; }
    }
    let body = bodyFactory();
    if (this.config.cyberAccessProgram !== undefined) {
      this.assertAccessProgramRoute();
      body = JSON.stringify({ ...JSON.parse(body), access_programs: { cyber: this.config.cyberAccessProgram } });
    }
    if (this.env["ZERO_REQUIRE_REQUEST_ADMISSION"] === "1") {
      assertRequestAdmission(body, await this.gatewayRequestAdmission(signal));
    }
    let res: Response;
    try {
      // buildUrl() is the configured LLM provider endpoint (operator-set via
      // provider config / ZERO_* env), never user/attacker input; same
      // trusted endpoint the client already POSTed to, now wrapped in retry.
      // foxguard: ignore[js/no-ssrf]
      res = this.grantedProviderTransport ? await this.grantedProviderTransport.request({ provider: this.provider, model: this.model, body }, signal) : this.workbenchProviderProxy ? await fetch(this.workbenchProviderProxy.url, {
        method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: this.provider, model: this.model, body }), signal,
      }) : await modelFetch(this.buildUrl(), {
        method: "POST",
        // Bun's pooled sockets can close between inference calls. A fresh
        // OpenRouter connection avoids reusing one without replaying a POST.
        // https://bun.sh/docs/runtime/networking/fetch#request-options
        ...(this.provider === "openrouter" && typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" ? { keepalive: false } : {}),
        redirect: "error",
        headers: await this.ensureFreshHeaders(signal),
        body,
        signal,
      });
    } catch (error) {
      // An operator abort rejects `fetch` with an anonymous AbortError that
      // is indistinguishable from a timeout abort at this level. Reclassify
      // it FIRST so it can never be treated as a retryable transport fault
      // or wrapped as a "transport failure".
      abort?.throwIfCancelled();
      const failure = classifyTransportFailure(error);
      // A remote granted transport's error is not proof about whether its
      // controller already dispatched inference; only local socket metadata is.
      if (this.grantedProviderTransport || !failure.beforeDispatch) throw new Error(unknownTransportOutcome(this.providerLabel, failure), { cause: error });
      if (this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1") {
        throw new Error(`${this.providerLabel} connection failed before inference dispatch [${failure.code}]. Automatic replay is disabled by the configured retry policy`, { cause: error });
      }
      const maxRetries = llmMaxRetries();
      const maxWaitMs = llmMaxRetryWaitMs();
      const delay = retryBackoffMs(attempt);
      if (attempt < maxRetries && waitedOtherMs + delay <= maxWaitMs && !signal.aborted) {
        diag.warn("transport_retry", `${this.providerLabel} pre-dispatch transport ${failure.code} — backoff ${delay}ms`, {
          provider: this.providerLabel, cause_code: failure.code, delay_ms: delay,
          attempt: attempt + 1, max_retries: maxRetries,
        });
        waitedOtherMs += delay;
        await sleepWithAbort(delay, signal);
        continue;
      }
      throw new Error(`${this.providerLabel} connection failed before inference dispatch [${failure.code}]: ${failure.message}`, { cause: error });
    }
    if (!res.ok && this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1" && res.headers.get("x-0-retry-safe") !== "1") {
      await res.body?.cancel();
      throw new Error(`${this.providerLabel} gateway HTTP ${res.status}; request outcome may be unknown. Automatic replay is disabled`);
    }
    if (res.ok || !isRetryableHttpStatus(res.status)) {
      return res;
    }

    // Past this point every branch either retries or fails over to another
    // provider. Both are exactly wrong after an operator cancellation, so
    // this single guard covers the quota-failover, 429-failover and
    // backoff-and-retry branches below at once.
    abort?.throwIfCancelled();

    const is429 = res.status === 429;
    // A 429 body distinguishes per-minute rate limiting (retry) from plan-
    // quota exhaustion (advance configured fallback without retry), so it
    // must be read to classify. If the response is handed back below, it is
    // re-wrapped with the same body.
    let bodyText: string | undefined;
    if (is429) {
      try {
        bodyText = await res.text?.();
      } catch {
        bodyText = undefined;
      }
      const quota =
        bodyText != null ? parseUsageLimitReached(bodyText) : undefined;
      if (quota) {
        const resetsAtIso =
          quota.resetsAtMs != null
            ? new Date(quota.resetsAtMs).toISOString()
            : "unknown";
        appendNativeTrace({
          kind: "quota-exhausted",
          provider: this.providerLabel,
          status: res.status,
          planType: quota.planType ?? null,
          resetsAtMs: quota.resetsAtMs ?? null,
        });
        const quotaKind = quota.quotaKind ?? "quota_exhausted";
        diag.error(
          "quota_exhausted",
          `${this.providerLabel} ${quotaKind} — plan quota exhausted; skipping retry`,
          {
            provider: this.providerLabel,
            quota_kind: quotaKind,
            plan: quota.planType ?? "unknown",
            resets_at: resetsAtIso,
            status: res.status,
          },
        );
        const quotaError = new QuotaExhaustedError(
          `${this.providerLabel} ${quotaKind}: plan quota exhausted ` +
            `(plan=${quota.planType ?? "unknown"}, resets_at=${resetsAtIso}) ` +
            `— reschedulable after reset`,
          quota,
        );
        if (this._tryFailover("plan quota exhausted")) {
          return null;
        }
        throw quotaError;
      }
    }

    const maxRetries = is429 ? llm429MaxRetries() : llmMaxRetries();
    const maxWaitMs = is429 ? llm429MaxRetryWaitMs() : llmMaxRetryWaitMs();
    const waitedMs = is429 ? waited429Ms : waitedOtherMs;
    // Hand the last still-failing Response back with its body intact.
    const handBack = (): Response =>
      is429 && bodyText != null
        ? new Response(bodyText, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
          })
        : res;
    if (attempt >= maxRetries) {
      // 429 budget exhausted — try cross-provider failover before giving up.
      if (is429 && this._tryFailover("429 retry budget exhausted")) {
        return null;
      }
      return handBack();
    }
    const retryAfter = is429
      ? retryAfterMsFromHeaders(res.headers)
      : parseRetryAfterMs(res.headers?.get?.("retry-after"));
    const delay = retryAfter ?? retryBackoffMs(attempt, is429 ? 30_000 : 20_000);
    if (waitedMs + delay > maxWaitMs) {
      // 429 cumulative backoff budget exhausted — try cross-provider failover.
      if (is429 && this._tryFailover("429 retry budget exhausted")) {
        return null;
      }
      return handBack();
    }
    // Drain the failed response so the socket is released before retrying
    // (429 bodies were already consumed above for classification).
    if (!is429) {
      try {
        await res.text?.();
      } catch {
        // best-effort — a mocked/streamed body may not expose text()
      }
    }
    if (is429) noteRateLimitCooldown(this.providerLabel, delay);
    notifyRetry(retryNoticeFor(res.status, delay, attempt + 1, maxRetries));
    appendNativeTrace({
      kind: "retry",
      provider: this.providerLabel,
      status: res.status,
      attempt: attempt + 1,
      delayMs: delay,
      retryAfterHonored: retryAfter != null,
    });
    diag.warn(
      "retry_backoff",
      `${this.providerLabel} HTTP ${res.status} — backoff ${delay}ms`,
      {
        provider: this.providerLabel,
        status: res.status,
        delay_ms: delay,
        attempt: attempt + 1,
        max_retries: maxRetries,
        budget_used_ms: waitedMs,
        budget_max_ms: maxWaitMs,
        retry_after_honored: retryAfter != null,
      },
    );
    if (is429) {
      waited429Ms += delay;
    } else {
      waitedOtherMs += delay;
    }
    await sleepWithAbort(delay, signal);
  }
}
