/**
 * Runs work one item at a time, in the order it was handed in. When nothing is waiting, the item starts at once, so everything
 * before its first `await` runs synchronously, as before the stores could answer with a promise. A failure is swallowed: callers
 * catch what they care about inside the item.
 */
export class SerialWork {
  #tail: Promise<void> | undefined;
  run(work: () => unknown): void {
    const start = (): Promise<void> | undefined => {
      try { const result = work(); return result instanceof Promise ? result.then(() => undefined, () => undefined) : undefined; }
      catch { return undefined; }
    };
    const pending = this.#tail ? this.#tail.then(start) : start();
    if (!pending) return;
    const tail: Promise<void> = pending.then(() => { if (this.#tail === tail) this.#tail = undefined; });
    this.#tail = tail;
  }
  /** Resolves when everything handed in so far has finished. */
  async settled(): Promise<void> { while (this.#tail) await this.#tail; }
}

/** A sequence of steps: each `yield` hands over a store answer and gets the settled value back. */
export type Steps<R> = Generator<unknown, R, any>;
/**
 * Runs steps. A yielded promise is awaited; any other value is handed back at once, so on a store that answers at once
 * everything runs synchronously, exactly as before the stores could answer with a promise.
 */
export function drive<R>(steps: Steps<R>): R | Promise<R> {
  const advance = (result: IteratorResult<unknown, R>): R | Promise<R> => {
    while (!result.done) {
      const value = result.value;
      if (value instanceof Promise) return value.then(settled => advance(steps.next(settled)), (error: unknown) => advance(steps.throw(error)));
      result = steps.next(value);
    }
    return result.value;
  };
  return advance(steps.next());
}
