/**
 * Cyber access programs on the pi-ai Responses route (OpenAI API key and ChatGPT Codex OAuth).
 *
 * A program is a request-side selection (`access_programs: { cyber }` in the Responses body, never a header) plus a
 * provider-side observation (the same field on the terminal response event). A selection never proves authorization:
 * the observed value is kept apart as `confirmed`. Everything here mirrors the legacy client:
 *
 *  - the route check is the legacy `assertAccessProgramRoute`, run over a plain view of the pi route;
 *  - the body gains `access_programs` last, after any adapter rewrote it (so gateway admission sees the final bytes);
 *  - the observation is read from the SSE stream as it passes by, per call, and never from model text;
 *  - receipts, selection epochs and the host callback follow the legacy rules; failover is off while a program is set.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AccessProgramMetadata, CyberAccessProgram, NativeRuntimeResult, RuntimeConfig } from "../types.js";
import { assertAccessProgramRoute } from "../providers/access-program.js";
import type { ApiProvider } from "../providers/provider-config.js";
import type { PiRoute } from "./route.js";

export const CYBER_ACCESS_PROGRAMS: readonly CyberAccessProgram[] = ["standard", "daybreak_blue", "daybreak_red"];
export const ACCESS_PROGRAM_ROUTE_ERROR = "Cyber access program requires explicit OpenAI API or ChatGPT Codex OAuth provider and its supported Responses endpoint.";

const isProgram = (value: unknown): value is CyberAccessProgram => CYBER_ACCESS_PROGRAMS.includes(value as CyberAccessProgram);

/** The legacy constructor rule: which configurations may carry a program at all. */
export function assertAccessProgramConfig(config: RuntimeConfig): void {
  if (config.cyberAccessProgram !== undefined && ((config.provider !== "openai" && config.provider !== "chatgpt-codex") || config.providerTransport
    || config.siwcConnection || (config.provider === "chatgpt-codex" && config.apiKey !== undefined))) throw new Error(ACCESS_PROGRAM_ROUTE_ERROR);
}

/** Throws unless the (config, route) pair is a canonical OpenAI Responses or captured Codex account route. */
export function assertAccessProgramRouteOf(config: RuntimeConfig, route: PiRoute | undefined): void {
  if (config.cyberAccessProgram === undefined) return;
  if (!route) throw new Error(ACCESS_PROGRAM_ROUTE_ERROR);
  const auth = route.auth;
  assertAccessProgramRoute.call({
    config, provider: route.zeroProvider as ApiProvider, baseUrl: route.rawBaseUrl, wireApi: route.api === "openai-responses" ? "responses" : "chat_completions",
    ...(auth?.kind === "codex" ? { codexAuthState: auth.state } : {}),
    ...(auth?.kind === "plan" ? { siwcConnection: auth.connection } : {}),
    ...(auth?.kind === "grant" && !auth.proxy ? { grantedProviderTransport: auth.transport } : {}),
    ...(auth?.kind === "grant" && auth.proxy ? { workbenchProviderProxy: auth.proxy } : {}),
  });
}

/** Add the request-side selection last, whatever shaped the body before. */
export function withAccessProgramPayload(onPayload: SimpleStreamOptions["onPayload"], program: CyberAccessProgram): NonNullable<SimpleStreamOptions["onPayload"]> {
  return async (body, model) => {
    const payload = (await onPayload?.(body, model)) ?? body;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid Responses request");
    return { ...(payload as Record<string, unknown>), access_programs: { cyber: program } };
  };
}

/** Terminal events whose response may carry the observation (the same set the legacy stream reader looks at). */
const TERMINAL = new Set(["response.completed", "response.failed", "response.incomplete", "error"]);
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

