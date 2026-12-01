/** The whole-scan time limit: what --timeout means, and the default that grows with the work. */

/** The least the whole-scan limit is when --timeout is not given. */
export const DEFAULT_TIMEOUT_SECONDS = 3600;
/** A typical batch takes about a minute; twice that is allowed per batch so a large scan finishes its first run. */
export const TYPICAL_BATCH_SECONDS = 120;

export interface ScanTimeout { seconds: number; /** The limit came from --timeout and is used exactly. */ explicit: boolean }

/**
 * `--timeout` bounds the whole scan, from the first batch to the last. A value typed by the operator is used exactly.
 * Without one the limit is the larger of one hour and the batches to run times a typical batch time divided by the
 * batches that run at once, so a scan of many batches is not cut off while it is making progress. Each batch has its own
 * limit (--batch-timeout) either way.
 */
export function scanTimeout(input: { timeout?: string | undefined; batches: number; concurrency: number }): ScanTimeout {
  if (input.timeout !== undefined) return { seconds: Number(input.timeout), explicit: true };
  const work = Math.ceil((Math.max(0, input.batches) * TYPICAL_BATCH_SECONDS) / Math.max(1, input.concurrency));
  return { seconds: Math.max(DEFAULT_TIMEOUT_SECONDS, work), explicit: false };
}
