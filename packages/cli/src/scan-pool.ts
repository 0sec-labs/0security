export const MAX_PARALLEL_PASSES = 3;

/** Run `count` tasks, at most `limit` at a time, in order of index. */
export async function inPool<T>(count: number, limit: number, task: (index: number) => Promise<T>): Promise<T[]> {
  const results: T[] = new Array(count);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, count) }, async () => {
    while (next < count) { const index = next++; results[index] = await task(index); }
  }));
  return results;
}
