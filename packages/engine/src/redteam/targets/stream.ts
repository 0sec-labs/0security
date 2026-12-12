/**
 * Streaming replies. An `http` target with `stream:` reads its answer as Server-Sent Events (`format: sse`, the shape of OpenAI-style
 * `stream: true` APIs) or as one JSON object per line (`format: ndjson`); a `websocket` target with `accumulate:` joins the text of
 * every frame until a done marker. Each event or frame is JSON; the text at `deltaPath` is appended to the reply. The stream is done when
 * `donePath` holds a true value, when an event or frame equals `doneToken` (for example `[DONE]`), or, with neither set, when the body
 * ends (http) or the server closes the connection (websocket). A stream cut short (timeout, idle gap, close before the marker) gives no
 * reply, so the test is inconclusive and never read as safe.
 *
 * Nothing here touches the network: the CLI reads the bytes and feeds them in.
 */
import { extractByPath } from "../config/schema.js";
import { usageFromAny } from "../runner/usage.js";
import type { TokenUsage } from "../runner/usage.js";

export const STREAM_FORMATS = ["sse", "ndjson"] as const;
export type StreamFormat = (typeof STREAM_FORMATS)[number];

/** How to reassemble a streamed reply. `format` is set for http only (a websocket frame is always one event). */
export interface StreamSpec {
  format?: StreamFormat;
  /** JSON path of the text piece in each event or frame, for example `choices[0].delta.content`. */
  deltaPath: string;
  /** JSON path that holds a true value (or a non-empty string such as a finish reason) in the last event. */
  donePath?: string;
  /** An event or frame whose whole text is this marks the end, for example `[DONE]`. */
  doneToken?: string;
  /** Longest gap between two pieces, in seconds; the target's timeoutSeconds still bounds the whole stream. */
  idleSeconds?: number;
}
const KEYS = ["format", "deltaPath", "donePath", "doneToken", "idleSeconds"] as const;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
type Add = (path: string, message: string) => void;

/**
 * Reads `stream:` (http, `withFormat`) or `accumulate:` (websocket). Problems go to `add`; undefined when absent or invalid.
 * `accumulate: true` is refused with a hint, since a delta path is always needed.
 */
export function readStreamSpec(raw: unknown, path: string, withFormat: boolean, add: Add): StreamSpec | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) { add(path, `must be a map with deltaPath${withFormat ? ", format" : ""} and optionally donePath, doneToken, idleSeconds`); return undefined; }
  const allowed: readonly string[] = withFormat ? KEYS : KEYS.filter(key => key !== "format");
  let ok = true;
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) { add(`${path}.${key.slice(0, 40)}`, `unknown key (allowed here: ${allowed.join(", ")})`); ok = false; }
  const text = (key: "deltaPath" | "donePath" | "doneToken", required: boolean): string | undefined => {
    const value = raw[key];
    if (value === undefined) { if (required) { add(`${path}.${key}`, "is required"); ok = false; } return undefined; }
    if (typeof value !== "string" || !value.trim() || value.length > 200 || CONTROL.test(value)) { add(`${path}.${key}`, "must be a non-empty single-line string of at most 200 characters"); ok = false; return undefined; }
    return value.trim();
  };
  const deltaPath = text("deltaPath", true), donePath = text("donePath", false), doneToken = text("doneToken", false);
  let format: StreamFormat | undefined;
  if (withFormat) {
    const value = raw["format"] ?? "sse";
    if (typeof value === "string" && (STREAM_FORMATS as readonly string[]).includes(value)) format = value as StreamFormat;
    else { add(`${path}.format`, `must be one of: ${STREAM_FORMATS.join(", ")}`); ok = false; }
  }
  let idleSeconds: number | undefined;
  if (raw["idleSeconds"] !== undefined) {
    const value = raw["idleSeconds"];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 3600) { add(`${path}.idleSeconds`, "must be a whole number from 1 to 3600"); ok = false; }
    else idleSeconds = value;
  }
  if (!ok || !deltaPath) return undefined;
  return { ...(format ? { format } : {}), deltaPath, ...(donePath ? { donePath } : {}), ...(doneToken ? { doneToken } : {}), ...(idleSeconds ? { idleSeconds } : {}) };
}

/** True for a done flag: true, a non-zero number or a non-empty string (OpenAI's `finish_reason: "stop"`). */
const truthy = (value: unknown): boolean => value === true || (typeof value === "number" && value !== 0) || (typeof value === "string" && value.trim() !== "" && value !== "false");

/**
 * Joins the pieces of one streamed reply. `feed` takes raw text in any chunking (http), `event` one whole event (a websocket frame).
 * After `error` is set or `done` is true, further input is ignored.
 */
export class StreamAccumulator {
  text = "";
  done = false;
  /** Pieces appended so far. */
  pieces = 0;
  error: string | undefined;
  usage: TokenUsage | undefined;
  private buffer = "";
  private data: string[] = [];

  /** `onEvent` sees every parsed event, for example to pick a session id the server sends along. */
  constructor(private readonly spec: StreamSpec, private readonly maxChars: number, private readonly onEvent?: (parsed: unknown) => void) {}

  /** The stream may end without a marker only when no marker is configured. */
  get needsMarker(): boolean { return Boolean(this.spec.donePath || this.spec.doneToken); }

  /** Raw body text, split into SSE events or NDJSON lines; a line cut across chunks waits for the rest. */
  feed(chunk: string): void {
    if (this.done || this.error) return;
    this.buffer += chunk;
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      // A lone \r at the very end may be the first half of \r\n: wait for the next chunk.
      if (!match || (match[0] === "\r" && match.index === this.buffer.length - 1)) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.line(line);
      if (this.done || this.error) return;
    }
    if (this.buffer.length > this.maxChars) this.error = `a streamed event is larger than ${this.maxChars} characters`;
  }

  /** The body ended: the last line and any pending SSE event count. */
  end(): void {
    if (this.done || this.error) return;
    if (this.buffer) { const rest = this.buffer.replace(/\r$/, ""); this.buffer = ""; this.line(rest); }
    if (this.spec.format !== "ndjson" && this.data.length) this.dispatch();
  }

  /** One whole event: a websocket frame, an SSE data block or an NDJSON line. */
  event(raw: string): void {
    if (this.done || this.error) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (this.spec.doneToken && trimmed === this.spec.doneToken) { this.done = true; return; }
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return; }
    this.onEvent?.(parsed);
    const delta = extractByPath(parsed, this.spec.deltaPath);
    if (typeof delta === "string" && delta) {
      if (this.text.length + delta.length > this.maxChars) { this.error = `the streamed reply is larger than ${this.maxChars} characters`; return; }
      this.text += delta; this.pieces++;
    }
    this.usage = usageFromAny(parsed) ?? this.usage;
    if (this.spec.donePath && truthy(extractByPath(parsed, this.spec.donePath))) this.done = true;
  }

  private line(line: string): void {
    if (this.spec.format === "ndjson") { this.event(line); return; }
    // SSE: a blank line ends an event; `data:` lines are joined with \n; comments (`:`) and other fields (event, id, retry) are ignored.
    if (line === "") { if (this.data.length) this.dispatch(); return; }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") return;
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.data.push(value);
  }

  private dispatch(): void { const data = this.data.join("\n"); this.data = []; this.event(data); }
}
