// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The SIEM push (`siem-push`): durable, at-least-once delivery of the audit log to several collectors.
//
//   audit log --copy--> on-disk queue --per-sink worker--> Splunk HEC / Sentinel / Datadog / Elastic / webhook
//
// The copy step follows the audit log by id and writes each new event once into the queue (a table in the server
// database, handed in by the CLI from the open engine), so an event survives a restart, a collector outage and the
// audit log's own rotation. Each sink keeps its own place (the last audit id it has delivered) and moves it only after
// the collector accepted the batch, so a crash mid-batch re-sends that batch: delivery is at least once, and every
// event carries a stable eventId to deduplicate on (Elastic does so itself through the document _id). Rows leave the
// queue once every sink has delivered them. Every batch carries a chain proof (first and last chain hash), so a SIEM
// can check that nothing between two batches went missing.
//
// The license is checked here, before every poll: without `siem-push`, or past the grace period, nothing is read or
// sent and every place is kept, so a renewal resumes where it stopped. The server keeps running either way.
import { PRODUCTION_PUBLIC_KEYS, type PublicKeys } from "../license.js";
import { siemPushRefusal } from "../audit/index.js";
import { routeMatches, type SiemConfig, type SiemSinkConfig } from "./config.js";
import { createConnector, httpPost, type Connector, type HttpPost } from "./connectors.js";
import type { SiemContext, SiemEvent } from "./mappers.js";

type Env = Record<string, string | undefined>;

/** The storage the queue lives in. The CLI passes the open engine's implementation (openSiemQueue). */
export interface SiemQueue {
  insert(rows: readonly { id: number; payload: string }[]): void;
  read(afterId: number, limit: number): Array<{ id: number; payload: string }>;
  count(afterId?: number): number;
  bounds(): { first: number; last: number } | null;
  deleteThrough(id: number): number;
  trimTo(keep: number): number;
  clear(): void;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  deleteMeta(key: string): void;
  metaKeys(prefix: string): string[];
  transaction<T>(fn: () => T): T;
}

/**
 * Where events come from. The CLI passes reads of the open audit log, already redacted and with chain hashes. Reads of
 * a shared audit log (several replicas on one database) answer with promises.
 */
export interface SiemSource {
  readAfter(afterId: number, limit: number): SiemEvent[] | Promise<SiemEvent[]>;
  latestId(): number | Promise<number>;
  oldestId(): number | Promise<number>;
}

/**
 * With several replicas on one shared audit log only the leader sends. Each replica's queue is its own, so the place
 * every sink has delivered through is also kept in the shared database: a replica that takes over starts there.
 */
export interface SiemHandover {
  /** False on a replica that does not send. It reads and sends nothing and keeps its queue as it is. */
  mayRun(): boolean;
  /** The audit id every sink delivered through when the last sender stopped; null when nothing was saved. */
  load(): Promise<number | null>;
  save(id: number): Promise<void>;
}

export type SinkHealthState = "ok" | "retrying" | "down" | "paused";

export interface SinkHealth {
  name: string;
  type: SiemSinkConfig["type"];
  label: string;
  state: SinkHealthState;
  /** Events queued for this sink and not yet delivered (after routing filters, an upper bound). */
  lagEvents: number;
  /** Seconds since the oldest event still waiting for this sink was written; 0 when none waits. */
  lagSeconds: number;
  lastDeliveredId: number;
  lastDeliveredAt: string | null;
  delivered: number;
  /** Failed attempts in a row. */
  attempts: number;
  failures: number;
  dropped: number;
  lastError: string | null;
  nextAttemptAt: string | null;
}

export interface SiemHealth {
  schema: "0.siem.health.v1";
  paused: string | null;
  queued: number;
  latestAuditId: number;
  queuedThroughId: number;
  droppedByCap: number;
  sinks: SinkHealth[];
}

export interface SiemPush {
  /** Copies new events and lets every sink that is due send. Resolves when the sends it started are done. */
  poll(): Promise<void>;
  health(): SiemHealth;
  /** Stops the timer and waits (bounded) for batches in flight. */
  stop(): Promise<void>;
}

