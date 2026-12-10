/**
 * Runs a list of tasks with at most `width` in flight and hands each result over in list order, whatever order they finish in.
 * Workers take tasks in list order; `stopping` is checked before each new task is taken, so a stop or a spent budget ends scheduling
 * while tasks already started finish. The first error stops scheduling too, waits for the running tasks, and is then rethrown.
 */

export interface OrderedPoolOptions<R> {
  width: number;
  /** Checked before each task is taken; true stops scheduling. */
  stopping?: () => boolean;
  /** Runs the first task alone before the others start (a first run that probes the setup). */
  serialFirst?: boolean;
  /** Called once per finished task, in list order. */
  onResult?: (result: R, index: number) => void;
}
export interface OrderedPoolResult<R> {
  /** By task index; undefined for a task that never ran. */
  results: (R | undefined)[];
  /** Tasks that were started. */
  started: number;
  /** True when scheduling stopped before every task was started. */
  halted: boolean;
}

export async function runOrdered<T, R>(tasks: readonly T[], run: (task: T, index: number) => Promise<R>, options: OrderedPoolOptions<R>): Promise<OrderedPoolResult<R>> {
  const results: (R | undefined)[] = new Array(tasks.length).fill(undefined);
  const done: boolean[] = new Array(tasks.length).fill(false);
  let next = 0; let emitted = 0; let halted = false; let failure: { error: unknown } | undefined;
  const flush = (): void => { while (emitted < tasks.length && done[emitted]) { options.onResult?.(results[emitted] as R, emitted); emitted++; } };
  const take = (): number | undefined => {
    if (next >= tasks.length) return undefined;
    if (failure || halted || options.stopping?.()) { halted = true; return undefined; }
    return next++;
  };
  const one = async (index: number): Promise<void> => {
    try { results[index] = await run(tasks[index]!, index); done[index] = true; flush(); }
    catch (error) { if (!failure) failure = { error }; halted = true; }
  };
  const worker = async (): Promise<void> => { for (let index = take(); index !== undefined; index = take()) await one(index); };
  if (options.serialFirst) { const first = take(); if (first !== undefined) await one(first); }
  const width = Math.max(1, Math.min(Math.floor(options.width) || 1, Math.max(1, tasks.length - next)));
  await Promise.all(Array.from({ length: width }, () => worker()));
  if (failure) throw failure.error;
  return { results, started: next, halted: halted && next < tasks.length };
}
