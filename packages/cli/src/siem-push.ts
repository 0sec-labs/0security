// Starts the durable SIEM push (siem-push, ZERO_SIEM_CONFIG) for server mode, and feeds the backfill command. The
// queue table and the audit log reads are open engine code; the push itself (workers, connectors, chain proof, health,
// backfill, license check) is in enterprise/src/siem and is reached through the bridge only.
import { formatAuditEvent, latestAuditId, oldestAuditId, openSiemQueue, queryAuditChainEvents, toExportEvent, type AuditChainEvent, type AuditLogStore } from "@0/engine/storage";
import { SIEM_CONFIG_ENV, siemBackfill, siemSinkNames, startSiemPush, type SiemEvent, type SiemHandover, type SiemPush, type SiemQueue, type SiemSource } from "./enterprise-bridge.js";

export { SIEM_CONFIG_ENV };

/** Reads of the open audit log in the shape the push queues: redacted export fields, chain hashes and a CEF line. */
function siemEvent(row: AuditChainEvent, ctx: { host: string; version?: string }): SiemEvent {
  return {
    ...toExportEvent(row),
    chainHash: row.hash, chainPrevHash: row.prevHash,
    cef: formatAuditEvent(row, "cef", { host: ctx.host, ...(ctx.version ? { version: ctx.version } : {}) }),
  };
}

export function auditLogSource(getDbPath: () => string | undefined, ctx: { host: string; version?: string }): SiemSource {
  const target = () => ({ dbPath: getDbPath() });
  return {
    readAfter: (afterId, limit) => queryAuditChainEvents({ afterId, limit }, target()).map(row => siemEvent(row, ctx)),
    latestId: () => latestAuditId(target()),
    oldestId: () => oldestAuditId(target()),
  };
}

/** The same reads of an audit log several replicas share. */
export function sharedAuditLogSource(store: AuditLogStore, ctx: { host: string; version?: string }): SiemSource {
  return {
    readAfter: async (afterId, limit) => (await store.queryChainEvents({ afterId, limit })).map(row => siemEvent(row, ctx)),
    latestId: () => store.latestId(),
    oldestId: () => store.oldestId(),
  };
}

export function siemQueue(dbPath: string | undefined): SiemQueue { return openSiemQueue(dbPath); }

/** The queue in whatever database the server uses now, so a database switch is followed like the audit log. */
function followingQueue(getDbPath: () => string | undefined): SiemQueue {
  const q = () => openSiemQueue(getDbPath());
  return {
    insert: rows => q().insert(rows), read: (afterId, limit) => q().read(afterId, limit), count: afterId => q().count(afterId), bounds: () => q().bounds(),
    deleteThrough: id => q().deleteThrough(id), trimTo: keep => q().trimTo(keep), clear: () => q().clear(),
    getMeta: key => q().getMeta(key), setMeta: (key, value) => q().setMeta(key, value), deleteMeta: key => q().deleteMeta(key), metaKeys: prefix => q().metaKeys(prefix),
    transaction: fn => q().transaction(fn),
  };
}

export interface SiemPushStartOptions {
  /** The database that holds the queue, and the audit log unless `shared` is given. */
  getDbPath: () => string | undefined;
  /** Several replicas on one shared audit log: read it, send on the leader only and hand the place over. */
  shared?: { store: AuditLogStore; handover: SiemHandover };
  host: string;
  version?: string;
  warn?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

/** Null when ZERO_SIEM_CONFIG is unset or the push is not licensed. Throws SiemConfigError for a refused config. */
export function startSiemPushFromEnv(options: SiemPushStartOptions): SiemPush | null {
  const env = options.env ?? process.env;
  if (!env[SIEM_CONFIG_ENV]?.trim()) return null;
  const warn = options.warn ?? (line => console.error(line));
  return startSiemPush({
    queue: () => followingQueue(options.getDbPath),
    source: options.shared ? sharedAuditLogSource(options.shared.store, { host: options.host, ...(options.version ? { version: options.version } : {}) }) : auditLogSource(options.getDbPath, { host: options.host, ...(options.version ? { version: options.version } : {}) }),
    host: options.host, ...(options.version ? { version: options.version } : {}), onStatus: warn, env, ...(options.shared ? { handover: options.shared.handover } : {}),
  });
}

/** Leaves a backfill request in the server database for the running push. Returns the message to print and the exit code. */
export function requestBackfill(dbPath: string | undefined, fromId: number, sink?: string): { ok: boolean; message: string } {
  if (sink !== undefined) {
    const names = siemSinkNames();
    if (names && !names.includes(sink)) return { ok: false, message: `No sink is named ${sink} in ${SIEM_CONFIG_ENV}. Sinks: ${names.join(", ")}.` };
  }
  const refusal = siemBackfill(siemQueue(dbPath), fromId, sink);
  if (refusal) return { ok: false, message: refusal };
  return { ok: true, message: `Backfill requested from audit id ${fromId} for ${sink ?? "every sink"}. The running server picks it up on its next poll; check progress with GET /api/console/siem-health.` };
}
