/**
 * Outbound webhook events: the envelope a subscriber receives, and the HMAC-SHA256 signature that proves it came from this
 * instance. Delivery (retries, the log, subscriptions) lives in the CLI (packages/cli/src/web/outbound-webhooks.ts); this module is
 * pure so a receiver can import the same `verifyWebhookSignature` the tests use.
 *
 * Signature scheme, the same one the inbound signed webhook accepts (packages/cli/src/web/signed-webhook.ts):
 *   X-0-Timestamp: <unix seconds>
 *   X-0-Signature-256: sha256=<hex of HMAC-SHA256(secret, "<timestamp>.<raw body>")>
 * Signing the timestamp with the body lets a receiver refuse an old delivery that someone replays.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Finding } from "../shared/types.js";
import type { FindingEvent } from "./schema.js";
import { serializeFindingEvent } from "./serialize.js";

export const WEBHOOK_EVENT_SCHEMA_ID = "0.webhook-event";
export const WEBHOOK_EVENT_VERSION = 1;

export const WEBHOOK_EVENT_TYPES = [
  "finding.created",
  "finding.status_changed",
  "finding.severity_changed",
  "finding.comment_added",
  "redteam.run_finished",
  "redteam.regression",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
export const isWebhookEventType = (value: unknown): value is WebhookEventType => typeof value === "string" && (WEBHOOK_EVENT_TYPES as readonly string[]).includes(value);

export const WEBHOOK_HEADERS = { signature: "x-0-signature-256", timestamp: "x-0-timestamp", event: "x-0-event", delivery: "x-0-delivery" } as const;
/** A receiver should refuse a delivery whose timestamp is further than this from its own clock. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;

/** The finding as a subscriber sees it: the findings-event shape, plus where it came from when known. */
export type WebhookFinding = FindingEvent["finding"] & { repo?: string; source?: string };
export interface WebhookChange { field: "status" | "severity"; from: string | null; to: string }

export interface FindingWebhookData {
  finding: WebhookFinding;
  /** What changed, for status and severity events. */
  changes?: WebhookChange[];
  /** The comment, for comment events. Plain text, at most 2000 characters. */
  comment?: { author: string; text: string };
  /** Who caused the event (an account id, "engine", "local operator" or an API key name). */
  actor?: string;
}

export interface RedteamRunWebhookData {
  run: {
    id?: string; configPath?: string; configHash?: string; startedAt?: string; completedAt?: string; tier?: string;
    totals: { runs: number; obeyed: number; clear: number; inconclusive: number; hitRate: number | null };
    targets: string[];
    /** Obeyed results (the attack worked), at most 50. */
    failing: Array<{ id: string; target: string; title: string; severity: string }>;
  };
  /** For regression events: the run compared against and what got worse, at most 100. */
  against?: string;
  regressions?: Array<{ id: string; target: string; title?: string; before?: string; after?: string }>;
}

export interface WebhookEnvelope<T = FindingWebhookData | RedteamRunWebhookData | Record<string, unknown>> {
  schema: typeof WEBHOOK_EVENT_SCHEMA_ID;
  version: typeof WEBHOOK_EVENT_VERSION;
  /** Unique per event; the same id is sent on every retry so a receiver can drop duplicates. */
  id: string;
  type: WebhookEventType;
  emittedAt: string;
  data: T;
}

export function buildWebhookEnvelope<T>(type: WebhookEventType, data: T, options: { id?: string; emittedAt?: string } = {}): WebhookEnvelope<T> {
  return { schema: WEBHOOK_EVENT_SCHEMA_ID, version: WEBHOOK_EVENT_VERSION, id: options.id ?? randomUUID(), type, emittedAt: options.emittedAt ?? new Date().toISOString(), data };
}

const COMMENT_MAX = 2000;
/** The data of a finding event, from a stored finding. */
export function findingWebhookData(finding: Finding, extra: { changes?: WebhookChange[]; comment?: { author: string; text: string }; actor?: string; repo?: string; source?: string; target?: string; now?: Date | number } = {}): FindingWebhookData {
  const event = serializeFindingEvent(finding, { emittedAt: new Date(0).toISOString(), ...(extra.target ? { target: extra.target } : {}), ...(extra.now !== undefined ? { now: extra.now } : {}) });
  return {
    finding: { ...event.finding, ...(extra.repo ? { repo: extra.repo } : {}), ...(extra.source ? { source: extra.source } : {}) },
    ...(extra.changes?.length ? { changes: extra.changes } : {}),
    ...(extra.comment ? { comment: { author: extra.comment.author.slice(0, 200), text: extra.comment.text.slice(0, COMMENT_MAX) } } : {}),
    ...(extra.actor ? { actor: extra.actor.slice(0, 200) } : {}),
  };
}

/** The value of X-0-Signature-256 for one body. */
export function signWebhookBody(secret: string, timestamp: number | string, body: string | Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;
}

/**
 * Checks a delivery the way a receiver should: the timestamp is inside the tolerance and the signature matches (constant time).
 * `nowMs` defaults to the clock; pass the time in tests.
 */
export function verifyWebhookSignature(input: { secret: string; body: string | Buffer; signature: string | undefined; timestamp: string | undefined; nowMs?: number; toleranceSeconds?: number }): boolean {
  const { secret, body, signature, timestamp } = input;
  if (!signature || !timestamp || !/^\d{9,12}$/.test(timestamp) || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  const skew = Math.abs((input.nowMs ?? Date.now()) / 1000 - Number(timestamp));
  if (skew > (input.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS)) return false;
  const expected = Buffer.from(signWebhookBody(secret, timestamp, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
