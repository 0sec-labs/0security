import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoderInferRequest, RoderServeEvent } from "./client.js";
import {
  RoderWasmError,
  __resetRoderWasmCacheForTests,
  executeRoderWasmTurn,
  loadRoderWasmCore,
  scanHotspotDossierViaWasm,
  unwrapRoderWasmEnvelope,
  validateRoderWasmCore,
  type RoderWasmCore,
} from "./wasm.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "roder-wasm-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeInferReq(overrides: Partial<Omit<RoderInferRequest, "type">> = {}): Omit<RoderInferRequest, "type"> {
  return {
    id: "wasm-req-1",
    wire: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    base_url: "https://api.anthropic.example.test",
    api_key: "sk-ant-test-0123456789",
    system: "You are a security reviewer.",
    messages: [{ role: "user", content: [{ type: "text", text: "audit main.ts" }] }],
    tools: [],
    ...overrides,
  };
}

function sseStreamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

afterEach(() => {
  __resetRoderWasmCacheForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Roder WASM loader (wasm-bindgen --target nodejs contract)", () => {
  it("returns null when ZERO_RODER_WASM_PATH is unset (zero shipped .wasm)", () => {
    expect(loadRoderWasmCore({})).toBeNull();
    expect(loadRoderWasmCore({ ZERO_RODER_WASM_PATH: "   " })).toBeNull();
  });

  it("loads, validates, and caches a CommonJS wasm-bindgen module from ZERO_RODER_WASM_PATH", () => {
    const dir = makeTempDir();
    const modPath = join(dir, "roder_runtime_wasm.cjs");
    writeFileSync(
      modPath,
      `module.exports = {
        roder_runtime_version: () => "0.4.45-wasm-test",
        map_request_json: (raw) => JSON.stringify({ ok: true, value: { url: "https://mock.example.test/v1/messages", method: "POST", body: raw } }),
        parse_stream_chunk_json: () => JSON.stringify({ ok: true, value: { state: {}, events: [] } }),
        finish_stream_json: () => JSON.stringify({ ok: true, value: { terminal: { id: "1", type: "done", content: [], stop_reason: "end_turn", duration_ms: 1 } } }),
        scan_hotspot_dossier_json: (raw) => JSON.stringify({ ok: true, value: { hotspots: [JSON.parse(raw).path] } }),
      };`,
      "utf8",
    );

    const first = loadRoderWasmCore({ ZERO_RODER_WASM_PATH: modPath });
    const second = loadRoderWasmCore({ ZERO_RODER_WASM_PATH: modPath });
    expect(first).not.toBeNull();
    expect(first).toBe(second);
    expect(first!.roder_runtime_version()).toBe("0.4.45-wasm-test");
    expect(scanHotspotDossierViaWasm<{ hotspots: string[] }>(first!, { path: "src/auth.rs" })).toEqual({
      hotspots: ["src/auth.rs"],
    });

    __resetRoderWasmCacheForTests();
    expect(loadRoderWasmCore({ ZERO_RODER_WASM_PATH: modPath })).not.toBeNull();
  });

  it("refuses relative and world-writable module paths", () => {
    expect(() => loadRoderWasmCore({ ZERO_RODER_WASM_PATH: "rel/mod.cjs" })).toThrow(/absolute path/);
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    const modPath = join(dir, "open.cjs");
    writeFileSync(modPath, "module.exports = {};");
    chmodSync(modPath, 0o666);
    expect(() => loadRoderWasmCore({ ZERO_RODER_WASM_PATH: modPath })).toThrow(/world-writable/);
  });

  it("throws typed RoderWasmError for missing files or incomplete exports", () => {
    const dir = makeTempDir();
    expect(() => loadRoderWasmCore({ ZERO_RODER_WASM_PATH: join(dir, "nope.cjs") })).toThrow(RoderWasmError);
    expect(() => loadRoderWasmCore({ ZERO_RODER_WASM_PATH: dir })).toThrow(/not a file/);

    const badMod = join(dir, "incomplete.cjs");
    writeFileSync(badMod, `module.exports = { roder_runtime_version: () => "0.1" };`, "utf8");
    expect(() => loadRoderWasmCore({ ZERO_RODER_WASM_PATH: badMod })).toThrow(/missing required WASM exports/);

    expect(() => validateRoderWasmCore({
      roder_runtime_version: () => "1",
      map_request_json: () => "{}",
      parse_stream_chunk_json: () => "{}",
      finish_stream_json: () => "{}",
      enhance_responses_turn_json: "not-a-fn",
    })).toThrow(/must be a function/);
  });

  it("unwraps { ok, value, error } JSON envelopes matching roder-edit-wasm", () => {
    expect(unwrapRoderWasmEnvelope<{ n: number }>(JSON.stringify({ ok: true, value: { n: 42 } }), "fn")).toEqual({
      n: 42,
    });
    expect(() =>
      unwrapRoderWasmEnvelope(
        JSON.stringify({ ok: false, error: { kind: "invalid_request", message: "bad wire", data: { field: "wire" } } }),
        "map_request_json",
      ),
    ).toThrow(/bad wire/);
    expect(() => unwrapRoderWasmEnvelope("not-json", "map_request_json")).toThrow(/malformed JSON/);
  });
});

