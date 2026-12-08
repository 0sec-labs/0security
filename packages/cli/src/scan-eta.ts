/**
 * How long a batched scan is likely to take on the wall clock: a rough range from measured batch times, stated as such,
 * so a scan of many batches does not look stuck. Pure.
 */
import { AUTO_BATCH_CONCURRENCY, AUTO_CONCURRENCY_MIN_BATCHES, type BatchConcurrency } from "./scan-batches.js";

/**
 * The time of one batch, low and high. Measured on WebGoat (43,700 lines of Java, 61 batches, one at a time): 60 to 80 s a
 * batch; about 100 s with dropped connections and their retries. The range runs a little past both ends.
 */
export const BATCH_SECONDS_LOW = 45;
export const BATCH_SECONDS_HIGH = 120;

export interface WallTimeEstimate { lowSeconds: number; highSeconds: number; batches: number; concurrency: number }

/** The wall time of `batches` batches run `concurrency` at a time. */
export function estimateWallTime(batches: number, concurrency: number): WallTimeEstimate {
  const count = Math.max(0, Math.floor(batches));
  const atOnce = Math.max(1, Math.min(Math.floor(concurrency) || 1, count || 1));
  const waves = Math.ceil(count / atOnce);
  return { lowSeconds: waves * BATCH_SECONDS_LOW, highSeconds: waves * BATCH_SECONDS_HIGH, batches: count, concurrency: atOnce };
}

/** "45 s", "12 min", "1 h 20 min". */
export function durationText(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** "about 12 min to 32 min". */
export function wallTimeRange(estimate: WallTimeEstimate): string {
  return `about ${durationText(estimate.lowSeconds)} to ${durationText(estimate.highSeconds)}`;
}

/** What a run at one batch at a time could gain, for a scan big enough that it matters; undefined otherwise. */
export function fasterHint(estimate: WallTimeEstimate, suggested: number): string | undefined {
  if (estimate.concurrency >= suggested || estimate.batches <= suggested) return undefined;
  const faster = estimateWallTime(estimate.batches, suggested);
  return `pass --concurrency ${suggested} to finish faster (${wallTimeRange(faster)})`;
}

/**
 * The start line's part on speed: how many batches run at a time and why, the expected wall time, and a hint when one at a
 * time makes a large scan slow. For example "4 batches at a time (more than 10 batches; --concurrency sets it); expected
 * wall time about 12 min to 32 min (a rough range, not a promise)".
 */
export function concurrencyText(concurrency: BatchConcurrency, batches: number): string {
  const estimate = estimateWallTime(batches, concurrency.value);
  const why = concurrency.source === "flag" ? "--concurrency" : concurrency.value > 1 ? `more than ${AUTO_CONCURRENCY_MIN_BATCHES} batches; --concurrency sets it` : "--concurrency sets it";
  const hint = fasterHint(estimate, AUTO_BATCH_CONCURRENCY);
  return `${estimate.concurrency} batch${estimate.concurrency === 1 ? "" : "es"} at a time (${why}); expected wall time ${wallTimeRange(estimate)} (a rough range, not a promise)${hint && batches > AUTO_CONCURRENCY_MIN_BATCHES ? `; ${hint}` : ""}`;
}
