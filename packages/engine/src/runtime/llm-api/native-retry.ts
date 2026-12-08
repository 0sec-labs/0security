import { diag } from "../../diagnostics/channel.js";
import { providerRefusalMessage } from "../../shared/provider-refusal.js";
import { isLocalAdmissionFailure } from "../request-admission.js";
import { type SiwcConnection } from "../siwc-connection.js";
import { type NativeContentBlock, type NativeMessage, type NativeRuntimeResult, type NativeStreamCallbacks, type NativeToolDef, type RuntimeConfig, type RuntimeContext, type RuntimeResult } from "../types.js";
import { type ApiProvider, type WireApi } from "./provider-config.js";
import { OperatorAbortError, QuotaExhaustedError, classifyTransportFailure, composeCallAbort, delayWithAbort, llmStreamEventIdleTimeoutMs, llmStreamIdleTimeoutMs, llmStreamMaxAttempts, providerRefusalOf, shouldRetryNativeStream, streamRetryBackoffMs, unknownTransportOutcome, type CallAbort } from "./retry.js";
import { appendNativeTrace } from "./startup-log.js";
import { buildLegacyAnthropicBody, buildNativeAnthropicBody, parseLegacyAnthropicResponse, parseNativeAnthropicResponse } from "./wire-anthropic.js";
import { buildLegacyChatBody, buildNativeChatBody, parseLegacyChatResponse, parseNativeChatResponse } from "./wire-chat.js";
import { buildLegacyGoogleBody, buildNativeGoogleBody, parseLegacyGoogleResponse, parseNativeGoogleResponse } from "./wire-google.js";
import { buildLegacyResponsesBody, buildNativeResponsesBody, parseLegacyResponsesResponse } from "./wire-responses.js";

export interface NativeExecutionHost {
  readonly config: RuntimeConfig;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly provider: ApiProvider;
  readonly apiKey: string;
  readonly model: string;
  readonly wireApi: WireApi;
  readonly reasoningEffort?: string;
  readonly serverCompactionTokens?: number;
  readonly siwcConnection?: SiwcConnection;
  readonly grantedProviderTransport?: RuntimeConfig["providerTransport"];
  readonly workbenchProviderProxy?: { url: string; model: string; provider: ApiProvider };
  readonly providerLabel: string;
  readonly isOpenAICompat: boolean;
  readonly isGoogleWire: boolean;
  readonly isAnthropicWire: boolean;
  readonly maxTokensParamKey: string;
  completionLimit(): number;
  anthropicThinkingField(): Record<string, unknown>;
  googleContents(messages: NativeMessage[]): unknown[];
  noKeyError(): string;
  observeAccessProgram(parsedBody: unknown): void;
  logCacheUsage(usage: NativeRuntimeResult["usage"]): void;
  postWithRetry(bodyFactory: () => string, signal: AbortSignal, abort?: CallAbort): Promise<Response | null>;
  consumeResponsesStream(
    res: Response,
    start: number,
    callbacks?: NativeStreamCallbacks,
    opts?: { idleTimeoutMs?: number; eventIdleTimeoutMs?: number; abort?: CallAbort },
  ): Promise<NativeRuntimeResult>;
  executeNative(
    system: string,
    messages: NativeMessage[],
    tools: NativeToolDef[],
    callbacks?: NativeStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<NativeRuntimeResult>;
}

/** Terminal result for an operator cancellation — `stopReason:"error"` for compatibility, `cancelled:true` for consumers that can tell the difference. */
export function cancelledResult(host: NativeExecutionHost, start: number): NativeRuntimeResult {
  return {
    content: [{ type: "text", text: "" }],
    stopReason: "error",
    cancelled: true,
    durationMs: Date.now() - start,
    error: `${host.providerLabel} request cancelled by operator`,
  };
}

export async function executeWithProgram(
  host: NativeExecutionHost,
  prompt: string,
  context?: RuntimeContext,
): Promise<RuntimeResult> {
  const start = Date.now();
  if (context?.signal?.aborted) {
    return { output: "", exitCode: null, timedOut: false, durationMs: 0, error: "API execution cancelled." };
  }
  if (host.siwcConnection || host.grantedProviderTransport || host.workbenchProviderProxy) {
    const result = await host.executeNative(context?.systemPrompt ?? "", [
      { role: "user", content: [{ type: "text", text: prompt }] },
    ], [], undefined, context?.signal);
    return {
      output: result.content.filter((block): block is Extract<NativeContentBlock, { type: "text" }> => block.type === "text").map(block => block.text).join("\n"),
      exitCode: result.cancelled ? null : result.stopReason === "error" ? 1 : 0,
      timedOut: result.timedOut === true, durationMs: Date.now() - start, usage: result.usage, error: result.error,
    };
  }

  // chatgpt-codex authenticates via an OAuth bearer
  // refreshed on demand, not a Platform API key field — skip the missing-key
  // guard for them and let the refresh surface real errors at request time.
  if (!host.apiKey && host.provider !== "chatgpt-codex" && host.provider !== "chatgpt-plan") {
    return {
      output: "",
      exitCode: 1,
      timedOut: false,
      durationMs: Date.now() - start,
      error: host.noKeyError(),
    };
  }

  const systemPrompt = context?.systemPrompt ?? "";

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    host.config.timeout || 120_000,
  );
  const abort = composeCallAbort(controller.signal, context?.signal);

