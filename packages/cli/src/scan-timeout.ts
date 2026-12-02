/** The whole-scan time limit: what --timeout means, and the default that grows with the work. */

/** The least the whole-scan limit is when --timeout is not given. */
export const DEFAULT_TIMEOUT_SECONDS = 3600;
/**
 * What one batch is allowed in the default limit, counted as if the batches ran one at a time. Measured on a flaky network
 * (WebGoat, 58 batches, dropped connections and their retries): about 100 s per batch at concurrency 1. A limit sized for a
 * higher concurrency cut that run off at 34 of 58 batches, because the scan slows itself down when the network drops, so the
 * limit assumes the worst case and keeps a margin.
 */
export const TYPICAL_BATCH_SECONDS = 180;

export interface ScanTimeout { seconds: number; /** The limit came from --timeout and is used exactly. */ explicit: boolean }

/**
 * `--timeout` bounds the whole scan, from the first batch to the last. A value typed by the operator is used exactly.
 * Without one the limit is the larger of one hour and the batches to run times a batch time at concurrency 1, so a scan of
 * many batches finishes in one command even when the scan had to slow down. The budget and --batch-timeout still bound spend
 * and each batch, so the larger limit does not let a stuck batch run on.
 */
export function scanTimeout(input: { timeout?: string | undefined; batches: number }): ScanTimeout {
  if (input.timeout !== undefined) return { seconds: Number(input.timeout), explicit: true };
  return { seconds: Math.max(DEFAULT_TIMEOUT_SECONDS, Math.ceil(Math.max(0, input.batches) * TYPICAL_BATCH_SECONDS)), explicit: false };
}
