/**
 * Outbound webhook subscriptions of the console: the operator adds an endpoint under Settings > Notifications > Webhooks (or with the API
 * below), picks the events, and the console POSTs each event there, signed with that subscription's own secret.
 *
 * Off by default: there are no subscriptions until the workspace owner adds one, and an event with no enabled subscriber does
 * nothing (no lookup, no network). Subscriptions and their secrets live in `outbound-webhooks.json` (0600) in the state directory;
 * a secret is shown once, when it is made or rotated. Every delivery (each try's status or error, never the body or the secret) is
 * appended to `outbound-webhook-deliveries.jsonl`, which keeps the newest entries only.
 *
 * Routes (relative to /api/console/), owner only in team mode and never reachable with the engine bearer:
 *   GET    outbound-webhooks                  list (no secrets) and the event names
 *   POST   outbound-webhooks                  { name, url, events, enabled? } -> the subscription and its secret, once
 *   PATCH  outbound-webhooks/<id>             { name?, url?, events?, enabled? }
 *   DELETE outbound-webhooks/<id>
 *   POST   outbound-webhooks/<id>/rotate      a new secret, once; the old one stops signing at once
 *   POST   outbound-webhooks/<id>/test        sends one `webhook.test` event and answers with the outcome
 *   GET    outbound-webhooks/deliveries       the delivery log, newest first (?webhook=<id>&limit=<n>)
 */
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildWebhookEnvelope, isWebhookEventType, WEBHOOK_EVENT_TYPES, type WebhookEnvelope, type WebhookEventType } from "@0/engine";
import { homeStateDir } from "@0/engine/shared";
import { deliverWebhook, displayUrl, webhookUrlProblem, type DeliveryAttempt, type DeliveryDeps } from "./outbound-webhook-delivery.js";

export const OUTBOUND_WEBHOOKS_FILE = "outbound-webhooks.json";
export const OUTBOUND_DELIVERY_LOG_FILE = "outbound-webhook-deliveries.jsonl";
export const OUTBOUND_LIMITS = { subscriptions: 25, name: 80, logKeep: 500, logTrimAt: 1000, queuePerSubscription: 500 } as const;
/** Sent only by the test button; a subscription cannot pick it. */
export const WEBHOOK_TEST_EVENT = "webhook.test";

export interface OutboundWebhook {
  id: string; name: string; url: string; events: WebhookEventType[]; enabled: boolean; createdAt: string; updatedAt: string; secretCreatedAt: string;
}
interface StoredWebhook extends OutboundWebhook { secret: string }
interface StoreFile { version: 1; webhooks: StoredWebhook[] }

export interface DeliveryLogEntry {
  id: string; webhookId: string; webhookName: string; url: string; eventId: string; eventType: string; ok: boolean; attempts: DeliveryAttempt[]; finishedAt: string;
}

export class OutboundWebhookError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const publicView = ({ secret: _secret, ...rest }: StoredWebhook): OutboundWebhook => ({ ...rest, url: displayUrl(rest.url) });
const newSecret = (): string => randomBytes(32).toString("hex");

function readEvents(value: unknown): WebhookEventType[] {
  if (!Array.isArray(value) || value.length === 0) throw new OutboundWebhookError(`events must be a non-empty list of: ${WEBHOOK_EVENT_TYPES.join(", ")}`);
  for (const event of value) if (!isWebhookEventType(event)) throw new OutboundWebhookError(`${String(event).slice(0, 40)} is not an event. Use: ${WEBHOOK_EVENT_TYPES.join(", ")}`);
  return [...new Set(value as WebhookEventType[])];
}
function readName(value: unknown): string {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";  // eslint-disable-line no-control-regex
  if (!name) throw new OutboundWebhookError("name is required");
  return name.slice(0, OUTBOUND_LIMITS.name);
}
function readUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new OutboundWebhookError("url is required");
  const problem = webhookUrlProblem(value.trim());
  if (problem) throw new OutboundWebhookError(`url ${problem}`);
  return value.trim();
}

/** Subscriptions in one 0600 file, written whole through a temporary file. */
export class OutboundWebhookStore {
  readonly path: string;
  constructor(stateDir: string, private readonly now: () => number = Date.now) { this.path = join(stateDir, OUTBOUND_WEBHOOKS_FILE); }

