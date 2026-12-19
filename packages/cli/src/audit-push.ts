// Starts the optional SIEM push for server mode. The push is a paid feature (siem-push): without a license, or past the
// grace period, it does not run, the server still starts, and the local audit log keeps working. The license check is in
// enterprise/src/audit (called through the bridge); the sink itself lives in the open engine and knows nothing of licenses.
import { AUDIT_SINK_URL_ENV, startAuditSinkFromEnv, type AuditLogStore, type AuditSink, type AuditSinkCursor } from "@0/engine/storage";
import { siemPushRefusal } from "./enterprise-bridge.js";

export interface AuditPushOptions {
  env?: NodeJS.ProcessEnv;
  getDbPath: () => string | undefined;
  version?: string;
  host?: string;
  /** Operator-facing warnings. Defaults to stderr. */
  warn?: (line: string) => void;
  /** Replaces the license decision (tests). Defaults to the bridge. */
  refusal?: () => string | null;
  intervalMs?: number;
  /** Several replicas on one shared audit log: read it, send on the leader only, and keep the place in the shared database. */
  shared?: { store: AuditLogStore; mayRun: () => boolean; cursor: AuditSinkCursor };
}

/**
 * Returns the running sink, or null when no URL is set or the push is not licensed. Throws AuditSinkConfigError for a
 * refused setting on a licensed install, so a feed the operator believes is on is never silently off. A running sink asks
 * the license again on every poll and pauses (without losing its place) when the license ends.
 */
export function startAuditPush(options: AuditPushOptions): AuditSink | null {
  const env = options.env ?? process.env;
  if (!env[AUDIT_SINK_URL_ENV]?.trim()) return null;
  const warn = options.warn ?? (line => console.error(line));
  const refusal = options.refusal ?? siemPushRefusal;
  const denied = refusal();
  if (denied) {
    warn(`0: ${AUDIT_SINK_URL_ENV} is set but the audit push is not running. ${denied}`);
    return null;
  }
  return startAuditSinkFromEnv({
    env,
    getDbPath: options.getDbPath,
    ...(options.shared ? {
      source: () => ({ key: "shared", latestId: () => options.shared!.store.latestId(), read: (afterId: number, limit: number) => options.shared!.store.queryEvents({ afterId, limit }) }),
      mayRun: options.shared.mayRun, cursor: options.shared.cursor,
    } : {}),
    ...(options.version ? { version: options.version } : {}),
    ...(options.host ? { host: options.host } : {}),
    ...(options.intervalMs ? { intervalMs: options.intervalMs } : {}),
    onStatus: line => warn(line),
    pausedReason: () => { const reason = refusal(); return reason ? `0: audit push paused. ${reason}` : null; },
  });
}