  try {
    let res: Response | null;
    do {
      abort.throwIfCancelled();

      if (host.isOpenAICompat && host.wireApi === "chat_completions") {
        res = await host.postWithRetry(
          () => buildLegacyChatBody({
            model: host.model,
            maxTokensParamKey: host.maxTokensParamKey,
            completionLimit: host.completionLimit(),
            reasoningEffort: host.reasoningEffort,
            systemPrompt,
            prompt,
          }),
          abort.signal, abort,
        );
      } else if (host.isOpenAICompat && host.wireApi === "responses") {
        res = await host.postWithRetry(
          () => buildLegacyResponsesBody({
            provider: host.provider,
            model: host.model,
            completionLimit: host.completionLimit(),
            systemPrompt,
            prompt,
          }),
          abort.signal, abort,
        );
      } else if (host.isGoogleWire) {
        res = await host.postWithRetry(
          () => buildLegacyGoogleBody(systemPrompt, prompt, host.completionLimit()),
          abort.signal, abort,
        );
      } else if (host.isAnthropicWire) {
        res = await host.postWithRetry(
          () => buildLegacyAnthropicBody({
            model: host.model,
            completionLimit: host.completionLimit(),
            thinkingField: host.anthropicThinkingField(),
            systemPrompt,
            prompt,
          }),
          abort.signal, abort,
        );
      } else {
        throw new Error(`execute: provider ${host.provider} is not mapped to a wire`);
      }
    } while (!res);


    const body = await res.text();

    if (!res.ok) {
      appendNativeTrace({
        kind: "error-response",
        provider: host.providerLabel,
        status: res.status,
        body: body.slice(0, 2000),
      });
      return {
        output: "",
        exitCode: 1,
        timedOut: false,
        durationMs: Date.now() - start,
        error: `${host.providerLabel} API error ${res.status}: ${body.slice(0, 500)}`,
      };
    }

    const parsedBody = JSON.parse(body);
    host.observeAccessProgram(parsedBody);
    const json = parsedBody as Record<string, unknown>;

    // Extract text and usage from response (different formats)
    let text: string;
    let usage: RuntimeResult["usage"];
    if (host.isOpenAICompat && host.wireApi === "chat_completions") {
      ({ text, usage } = parseLegacyChatResponse(json));
    } else if (host.isOpenAICompat && host.wireApi === "responses") {
      ({ text, usage } = parseLegacyResponsesResponse(json));
    } else if (host.isGoogleWire) {
      ({ text, usage } = parseLegacyGoogleResponse(json));
    } else {
      ({ text, usage } = parseLegacyAnthropicResponse(json));
    }

    return {
      output: text,
      exitCode: 0,
      timedOut: false,
      durationMs: Date.now() - start,
      ...(usage ? { usage } : {}),
    };
  } catch (err) {
    clearTimeout(timer);
    if (abort.operatorAborted()) {
      return { output: "", exitCode: null, timedOut: false, durationMs: Date.now() - start, error: "API execution cancelled." };
    }
    if (err instanceof QuotaExhaustedError) {
      // Plan-quota exhaustion: fail fast with the distinct, greppable
      // message (carries usage_limit_reached + resets_at) — never retried.
      return {
        output: "",
        exitCode: 1,
        timedOut: false,
        durationMs: Date.now() - start,
        error: err.message,
      };
    }
    let msg = err instanceof Error ? err.message : String(err);
    const transport = classifyTransportFailure(err);
    if (["ECONNRESET", "UND_ERR_SOCKET", "EPIPE", "CONNECTION_CLOSED"].includes(transport.code)
        && !/automatic replay (?:is )?disabled/i.test(msg)) msg = unknownTransportOutcome(host.providerLabel, transport);
    const unknownOutcome = /automatic replay (?:is )?disabled|outcome.{0,30}unknown/i.test(msg);
    // A transport may sanitize AbortError into a generic cancellation message.
    // Operator-first cancellation was handled above; our timer remains authoritative.
    const timedOut = controller.signal.aborted || msg.includes("abort") || msg.includes("timeout");
    return {
      output: "",
      exitCode: 1,
      timedOut,
      durationMs: Date.now() - start,
      error: timedOut
        ? `${host.providerLabel} API request timed out${unknownOutcome ? "; request outcome may be unknown. Automatic replay is disabled" : ""}`
        : `${host.providerLabel} API error: ${msg}`,
    };
  }
  finally {
    clearTimeout(timer);
    abort.dispose();
  }
}