describe("executeRoderWasmTurn (pure-WASM mapping/parsing + 0security HTTP seam)", () => {
  it("maps requests, streams chunked SSE deltas, calls finish_stream_json, and returns terminal done event", async () => {
    const enhanceSpy = vi.fn((raw: string) => {
      const { mapped } = JSON.parse(raw) as { mapped: { url: string; headers: Record<string, string>; body: string } };
      return JSON.stringify({
        ok: true,
        value: { ...mapped, headers: { ...mapped.headers, "x-roder-wasm-enhanced": "1" } },
      });
    });

    const core: RoderWasmCore = {
      roder_runtime_version: () => "0.4.45-wasm",
      map_request_json: (raw) => {
        const req = JSON.parse(raw) as RoderInferRequest;
        return JSON.stringify({
          ok: true,
          value: {
            url: `${req.base_url}/responses`,
            method: "POST",
            headers: { authorization: `Bearer ${req.api_key}`, "content-type": "application/json" },
            body: JSON.stringify({ model: req.model, input: req.messages }),
            stream_state: { text: "" },
          },
        });
      },
      enhance_responses_turn_json: enhanceSpy,
      parse_stream_chunk_json: (raw) => {
        const { id, state, chunk } = JSON.parse(raw) as { id: string; state: { text: string }; chunk: string };
        const nextText = `${state.text}${chunk}`;
        return JSON.stringify({
          ok: true,
          value: {
            state: { text: nextText },
            events: [{ id, type: "text_delta", text: chunk }],
          },
        });
      },
      finish_stream_json: (raw) => {
        const { id, state, duration_ms } = JSON.parse(raw) as {
          id: string;
          state: { text: string };
          duration_ms: number;
        };
        return JSON.stringify({
          ok: true,
          value: {
            terminal: {
              id,
              type: "done",
              content: [{ type: "text", text: state.text }],
              stop_reason: "end_turn",
              usage: { input_tokens: 25, output_tokens: 8, cached_input_tokens: 10, cache_write_tokens: 0 },
              duration_ms,
            },
          },
        });
      },
    };

    const httpClient = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      sseStreamResponse(["hello ", "from wasm"]),
    );

    const seenEvents: RoderServeEvent[] = [];
    const terminal = await executeRoderWasmTurn({
      core,
      request: makeInferReq({ wire: "openai-responses", provider: "openai", base_url: "https://api.openai.example.test/v1" }),
      onEvent: (ev) => seenEvents.push(ev),
      httpClient: httpClient as unknown as typeof fetch,
    });

    expect(enhanceSpy).toHaveBeenCalledTimes(1);
    expect(httpClient).toHaveBeenCalledTimes(1);
    const [url, init] = httpClient.mock.calls[0]!;
    expect(url).toBe("https://api.openai.example.test/v1/responses");
    expect((init?.headers as Record<string, string>)["x-roder-wasm-enhanced"]).toBe("1");
    expect(seenEvents).toEqual([
      { id: "wasm-req-1", type: "text_delta", text: "hello " },
      { id: "wasm-req-1", type: "text_delta", text: "from wasm" },
    ]);
    expect(terminal).toMatchObject({
      id: "wasm-req-1",
      type: "done",
      content: [{ type: "text", text: "hello from wasm" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 25, output_tokens: 8, cached_input_tokens: 10, cache_write_tokens: 0 },
    });
  });

  it("forwards HTTP error responses to finish_stream_json and handles pre-aborted signals without I/O", async () => {
    const core: RoderWasmCore = {
      roder_runtime_version: () => "0.4.45-wasm",
      map_request_json: () =>
        JSON.stringify({ ok: true, value: { url: "https://api.anthropic.example.test/v1/messages", method: "POST", body: "{}" } }),
      parse_stream_chunk_json: () => JSON.stringify({ ok: true, value: {} }),
      finish_stream_json: (raw) => {
        const { id, status, body } = JSON.parse(raw) as { id: string; status: number; body: string };
        return JSON.stringify({
          ok: true,
          value: {
            terminal: {
              id,
              type: "error",
              kind: "provider_error",
              message: `HTTP ${status}: ${body}`,
              http_status: status,
              retryable: status >= 500,
              cancelled: false,
              timed_out: false,
            },
          },
        });
      },
    };

    const httpClient = vi.fn(async () => new Response("rate limit exceeded", { status: 429 }));
    const errRes = await executeRoderWasmTurn({
      core,
      request: makeInferReq(),
      httpClient: httpClient as unknown as typeof fetch,
    });
    expect(errRes).toMatchObject({
      type: "error",
      http_status: 429,
      message: "HTTP 429: rate limit exceeded",
    });

    const ac = new AbortController();
    ac.abort();
    httpClient.mockClear();
    const cancelled = await executeRoderWasmTurn({
      core,
      request: makeInferReq(),
      signal: ac.signal,
      httpClient: httpClient as unknown as typeof fetch,
    });
    expect(httpClient).not.toHaveBeenCalled();
    expect(cancelled).toMatchObject({ type: "error", kind: "cancelled", cancelled: true, timed_out: false });
  });
});
