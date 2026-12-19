// Signed webhook trigger: another system (a CI service, GitLab, Bitbucket, a script) starts one Sentinel trigger.
//
// URL: POST /api/webhooks/trigger/<trigger id>. Every trigger has its own secret, shown once when it is created or rotated.
// The caller proves it holds the secret with ONE of these, each as the vendor documents it:
//   X-Hub-Signature-256: sha256=<hex>   HMAC-SHA256 of the raw body. GitHub.
//     https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
//   X-Hub-Signature: sha256=<hex>       Same HMAC. Bitbucket Cloud and Bitbucket Data Center.
//     https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/
//   X-Gitlab-Token: <secret>            The secret itself, sent as plain text. GitLab.
//     https://docs.gitlab.com/user/project/integrations/webhooks/
//   X-0-Signature-256: sha256=<hex> with X-0-Timestamp: <unix seconds>
//     HMAC-SHA256 of "<timestamp>.<raw body>". For your own scripts. Rejected outside a five minute window.
// A Bitbucket pull request trigger uses the same route and secret: the payload only names a pull request (see sentinel-bitbucket.ts).
// Checks, cheapest first and always before the body is parsed: method, rate limit, secret exists, content type,
// Content-Length cap, streamed body cap and deadline, signature (constant-time), global limit, replay (a digest of the
// signed bytes; the sender's id only for GitLab, whose token signs nothing), JSON. The payload never chooses a trigger or authorises anything: it is reduced to a few
// short neutralised strings that the run sees as untrusted data.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AsyncWebhookSecretStore, type CounterStore, type WebhookDeliveryStore, type WebhookSecretBackend } from "@0/engine/storage";
import { audit } from "./audit.js";
import { json } from "./dashboard-http.js";
import { BodyError, DeliveryClaims, DeliveryDedupe, SharedRateWindows, WindowCounter, readBodyCapped, verifySignature } from "./github-webhook.js";
import { cleanField } from "./sentinel-github-events.js";

export const SIGNED_WEBHOOK_PREFIX = "/api/webhooks/trigger/";
export const SIGNED_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
export const SIGNED_WEBHOOK_REPLAY_WINDOW_SECONDS = 300;
const TRIGGER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIGNATURE_SHAPE = /^sha256=[0-9a-f]{64}$/;
const DELIVERY_SHAPE = /^[0-9A-Za-z._-]{8,80}$/;
const SOURCE_LIMIT_PER_MINUTE = 30;
const GLOBAL_LIMIT_PER_MINUTE = 300;
const MAX_SOURCES = 5_000;

/** The trigger id when `pathname` is exactly the signed webhook path of one trigger. */
export function signedWebhookTriggerId(pathname: string): string | undefined {
  if (!pathname.startsWith(SIGNED_WEBHOOK_PREFIX)) return undefined;
  const id = pathname.slice(SIGNED_WEBHOOK_PREFIX.length);
  return TRIGGER_ID.test(id) ? id : undefined;
}

/**
 * One secret per trigger, in the same format and with the same rotation grace as the GitHub webhook secret. The
 * backend is a file store on one server and the shared database when one is named, so a secret rotated on one replica
 * verifies on every other.
 */
