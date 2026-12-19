/**
 * A local OTLP/HTTP trace receiver for a red-team run (`redteam run --config --otlp-receive`). The app under test exports its spans
 * here (point its OTLP exporter at http://127.0.0.1:<port>), and each span is filed under its trace id; because every test sends its
 * own `traceparent` (context.ts), a test's spans can be looked up by the trace id it sent.
 *
 * Scope and safety: the receiver binds to loopback unless the caller names another host, accepts POST /v1/traces (plus opt-in JSON logs) with
 * `application/json` or `application/x-protobuf` (optionally gzip), caps the body before and after decompression, keeps only spans of
 * trace ids the run registered with `expect` (anything else is counted and dropped), and caps spans per trace and in total. It makes
 * no outbound connection. Span content is untrusted: decode.ts cleans and clips every string.
 *
 * Production trace scoring (`redteam traces score --receive`) sets `acceptAll`: every trace id is kept (loopback only), up to `maxTraces` distinct
 * traces, because the app's live traffic carries trace ids the run never sent.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync, inflateSync } from "node:zlib";
import { isLoopbackHost } from "../web/page.js";
import { defaultRedact } from "../history/store.js";
import { cleanText, decodeLogRecords, type ReceivedLog, decodeOtlpJson, decodeOtlpProtobuf, type ReceivedSpan } from "./decode.js";

/** The standard OTLP/HTTP port. */
export const DEFAULT_OTLP_PORT = 4318;
export const LOOPBACK_HOST = "127.0.0.1";
export const RECEIVER_LIMITS = { bodyBytes: 4 * 1024 * 1024, spansPerTrace: 200, totalSpans: 20_000, traces: 1000 } as const;

export interface OtlpReceiverOptions {
  /** 0 picks a free port. Default 4318. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  /** Case-insensitive, exact attribute keys to remove before any span or log is retained. */
  excludeAttributes?: readonly string[];
  /** Accept OTLP JSON logs associated with registered traces. Off by default. */
  logs?: boolean;
  bodyBytes?: number; spansPerTrace?: number; totalSpans?: number;
  /** Keep spans of every trace id, not only those registered with `expect` (production trace scoring). Default false. */
  acceptAll?: boolean;
  /** With acceptAll: the most distinct traces kept; spans of further traces are counted as over the limit. Default 1000. */
  maxTraces?: number;
}
export interface ReceiverStats { requests: number; accepted: number; unmatched: number; overLimit: number; rejected: number }
export interface OtlpReceiver {
  host: string; port: number;
  /** The traces endpoint an exporter posts to, such as http://127.0.0.1:4318/v1/traces. */
  url: string;
  /** Registers a trace id this run sent; spans of other trace ids are dropped. */
  expect(traceId: string): void;
  /** Forget a completed request and stop accepting late arrivals for its trace ID. */
  release(traceId: string): void;
  /** The spans received so far for one trace id, in arrival order. */
  spans(traceId: string): ReceivedSpan[];
  /** Every trace id with at least one kept span, in the order the first span arrived. */
  traceIds(): string[];
  /**
   * Removes and returns the spans of every trace whose last span arrived at least `quietMs` ago (0: every trace). Production trace
   * scoring drains finished traces once per window, so a long-running receiver holds only traces still in flight.
   */
  drain(quietMs: number): ReceivedSpan[];
  /** Whether a trace hit the per-trace cap (some spans were dropped). */
  truncated(traceId: string): boolean;
  /**
   * Waits for a trace's spans: resolves once at least one span arrived and no new one came for `quietMs`, or after `timeoutMs`
   * whatever has arrived (possibly nothing). Exporters batch, so a short quiet window collects a whole request's spans.
   */
  waitForSpans(traceId: string, wait: { timeoutMs: number; quietMs: number }): Promise<ReceivedSpan[]>;
  stats(): ReceiverStats;
  close(): Promise<void>;
}

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) { reject(new HttpError(413, "body too large")); request.resume(); return; }
    const chunks: Buffer[] = []; let size = 0; let failed = false;
    request.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) { failed = true; reject(new HttpError(413, "body too large")); request.resume(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => { if (!failed) resolve(Buffer.concat(chunks)); });
    request.on("error", error => { if (!failed) { failed = true; reject(error); } });
  });
}