export async function executeNativeWithRecovery(
  host: NativeExecutionHost,
  system: string,
  messages: NativeMessage[],
  tools: NativeToolDef[],
  callbacks?: NativeStreamCallbacks,
  signal?: AbortSignal,
): Promise<NativeRuntimeResult> {
  const maxAttempts = llmStreamMaxAttempts();
  let result!: NativeRuntimeResult;
  let attempt = 0;
  for (;;) {
    result = await executeNativeAttempt(host, system, messages, tools, callbacks, signal);
    if (isLocalAdmissionFailure(result.error)) return result;
    // A provider refusal is terminal: no retry, and no failover to another model. A weaker model would run the
    // scan without the operator knowing. The error names who refused so the scan can report the work as not reviewed.
    const refusal = signal?.aborted ? undefined : providerRefusalOf(result);
    if (refusal) {
      const model = host.model;
      const provider = host.providerLabel;
      diag.warn("provider_refusal", `${provider} (${model}) refused the request: ${refusal.signal}`, { provider, model, signal: refusal.id });
      return { ...result, error: providerRefusalMessage({ provider, model }, refusal, result.error ?? ""), refusal: { provider, model, signal: refusal.id, source: refusal.source } };
    }
    if (host.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1" && (result.stopReason === "error" || result.error)) {
      return { ...result, error: `${result.error ?? "Incomplete gateway response"}. Request outcome may be unknown. Automatic replay is disabled` };
    }
    attempt++;
    if (attempt >= maxAttempts || !shouldRetryNativeStream(result) || signal?.aborted) break;

    const backoff = streamRetryBackoffMs(attempt);
    diag.warn(
      "stream_retry",
      `${host.providerLabel} stream ended without a final response — retrying (attempt ${attempt + 1}/${maxAttempts}) after ${backoff}ms`,
      { provider: host.providerLabel, attempt: attempt + 1, max_attempts: maxAttempts, backoff_ms: backoff },
    );
    await delayWithAbort(backoff, signal);
    if (signal?.aborted) break;
  }

  // Genuinely exhausted the retry budget on a still-transient outcome (as
  // opposed to breaking early for an abort): keep failing the turn but make
  // the message say it retried, so the operator (and the logs) can tell a
  // persistent empty stream from a one-off blip.
  if (attempt >= maxAttempts && maxAttempts > 1 && shouldRetryNativeStream(result)) {
    return { ...result, error: `${result.error} (retried ${maxAttempts} times)` };
  }
  return result;
}

