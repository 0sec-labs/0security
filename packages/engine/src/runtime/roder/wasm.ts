/**
 * Embedded WebAssembly backend for the experimental Roder runtime.
 *
 * Mirrors upstream `RoderAI/roder`'s `crates/roder-edit-wasm` +
 * `packages/edit-tools/src/wasm.ts` contract (`wasm-bindgen --target nodejs`
 * lazy `createRequire` loader + `{ ok, value, error }` JSON envelope).
 *
 * Pure request mapping and SSE/JSON stream parsing run inside the WASM module,
 * while all HTTP transport stays inside 0security's `modelFetch`
 * (`../providers/transport.ts`) so proxies, TLS session isolation, egress
 * policy, and AbortSignal cancellation remain owned by 0security with zero
 * native binary distribution.
 *
 * 0security ships NO `.wasm` artifact; loading activates only when the operator
 * sets `ZERO_RODER_WASM_PATH` (or injects a `wasmCore` in tests).
 */
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { modelFetch } from "../providers/transport.js";
import { RODER_WASM_PATH_ENV } from "./binary.js";
import type {
  RoderErrorEvent,
  RoderInferRequest,
  RoderServeEvent,
  RoderTerminalEvent,
} from "./client.js";

export interface RoderWasmCore {
  roder_runtime_version(): string;
  map_request_json(inputJson: string): string;
  enhance_responses_turn_json?(inputJson: string): string;
  parse_stream_chunk_json(inputJson: string): string;
  finish_stream_json(inputJson: string): string;
  scan_hotspot_dossier_json?(inputJson: string): string;
}

export interface RoderWasmErrorPayload {
  kind: string;
  message: string;
  data?: unknown;
}

export interface RoderWasmEnvelope<T> {
  ok: boolean;
  value?: T;
  error?: RoderWasmErrorPayload;
}

export interface RoderWasmHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Opaque parser state passed back into `parse_stream_chunk_json` and `finish_stream_json`. */
  stream_state?: unknown;
}

export interface RoderWasmChunkResult {
  state?: unknown;
  events?: RoderServeEvent[];
  terminal?: RoderTerminalEvent;
}

export interface RoderWasmFinishResult {
  events?: RoderServeEvent[];
  terminal: RoderTerminalEvent;
}

export type RoderWasmHttpClient = typeof modelFetch;

export class RoderWasmError extends Error {
  override readonly name = "RoderWasmError";
  readonly kind: string;
  readonly data?: unknown;

  constructor(kind: string, message: string, data?: unknown) {
    super(message);
    this.kind = kind;
    this.data = data;
  }
}

const REQUIRED_EXPORTS = [
  "roder_runtime_version",
  "map_request_json",
  "parse_stream_chunk_json",
  "finish_stream_json",
] as const;

const OPTIONAL_EXPORTS = [
  "enhance_responses_turn_json",
  "scan_hotspot_dossier_json",
] as const;

const wasmCache = new Map<string, RoderWasmCore>();

/** Clear cached WASM modules (test isolation). */
export function __resetRoderWasmCacheForTests(): void {
  wasmCache.clear();
}

/** Return the explicit `ZERO_RODER_WASM_PATH` value when configured, else undefined. */
export function findRoderWasmPath(env: Readonly<NodeJS.ProcessEnv> = process.env): string | undefined {
  const raw = env[RODER_WASM_PATH_ENV]?.trim();
  return raw ? raw : undefined;
}

/** Validate a loaded module against the `RoderWasmCore` export contract. */
export function validateRoderWasmCore(candidate: unknown, sourceLabel = RODER_WASM_PATH_ENV): RoderWasmCore {
  if (!candidate || typeof candidate !== "object") {
    throw new RoderWasmError("invalid_module", `${sourceLabel} did not export an object`);
  }
  const mod = candidate as Record<string, unknown>;
  const missing = REQUIRED_EXPORTS.filter((name) => typeof mod[name] !== "function");
  if (missing.length > 0) {
    throw new RoderWasmError(
      "invalid_module",
      `${sourceLabel} is missing required WASM exports: ${missing.join(", ")}`,
    );
  }
  for (const opt of OPTIONAL_EXPORTS) {
    if (mod[opt] !== undefined && typeof mod[opt] !== "function") {
      throw new RoderWasmError("invalid_module", `${sourceLabel} export "${opt}" must be a function when present`);
    }
  }
  return mod as unknown as RoderWasmCore;
}