function decompress(body: Buffer, encoding: string | undefined, limit: number): Buffer {
  const name = (encoding ?? "identity").trim().toLowerCase();
  try {
    if (name === "identity" || name === "") return body;
    if (name === "gzip") return gunzipSync(body, { maxOutputLength: limit });
    if (name === "deflate") return inflateSync(body, { maxOutputLength: limit });
  } catch (error) {
    throw new HttpError((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? 413 : 400, "the body could not be decompressed");
  }
  throw new HttpError(415, `unsupported content encoding ${name.slice(0, 40)}`);
}

/** Starts the receiver. Rejects when the port is taken or the host cannot be bound. */
export async function startOtlpReceiver(options: OtlpReceiverOptions = {}): Promise<OtlpReceiver> {
  const host = options.host ?? LOOPBACK_HOST;
  // acceptAll keeps every trace id it is sent, so it never listens beyond loopback.
  if (options.acceptAll && !isLoopbackHost(host)) throw new Error(`the OTLP receiver keeps every trace with acceptAll, so it binds loopback only, not ${host.slice(0, 80)}`);
  const bodyLimit = options.bodyBytes ?? RECEIVER_LIMITS.bodyBytes;
  const perTrace = options.spansPerTrace ?? RECEIVER_LIMITS.spansPerTrace;
  const totalLimit = options.totalSpans ?? RECEIVER_LIMITS.totalSpans;
  const traceLimit = options.maxTraces ?? RECEIVER_LIMITS.traces;
  const excluded = new Set(options.excludeAttributes?.map(key => key.toLowerCase()));
  const logs = new Map<string, Map<string, ReceivedLog[]>>();
  let logCount = 0;
  const store = new Map<string, ReceivedSpan[]>();
  const full = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  const lastSeen = new Map<string, number>();
  const counts: ReceiverStats = { requests: 0, accepted: 0, unmatched: 0, overLimit: 0, rejected: 0 };
  let total = 0;

  const file = (spans: ReceivedSpan[]): void => {
    const touched = new Set<string>();
    for (const span of spans) {
      let list = store.get(span.traceId);
      if (!list && options.acceptAll) {
        if (store.size >= traceLimit) { counts.overLimit += 1; continue; }
        list = []; store.set(span.traceId, list);
      }
      if (!list) { counts.unmatched += 1; continue; }
      if (list.length >= perTrace || total >= totalLimit) { counts.overLimit += 1; full.add(span.traceId); continue; }
      if (excluded.has("service.name")) delete span.service;
      for (const key of Object.keys(span.attributes)) if (excluded.has(key.toLowerCase())) delete span.attributes[key];
      list.push(span); total += 1; counts.accepted += 1; touched.add(span.traceId);
    }
    const at = Date.now();
    for (const traceId of touched) lastSeen.set(traceId, at);
    for (const traceId of touched) for (const listener of listeners.get(traceId) ?? []) listener();
  };

  // Exporters batch logs separately. Hold events until both IDs match a span, regardless of arrival order.
  const fileLogs = (body: unknown): void => {
    for (const { traceId, spanId, log } of decodeLogRecords(body)) {
      if (!store.has(traceId)) continue;
      const bySpan = logs.get(traceId) ?? new Map<string, ReceivedLog[]>();
      const events = bySpan.get(spanId) ?? [];
      if (logCount >= 2000 || events.length >= 8 || (!events.length && bySpan.size >= 64)) {
        counts.overLimit++; full.add(traceId); continue;
      }
      if (log.body) log.body = defaultRedact(log.body);
      if (log.severity) log.severity = defaultRedact(log.severity);
      log.attributes = Object.fromEntries(Object.entries(log.attributes)
        .filter(([key]) => !excluded.has(key.toLowerCase()))
        .slice(0, 8).map(([key, value]) => [key, typeof value === "string" ? cleanText(defaultRedact(value), 256) : value]));
      events.push(log); bySpan.set(spanId, events); logs.set(traceId, bySpan); logCount++;
    }
  };
  const snapshot = (traceId: string): ReceivedSpan[] => {
    const events = logs.get(traceId);
    return (store.get(traceId) ?? []).map(span => {
      const matched = events?.get(span.spanId);
      return matched ? { ...span, logs: [...matched] } : span;
    });
  };

  const release = (traceId: string): void => {
    total -= store.get(traceId)?.length ?? 0;
    for (const entries of logs.get(traceId)?.values() ?? []) logCount -= entries.length;
    logs.delete(traceId); store.delete(traceId); lastSeen.delete(traceId); full.delete(traceId);
    if (!listeners.get(traceId)?.size) listeners.delete(traceId);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    counts.requests += 1;
    const path = (request.url ?? "").split("?")[0];
    const logRequest = options.logs && path === "/v1/logs";
    if (path !== "/v1/traces" && !logRequest) throw new HttpError(404, "unknown OTLP endpoint");
    if (request.method !== "POST") throw new HttpError(405, "use POST");
    const type = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (logRequest && type !== "application/json") throw new HttpError(415, "logs require application/json");
    if (type !== "application/json" && type !== "application/x-protobuf") throw new HttpError(415, "send application/json or application/x-protobuf");
    const body = decompress(await readBody(request, bodyLimit), request.headers["content-encoding"], bodyLimit);
    let spans: ReceivedSpan[];
    try {
      if (type === "application/json") {
        let parsed: unknown;
        try { parsed = JSON.parse(body.toString("utf8")); } catch { throw new Error("the body is not JSON"); }
        if (logRequest) { fileLogs(parsed); spans = []; }
        else spans = decodeOtlpJson(parsed);
      } else spans = decodeOtlpProtobuf(new Uint8Array(body.buffer, body.byteOffset, body.length));
    } catch (error) {
      throw new HttpError(400, error instanceof Error && !(error instanceof RangeError) ? error.message.slice(0, 120) : "malformed request");
    }
    file(spans);
    // An empty ExportTraceServiceResponse: `{}` in JSON, zero bytes in protobuf.
    if (type === "application/json") { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }
    else { response.writeHead(200, { "content-type": "application/x-protobuf" }); response.end(); }
  };

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      counts.rejected += 1;
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "internal error";
      if (!response.headersSent) { response.writeHead(status, { "content-type": "application/json", connection: "close" }); response.end(JSON.stringify({ error: message })); }
    });
  });
  server.headersTimeout = 10_000; server.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULT_OTLP_PORT, host, () => { server.off("error", reject); resolve(); });
  });
  const address = server.address() as AddressInfo;
  const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
  const pending = new Set<() => void>();

  return {
    host: address.address, port: address.port, url: `http://${urlHost}:${address.port}/v1/traces`,
    expect: traceId => { if (!store.has(traceId)) store.set(traceId, []); },
    release, spans: snapshot,
    traceIds: () => [...store.entries()].filter(([, list]) => list.length).map(([id]) => id),
    drain: quietMs => {
      const cutoff = Date.now() - quietMs;
      const out: ReceivedSpan[] = [];
      for (const [traceId, list] of [...store.entries()]) {
        if (!list.length || (quietMs > 0 && (lastSeen.get(traceId) ?? 0) > cutoff)) continue;
        out.push(...snapshot(traceId)); release(traceId);
      }
      return out;
    },
    truncated: traceId => full.has(traceId),
    waitForSpans: (traceId, wait) => new Promise(resolve => {
      let quiet: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(deadline); clearTimeout(quiet);
        listeners.get(traceId)?.delete(onSpan); pending.delete(finish);
        resolve(snapshot(traceId));
      };
      const onSpan = () => { clearTimeout(quiet); quiet = setTimeout(finish, wait.quietMs); };
      const deadline = setTimeout(finish, wait.timeoutMs);
      pending.add(finish);
      if (!listeners.has(traceId)) listeners.set(traceId, new Set());
      listeners.get(traceId)!.add(onSpan);
      if (store.get(traceId)?.length) onSpan();
    }),
    stats: () => ({ ...counts }),
    close: () => new Promise<void>(resolve => {
      for (const finish of [...pending]) finish();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