export async function executeNativeAttempt(
  host: NativeExecutionHost,
  system: string,
  messages: NativeMessage[],
  tools: NativeToolDef[],
  callbacks?: NativeStreamCallbacks,
  signal?: AbortSignal,
): Promise<NativeRuntimeResult> {
  const start = Date.now();

  // chatgpt-codex authenticates via an OAuth bearer
  // refreshed on demand, not a Platform API key field — skip the missing-key
  // guard for them and let the refresh surface real errors at request time.
  if (!host.apiKey && host.provider !== "chatgpt-codex" && host.provider !== "chatgpt-plan") {
    return {
      content: [{ type: "text", text: "" }],
      stopReason: "error",
      durationMs: Date.now() - start,
      error: host.noKeyError(),
    };
  }

  // Already cancelled before we started: no request, no timer, no OAuth
  // refresh, no body construction. The console re-checks its signal between
  // rounds, so this is the common shape of "Esc pressed during a tool run".
  if (signal?.aborted) return cancelledResult(host, start);


  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    host.config.timeout || 120_000,
  );
  // The timeout controller above is untouched; `call.signal` is it verbatim
  // when no operator signal was passed, and the union of the two otherwise.
  const call = composeCallAbort(controller.signal, signal);

  try {
    let res: Response | null;
    do {

      if (host.isOpenAICompat && host.wireApi === "chat_completions") {
        const body = buildNativeChatBody({
          model: host.model,
          maxTokensParamKey: host.maxTokensParamKey,
          completionLimit: host.completionLimit(),
          reasoningEffort: host.reasoningEffort,
          system,
          messages,
          tools,
        });

        res = await host.postWithRetry(
          () => JSON.stringify({ ...body, model: host.model }),
          call.signal,
          call,
        );
      } else if (host.isOpenAICompat && host.wireApi === "responses") {
        const body = buildNativeResponsesBody({
          provider: host.provider,
          model: host.model,
          wireApi: host.wireApi,
          reasoningEffort: host.reasoningEffort,
          serverCompactionTokens: host.serverCompactionTokens,
          completionLimit: host.completionLimit(),
          system,
          messages,
          tools,
        });

        res = await host.postWithRetry(
          () => JSON.stringify({ ...body, stream: true, model: host.model }),
          call.signal,
          call,
        );
        if (!res) continue;
        if (!res.ok) {
          const responseText = await res.text();
          clearTimeout(timer);
          return {
            content: [{ type: "text", text: "" }],
            stopReason: "error",
            durationMs: Date.now() - start,
            error: `${host.providerLabel} API error ${res.status}: ${responseText.slice(0, 500)}`,
          };
        }

        const streamed = await host.consumeResponsesStream(res, start, callbacks, {
          idleTimeoutMs: llmStreamIdleTimeoutMs(),
          eventIdleTimeoutMs: llmStreamEventIdleTimeoutMs(),
          abort: call,
        });
        clearTimeout(timer);
        return streamed;
      } else if (host.isGoogleWire) {
        const body = buildNativeGoogleBody(
          system,
          tools,
          host.completionLimit(),
          host.googleContents(messages),
        );
        res = await host.postWithRetry(
          () => JSON.stringify(body),
          call.signal,
          call,
        );
      } else if (host.isAnthropicWire) {
        const body = buildNativeAnthropicBody({
          provider: host.provider,
          model: host.model,
          wireApi: host.wireApi,
          completionLimit: host.completionLimit(),
          thinkingField: host.anthropicThinkingField(),
          system,
          messages,
          tools,
        });

        res = await host.postWithRetry(
          () => JSON.stringify({ ...body, model: host.model }),
          call.signal,
          call,
        );
      } else {
        throw new Error(`executeNative: provider ${host.provider} is not mapped to a wire`);
      }
    } while (!res);

    // Keep the abort timer ARMED through the body read. `fetch()` resolves as
    // soon as the response HEADERS arrive; the body is drained by `res.text()`.
    // If a provider (or a CDN in front of it) flushes a 200 status line early
    // and then trickles/stalls the body, clearing the timer here would leave
    // `res.text()` unbounded — a single call could hang the whole craft loop
    // forever. z.ai/GLM and Anthropic both buffer non-streaming responses and
    // send headers+body together at the end (TTFB≈TOTAL, verified 2026-07-08),
    // so in practice this changes nothing for them; it only closes the latent
    // "timer cleared too early" gap. Cleared right after the body is in hand.
    const responseText = await res.text();

    clearTimeout(timer);

    if (!res.ok) {
      return {
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        durationMs: Date.now() - start,
        error: `${host.providerLabel} API error ${res.status}: ${responseText.slice(0, 500)}`,
      };
    }

    const parsedResponse = JSON.parse(responseText);
    host.observeAccessProgram(parsedResponse);
    const json = parsedResponse as Record<string, unknown>;
    appendNativeTrace({
      kind: "native-response",
      provider: host.providerLabel,
      wireApi: host.wireApi,
      usage: json.usage ?? null,
      outputPreview: Array.isArray(json.output)
        ? json.output.slice(0, 10).map((item: Record<string, unknown>) => ({
            type: item.type,
            summary: item.summary,
            content: item.content,
            name: item.name,
          }))
        : null,
      topLevelKeys: Object.keys(json),
    });

    // Parse response into unified content blocks
    let content: NativeContentBlock[];
    let stopReason: "end_turn" | "tool_use" | "max_tokens" | "error";
    let usage: NativeRuntimeResult["usage"];
    // Set on the Responses path only — the wire formats that have no
    // replayable item array leave it undefined and keep today's behaviour.
    let providerRaw: NativeRuntimeResult["providerRaw"];

    if (host.isOpenAICompat && host.wireApi === "chat_completions") {
      ({ content, stopReason, usage } = parseNativeChatResponse(json));
    } else if (host.isGoogleWire) {
      ({ content, stopReason, usage, providerRaw } = parseNativeGoogleResponse(json, {
        provider: host.provider,
        model: host.model,
        wireApi: host.wireApi,
      }));
    } else {
      ({ content, stopReason, usage, providerRaw } = parseNativeAnthropicResponse(json, {
        provider: host.provider,
        model: host.model,
        wireApi: host.wireApi,
        callbacks,
        logCacheUsage: (u) => host.logCacheUsage(u),
      }));
    }

    // Live-usage snapshot for per-turn accounting. The streaming Responses
    // path already reports through `callbacks.onUsage` as events arrive; the
    // non-streaming wires (Anthropic / chat-completions) only carried usage
    // on the RETURN value, which left callback-only consumers (craft-scan)
    // at zero. Consumers that also read `result.usage` (native-loop,
    // turn-engine) treat this callback as display-only, so there is no
    // double count.
    if (usage) callbacks?.onUsage?.(usage);

    return {
      content,
      stopReason,
      usage,
      durationMs: Date.now() - start,
      ...(providerRaw ? { providerRaw } : {}),
    };
  } catch (err) {
    clearTimeout(timer);
    // Local admission failures prove no inference POST even if cancellation
    // arrived during the catalog read; preserve that accounting authority.
    if (err instanceof Error && isLocalAdmissionFailure(err.message)) return {
      content: [], stopReason: "error", durationMs: Date.now() - start, error: err.message,
      ...(call.operatorAborted() ? { cancelled: true } : {}),
    };
    // Operator cancellation, checked BEFORE the timeout classification
    // below: an aborted `fetch` and an aborted stream read both reject with
    // an anonymous AbortError whose message contains "abort", so without
    // this the operator's Esc would be reported as "API request timed out".
    // `operatorAborted()` is the authority (not the raw signal state), so a
    // timeout that merely happened to be followed by an abort is still a
    // timeout.
    if (err instanceof OperatorAbortError || call.operatorAborted()) {
      return cancelledResult(host, start);
    }
    if (err instanceof QuotaExhaustedError) {
      // Plan-quota exhaustion: fail fast with the distinct, greppable
      // message (carries usage_limit_reached + resets_at) — never retried.
      return {
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        durationMs: Date.now() - start,
        error: err.message,
      };
    }
    let msg = err instanceof Error ? err.message : String(err);
    const transport = classifyTransportFailure(err);
    if (["ECONNRESET", "UND_ERR_SOCKET", "EPIPE", "CONNECTION_CLOSED"].includes(transport.code)
        && !/automatic replay (?:is )?disabled/i.test(msg)) msg = unknownTransportOutcome(host.providerLabel, transport);
    const unknownOutcome = /automatic replay (?:is )?disabled|outcome.{0,30}unknown/i.test(msg);
    // A transport may sanitize AbortError into a generic cancellation message.
    // Operator-first cancellation was handled above; our timer remains authoritative.
    const timedOut = controller.signal.aborted || msg.includes("abort") || msg.includes("timeout");
    return {
      content: [{ type: "text", text: "" }],
      stopReason: "error",
      durationMs: Date.now() - start,
      ...(timedOut ? { timedOut: true } : {}),
      error: timedOut
        ? `${host.providerLabel} API request timed out${unknownOutcome ? "; request outcome may be unknown. Automatic replay is disabled" : ""}`
        : `${host.providerLabel} API error: ${msg}`,
    };
  } finally {
    // Drop the listeners this call installed on the caller's (session-long)
    // operator signal. A no-op when no operator signal was passed.
    call.dispose();
  }
}