function eventOfBlock(block: string): Record<string, unknown> | "[DONE]" | undefined {
  const data = block.split(/\r\n|\r|\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
  if (!data) return undefined;
  if (data === "[DONE]") return data;
  try {
    const event: unknown = JSON.parse(data);
    return event && typeof event === "object" && !Array.isArray(event) ? event as Record<string, unknown> : undefined;
  } catch { return undefined; /* a malformed event is the stream consumer's concern, not the observer's */ }
}

// A CR followed by LF is one line break, never a lone CR and then an LF.
const SSE_EVENT_END = /(?:\r\n|\r(?!\n)|\n){2}/;
const SSE_EVENT_END_AT_START = /^(?:\r\n|\r(?!\n)|\n){2}/;
/** Pass a successful SSE reply through untouched while `onEvent` sees every parsed `data:` event. */
export function observeSseEvents(response: Response, onEvent: (event: Record<string, unknown>) => void, onDone?: () => void): Response {
  if (!response.ok || !response.body) return response;
  const decoder = new TextDecoder();
  let pending = "";
  const emit = (block: string): void => {
    const event = eventOfBlock(block);
    if (event === "[DONE]") onDone?.();
    else if (event) onEvent(event);
  };
  const scan = (text: string): void => {
    pending += text;
    // SSE line breaks are CRLF, LF or a lone CR; an event ends at two in a row.
    for (let at = pending.search(SSE_EVENT_END); at >= 0; at = pending.search(SSE_EVENT_END)) {
      const end = pending.slice(at).match(SSE_EVENT_END_AT_START)![0].length;
      emit(pending.slice(0, at));
      pending = pending.slice(at + end);
    }
    if (pending.length > MAX_PENDING_BYTES) pending = "";
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { scan(decoder.decode(chunk, { stream: true })); controller.enqueue(chunk); },
    flush() { scan(decoder.decode()); if (pending.trim()) emit(pending); },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Wrap a successful streamed reply so the access program on its terminal event is observed. Bytes pass through untouched. */
export function observeAccessProgramResponse(response: Response, observe: (response: unknown) => void): Response {
  return observeSseEvents(response, (event) => {
    if (typeof event.type === "string" && TERMINAL.has(event.type) && event.response && typeof event.response === "object" && !Array.isArray(event.response)) observe(event.response);
  });
}

export function observeAccessProgramFetch(base: typeof fetch, observe: (response: unknown) => void): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await base(input, init);
    return (init?.method ?? "GET").toUpperCase() === "POST" ? observeAccessProgramResponse(response, observe) : response;
  }) as typeof fetch;
}

/** Per-runtime selection epoch, last receipt and per-call observation. */
export class AccessProgramState {
  private epoch = 0;
  private receipt?: AccessProgramMetadata;
  private readonly calls = new AsyncLocalStorage<{ confirmed?: CyberAccessProgram }>();

  get lastReceipt(): AccessProgramMetadata | undefined { return this.receipt; }

  /** A selection change: later receipts belong to the new selection, an in-flight call's do not. */
  reset(): void { this.epoch++; this.receipt = undefined; }

  /** A worker checkpoint replaced the selection (`bumpEpoch`) and/or carries the receipt for it. */
  adopt(receipt: AccessProgramMetadata | undefined, bumpEpoch: boolean): void { if (bumpEpoch) this.epoch++; this.receipt = receipt; }

  observe(response: unknown): void {
    const value = (response as { access_programs?: { cyber?: unknown } } | undefined)?.access_programs?.cyber;
    const call = this.calls.getStore();
    if (call && isProgram(value)) call.confirmed = value;
  }

  /** Run one native call: route check, per-call observation, `result.accessProgram`, and the retained receipt. */
  run(host: { config(): RuntimeConfig; assertRoute(): void }, call: () => Promise<NativeRuntimeResult>): Promise<NativeRuntimeResult> {
    return this.calls.run({}, async () => {
      host.assertRoute();
      const epoch = this.epoch;
      try {
        const result = await call();
        const requested = host.config().cyberAccessProgram;
        const confirmed = this.calls.getStore()?.confirmed;
        if (requested !== undefined) result.accessProgram = { requested, ...(confirmed ? { confirmed } : {}) };
        return result;
      } finally {
        const config = host.config();
        if (epoch === this.epoch && config.cyberAccessProgram !== undefined) {
          const confirmed = this.calls.getStore()?.confirmed;
          const metadata: AccessProgramMetadata = { requested: config.cyberAccessProgram, ...(confirmed ? { confirmed } : {}) };
          this.receipt = metadata;
          config.onAccessProgram?.(metadata);
        }
      }
    });
  }

  /** The console's view: the options when the route supports a program, else why not. */
  configuration(requested: CyberAccessProgram | undefined): { confirmed?: CyberAccessProgram; requested?: CyberAccessProgram; options: CyberAccessProgram[] } {
    const confirmed = this.receipt?.requested === requested ? this.receipt?.confirmed : undefined;
    return { ...(requested ? { requested } : {}), ...(confirmed ? { confirmed } : {}), options: [...CYBER_ACCESS_PROGRAMS] };
  }

  /** A worker receipt is only valid for the selection it was observed under. */
  static validReceipt(receipt: AccessProgramMetadata, requested: CyberAccessProgram | undefined): boolean {
    return receipt.requested === requested && (receipt.confirmed === undefined || isProgram(receipt.confirmed));
  }
}
