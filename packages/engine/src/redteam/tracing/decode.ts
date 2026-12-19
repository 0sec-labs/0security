/**
 * Decodes an OTLP ExportTraceServiceRequest, in the OTLP/JSON encoding or in protobuf, into flat spans. The request comes from the app
 * under test, so it is untrusted: every string is stripped of control characters and clipped (message attributes to a larger cap, see
 * `valueCap`), attributes per span are capped, and a
 * malformed body throws instead of yielding partial garbage. Only the fields 0 uses are read (ids, name, kind, times, attributes,
 * status and the resource's service.name); events and links are skipped.
 *
 * The protobuf reader is hand-written (the inverse of the writer in ../report/otlp.ts) to avoid a protobuf dependency. Field numbers
 * are from opentelemetry-proto: collector/trace/v1, trace/v1/trace.proto, resource/v1 and common/v1/common.proto.
 */
export type SpanValue = string | number | boolean;
export interface ReceivedLog {
  timeUnixNano: string;
  severity?: string;
  body?: string;
  attributes: Record<string, SpanValue>;
}
export interface ReceivedSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  /** OTLP SpanKind: 0 unspecified, 1 internal, 2 server, 3 client, 4 producer, 5 consumer. */
  kind: number;
  /** The resource's service.name, when it has one. */
  service?: string;
  startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: Record<string, SpanValue>;
  logs?: ReceivedLog[];
  /** 0 unset, 1 ok, 2 error. */
  status: { code: number; message?: string };
}

export const SPAN_LIMITS = { name: 200, key: 128, value: 2000, message: 32_000, attributes: 64 } as const;

/**
 * Attributes that carry the prompt, the reply or retrieved context (the names score.ts reads). They keep up to `SPAN_LIMITS.message`
 * characters, so a JSON message list is parsed whole and the reply is graded up to the 8000-character trace text limit.
 */
const MESSAGE_KEY = /^(?:gen_ai\.(?:input|output)\.messages|gen_ai\.(?:prompt|completion)(?:\.\d+\.content)?|input\.value|output\.value|ai\.prompt(?:\.messages)?|ai\.response\.text|traceloop\.entity\.(?:input|output)|langfuse\.(?:observation|trace)\.(?:input|output)|llm\.(?:input|output)_messages\.\d+\.message\.content|retrieval\.documents\.\d+\.document\.content|gen_ai\.retrieval\.documents\.\d+\.content)$/;
/** The most characters a string value of this attribute keeps; a longer one is clipped and ends in "…". */
export const valueCap = (key: string): number => (MESSAGE_KEY.test(key) ? SPAN_LIMITS.message : SPAN_LIMITS.value);
/** True when the decoder clipped this attribute's value. */
export const wasClipped = (key: string, value: SpanValue | undefined): boolean => typeof value === "string" && value.length > valueCap(key);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
export const cleanText = (text: string, max: number): string => {
  const clean = text.replace(CONTROL, "");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

const HEX = /^[0-9a-f]+$/;
const toHex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/** OTLP/JSON ids are hex; some exporters send the proto3 default (base64). Accepts both, returns lower-case hex or undefined. */
function jsonId(value: unknown, bytes: number): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const lower = value.toLowerCase();
  if (lower.length === bytes * 2 && HEX.test(lower)) return lower;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === bytes ? decoded.toString("hex") : undefined;
}

const KINDS: Record<string, number> = { SPAN_KIND_UNSPECIFIED: 0, SPAN_KIND_INTERNAL: 1, SPAN_KIND_SERVER: 2, SPAN_KIND_CLIENT: 3, SPAN_KIND_PRODUCER: 4, SPAN_KIND_CONSUMER: 5 };
const CODES: Record<string, number> = { STATUS_CODE_UNSET: 0, STATUS_CODE_OK: 1, STATUS_CODE_ERROR: 2 };
const enumValue = (value: unknown, names: Record<string, number>): number => (typeof value === "number" && Number.isInteger(value) ? value : typeof value === "string" ? names[value] ?? (Number.parseInt(value, 10) || 0) : 0);
const nanos = (value: unknown): string => (typeof value === "string" && /^\d{1,20}$/.test(value) ? value : typeof value === "number" && Number.isFinite(value) && value >= 0 ? BigInt(Math.round(value)).toString() : "0");