  #read(): StoreFile {
    if (!existsSync(this.path)) return { version: 1, webhooks: [] };
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<StoreFile>;
      if (parsed.version !== 1 || !Array.isArray(parsed.webhooks)) return { version: 1, webhooks: [] };
      return { version: 1, webhooks: parsed.webhooks.filter(hook => isObject(hook) && typeof hook.id === "string" && typeof hook.url === "string" && typeof hook.secret === "string" && Array.isArray(hook.events)) };
    } catch { return { version: 1, webhooks: [] }; }
  }
  #write(file: StoreFile): void {
    mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.path);
  }
  #stamp(): string { return new Date(this.now()).toISOString(); }

  list(): OutboundWebhook[] { return this.#read().webhooks.map(publicView); }
  /** With the secret and the full URL: for delivery only, never for an API answer. */
  subscribers(type: WebhookEventType): StoredWebhook[] { return this.#read().webhooks.filter(hook => hook.enabled && hook.events.includes(type)); }
  find(id: string): StoredWebhook | undefined { return this.#read().webhooks.find(hook => hook.id === id); }

  create(input: unknown): { webhook: OutboundWebhook; secret: string } {
    if (!isObject(input)) throw new OutboundWebhookError("Send a JSON object.");
    const file = this.#read();
    if (file.webhooks.length >= OUTBOUND_LIMITS.subscriptions) throw new OutboundWebhookError(`At most ${OUTBOUND_LIMITS.subscriptions} webhooks.`);
    const at = this.#stamp();
    const hook: StoredWebhook = {
      id: randomUUID(), name: readName(input["name"]), url: readUrl(input["url"]), events: readEvents(input["events"]),
      enabled: input["enabled"] === undefined ? true : input["enabled"] === true, createdAt: at, updatedAt: at, secretCreatedAt: at, secret: newSecret(),
    };
    file.webhooks.push(hook);
    this.#write(file);
    return { webhook: publicView(hook), secret: hook.secret };
  }
  update(id: string, input: unknown): OutboundWebhook {
    if (!isObject(input)) throw new OutboundWebhookError("Send a JSON object.");
    const file = this.#read();
    const hook = file.webhooks.find(item => item.id === id);
    if (!hook) throw new OutboundWebhookError("Webhook not found.", 404);
    for (const key of Object.keys(input)) if (!["name", "url", "events", "enabled"].includes(key)) throw new OutboundWebhookError(`${key.slice(0, 40)} cannot be changed (allowed: name, url, events, enabled)`);
    if (input["name"] !== undefined) hook.name = readName(input["name"]);
    if (input["url"] !== undefined) hook.url = readUrl(input["url"]);
    if (input["events"] !== undefined) hook.events = readEvents(input["events"]);
    if (input["enabled"] !== undefined) { if (typeof input["enabled"] !== "boolean") throw new OutboundWebhookError("enabled must be true or false"); hook.enabled = input["enabled"]; }
    hook.updatedAt = this.#stamp();
    this.#write(file);
    return publicView(hook);
  }
  remove(id: string): void {
    const file = this.#read();
    const left = file.webhooks.filter(item => item.id !== id);
    if (left.length === file.webhooks.length) throw new OutboundWebhookError("Webhook not found.", 404);
    this.#write({ version: 1, webhooks: left });
  }
  rotate(id: string): string {
    const file = this.#read();
    const hook = file.webhooks.find(item => item.id === id);
    if (!hook) throw new OutboundWebhookError("Webhook not found.", 404);
    hook.secret = newSecret(); hook.secretCreatedAt = hook.updatedAt = this.#stamp();
    this.#write(file);
    return hook.secret;
  }
}

/** Append-only JSON lines, trimmed to the newest entries once it grows past the trim mark. */
export class DeliveryLog {
  readonly path: string;
  #lines: number | undefined;
  constructor(stateDir: string) { this.path = join(stateDir, OUTBOUND_DELIVERY_LOG_FILE); }
  #all(): string[] { if (!existsSync(this.path)) return []; try { return readFileSync(this.path, "utf8").split("\n").filter(Boolean); } catch { return []; } }
  append(entry: DeliveryLogEntry): void {
    mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    this.#lines = (this.#lines ?? this.#all().length - 1) + 1;
    if (this.#lines > OUTBOUND_LIMITS.logTrimAt) {
      const kept = this.#all().slice(-OUTBOUND_LIMITS.logKeep);
      const temp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(temp, `${kept.join("\n")}\n`, { mode: 0o600 });
      renameSync(temp, this.path);
      this.#lines = kept.length;
    }
  }
  /** Newest first. */
  list(options: { webhookId?: string; limit?: number } = {}): DeliveryLogEntry[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100, OUTBOUND_LIMITS.logKeep));
    const out: DeliveryLogEntry[] = [];
    const lines = this.#all();
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try { const entry = JSON.parse(lines[i]!) as DeliveryLogEntry; if (!options.webhookId || entry.webhookId === options.webhookId) out.push(entry); } catch { /* A torn line is skipped. */ }
    }
    return out;
  }
}

