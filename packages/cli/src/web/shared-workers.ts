// The queue panel's worker list across server replicas (docs/design/ha-server.md, Phase 4 "Workers"). Each replica
// publishes the workers its own database records to the shared list every few seconds; the dashboard lists every
// replica's workers from there. One server never configures this and reads its own database as before.
import type { SharedWorkerRow, SharedWorkerStore } from "@0/engine/storage";

type WorkerList = Pick<SharedWorkerStore, "publish" | "withdraw" | "list">;

let configured: WorkerList | undefined;

/** Read workers from the shared list (server replicas with a shared database), or locally again with undefined. */
export function configureSharedWorkers(store: WorkerList | undefined): void { configured = store; }

/** Every replica's workers, newest heartbeat first, or undefined when this server reads its own database. */
export async function sharedWorkerRows(limit: number): Promise<SharedWorkerRow[] | undefined> {
  return configured ? configured.list(limit) : undefined;
}

export interface WorkerPublisherOptions {
  store: WorkerList;
  /** This replica's id; its rows in the shared list carry it. */
  replica: string;
  /** This replica's own worker rows, newest heartbeat first. */
  read: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  everyMs?: number;
  onError?: (error: unknown) => void;
}

/** Publishes this replica's workers to the shared list on a timer. */
export class WorkerPublisher {
  readonly #options: WorkerPublisherOptions;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;
  constructor(options: WorkerPublisherOptions) { this.#options = options; }

  /** One publish; a publish still running is joined rather than doubled. */
  publish(): Promise<void> {
    this.#running ??= (async () => {
      try { await this.#options.store.publish(this.#options.replica, await this.#options.read()); }
      catch (error) { this.#options.onError?.(error); }
      finally { this.#running = undefined; }
    })();
    return this.#running;
  }

  start(): void {
    if (this.#timer) return;
    void this.publish();
    this.#timer = setInterval(() => void this.publish(), this.#options.everyMs ?? 5_000);
    this.#timer.unref?.();
  }

  /** Stop publishing and take this replica's rows out of the list. */
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#running;
    await this.#options.store.withdraw(this.#options.replica).catch(error => this.#options.onError?.(error));
  }
}