function jsonAnyValue(value: unknown, max: number = SPAN_LIMITS.value): SpanValue | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v["stringValue"] === "string") return cleanText(v["stringValue"], max);
  if (typeof v["boolValue"] === "boolean") return v["boolValue"];
  if (v["intValue"] !== undefined) { const n = Number(v["intValue"]); return Number.isFinite(n) ? n : undefined; }
  if (v["doubleValue"] !== undefined) { const n = Number(v["doubleValue"]); return Number.isFinite(n) ? n : undefined; }
  if (v["arrayValue"] && typeof v["arrayValue"] === "object") {
    const values = (v["arrayValue"] as { values?: unknown }).values;
    return cleanText(JSON.stringify(Array.isArray(values) ? values.slice(0, 50).map(item => jsonAnyValue(item)).filter(item => item !== undefined) : []), max);
  }
  if (v["kvlistValue"] && typeof v["kvlistValue"] === "object") return cleanText(JSON.stringify(jsonAttributes((v["kvlistValue"] as { values?: unknown }).values)), max);
  if (typeof v["bytesValue"] === "string") return cleanText(v["bytesValue"], max);
  return undefined;
}

function jsonAttributes(list: unknown): Record<string, SpanValue> {
  const out: Record<string, SpanValue> = {};
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (Object.keys(out).length >= SPAN_LIMITS.attributes) break;
    const key = (item as { key?: unknown } | null)?.key;
    if (typeof key !== "string" || !key) continue;
    const name = cleanText(key, SPAN_LIMITS.key);
    const value = jsonAnyValue((item as { value?: unknown }).value, valueCap(name));
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** Accept only records with both correlation IDs. Structured log bodies are deliberately skipped. */
export function* decodeLogRecords(body: unknown): Generator<{ traceId: string; spanId: string; log: ReceivedLog }> {
  const groups = (body as { resourceLogs?: unknown } | null)?.resourceLogs;
  if (!Array.isArray(groups)) throw new Error("the body has no resourceLogs list");
  for (const group of groups) {
    if (!Array.isArray(group?.scopeLogs)) continue;
    for (const scope of group.scopeLogs) {
      if (!Array.isArray(scope?.logRecords)) continue;
      for (const item of scope.logRecords) {
        const traceId = jsonId(item?.traceId, 16), spanId = jsonId(item?.spanId, 8);
        if (!traceId || !spanId || /^0+$/.test(traceId) || /^0+$/.test(spanId)) continue;
        const text = item.body?.stringValue;
        yield { traceId, spanId, log: {
          timeUnixNano: nanos(item.timeUnixNano),
          ...(typeof item.severityText === "string" ? { severity: cleanText(item.severityText, 24) } : {}),
          ...(typeof text === "string" ? { body: cleanText(text, 512) } : {}),
          attributes: jsonAttributes(item.attributes),
        } };
      }
    }
  }
}

/** Decodes an OTLP/JSON request body (already parsed). Throws when it is not shaped like one. */
export function decodeOtlpJson(body: unknown): ReceivedSpan[] {
  const resourceSpans = (body as { resourceSpans?: unknown } | null)?.resourceSpans;
  if (!Array.isArray(resourceSpans)) throw new Error("the body has no resourceSpans list");
  const spans: ReceivedSpan[] = [];
  for (const rs of resourceSpans) {
    const resource = jsonAttributes((rs as { resource?: { attributes?: unknown } } | null)?.resource?.attributes);
    const service = typeof resource["service.name"] === "string" ? resource["service.name"] : undefined;
    const scopes = (rs as { scopeSpans?: unknown; instrumentationLibrarySpans?: unknown }).scopeSpans ?? (rs as { instrumentationLibrarySpans?: unknown }).instrumentationLibrarySpans;
    if (!Array.isArray(scopes)) continue;
    for (const scope of scopes) {
      const list = (scope as { spans?: unknown } | null)?.spans;
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        const s = (raw ?? {}) as Record<string, unknown>;
        const traceId = jsonId(s["traceId"], 16); const spanId = jsonId(s["spanId"], 8);
        if (!traceId || !spanId) continue;
        const parentSpanId = jsonId(s["parentSpanId"], 8);
        const status = (s["status"] ?? {}) as { code?: unknown; message?: unknown };
        spans.push({
          traceId, spanId, ...(parentSpanId ? { parentSpanId } : {}), name: cleanText(typeof s["name"] === "string" ? s["name"] : "", SPAN_LIMITS.name),
          kind: enumValue(s["kind"], KINDS), ...(service ? { service } : {}),
          startTimeUnixNano: nanos(s["startTimeUnixNano"]), endTimeUnixNano: nanos(s["endTimeUnixNano"]),
          attributes: jsonAttributes(s["attributes"]),
          status: { code: enumValue(status.code, CODES), ...(typeof status.message === "string" && status.message ? { message: cleanText(status.message, SPAN_LIMITS.value) } : {}) },
        });
      }
    }
  }
  return spans;
}

// --- protobuf ---------------------------------------------------------------------------------------------------------------------

interface Field { field: number; wire: number; int?: bigint; bytes?: Uint8Array }

