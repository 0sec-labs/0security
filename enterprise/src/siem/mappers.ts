// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The event as queued, and how each sink type wants it shaped. The source (the CLI, from the open engine) hands in
// events already redacted by the audit log's own rules, with their chain hashes and a ready CEF line; nothing here
// reads the database or adds a field the log did not hold.
import { createHash } from "node:crypto";

export type SiemOutcome = "ok" | "denied" | "error";

/** One audit event as the SIEM push queues it. `seq` is the audit log id. */
export interface SiemEvent {
  schema: "0.audit.v1";
  eventId: string;
  seq: number;
  ts: string;
  actor: string;
  action: string;
  subject: string;
  outcome: SiemOutcome;
  detail: Record<string, unknown>;
  /** The row's hash in the local audit chain, and the hash of the row before it. Null for a row from before the chain. */
  chainHash: string | null;
  chainPrevHash: string | null;
  /** The event as one CEF line, from the open export formatter. */
  cef: string;
}

export interface SiemContext { host: string; version?: string }

/** The shape every JSON sink starts from: the export event plus its chain hashes. */
export function baseRecord(event: SiemEvent): Record<string, unknown> {
  const { cef: _cef, ...rest } = event;
  return rest;
}

/** Elastic Common Schema. event.id is the dedupe key, also used as the document _id. */
export function toEcs(event: SiemEvent, ctx: SiemContext): Record<string, unknown> {
  return {
    "@timestamp": event.ts,
    message: `${event.action} ${event.subject}`.trim(),
    event: { id: event.eventId, sequence: event.seq, action: event.action, outcome: event.outcome === "ok" ? "success" : "failure", kind: "event", dataset: "0security.audit", module: "0security" },
    user: { name: event.actor },
    host: { name: ctx.host },
    observer: { vendor: "0security", product: "0security", ...(ctx.version ? { version: ctx.version } : {}) },
    "0security": { schema: event.schema, subject: event.subject, outcome: event.outcome, detail: event.detail, chain: { hash: event.chainHash, prev: event.chainPrevHash } },
  };
}

/** One Splunk HEC event object (the body is these, one after another). */
export function toSplunk(event: SiemEvent, ctx: SiemContext, sink: { index?: string; sourcetype: string; source: string }): Record<string, unknown> {
  const time = Date.parse(event.ts);
  return {
    ...(Number.isNaN(time) ? {} : { time: time / 1000 }),
    host: ctx.host, source: sink.source, sourcetype: sink.sourcetype, ...(sink.index ? { index: sink.index } : {}),
    event: baseRecord(event),
    fields: { event_id: event.eventId, seq: String(event.seq), outcome: event.outcome },
  };
}

const DD_STATUS: Record<SiemOutcome, string> = { ok: "info", denied: "warn", error: "error" };

/** One Datadog log item. */
export function toDatadog(event: SiemEvent, ctx: SiemContext, sink: { tags?: string; service: string }): Record<string, unknown> {
  return {
    ddsource: "0security", service: sink.service, hostname: ctx.host, status: DD_STATUS[event.outcome], date: event.ts,
    ...(sink.tags ? { ddtags: sink.tags } : {}),
    message: `${event.action} ${event.subject} (${event.outcome})`.trim(),
    audit: baseRecord(event),
  };
}

/** One Microsoft Sentinel record for a Logs Ingestion stream. Column names follow Log Analytics custom-table habits. */
export function toSentinel(event: SiemEvent, ctx: SiemContext): Record<string, unknown> {
  return {
    TimeGenerated: event.ts, EventId: event.eventId, Seq: event.seq, Actor: event.actor, Action: event.action, Subject: event.subject,
    Outcome: event.outcome, Detail: event.detail, ChainHash: event.chainHash, ChainPrevHash: event.chainPrevHash, Computer: ctx.host, Schema: event.schema,
  };
}

/** What a batch carries so a SIEM can check that nothing between two batches went missing. */
export interface ChainProof {
  v: 1;
  sink: string;
  first: number;
  last: number;
  count: number;
  /** chainPrevHash of the first event: equals `head` of the batch before it when nothing was dropped. */
  prev: string | null;
  /** chainHash of the last event. */
  head: string | null;
  /** True when every event's chainPrevHash is the previous event's chainHash and the ids run without a gap. */
  linked: boolean;
  /** sha256 over the eventIds of the batch, in order. */
  digest: string;
}

export const CHAIN_HEADER = "x-0security-audit-chain";

export function chainProof(sink: string, events: readonly SiemEvent[]): ChainProof {
  let linked = events.length > 0;
  for (let i = 1; i < events.length; i++) {
    const before = events[i - 1]!; const here = events[i]!;
    if (here.seq !== before.seq + 1 || !here.chainPrevHash || here.chainPrevHash !== before.chainHash) { linked = false; break; }
  }
  if (events.some(event => !event.chainHash)) linked = false;
  const digest = createHash("sha256").update(events.map(event => event.eventId).join("\n")).digest("hex");
  return { v: 1, sink, first: events[0]?.seq ?? 0, last: events.at(-1)?.seq ?? 0, count: events.length, prev: events[0]?.chainPrevHash ?? null, head: events.at(-1)?.chainHash ?? null, linked, digest };
}

/** The header value: `v=1; sink=x; first=1; last=9; count=9; prev=..; head=..; linked=true; digest=..`. */
export function formatChainHeader(proof: ChainProof): string {
  return `v=${proof.v}; sink=${proof.sink}; first=${proof.first}; last=${proof.last}; count=${proof.count}; prev=${proof.prev ?? "-"}; head=${proof.head ?? "-"}; linked=${proof.linked}; digest=${proof.digest}`;
}

export function parseChainHeader(value: string): ChainProof | null {
  const fields = new Map(value.split(";").map(part => part.trim().split("=") as [string, string]).filter(pair => pair.length === 2));
  const num = (key: string) => Number(fields.get(key));
  if (fields.get("v") !== "1") return null;
  const hash = (key: string) => { const raw = fields.get(key); return !raw || raw === "-" ? null : raw; };
  return { v: 1, sink: fields.get("sink") ?? "", first: num("first"), last: num("last"), count: num("count"), prev: hash("prev"), head: hash("head"), linked: fields.get("linked") === "true", digest: fields.get("digest") ?? "" };
}

/**
 * What a collector (or a test) can check across the batches it received for one sink, oldest first: each batch is
 * linked inside, and each batch's `prev` is the `head` of the one before. Returns the first problem, or null.
 */
export function verifyChainBatches(proofs: readonly ChainProof[]): string | null {
  for (let i = 0; i < proofs.length; i++) {
    const proof = proofs[i]!;
    if (!proof.linked) return `batch ${proof.first}-${proof.last} is not one linked run`;
    const before = proofs[i - 1];
    if (!before) continue;
    if (proof.first === before.first && proof.prev === before.prev) continue; // a retry of the same batch (it may have grown)
    if (proof.first !== before.last + 1 || proof.prev !== before.head) return `gap between batch ${before.first}-${before.last} and ${proof.first}-${proof.last}`;
  }
  return null;
}