/**
 * Lazily load a `wasm-bindgen --target nodejs` Roder runtime module ONLY when
 * `ZERO_RODER_WASM_PATH` is explicitly set. Returns `null` when unset; throws
 * `RoderWasmError` when configured to a missing or invalid module.
 */
export function loadRoderWasmCore(env: Readonly<NodeJS.ProcessEnv> = process.env): RoderWasmCore | null {
  const rawPath = findRoderWasmPath(env);
  if (!rawPath) return null;

  if (!isAbsolute(rawPath)) {
    throw new RoderWasmError(
      "invalid_path",
      `${RODER_WASM_PATH_ENV} must be an absolute path (got "${rawPath}")`,
    );
  }
  const resolvedPath = resolve(rawPath);
  const cached = wasmCache.get(resolvedPath);
  if (cached) return cached;

  if (!existsSync(resolvedPath)) {
    throw new RoderWasmError(
      "missing_module",
      `${RODER_WASM_PATH_ENV} does not exist: ${resolvedPath}`,
    );
  }
  let isFile = false;
  try {
    isFile = statSync(resolvedPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new RoderWasmError(
      "missing_module",
      `${RODER_WASM_PATH_ENV} is not a file: ${resolvedPath}`,
    );
  }

  if (process.platform !== "win32") {
    for (const target of [resolvedPath, dirname(resolvedPath)]) {
      const st = statSync(target);
      // World-writable (without the sticky bit on a directory) lets any local user swap the code we are about to execute.
      if ((st.mode & 0o002) !== 0 && !(st.isDirectory() && (st.mode & 0o1000) !== 0)) {
        throw new RoderWasmError(
          "unsafe_path",
          `${RODER_WASM_PATH_ENV} refused: ${target} is world-writable`,
        );
      }
    }
  }

  const req = createRequire(import.meta.url);
  let loaded: unknown;
  try {
    loaded = req(resolvedPath);
  } catch (err) {
    throw new RoderWasmError(
      "load_failed",
      `Failed to load ${RODER_WASM_PATH_ENV} (${resolvedPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const core = validateRoderWasmCore(loaded, `${RODER_WASM_PATH_ENV} (${resolvedPath})`);
  wasmCache.set(resolvedPath, core);
  return core;
}

/** Decode a `{ ok, value, error }` JSON envelope returned by a `wasm-bindgen` export. */
export function unwrapRoderWasmEnvelope<T>(rawJson: string, fnName: string): T {
  let envelope: RoderWasmEnvelope<T>;
  try {
    envelope = JSON.parse(rawJson) as RoderWasmEnvelope<T>;
  } catch (err) {
    throw new RoderWasmError(
      "invalid_json",
      `WASM ${fnName} returned malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!envelope || typeof envelope !== "object" || typeof envelope.ok !== "boolean") {
    throw new RoderWasmError("invalid_envelope", `WASM ${fnName} returned an invalid JSON envelope`);
  }
  if (!envelope.ok) {
    const kind = envelope.error?.kind ?? "operation_failed";
    const message = envelope.error?.message ?? `WASM ${fnName} failed`;
    throw new RoderWasmError(kind, message, envelope.error?.data);
  }
  if (envelope.value === undefined) {
    throw new RoderWasmError("invalid_envelope", `WASM ${fnName} returned ok without a value`);
  }
  return envelope.value;
}

/** Optional hotspot-dossier scan hook when exported by the loaded WASM core. */
export function scanHotspotDossierViaWasm<T = unknown>(
  core: RoderWasmCore,
  input: Record<string, unknown>,
): T | null {
  if (typeof core.scan_hotspot_dossier_json !== "function") return null;
  return unwrapRoderWasmEnvelope<T>(
    core.scan_hotspot_dossier_json(JSON.stringify(input)),
    "scan_hotspot_dossier_json",
  );
}

export interface ExecuteRoderWasmTurnOptions {
  core: RoderWasmCore;
  request: Omit<RoderInferRequest, "type">;
  onEvent?: (event: RoderServeEvent) => void;
  signal?: AbortSignal;
  /** Optional HTTP transport override for offline tests; defaults to 0security's `modelFetch`. */
  httpClient?: RoderWasmHttpClient;
}

function cancelledEvent(id: string, provider: string): RoderErrorEvent {
  return {
    id,
    type: "error",
    kind: "cancelled",
    message: `${provider} request cancelled by operator`,
    retryable: false,
    cancelled: true,
    timed_out: false,
  };
}

/**
 * Execute one inference turn using the in-process WASM core for wire mapping
 * and SSE/JSON stream parsing, paired directly with 0security's `modelFetch`.
 */
export async function executeRoderWasmTurn(
  options: ExecuteRoderWasmTurnOptions,
): Promise<RoderTerminalEvent> {
  const { core, request, onEvent, signal } = options;
  if (signal?.aborted) return cancelledEvent(request.id, request.provider);

  const start = Date.now();
  const fullRequest: RoderInferRequest = { ...request, type: "infer" };
  let mapped = unwrapRoderWasmEnvelope<RoderWasmHttpRequest>(
    core.map_request_json(JSON.stringify(fullRequest)),
    "map_request_json",
  );
  if (request.wire === "openai-responses" && typeof core.enhance_responses_turn_json === "function") {
    mapped = unwrapRoderWasmEnvelope<RoderWasmHttpRequest>(
      core.enhance_responses_turn_json(JSON.stringify({ request: fullRequest, mapped })),
      "enhance_responses_turn_json",
    );
  }
  if (!mapped.url || typeof mapped.url !== "string") {
    throw new RoderWasmError("invalid_request", "WASM map_request_json did not return a request URL");
  }

  const transport: RoderWasmHttpClient = options.httpClient ?? modelFetch;
  let response: Response;
  try {
    response = await transport(mapped.url, {
      method: mapped.method ?? "POST",
      headers: mapped.headers,
      body: mapped.body,
      signal,
    });
  } catch (err) {
    if (signal?.aborted) return cancelledEvent(request.id, request.provider);
    throw err;
  }

  const status = response.status;
  const contentType = response.headers.get("content-type") ?? "";
  const responseHeaders = Object.fromEntries(response.headers.entries());
  let state: unknown = mapped.stream_state ?? null;

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    if (signal?.aborted) return cancelledEvent(request.id, request.provider);
    const finished = unwrapRoderWasmEnvelope<RoderWasmFinishResult>(
      core.finish_stream_json(
        JSON.stringify({
          id: request.id,
          state,
          status,
          headers: responseHeaders,
          content_type: contentType,
          body: errorBody,
          wire: request.wire,
          provider: request.provider,
          model: request.model,
          duration_ms: Date.now() - start,
        }),
      ),
      "finish_stream_json",
    );
    for (const ev of finished.events ?? []) onEvent?.(ev);
    return finished.terminal;
  }

  let terminal: RoderTerminalEvent | undefined;
  const feedChunk = (chunkText: string): boolean => {
    if (!chunkText) return false;
    const parsed = unwrapRoderWasmEnvelope<RoderWasmChunkResult>(
      core.parse_stream_chunk_json(
        JSON.stringify({
          id: request.id,
          state,
          chunk: chunkText,
          content_type: contentType,
          wire: request.wire,
          provider: request.provider,
          model: request.model,
        }),
      ),
      "parse_stream_chunk_json",
    );
    if (parsed.state !== undefined) state = parsed.state;
    for (const ev of parsed.events ?? []) onEvent?.(ev);
    if (parsed.terminal) {
      terminal = parsed.terminal;
      return true;
    }
    return false;
  };

  if (response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          return cancelledEvent(request.id, request.provider);
        }
        const { done, value } = await reader.read();
        if (done) {
          const tail = decoder.decode();
          if (tail) feedChunk(tail);
          break;
        }
        const text = decoder.decode(value, { stream: true });
        if (feedChunk(text)) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    } catch (err) {
      if (signal?.aborted) return cancelledEvent(request.id, request.provider);
      throw err;
    } finally {
      reader.releaseLock();
    }
  } else {
    const bodyText = await response.text();
    if (signal?.aborted) return cancelledEvent(request.id, request.provider);
    feedChunk(bodyText);
  }

  if (signal?.aborted) return cancelledEvent(request.id, request.provider);
  if (terminal) return terminal;

  const finished = unwrapRoderWasmEnvelope<RoderWasmFinishResult>(
    core.finish_stream_json(
      JSON.stringify({
        id: request.id,
        state,
        status,
        headers: responseHeaders,
        content_type: contentType,
        wire: request.wire,
        provider: request.provider,
        model: request.model,
        duration_ms: Date.now() - start,
      }),
    ),
    "finish_stream_json",
  );
  for (const ev of finished.events ?? []) onEvent?.(ev);
  return finished.terminal;
}