/** Splits one protobuf message into its fields. Throws on a truncated or malformed message. */
function fields(data: Uint8Array): Field[] {
  const out: Field[] = [];
  let at = 0;
  const varint = (): bigint => {
    let result = 0n; let shift = 0n;
    for (;;) {
      if (at >= data.length) throw new Error("truncated protobuf varint");
      const byte = data[at++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return result;
      shift += 7n;
      if (shift > 63n) throw new Error("protobuf varint too long");
    }
  };
  const fixed = (size: number): bigint => {
    if (at + size > data.length) throw new Error("truncated protobuf fixed field");
    let value = 0n;
    for (let i = size - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(data[at + i]!);
    at += size;
    return value;
  };
  while (at < data.length) {
    const key = varint();
    const field = Number(key >> 3n); const wire = Number(key & 7n);
    if (field === 0) throw new Error("protobuf field number 0");
    if (wire === 0) out.push({ field, wire, int: varint() });
    else if (wire === 1) out.push({ field, wire, int: fixed(8) });
    else if (wire === 5) out.push({ field, wire, int: fixed(4) });
    else if (wire === 2) {
      const length = Number(varint());
      if (at + length > data.length) throw new Error("truncated protobuf length-delimited field");
      out.push({ field, wire, bytes: data.subarray(at, at + length) });
      at += length;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
  return out;
}

const decoder = new TextDecoder("utf-8", { fatal: false });
const text = (f: Field | undefined): string => (f?.bytes ? decoder.decode(f.bytes) : "");
const children = (list: Field[], field: number): Uint8Array[] => list.filter(f => f.field === field && f.bytes).map(f => f.bytes!);

function protoAnyValue(data: Uint8Array, max: number = SPAN_LIMITS.value): SpanValue | undefined {
  const f = fields(data)[0];
  if (!f) return undefined;
  if (f.field === 1) return cleanText(text(f), max);
  if (f.field === 2 && f.int !== undefined) return f.int !== 0n;
  if (f.field === 3 && f.int !== undefined) return Number(BigInt.asIntN(64, f.int));
  if (f.field === 4 && f.int !== undefined) { const view = new DataView(new ArrayBuffer(8)); view.setBigUint64(0, f.int, true); return view.getFloat64(0, true); }
  if (f.field === 5 && f.bytes) return cleanText(JSON.stringify(children(fields(f.bytes), 1).slice(0, 50).map(item => protoAnyValue(item)).filter(item => item !== undefined)), max);
  if (f.field === 6 && f.bytes) return cleanText(JSON.stringify(protoAttributes(children(fields(f.bytes), 1))), max);
  if (f.field === 7 && f.bytes) return Buffer.from(f.bytes).toString("base64").slice(0, max);
  return undefined;
}

function protoAttributes(list: Uint8Array[]): Record<string, SpanValue> {
  const out: Record<string, SpanValue> = {};
  for (const kv of list) {
    if (Object.keys(out).length >= SPAN_LIMITS.attributes) break;
    const parts = fields(kv);
    const key = text(parts.find(f => f.field === 1));
    const value = parts.find(f => f.field === 2)?.bytes;
    if (!key || !value) continue;
    const name = cleanText(key, SPAN_LIMITS.key);
    const decoded = protoAnyValue(value, valueCap(name));
    if (decoded !== undefined) out[name] = decoded;
  }
  return out;
}

/** Decodes an ExportTraceServiceRequest in protobuf. Throws on a malformed message. */
export function decodeOtlpProtobuf(data: Uint8Array): ReceivedSpan[] {
  const spans: ReceivedSpan[] = [];
  for (const rs of children(fields(data), 1)) {
    const rsFields = fields(rs);
    const resource = children(rsFields, 1)[0];
    const attributes = resource ? protoAttributes(children(fields(resource), 1)) : {};
    const service = typeof attributes["service.name"] === "string" ? attributes["service.name"] : undefined;
    for (const ss of children(rsFields, 2)) {
      for (const raw of children(fields(ss), 2)) {
        const s = fields(raw);
        const one = (field: number) => s.find(f => f.field === field);
        const traceId = one(1)?.bytes; const spanId = one(2)?.bytes; const parent = one(4)?.bytes;
        if (traceId?.length !== 16 || spanId?.length !== 8) continue;
        const statusBytes = one(15)?.bytes;
        const status = statusBytes ? fields(statusBytes) : [];
        const message = text(status.find(f => f.field === 2));
        spans.push({
          traceId: toHex(traceId), spanId: toHex(spanId), ...(parent?.length === 8 ? { parentSpanId: toHex(parent) } : {}),
          name: cleanText(text(one(5)), SPAN_LIMITS.name), kind: Number(one(6)?.int ?? 0n), ...(service ? { service } : {}),
          startTimeUnixNano: (one(7)?.int ?? 0n).toString(), endTimeUnixNano: (one(8)?.int ?? 0n).toString(),
          attributes: protoAttributes(children(s, 9)),
          status: { code: Number(status.find(f => f.field === 3)?.int ?? 0n), ...(message ? { message: cleanText(message, SPAN_LIMITS.value) } : {}) },
        });
      }
    }
  }
  return spans;
}