/**
 * Turns events into deliveries. Each subscription has its own queue, so its events arrive in the order they happened and a slow
 * endpoint does not hold up the others. `emit` never throws and never waits for the network.
 */
export class OutboundWebhookDispatcher {
  readonly #queues = new Map<string, { tail: Promise<void>; size: number }>();
  constructor(readonly store: OutboundWebhookStore, readonly log: DeliveryLog, private readonly deps: DeliveryDeps & { warn?: (line: string) => void } = {}) {}

  /** True when at least one enabled subscription wants this event, so a caller can skip building it. */
  wants(type: WebhookEventType): boolean { try { return this.store.subscribers(type).length > 0; } catch { return false; } }

  emit(type: WebhookEventType, data: unknown): void {
    let hooks: StoredWebhook[];
    try { hooks = this.store.subscribers(type); } catch { return; }
    if (!hooks.length) return;
    const envelope = buildWebhookEnvelope(type, data);
    for (const hook of hooks) this.#enqueue(hook, envelope);
  }

  /** Sends one test event now and answers with the outcome. */
  async test(id: string): Promise<DeliveryLogEntry> {
    const hook = this.store.find(id);
    if (!hook) throw new OutboundWebhookError("Webhook not found.", 404);
    const envelope = { ...buildWebhookEnvelope("finding.created", { message: "Test event from 0security. No finding was created." }), type: WEBHOOK_TEST_EVENT } as unknown as WebhookEnvelope<unknown>;
    return this.#send(hook, envelope, 1);
  }

  /** Resolves when every queued delivery has finished (tests and shutdown). */
  async idle(): Promise<void> { while ([...this.#queues.values()].some(queue => queue.size > 0)) await Promise.all([...this.#queues.values()].map(queue => queue.tail)); }

  #enqueue(hook: StoredWebhook, envelope: WebhookEnvelope<unknown>): void {
    const queue = this.#queues.get(hook.id) ?? { tail: Promise.resolve(), size: 0 };
    this.#queues.set(hook.id, queue);
    if (queue.size >= OUTBOUND_LIMITS.queuePerSubscription) {
      this.#record(hook, envelope, { ok: false, attempts: [{ at: new Date().toISOString(), error: "dropped: too many deliveries waiting for this endpoint", durationMs: 0 }] });
      return;
    }
    queue.size++;
    queue.tail = queue.tail.then(async () => {
      // Re-read: the subscription may have been disabled, removed or rotated while this event waited.
      const current = this.store.find(hook.id);
      if (current?.enabled && current.events.includes(envelope.type)) await this.#send(current, envelope);
    }).catch(error => { this.deps.warn?.(`webhook ${hook.name}: ${error instanceof Error ? error.message : String(error)}`); }).finally(() => { queue.size--; });
  }

  async #send(hook: StoredWebhook, envelope: WebhookEnvelope<unknown>, attempts?: number): Promise<DeliveryLogEntry> {
    const outcome = await deliverWebhook({ url: hook.url, secret: hook.secret, ...(attempts ? { attempts } : {}) }, envelope, this.deps);
    return this.#record(hook, envelope, outcome);
  }

  #record(hook: StoredWebhook, envelope: WebhookEnvelope<unknown>, outcome: { ok: boolean; attempts: DeliveryAttempt[] }): DeliveryLogEntry {
    const entry: DeliveryLogEntry = {
      id: randomUUID(), webhookId: hook.id, webhookName: hook.name, url: displayUrl(hook.url), eventId: envelope.id, eventType: envelope.type,
      ok: outcome.ok, attempts: outcome.attempts, finishedAt: new Date().toISOString(),
    };
    try { this.log.append(entry); } catch (error) { this.deps.warn?.(`webhook delivery log: ${error instanceof Error ? error.message : String(error)}`); }
    return entry;
  }
}