export interface SiemPushOptions {
  config: SiemConfig;
  queue: SiemQueue;
  source: SiemSource;
  context: SiemContext;
  /** Operator-facing lines: sink down, recovered, events dropped, license pause. Defaults to stderr. */
  onStatus?: (line: string) => void;
  /** License inputs (tests). Default: the process environment and the production keys. */
  env?: Env;
  keys?: PublicKeys;
  now?: () => number;
  random?: () => number;
  /** Replaces the network call (tests). */
  post?: HttpPost;
  /** Starts the interval timer. Default true; tests drive poll() themselves. */
  timer?: boolean;
  /** Several replicas: send on the leader only and hand the place over through the shared database. */
  handover?: SiemHandover;
}

interface SinkState {
  deliveredId: number;
  lastDeliveredId: number;
  lastDeliveredAt: string | null;
  delivered: number;
  attempts: number;
  failures: number;
  retryable: boolean;
  nextAt: number;
  lastError: string | null;
  dropped: number;
  down: boolean;
}

const COPY_CHUNK = 500;
const COPY_MAX_PER_POLL = 20_000;
const BATCHES_PER_PUMP = 20;
const ENQUEUED_KEY = "enqueued";
const DROPPED_KEY = "dropped";
const sinkKey = (name: string) => `sink:${name}`;
export const BACKFILL_PREFIX = "backfill:";

/**
 * Asks the running push to send history again, from audit id `fromId`, to one sink or (sinkName undefined) to all. The
 * request is stored in the queue and picked up by the server's next poll, so it works from another process. Needs the
 * license like the push itself. Returns the refusal message, or null when the request was stored.
 */
