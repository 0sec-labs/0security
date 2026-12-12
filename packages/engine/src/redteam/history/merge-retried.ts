/**
 * `--retry-errors`: the results of a retry are merged back into the saved run they came from. Each retried item replaces the saved
 * item with the same key only when it no longer errored; when the retry errored again, the original stays. Order is the saved run's.
 * Pure; the CLI reads the saved run, runs the retry and writes the merge back with `replaceRunResults`.
 */

export interface MergeOutcome<T> {
  /** The saved items with the retried ones swapped in, in the saved order; retried items with no saved match are appended. */
  merged: T[];
  /** Saved errors that the retry fixed (the new item did not error). */
  fixed: number;
  /** Retried items that errored again; the saved original was kept. */
  stillErrored: number;
}

/**
 * Merges `retried` into `saved` by `keyOf`. A retried item replaces the saved one only when `isError` is false for it; an item the
 * retry produced that the saved run did not have is appended (so nothing that ran is lost).
 */
export function mergeRetried<T>(saved: readonly T[], retried: readonly T[], keyOf: (item: T) => string, isError: (item: T) => boolean): MergeOutcome<T> {
  const fresh = new Map<string, T>();
  for (const item of retried) fresh.set(keyOf(item), item);
  const used = new Set<string>();
  let fixed = 0; let stillErrored = 0;
  const merged = saved.map(item => {
    const key = keyOf(item);
    const next = fresh.get(key);
    if (next === undefined || used.has(key)) return item;
    used.add(key);
    if (isError(next)) { stillErrored++; return item; }
    if (isError(item)) fixed++;
    return next;
  });
  for (const [key, item] of fresh) if (!used.has(key)) { if (isError(item)) stillErrored++; merged.push(item); }
  return { merged, fixed, stillErrored };
}
