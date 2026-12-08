import { diag } from "../../diagnostics/channel.js";
import { type NativeStreamCallbacks, type NativeRuntimeResult, type NativeContentBlock } from "../types.js";
import { appendNativeTrace } from "./startup-log.js";
import { OperatorAbortError, llmStreamEventIdleTimeoutMs, llmStreamIdleTimeoutMs, type CallAbort } from "../providers/retry.js";
import { parseResponsesFunctionCall, readResponsesUsage } from "../providers/usage-parsing.js";
import { type ApiProvider, type WireApi } from "../providers/provider-config.js";

/** The runtime state `consumeResponsesStream` reads; the two methods are bound to the runtime. */
export interface StreamView {
  readonly providerLabel: string;
  provider: ApiProvider;
  model: string;
  wireApi: WireApi;
  observeAccessProgram(response: unknown): void;
  cancelledResult(start: number): NativeRuntimeResult;
}

export async function consumeResponsesStream(
  this: StreamView,
  res: Response,
  start: number,
  callbacks?: NativeStreamCallbacks,
  opts?: { idleTimeoutMs?: number; eventIdleTimeoutMs?: number; abort?: CallAbort },
): Promise<NativeRuntimeResult> {
  const reader = res.body?.getReader();
  if (!reader) {
    return {
      content: [{ type: "text", text: "" }],
      stopReason: "error",
      durationMs: Date.now() - start,
      error: `${this.providerLabel} API error: missing response body`,
    };
  }

  let cancellationRequested = false;
  const cancelReader = () => {
    if (cancellationRequested) return;
    cancellationRequested = true;
    // A proxy may never acknowledge teardown. It must not delay a known
    // terminal outcome, operator cancellation, or the idle bound.
    try { void reader.cancel().catch(() => { /* best-effort */ }); }
    catch { /* best-effort */ }
  };

  // Idle watchdog on EVERY read — see llmStreamIdleTimeoutMs for why. The
  // overall request timer stays armed through this stream; the watchdog adds
  // a tighter bound for a silent stream between otherwise-valid SSE events.
  const idleTimeoutMs = opts?.idleTimeoutMs ?? llmStreamIdleTimeoutMs();
  // EVENT-level bound (keep-alive-proof) — see llmStreamEventIdleTimeoutMs.
  // `lastEventAt` moves ONLY when a real `data:` payload arrives (the parse
  // loop below); comment keep-alives / whitespace heartbeats never touch it,
  // so a server hold disguised by CDN keep-alives still fails as a stall.
  const eventIdleTimeoutMs = opts?.eventIdleTimeoutMs ?? llmStreamEventIdleTimeoutMs();
  let lastEventAt = Date.now();
  // The OPERATOR signal only — never the composed one. Racing the composed
  // signal here would convert a timeout abort into a cancellation and break
  // the "total request timeout applies even while the stream keeps yielding"
  // contract the watchdog tests pin.
  const operatorSignal = opts?.abort?.operator;
  let stalled = false;
  // Which bound fired — only for the diagnostic/error wording.
  let stallIdleMs = idleTimeoutMs;
  const readBounded = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    let timer: NodeJS.Timeout | undefined;
    let eventTimer: NodeJS.Timeout | undefined;
    // Undefined unless an operator signal exists, so the racer array below
    // stays exactly the two entries it has always had for every other call.
    const detach = operatorSignal ? new AbortController() : undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            stalled = true;
            stallIdleMs = idleTimeoutMs;
            reject(new Error("stream stalled"));
          }, idleTimeoutMs);
        }),
        // Event-level racer: fires when no MEANINGFUL SSE event has arrived
        // for `eventIdleTimeoutMs`, even if keep-alive bytes keep resetting
        // the byte-level timer above. Recomputed per read, so an event that
        // landed while the previous chunk was being parsed re-arms it.
        new Promise<never>((_resolve, reject) => {
          const remainingMs = eventIdleTimeoutMs - (Date.now() - lastEventAt);
          eventTimer = setTimeout(() => {
            stalled = true;
            stallIdleMs = eventIdleTimeoutMs;
            reject(new Error("stream stalled"));
          }, Math.max(remainingMs, 0));
        }),
        // A real aborted `fetch` also errors the body stream, so `read()`
        // would reject on its own — but only for a live socket. This racer
        // is what makes cancellation immediate and unconditional, including
        // for a body that is buffered, mocked, or already fully delivered.
        ...(operatorSignal && detach
          ? [
              new Promise<never>((_resolve, reject) => {
                const abortError = () => opts?.abort?.operatorAborted()
                  ? new OperatorAbortError()
                  : new DOMException("Request deadline aborted the stream", "AbortError");
                if (operatorSignal.aborted) {
                  reject(abortError());
                  return;
                }
                operatorSignal.addEventListener(
                  "abort",
                  () => reject(abortError()),
                  { once: true, signal: detach.signal },
                );
              }),
            ]
          : []),
      ]);
    } finally {
      clearTimeout(timer);
      clearTimeout(eventTimer);
      detach?.abort();
    }
  };

  const decoder = new TextDecoder();
  let buffer = "";
  let trailingCR = false;
  let receivedBytes = 0;
  let malformedEvents = 0;
  const eventTypes = new Set<string>();
  // Only bounded protocol identifiers enter failure diagnostics, never the
  // provider's free-form message, request contents or account metadata.
  const identifier = (value: unknown): string | null =>
    typeof value === "string" && /^[A-Za-z0-9_.:-]{1,96}$/.test(value) ? value : null;
  let completedResponse: Record<string, unknown> | null = null;
  let outputCapResponse: Record<string, unknown> | undefined;
  let assistantText = "";
  const pendingFunctionCalls = new Set<string>();
  let streamFailure: Record<string, string | null> | undefined;
  let responseUsage: NativeRuntimeResult["usage"];
  // The ChatGPT Codex backend's `response.completed` payload has NO
  // `output[]` array — it's just `{response: {id, usage, end_turn}}`.
  // Function calls + assistant messages flow exclusively through
  // `response.output_item.done` events during the stream. We collect
  // them here as a fallback the final-output extraction can fall back
  // on when `completedResponse.output` is absent. The public OpenAI
  // Responses API still populates `output` so this is harmless there.
  const streamedOutputItems: Array<Record<string, unknown>> = [];
  let thinkingText = "";
  let lastThinkingEmit = 0;
  let lastThinkingLength = 0;

  const emitThinking = (force = false) => {
    if (!callbacks?.onThinking || !thinkingText.trim()) return;
    if (force && lastThinkingEmit > 0 && lastThinkingLength === thinkingText.length) return;
    const now = Date.now();
    const nextChars = thinkingText.length - lastThinkingLength;
    const firstEmit = lastThinkingLength === 0;
    if (!force) {
      if (firstEmit && thinkingText.length < 96) return;
      if (nextChars < 96 && now - lastThinkingEmit < 250) return;
    }
    lastThinkingEmit = now;
    lastThinkingLength = thinkingText.length;
    callbacks.onThinking(thinkingText);
  };

  responses: while (true) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await readBounded();
    } catch (err) {
      if (err instanceof OperatorAbortError || opts?.abort?.operatorAborted()) {
        // Release the socket, then let executeNative's catch turn this into
        // the cancelled result. NOT a stall and NOT a timeout: no watchdog
        // diagnostic, no transient-class error the agent loop would retry.
        cancelReader();
        throw err instanceof OperatorAbortError ? err : new OperatorAbortError();
      }
      if (stalled) {
        // Release the held socket best-effort, then surface the stall as a
        // transient-class error (the agent loop's bounded retry applies; a
        // persistent server hold fails loudly via errorExit, never hangs).
        cancelReader();
        const secs = Math.round(stallIdleMs / 1000);
        diag.warn(
          "stream_stalled",
          `${this.providerLabel} stream stalled — no SSE events for ${secs}s (server hold; aborting call)`,
          {
            provider: this.providerLabel,
            idle_timeout_ms: stallIdleMs,
            idle_timeout_s: secs,
          },
        );
        return {
          content: [{ type: "text", text: "" }],
          stopReason: "error",
          durationMs: Date.now() - start,
          error: `${this.providerLabel} stream stalled — no SSE events for ${secs}s (server accepted but held the stream; transient)`,
        };
      }
      cancelReader();
      throw err;
    }
    const { done, value } = chunk;
    if (done) {
      // SSE does not dispatch an unterminated final frame. Flush UTF-8 only
      // so diagnostics account for the remaining bytes without inventing one.
      buffer += decoder.decode();
      break;
    }
    receivedBytes += value.byteLength;
    let decoded = decoder.decode(value, { stream: true });
    if (decoded) {
      // SSE accepts LF, CRLF and CR, including CRLF split across reads.
      if (trailingCR && decoded.startsWith("\n")) decoded = decoded.slice(1);
      trailingCR = decoded.endsWith("\r");
      buffer += decoded.replace(/\r\n?/g, "\n");
    }

    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const rawChunk = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");

      const payload = rawChunk
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!payload || payload === "[DONE]") continue;
      // A real `data:` payload (keep-alive comments / whitespace heartbeats
      // never reach here — they filter out above) re-arms the EVENT-level
      // watchdog; the byte-level one re-arms on any read.
      lastEventAt = Date.now();

      let event: Record<string, unknown>;
      try {
        event = JSON.parse(payload) as Record<string, unknown>;
        if (!event || typeof event !== "object" || Array.isArray(event)) {
          malformedEvents++;
          continue;
        }
      } catch {
        malformedEvents++;
        continue;
      }

      const type = String(event.type ?? "");
      if (eventTypes.size < 32) eventTypes.add(identifier(type) ?? "unrecognized");
      const terminal = type === "response.completed" ||
        (this.provider === "openrouter" && type === "response.done");
      if (completedResponse && (
        type === "response.output_text.delta" || type === "response.content_part.delta" ||
        type === "response.output_item.added" || type === "response.output_item.done" ||
        type === "response.reasoning_summary_text.delta" || type === "response.reasoning_summary_text.done"
      )) {
        // Validate already-buffered contradictions, but never assemble new
        // output or invoke callbacks after the response's terminal boundary.
        streamFailure = { event: type, status: null, code: "output_after_completion", errorType: null, reason: null };
        break responses;
      }
      if (terminal || type === "response.failed" || type === "response.incomplete" || type === "error") {
        const response = event.response && typeof event.response === "object" && !Array.isArray(event.response)
          ? event.response as Record<string, unknown> : undefined;
        this.observeAccessProgram(response);
        const usage = readResponsesUsage(response?.usage);
        if (usage) {
          // A failed response can still report consumed tokens. Preserve them
          // independently of whether any output is safe to dispatch.
          responseUsage = usage;
          callbacks?.onUsage?.(responseUsage);
        }
        const incomplete = response?.incomplete_details as Record<string, unknown> | undefined;
        if (type === "response.incomplete" && response?.status === "incomplete" &&
            incomplete?.reason === "max_output_tokens" && response.error == null &&
            event.error == null && event.code == null && !completedResponse && malformedEvents === 0) {
          outputCapResponse = response;
          break responses;
        }
        if (!terminal || !response || response.error != null ||
            ((type === "response.done" || response.status !== undefined) && response.status !== "completed")) {
          const error = (response?.error ?? event.error) as Record<string, unknown> | undefined;
          streamFailure = {
            event: type,
            status: identifier(response?.status),
            code: identifier(error?.code ?? event.code),
            errorType: identifier(error?.type),
            reason: identifier(incomplete?.reason),
          };
          // A terminal rejection is final even if a later frame claims
          // success. Do not wait for EOF or allow buffered tools to escape.
          break responses;
        }
        completedResponse = response;
        continue;
      }
      if (
        type === "response.output_text.delta" ||
        (this.provider === "openrouter" && type === "response.content_part.delta")
      ) {
        // Retain visible observations even when the output cap prevents an
        // output_item.done/final output array. The callback is still a delta.
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (delta) {
          assistantText += delta;
          callbacks?.onDelta?.("assistant_response", delta);
        }
        continue;
      }

      if (type === "response.reasoning_summary_text.delta") {
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (delta) {
          thinkingText += delta;
          // Forward the raw fragment to the cloud-side delta hook BEFORE
          // running the local thinking-emit heuristic — the cloud needs
          // the live stream, not the heuristic-throttled snapshots.
          callbacks?.onDelta?.("reasoning", delta);
          emitThinking(false);
        }
        continue;
      }

      if (type === "response.reasoning_summary_text.done") {
        const text = typeof event.text === "string"
          ? event.text
          : typeof event.part === "object" && event.part && typeof (event.part as Record<string, unknown>).text === "string"
            ? String((event.part as Record<string, unknown>).text)
            : "";
        if (text.trim()) {
          thinkingText = text;
          emitThinking(true);
        }
        continue;
      }

      if (type === "response.output_item.added") {
        const item = event.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call") {
          pendingFunctionCalls.add(String(item.id ?? item.call_id ?? event.output_index ?? pendingFunctionCalls.size));
        }
        continue;
      }

      if (type === "response.output_item.done") {
        // Codex backend (and recent public Responses API streams) emit
        // each output item — including function_call items — through
        // this event. The terminal `response.completed` payload has no
        // `output[]` on the Codex backend, so without capturing items
        // here every tool call gets discarded and the agent loop never
        // sees a tool_use block. Tested against
        // chatgpt.com/backend-api/codex/responses with gpt-5.5.
        const item = event.item as Record<string, unknown> | undefined;
        if (item && typeof item.type === "string") {
          if (item.type === "function_call") pendingFunctionCalls.add(String(item.id ?? item.call_id ?? event.output_index ?? pendingFunctionCalls.size));
          streamedOutputItems.push(item);
        }
        continue;
      }

    }
    // Drain complete frames already in this read so rejection/malformed
    // guards still apply. Completion never requires another read or HTTP EOF.
    if (completedResponse) break;
  }

  if (completedResponse || outputCapResponse || streamFailure) cancelReader();
  emitThinking(true);
  if (!outputCapResponse && opts?.abort?.operatorAborted()) {
    cancelReader();
    return { ...this.cancelledResult(start), ...(responseUsage ? { usage: responseUsage } : {}) };
  }
  if (opts?.abort?.signal.aborted && !opts.abort.operatorAborted()) {
    cancelReader();
    throw new DOMException("Request deadline aborted the stream", "AbortError");
  }

  if (outputCapResponse) {
    // Never replay opaque reasoning or dispatch ANY call from an incomplete
    // response, even when an individual item claimed to be done.
    cancelReader();
    const finalOutput = Array.isArray(outputCapResponse.output)
      ? outputCapResponse.output as Array<Record<string, unknown>> : [];
    const output = finalOutput.length > 0 ? finalOutput : streamedOutputItems;
    let finalText = "";
    for (const item of output) {
      if (item.type === "function_call") pendingFunctionCalls.add(String(item.id ?? item.call_id ?? pendingFunctionCalls.size));
      if (!Array.isArray(item.content)) continue;
      for (const block of item.content as Array<Record<string, unknown>>) {
        if (block.type === "output_text" && typeof block.text === "string") finalText += block.text;
      }
    }
    // Deltas are the observations already shown to the operator. Prefer the
    // final snapshot only when it extends them; don't duplicate either copy.
    const text = finalText.startsWith(assistantText) ? finalText : assistantText || finalText;
    if (operatorSignal?.aborted) {
      return { ...this.cancelledResult(start), content: [{ type: "text", text }], usage: responseUsage };
    }
    const checkpoint = {
      reason: "max_output_tokens" as const,
      ...(identifier(outputCapResponse.id) ? { responseId: String(outputCapResponse.id) } : {}),
      discardedToolCalls: pendingFunctionCalls.size,
    };
    appendNativeTrace({ kind: "native-response-checkpoint", provider: this.providerLabel,
      wireApi: this.wireApi, checkpoint, usage: responseUsage ?? null });
    return { content: [{ type: "text", text }], stopReason: "max_tokens", checkpoint,
      usage: responseUsage, durationMs: Date.now() - start };
  }

  if (!completedResponse || streamFailure) {
    if (streamFailure) {
      // Teardown must not delay an already-known terminal rejection.
      cancelReader();
    }
    appendNativeTrace({
      kind: "native-response-stream-error",
      provider: this.providerLabel,
      wireApi: this.wireApi,
      httpStatus: res.status,
      eventStreamContentType: /^text\/event-stream(?:\s*;|$)/i.test(res.headers.get("content-type") ?? ""),
      terminalFailure: streamFailure ?? null,
      eventTypes: [...eventTypes],
      receivedBytes,
      malformedEvents,
      trailingCharacters: buffer.length,
      usage: responseUsage ?? null,
    });
    return {
      content: thinkingText ? [{ type: "text", text: thinkingText }] : [{ type: "text", text: "" }],
      stopReason: "error",
      durationMs: Date.now() - start,
      ...(responseUsage ? { usage: responseUsage } : {}),
      error: `${this.providerLabel} API error: ${streamFailure
        ? `Responses terminal failure ${JSON.stringify(streamFailure)}`
        : `stream completed without final response (HTTP ${res.status}; events=${[...eventTypes].join(",") || "none"}; malformed=${malformedEvents}; trailing=${buffer.length})`}`,
    };
  }

  appendNativeTrace({
    kind: "native-response-stream",
    provider: this.providerLabel,
    wireApi: this.wireApi,
    usage: completedResponse.usage ?? null,
    outputPreview: Array.isArray(completedResponse.output)
      ? (completedResponse.output as Array<Record<string, unknown>>).slice(0, 10).map((item) => ({
          type: item.type,
          summary: item.summary,
          content: item.content,
          name: item.name,
        }))
      : null,
    streamedItems: streamedOutputItems.slice(0, 10).map((item) => ({
      type: item.type,
      name: item.name,
      call_id: item.call_id,
      argumentsPreview:
        typeof item.arguments === "string"
          ? (item.arguments as string).slice(0, 200)
          : undefined,
    })),
    topLevelKeys: Object.keys(completedResponse),
  });

  // Codex backend's `response.completed.output` is an EMPTY array (`[]`,
  // not absent) because items are already delivered via streamed
  // `response.output_item.done` events. The `??` operator wouldn't fall
  // through on `[]` — we'd keep the empty array and silently drop every
  // streamed function_call. Use the authoritative final array when populated;
  // only Codex's absent/empty array falls back to output_item.done items.
  const completedOutput = Array.isArray(completedResponse.output)
    ? completedResponse.output as Array<Record<string, unknown>> : [];
  const outputItems = completedOutput.length > 0 ? completedOutput : streamedOutputItems;
  const content: NativeContentBlock[] = [];
  // Reasoning summaries are surfaced to the UI and then DROPPED — never
  // pushed into `content`. See the reasoning branch below.
  const reasoningSummaries: string[] = [];
  const callIds = new Set<string>();
  for (const item of outputItems) {
    if (item.type === "function_call") {
      const call = parseResponsesFunctionCall(item);
      if (!call || callIds.has(call.id) || malformedEvents > 0) {
        return {
          content: [{ type: "text", text: assistantText }],
          stopReason: "error", usage: responseUsage, durationMs: Date.now() - start,
          error: `${this.providerLabel} API error: Responses completed with an incomplete or malformed function call`,
        };
      }
      callIds.add(call.id);
      content.push(call);
      continue;
    }
    if (item.type === "reasoning") {
      // The summary is a lossy PARAPHRASE of reasoning we now return
      // properly: the raw item (with its `encrypted_content`) rides back on
      // `providerRaw` and is spliced verbatim into the next request. Pushing
      // the paraphrase into `content` too made it a permanent assistant text
      // block that the agent loop replays as `output_text` on every later
      // turn — S·T(T−1)/2 tokens over a T-turn run, at full input price
      // because the Responses path has no prompt caching.
      const summaryParts = Array.isArray(item.summary)
        ? item.summary
            .map((block: Record<string, unknown>) => typeof block.text === "string" ? block.text : "")
            .filter((text: string) => text.trim().length > 0)
        : [];
      const reasoningText = summaryParts.join("\n").trim();
      if (reasoningText) reasoningSummaries.push(reasoningText);
      continue;
    }
    for (const block of (item.content as Array<Record<string, unknown>> | undefined) ?? []) {
      if (block.type === "output_text") {
        content.push({ type: "text", text: String(block.text ?? "") });
      }
    }
  }

  // Some Responses backends omit message items after streaming their text.
  // Keep those observed bytes in canonical history, never as hidden reasoning.
  const observedTextFallback = !!assistantText && !content.some(block => block.type === "text");
  if (observedTextFallback) content.unshift({ type: "text", text: assistantText });

  // The summary normally reached the UI live through
  // `response.reasoning_summary_text.delta`, in which case `lastThinkingEmit`
  // is already set and emitting here would show the same text twice. This is
  // only the fallback for a stream that carried the reasoning item but no
  // summary events.
  if (lastThinkingEmit === 0 && reasoningSummaries.length > 0) {
    thinkingText = reasoningSummaries.join("\n");
    emitThinking(true);
  }

  // A reasoning-summary fallback can call onThinking after the earlier
  // stream guard. Operator cancellation still wins before publishing tools
  // or providerRaw, without losing usage already observed on the wire.
  if (opts?.abort?.operatorAborted()) {
    return { ...this.cancelledResult(start), ...(responseUsage ? { usage: responseUsage } : {}) };
  }
  if (opts?.abort?.signal.aborted) {
    throw new DOMException("Request deadline aborted the stream", "AbortError");
  }

  return {
    content,
    stopReason: content.some((item) => item.type === "tool_use") ? "tool_use" : "end_turn",
    usage: responseUsage,
    durationMs: Date.now() - start,
    // `outputItems` is the complete, correctly-ordered response array —
    // reasoning items with their `encrypted_content` still attached, each
    // immediately followed by the item it produced. Handing it back lets the
    // next turn replay it verbatim instead of re-deriving the reasoning.
    ...(!observedTextFallback && outputItems.length > 0
      ? {
          providerRaw: {
            provider: this.provider,
            model: this.model,
            wireApi: this.wireApi,
            output: outputItems,
          },
        }
      : {}),
  };
}