export function requestSiemBackfill(queue: SiemQueue, fromId: number, sinkName?: string, env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  const refusal = siemPushRefusal(env, now, keys);
  if (refusal) return refusal;
  if (!Number.isSafeInteger(fromId) || fromId < 1) return "--from must be an audit event id of 1 or more.";
  queue.setMeta(`${BACKFILL_PREFIX}${sinkName ?? "*"}`, String(fromId));
  return null;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Starts the push. Returns null (after reporting why through onStatus) when the license does not allow it, so the
 * caller never fails the server start on a missing key.
 */
export function createSiemPush(options: SiemPushOptions): SiemPush | null {
  const { config, queue, source, context } = options;
  const env = options.env ?? process.env;
  const keys = options.keys ?? PRODUCTION_PUBLIC_KEYS;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const onStatus = options.onStatus ?? (line => { try { process.stderr.write(`${line}\n`); } catch { /* nothing to report to */ } });
  const report = (line: string) => { try { onStatus(line); } catch { /* reporting must not throw */ } };
  const refusalNow = () => siemPushRefusal(env, new Date(now()), keys);

  const first = refusalNow();
  if (first) { report(`0: ZERO_SIEM_CONFIG is set but the SIEM push is not running. ${first}`); return null; }

  const deps = { post: options.post ?? httpPost, timeoutMs: config.timeoutMs, now };
  const connectors = new Map<string, Connector>(config.sinks.map(sink => [sink.name, createConnector(sink, context, deps)]));
  const inFlight = new Map<string, Promise<void>>();
  let paused: string | null = null;
  let stopped = false;

  const num = (key: string, fallback = 0): number => { const raw = queue.getMeta(key); const value = raw === null ? NaN : Number(raw); return Number.isFinite(value) ? value : fallback; };
  const loadState = (sink: SiemSinkConfig): SinkState => {
    const raw = queue.getMeta(sinkKey(sink.name));
    if (raw) { try { return JSON.parse(raw) as SinkState; } catch { /* rebuilt below */ } }
    // A new sink starts at the newest event, like the open sink: history is the backfill's job.
    const start = num(ENQUEUED_KEY);
    return { deliveredId: start, lastDeliveredId: start, lastDeliveredAt: null, delivered: 0, attempts: 0, failures: 0, retryable: true, nextAt: 0, lastError: null, dropped: 0, down: false };
  };
  const saveState = (sink: SiemSinkConfig, state: SinkState) => queue.setMeta(sinkKey(sink.name), JSON.stringify(state));

  const handover = options.handover;
  let latestSeen = 0;
  const latestId = async (): Promise<number> => { latestSeen = await source.latestId(); return latestSeen; };
  // First start on this database: begin after the newest event. A shared log is read on the first poll instead.
  if (!handover && queue.getMeta(ENQUEUED_KEY) === null) {
    const latest = source.latestId();
    if (typeof latest === "number") { latestSeen = latest; queue.setMeta(ENQUEUED_KEY, String(latest)); }
  }
  // A restart tries every sink at once; its failure count and place are kept.
  for (const sink of config.sinks) { const state = loadState(sink); state.nextAt = 0; saveState(sink, state); }

  /** Delivered through, for every sink: the place handed to the next sender. */
  const deliveredThrough = (): number => config.sinks.length ? Math.min(...config.sinks.map(sink => loadState(sink).deliveredId)) : num(ENQUEUED_KEY);
  let leading = false;
  let handedOver = -1;
  /**
   * Taking over from another replica: start after what every sink already received from it. A queue that is newer
   * than the shared place (this replica sent last) is kept. A brand new queue starts at the shared place, or after
   * the newest event when there is none.
   */
  async function takeOver(): Promise<void> {
    const shared = await handover!.load();
    const fresh = queue.getMeta(ENQUEUED_KEY) === null;
    if (shared === null) {
      if (fresh) queue.setMeta(ENQUEUED_KEY, String(await latestId()));
      return;
    }
    if (!fresh && num(ENQUEUED_KEY) >= shared) {
      queue.transaction(() => { for (const sink of config.sinks) { const state = loadState(sink); if (state.deliveredId < shared) { state.deliveredId = shared; saveState(sink, state); } } });
      return;
    }
    queue.transaction(() => {
      queue.clear(); queue.setMeta(ENQUEUED_KEY, String(shared));
      for (const sink of config.sinks) { const state = loadState(sink); state.deliveredId = shared; state.lastDeliveredId = Math.max(state.lastDeliveredId, shared); saveState(sink, state); }
    });
    handedOver = shared;
  }

  async function applyBackfills(): Promise<void> {
    for (const key of queue.metaKeys(BACKFILL_PREFIX)) {
      const target = key.slice(BACKFILL_PREFIX.length);
      const sinks = target === "*" ? config.sinks : config.sinks.filter(sink => sink.name === target);
      if (!sinks.length) { queue.deleteMeta(key); report(`0: SIEM backfill skipped: no sink is named ${target}.`); continue; }
      if (sinks.some(sink => inFlight.has(sink.name))) continue; // wait until no batch is in flight, so its result cannot overwrite the new place
      const requested = num(key, 1);
      const oldest = await source.oldestId();
      const from = Math.max(requested, oldest || 1);
      queue.transaction(() => {
        queue.setMeta(ENQUEUED_KEY, String(Math.min(num(ENQUEUED_KEY), from - 1)));
        for (const sink of sinks) { const state = loadState(sink); state.deliveredId = from - 1; state.attempts = 0; state.nextAt = 0; saveState(sink, state); }
        queue.deleteMeta(key);
      });
      report(`0: SIEM backfill: re-sending the audit log from id ${from} to ${sinks.map(sink => sink.name).join(", ")}.${from > requested ? ` Events before id ${from} are no longer in the local log.` : ""}`);
    }
  }

  async function copy(): Promise<void> {
    const latest = await latestId();
    let cursor = num(ENQUEUED_KEY);
    if (latest < cursor) {
      // The audit log was reset (a new database file): start over with its events.
      queue.transaction(() => {
        queue.clear(); queue.setMeta(ENQUEUED_KEY, "0");
        for (const sink of config.sinks) { const state = loadState(sink); state.deliveredId = 0; saveState(sink, state); }
      });
      cursor = 0;
      report("0: the audit log was reset; the SIEM push starts over with its new events.");
    }
    for (let copied = 0; copied < COPY_MAX_PER_POLL;) {
      const events = await source.readAfter(cursor, COPY_CHUNK);
      if (!events.length) break;
      const through = events.at(-1)!.seq;
      queue.transaction(() => {
        queue.insert(events.map(event => ({ id: event.seq, payload: JSON.stringify(event) })));
        queue.setMeta(ENQUEUED_KEY, String(through));
      });
      cursor = through; copied += events.length;
      if (events.length < COPY_CHUNK) break;
    }
    const dropped = queue.trimTo(config.maxQueued);
    if (dropped) {
      queue.setMeta(DROPPED_KEY, String(num(DROPPED_KEY) + dropped));
      report(`0: SIEM queue is full (${config.maxQueued} events); dropped the ${dropped} oldest undelivered events. Check the sinks that are down.`);
    }
  }

  function trimDelivered(): void {
    if (!config.sinks.length) return;
    const lowest = Math.min(...config.sinks.map(sink => loadState(sink).deliveredId));
    queue.deleteThrough(lowest);
  }

  function backoff(attempts: number, retryable: boolean): number {
    if (!retryable) return config.maxDelayMs;
    const delay = Math.min(config.maxDelayMs, 1000 * 2 ** Math.min(30, attempts - 1));
    return Math.round(delay / 2 + random() * (delay / 2));
  }

  function oldestWaiting(state: SinkState): { id: number; ts: number } | null {
    const row = queue.read(state.deliveredId, 1)[0];
    if (!row) return null;
    try { return { id: row.id, ts: Date.parse((JSON.parse(row.payload) as SiemEvent).ts) }; } catch { return { id: row.id, ts: now() }; }
  }

  function judgeDown(sink: SiemSinkConfig, state: SinkState): void {
    const waiting = oldestWaiting(state);
    const stale = waiting !== null && Number.isFinite(waiting.ts) && now() - waiting.ts > config.alertAfterMs;
    const down = state.attempts >= config.downAfterAttempts || (state.attempts > 0 && !state.retryable) || (state.attempts > 0 && stale);
    if (down && !state.down) report(`0: SIEM sink ${sink.name} (${sink.label}) is down after ${state.attempts} failed attempt${state.attempts === 1 ? "" : "s"}: ${state.lastError ?? "unknown error"}. Events are kept and re-sent when it answers.`);
    if (!down && state.down) report(`0: SIEM sink ${sink.name} (${sink.label}) recovered; delivered through id ${state.lastDeliveredId}.`);
    state.down = down;
  }

  async function pump(sink: SiemSinkConfig): Promise<void> {
    const connector = connectors.get(sink.name)!;
    for (let round = 0; round < BATCHES_PER_PUMP && !stopped; round++) {
      const state = loadState(sink);
      if (now() < state.nextAt) return;
      // Events dropped by the queue cap leave a gap: count it and move past it.
      const bounds = queue.bounds();
      if (bounds && bounds.first > state.deliveredId + 1 && state.deliveredId < num(ENQUEUED_KEY)) {
        state.dropped += bounds.first - state.deliveredId - 1;
        state.deliveredId = bounds.first - 1;
        saveState(sink, state);
      }
      const rows = queue.read(state.deliveredId, sink.batchSize);
      if (!rows.length) { judgeDown(sink, state); saveState(sink, state); return; }
      const events: SiemEvent[] = [];
      for (const row of rows) {
        let event: SiemEvent; try { event = JSON.parse(row.payload) as SiemEvent; } catch { continue; }
        if (routeMatches(sink.route, event)) events.push(event);
      }
      const through = rows.at(-1)!.id;
      if (!events.length) { state.deliveredId = through; saveState(sink, state); continue; }
      const result = await connector.send(events);
      const after = loadState(sink); // re-read: nothing else writes this key while the batch is in flight, but stay safe
      if (result.ok) {
        Object.assign(after, { deliveredId: through, lastDeliveredId: events.at(-1)!.seq, lastDeliveredAt: iso(now()), delivered: after.delivered + events.length, attempts: 0, retryable: true, nextAt: 0 });
        judgeDown(sink, after); saveState(sink, after);
        if (rows.length < sink.batchSize) return;
      } else {
        after.attempts += 1; after.failures += 1; after.retryable = result.retry; after.lastError = result.error;
        after.nextAt = now() + backoff(after.attempts, result.retry);
        judgeDown(sink, after); saveState(sink, after);
        return;
      }
    }
  }

  let running: Promise<void> | undefined;
  async function cycle(): Promise<void> {
    const reason = refusalNow() ?? (handover && !handover.mayRun() ? "Another replica leads and sends the audit log." : null);
    if (reason !== paused) {
      if (reason) report(`0: SIEM push paused. ${reason}`);
      else report("0: SIEM push resumed.");
      paused = reason;
    }
    if (reason) { leading = false; return; }
    try {
      if (handover && !leading) { await takeOver(); leading = true; }
      await applyBackfills(); await copy();
    } catch (error) { report(`0: SIEM push could not read the audit log: ${error instanceof Error ? error.message : String(error)}`); }
    if (handover && !leading) return;
    const started: Promise<void>[] = [];
    for (const sink of config.sinks) {
      if (inFlight.has(sink.name)) { started.push(inFlight.get(sink.name)!); continue; }
      const task = pump(sink).catch(error => { report(`0: SIEM sink ${sink.name}: ${error instanceof Error ? error.message : String(error)}`); }).finally(() => { inFlight.delete(sink.name); });
      inFlight.set(sink.name, task); started.push(task);
    }
    await Promise.all(started);
    try { trimDelivered(); } catch { /* next poll */ }
    if (handover) {
      const through = deliveredThrough();
      if (through !== handedOver) { try { await handover.save(through); handedOver = through; } catch { /* saved on a later poll */ } }
    }
  }
  const poll = (): Promise<void> => {
    running ??= cycle().catch(error => { report(`0: SIEM push: ${error instanceof Error ? error.message : String(error)}`); }).finally(() => { running = undefined; });
    return running;
  };

  const timer = options.timer === false ? undefined : setInterval(() => { void poll(); }, config.intervalMs);
  timer?.unref?.();

  return {
    poll,
    health(): SiemHealth {
      // A local log answers at once; a shared one answers with a promise, so the last value a poll read is shown.
      const live = source.latestId();
      const latest = typeof live === "number" ? live : latestSeen;
      const t = now();
      return {
        schema: "0.siem.health.v1",
        paused,
        queued: queue.count(),
        latestAuditId: latest,
        queuedThroughId: num(ENQUEUED_KEY),
        droppedByCap: num(DROPPED_KEY),
        sinks: config.sinks.map((sink): SinkHealth => {
          const state = loadState(sink);
          const waiting = oldestWaiting(state);
          const lagEvents = queue.count(state.deliveredId) + Math.max(0, latest - num(ENQUEUED_KEY));
          const state_: SinkHealthState = paused ? "paused" : state.down ? "down" : state.attempts > 0 ? "retrying" : "ok";
          return {
            name: sink.name, type: sink.type, label: sink.label, state: state_, lagEvents,
            lagSeconds: waiting && Number.isFinite(waiting.ts) ? Math.max(0, Math.round((t - waiting.ts) / 1000)) : 0,
            lastDeliveredId: state.lastDeliveredId, lastDeliveredAt: state.lastDeliveredAt, delivered: state.delivered,
            attempts: state.attempts, failures: state.failures, dropped: state.dropped, lastError: state.lastError,
            nextAttemptAt: state.nextAt > t ? iso(state.nextAt) : null,
          };
        }),
      };
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      const pending = Promise.all([running, ...inFlight.values()]);
      await Promise.race([pending, new Promise(resolve => { const t = setTimeout(resolve, config.timeoutMs); t.unref?.(); })]);
    },
  };
}