export class SignedWebhookSecrets {
  readonly #backend: WebhookSecretBackend;
  readonly #now: () => number;
  readonly #stores = new Map<string, AsyncWebhookSecretStore>();
  constructor(backend: WebhookSecretBackend, now: () => number = Date.now) { this.#backend = backend; this.#now = now; }
  #store(triggerId: string): AsyncWebhookSecretStore {
    if (!TRIGGER_ID.test(triggerId)) throw new Error("Bad trigger id.");
    let store = this.#stores.get(triggerId);
    if (!store) { store = new AsyncWebhookSecretStore(this.#backend, `signed-webhook-${triggerId}.json`, this.#now); this.#stores.set(triggerId, store); }
    return store;
  }
  async configured(triggerId: string): Promise<boolean> { return TRIGGER_ID.test(triggerId) && await this.#store(triggerId).configured(); }
  async active(triggerId: string): Promise<string[]> { return TRIGGER_ID.test(triggerId) ? this.#store(triggerId).active() : []; }
  /** A new secret, returned once. The previous one keeps working for the grace window. */
  async rotate(triggerId: string): Promise<string> { return this.#store(triggerId).rotate(); }
  async status(triggerId: string): Promise<{ configured: boolean; createdAt?: string; graceUntil?: string }> { return this.#store(triggerId).status(); }
}

const constantTimeEqual = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

type Headers = IncomingMessage["headers"];
const header = (headers: Headers, name: string): string | undefined => { const value = headers[name]; return typeof value === "string" ? value : undefined; };

export type SignedScheme = "github" | "bitbucket" | "gitlab" | "own";
export type SignatureCheck = { ok: true; scheme: SignedScheme } | { ok: false; reason: string };

const hmacHeader = (value: string, raw: Buffer, secrets: readonly string[], scheme: "github" | "bitbucket"): SignatureCheck =>
  verifySignature(raw, value, secrets) ? { ok: true, scheme } : { ok: false, reason: SIGNATURE_SHAPE.test(value) ? "invalid_signature" : "signature_missing_or_malformed" };

/**
 * Checks the first scheme the request carries. Every candidate secret is evaluated (current and, during rotation, the previous one).
 * `nowMs` is only used for the X-0 timestamp window.
 */
export function verifyDelivery(headers: Headers, raw: Buffer, secrets: readonly string[], nowMs: number): SignatureCheck {
  const own = header(headers, "x-0-signature-256");
  if (own !== undefined) {
    const stamp = header(headers, "x-0-timestamp");
    if (stamp === undefined || !/^\d{9,12}$/.test(stamp)) return { ok: false, reason: "timestamp_missing_or_malformed" };
    if (Math.abs(nowMs / 1000 - Number(stamp)) > SIGNED_WEBHOOK_REPLAY_WINDOW_SECONDS) return { ok: false, reason: "timestamp_outside_window" };
    if (!SIGNATURE_SHAPE.test(own)) return { ok: false, reason: "signature_missing_or_malformed" };
    return verifySignature(Buffer.concat([Buffer.from(`${stamp}.`), raw]), own, secrets) ? { ok: true, scheme: "own" } : { ok: false, reason: "invalid_signature" };
  }
  const github = header(headers, "x-hub-signature-256");
  if (github !== undefined) return hmacHeader(github, raw, secrets, "github");
  const bitbucket = header(headers, "x-hub-signature");
  if (bitbucket !== undefined) return hmacHeader(bitbucket, raw, secrets, "bitbucket");
  const gitlab = header(headers, "x-gitlab-token");
  if (gitlab !== undefined) {
    let ok = false;
    for (const secret of secrets) if (constantTimeEqual(gitlab, secret)) ok = true;
    return ok ? { ok: true, scheme: "gitlab" } : { ok: false, reason: "invalid_signature" };
  }
  return { ok: false, reason: "signature_missing_or_malformed" };
}

/**
 * The replay key of a verified delivery. For the HMAC schemes it is a digest of exactly the bytes the signature covers
 * (the body, and for X-0 the timestamp too): the delivery id headers are not signed, so a captured delivery sent again
 * with a fresh id would otherwise start the trigger again. A GitLab token signs nothing, so its sender's id is used.
 */
export function deliveryKey(headers: Headers, raw: Buffer, scheme: SignedScheme = "gitlab"): string {
  if (scheme === "own") return `signed-${createHash("sha256").update(`${header(headers, "x-0-timestamp") ?? ""}.`).update(raw).digest("hex")}`;
  if (scheme !== "gitlab") return `signed-${createHash("sha256").update(raw).digest("hex")}`;
  for (const name of ["x-0-delivery", "x-github-delivery", "x-request-uuid", "x-request-id", "x-gitlab-event-uuid", "x-gitlab-webhook-uuid"]) {
    const value = header(headers, name);
    if (value !== undefined && DELIVERY_SHAPE.test(value)) return `id-${value}`;
  }
  return `body-${createHash("sha256").update(raw).digest("hex")}`;
}

/** What the run sees: a few short strings. Unknown fields are dropped. */
export function webhookFields(headers: Headers, payload: unknown, scheme: string): Record<string, string | number> {
  const body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const fields: Record<string, string | number> = { event: "webhook called", sender: scheme };
  const sourceEvent = cleanField(header(headers, "x-github-event") ?? header(headers, "x-gitlab-event") ?? header(headers, "x-event-key"), 60);
  if (sourceEvent) fields["sourceEvent"] = sourceEvent;
  const message = cleanField(body["message"], 500);
  if (message) fields["message"] = message;
  const ref = cleanField(body["ref"], 200);
  if (ref && /^[A-Za-z0-9._/-]+$/.test(ref)) fields["ref"] = ref;
  const url = cleanField(body["url"], 300);
  if (/^https:\/\/[A-Za-z0-9.-]+(?:[/?#][A-Za-z0-9_./?#=&%:+-]*)?$/.test(url)) fields["url"] = url;
  return fields;
}

export interface SignedWebhookDispatcher {
  /** Starts the trigger. Resolves false when it is missing, off, not a webhook trigger or busy. */
  deliver(triggerId: string, input: { key: string; fields: Record<string, string | number>; eventKey?: string; payload?: unknown }): Promise<boolean>;
}
export interface SignedWebhookOptions {
  secrets: SignedWebhookSecrets;
  dispatcher: () => SignedWebhookDispatcher | undefined;
  now?: () => number;
  sourceLimitPerMinute?: number;
  globalLimitPerMinute?: number;
  maxBodyBytes?: number;
  /** Shared delivery claims when several replicas serve this route. */
  deliveries?: WebhookDeliveryStore;
  /** Shared rate windows when several replicas serve this route. */
  rates?: CounterStore;
}

const reply = (res: ServerResponse, status: number, body: Record<string, unknown> = {}): void => { json(res, status, body); };

export class SignedWebhookReceiver {
  private readonly now: () => number;
  private readonly dedupe: DeliveryClaims;
  private readonly sources = new Map<string, WindowCounter>();
  private readonly global: WindowCounter;
  private readonly sourceLimit: number;
  private readonly globalLimit: number;
  private readonly shared: SharedRateWindows | undefined;
  private readonly maxBody: number;
  private readonly pending = new Set<Promise<void>>();
  constructor(private readonly options: SignedWebhookOptions) {
    this.now = options.now ?? Date.now;
    this.dedupe = new DeliveryClaims(new DeliveryDedupe(this.now), options.deliveries);
    this.sourceLimit = options.sourceLimitPerMinute ?? SOURCE_LIMIT_PER_MINUTE;
    this.globalLimit = options.globalLimitPerMinute ?? GLOBAL_LIMIT_PER_MINUTE;
    this.global = new WindowCounter(this.globalLimit, 60_000);
    this.shared = options.rates ? new SharedRateWindows(options.rates, "signed") : undefined;
    this.maxBody = options.maxBodyBytes ?? SIGNED_WEBHOOK_MAX_BODY_BYTES;
  }
  get secrets(): SignedWebhookSecrets { return this.options.secrets; }
  /** Resolves when deliveries started so far have been handed to the trigger (tests and shutdown). */
  async settled(): Promise<void> { while (this.pending.size) await Promise.allSettled([...this.pending]); }

  private record(outcome: "received" | "ignored" | "rejected", client: string, triggerId: string | undefined, reason?: string): void {
    audit({ actor: "signed-webhook", action: `webhook.signed.${outcome}`, subject: triggerId ?? "unknown", outcome: outcome === "rejected" ? "denied" : "ok", detail: { ...(reason ? { reason } : {}), client } });
  }
  private reject(res: ServerResponse, status: number, client: string, triggerId: string | undefined, reason: string): void {
    this.record("rejected", client, triggerId, reason);
    reply(res, status);
  }
  private sourceAllowed(client: string, t: number): boolean {
    if (this.sources.size >= MAX_SOURCES) for (const [key, counter] of this.sources) if (counter.idle(t)) this.sources.delete(key);
    if (this.sources.size >= MAX_SOURCES) this.sources.clear();
    let counter = this.sources.get(client);
    if (!counter) { counter = new WindowCounter(this.sourceLimit, 60_000); this.sources.set(client, counter); }
    return counter.take(t);
  }

  async handle(req: IncomingMessage, res: ServerResponse, client: string, triggerId: string): Promise<void> {
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); reply(res, 405, { error: "Use POST." }); return; }
    const t = this.now();
    if (!this.sourceAllowed(client, t) || (this.shared && !await this.shared.take("source", client, this.sourceLimit, t))) { this.record("rejected", client, undefined, "rate_limited_source"); res.setHeader("Retry-After", "60"); reply(res, 429); return; }
    // An unknown trigger and a trigger without a secret answer the same, so ids cannot be probed.
    if (!(await this.options.secrets.configured(triggerId))) { reply(res, 404, { error: "Not found." }); return; }
    const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") { this.reject(res, 415, client, triggerId, "content_type"); return; }
    const lengthHeader = req.headers["content-length"];
    if (lengthHeader !== undefined) {
      const length = /^\d{1,12}$/.test(lengthHeader) ? Number(lengthHeader) : NaN;
      if (!Number.isFinite(length)) { this.reject(res, 400, client, triggerId, "content_length"); return; }
      if (length > this.maxBody) { this.tooLarge(req, res, client, triggerId); return; }
    }
    let raw: Buffer;
    try { raw = await readBodyCapped(req, this.maxBody); }
    catch (error) {
      if (error instanceof BodyError) { if (error.reason === "too_large") this.tooLarge(req, res, client, triggerId); else this.reject(res, 408, client, triggerId, "body_timeout"); return; }
      this.reject(res, 400, client, triggerId, "body_read"); return;
    }
    const checked = verifyDelivery(req.headers, raw, await this.options.secrets.active(triggerId), this.now());
    if (!checked.ok) { this.reject(res, 401, client, triggerId, checked.reason); return; }
    if (!this.global.take(this.now()) || (this.shared && !await this.shared.take("global", client, this.globalLimit, this.now()))) { this.record("rejected", client, triggerId, "rate_limited_global"); res.setHeader("Retry-After", "60"); reply(res, 429); return; }
    const key = deliveryKey(req.headers, raw, checked.scheme);
    const claim = `${triggerId}:${key}`;
    let fresh: boolean;
    try { fresh = await this.dedupe.claim(claim); }
    catch { this.record("rejected", client, triggerId, "dedupe_unavailable"); reply(res, 503, { error: "Not available." }); return; }
    if (!fresh) { this.record("ignored", client, triggerId, "duplicate_delivery"); reply(res, 202, { ok: true }); return; }
    let payload: unknown = {};
    if (raw.length) { try { payload = JSON.parse(raw.toString("utf8")); } catch { await this.dedupe.release(claim); this.reject(res, 400, client, triggerId, "malformed_json"); return; } }
    const dispatcher = this.options.dispatcher();
    if (!dispatcher) { await this.dedupe.release(claim); this.record("ignored", client, triggerId, "not_available"); reply(res, 503, { error: "Not available." }); return; }
    this.record("received", client, triggerId, checked.scheme);
    reply(res, 202, { ok: true });
    const fields = webhookFields(req.headers, payload, checked.scheme);
    const work = (async () => {
      const eventKey = cleanField(header(req.headers, "x-event-key"), 60);
      try { if (!await dispatcher.deliver(triggerId, { key, fields, ...(eventKey ? { eventKey } : {}), payload })) await this.dedupe.release(claim); }
      catch { await this.dedupe.release(claim); }
    })().finally(() => { this.pending.delete(work); });
    this.pending.add(work);
  }

  private tooLarge(req: IncomingMessage, res: ServerResponse, client: string, triggerId: string): void {
    this.record("rejected", client, triggerId, "body_too_large");
    res.setHeader("Connection", "close");
    reply(res, 413);
    res.once("finish", () => req.destroy());
  }
}

/** The X-0-Signature-256 value for a body, for scripts and tests. */
export const signOwn = (secret: string, timestampSeconds: number, body: string | Buffer): string =>
  `sha256=${createHmac("sha256", secret).update(`${timestampSeconds}.`).update(body).digest("hex")}`;