let active: OutboundWebhookDispatcher | undefined;

/** Set the console's dispatcher (dashboard start) or clear it (tests). Until it is set, events are not sent anywhere. */
export function configureOutboundWebhooks(dispatcher: OutboundWebhookDispatcher | undefined): void { active = dispatcher; }
/** The console's dispatcher over the home state directory, made on first use. */
export function outboundWebhooks(): OutboundWebhookDispatcher {
  if (!active) { const dir = homeStateDir(); active = new OutboundWebhookDispatcher(new OutboundWebhookStore(dir), new DeliveryLog(dir)); }
  return active;
}
/** True when some enabled subscription wants `type`. False when the console set none up (or this is not the console). */
export function wantsWebhookEvent(type: WebhookEventType): boolean { return active?.wants(type) ?? false; }
/** Queue one event for every enabled subscriber. Never throws; does nothing without a subscriber. */
export function emitWebhookEvent(type: WebhookEventType, data: unknown): void { try { active?.emit(type, data); } catch { /* Delivery problems go to the delivery log, never to the caller. */ } }

export interface OutboundWebhookCaller { teamEnabled: boolean; role?: string }

/** Answers the outbound-webhooks routes (path is relative to /api/console/), or null for any other path. */
export async function handleOutboundWebhookRequest(path: string, method: string, input: unknown, query: URLSearchParams, caller: OutboundWebhookCaller, dispatcher: OutboundWebhookDispatcher = outboundWebhooks()): Promise<{ status: number; data: unknown } | null> {
  const match = /^outbound-webhooks(?:\/([^/]+)(?:\/(rotate|test))?)?$/.exec(path);
  if (!match) return null;
  if (caller.teamEnabled && caller.role !== "owner") return { status: 403, data: { code: "owner_required", error: "Only workspace owners can manage webhooks." } };
  const [, id, action] = match;
  const store = dispatcher.store;
  try {
    if (!id) {
      if (method === "GET") return { status: 200, data: { webhooks: store.list(), events: WEBHOOK_EVENT_TYPES } };
      if (method === "POST") { const made = store.create(input); return { status: 201, data: { ...made, note: "Store the secret now; it is not shown again." } }; }
      return { status: 405, data: { error: "Use GET or POST." } };
    }
    if (id === "deliveries" && !action) {
      if (method !== "GET") return { status: 405, data: { error: "Use GET." } };
      const limit = Number(query.get("limit") ?? 100);
      const webhookId = query.get("webhook") ?? undefined;
      return { status: 200, data: { deliveries: dispatcher.log.list({ ...(webhookId ? { webhookId } : {}), limit: Number.isFinite(limit) ? limit : 100 }) } };
    }
    if (action === "rotate") {
      if (method !== "POST") return { status: 405, data: { error: "Use POST." } };
      return { status: 200, data: { secret: store.rotate(id), note: "Store the secret now; it is not shown again. The old secret no longer signs." } };
    }
    if (action === "test") {
      if (method !== "POST") return { status: 405, data: { error: "Use POST." } };
      return { status: 200, data: { delivery: await dispatcher.test(id) } };
    }
    if (method === "PATCH") return { status: 200, data: { webhook: store.update(id, input) } };
    if (method === "DELETE") { store.remove(id); return { status: 200, data: { ok: true } }; }
    if (method === "GET") { const hook = store.find(id); return hook ? { status: 200, data: { webhook: publicView(hook) } } : { status: 404, data: { error: "Webhook not found." } }; }
    return { status: 405, data: { error: "Use GET, PATCH or DELETE." } };
  } catch (error) {
    if (error instanceof OutboundWebhookError) return { status: error.statusCode, data: { error: error.message } };
    throw error;
  }
}
