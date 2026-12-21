// Live updates across server replicas (docs/design/ha-server.md, Phase 5 "Event fan-out"). With a shared database a
// change made on one replica (a Sentinel run or turn, a findings record write, an automation or report change, a Thread
// opened, saved, taken over or closed) is sent to the other replicas as a small notice. Each replica then tells the
// browsers it serves, through the team event stream, to read again; for findings it first pulls the record into its read copy. Clients keep polling as the
// fallback, so a lost notice costs only latency. One server does none of this.
import type { ChangeFeed, ChangeNotice, FindingsRecordStore, SentinelDataStore } from "@0/engine/storage";
import type { CollaborationChangeKind, CollaborationService } from "./collaboration.js";
import type { FindingsRecordSync } from "./findings-record-sync.js";

/** Notices for the same item within this window are sent once. */
const COALESCE_MS = 200;

/** Sends notices to the feed and to this replica's browsers, at most once per item per window. */
export class ChangeNotifier {
  readonly #pending = new Map<string, ChangeNotice>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly feed: ChangeFeed, private readonly local: () => CollaborationService | undefined, private readonly windowMs = COALESCE_MS) {}
  /** `conversation` with a Thread id: a Thread this replica runs was opened, saved, taken over or closed. */
  notify(kind: "sentinel" | "findings" | "conversation", id = "*"): void {
    this.#pending.set(`${kind}:${id}`, { kind, id });
    this.#timer ??= setTimeout(() => this.flush(), this.windowMs);
    this.#timer.unref?.();
  }
  /** Send what is waiting now (tests and shutdown). */
  flush(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const notices = [...this.#pending.values()];
    this.#pending.clear();
    for (const notice of notices) {
      this.feed.publish(notice);
      try { this.local()?.notifyChanged(notice.kind as CollaborationChangeKind, notice.id, { fromReplica: true }); } catch { /* not a team workspace */ }
    }
  }
}

/** Sentinel store methods that change what the Sentinel pages show. */
const SENTINEL_WRITES = new Set([
  "create", "update", "setStatus", "acknowledge", "setHomeMission", "delete", "createActivation", "recordSkippedTurn", "reserveTurn", "recordUserTurn",
  "updateTurn", "noteTurnResult", "updateActivation", "putFile", "deleteFile", "createTrigger", "updateTrigger", "requestCheck", "deleteTrigger",
  "deleteTriggersForAutomation", "claimTrigger", "releaseTrigger", "interruptOwnedBy",
]);

/** The shared Sentinel store, telling the other replicas after every write that went through. */
export function notifyingSentinelStore(store: SentinelDataStore, notifier: ChangeNotifier): SentinelDataStore {
  return new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      if (typeof property !== "string" || !SENTINEL_WRITES.has(property)) return value.bind(target);
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        void Promise.resolve(result).then(() => notifier.notify("sentinel"), () => undefined);
        return result;
      };
    },
  });
}

/** The shared findings record, telling the other replicas after a write that changed rows. */
export function notifyingFindingsRecord(store: FindingsRecordStore, notifier: ChangeNotifier): FindingsRecordStore {
  return {
    publish: async entries => { const changed = await store.publish(entries); if (changed > 0) notifier.notify("findings"); return changed; },
    pull: (cursor, limit) => store.pull(cursor, limit),
    triageFamily: async input => { const change = await store.triageFamily(input); if (change) notifier.notify("findings"); return change; },
    workflowFamily: async input => { const change = await store.workflowFamily(input); if (change) notifier.notify("findings"); return change; },
    // A transaction (upload, delete, retention, finding edit) does not say whether it changed rows, so a finished one is announced.
    transact: async fn => { const result = await store.transact(fn); notifier.notify("findings"); return result; },
    retireOrigin: async origin => { const changed = await store.retireOrigin(origin); if (changed > 0) notifier.notify("findings"); return changed; },
    close: () => store.close(),
  };
}

/**
 * Act on notices from the other replicas: pull findings into the read copy (then tell the browsers if rows arrived),
 * and pass Sentinel, automation and report changes to the browsers. `all` (the feed reconnected) does both.
 */
export function receiveChanges(feed: ChangeFeed, targets: { collaboration: () => CollaborationService | undefined; findings: () => FindingsRecordSync | undefined }): () => void {
  let pulling: Promise<void> | undefined;
  let again = false;
  const tell = (kind: CollaborationChangeKind, id: string) => { try { targets.collaboration()?.notifyChanged(kind, id, { fromReplica: true }); } catch { /* not a team workspace */ } };
  const pull = () => {
    const sync = targets.findings();
    if (!sync) return;
    if (pulling) { again = true; return; }
    pulling = (async () => {
      do {
        again = false;
        try { if (await sync.pull() > 0) tell("findings", "*"); } catch { /* the 2 second sync retries */ }
      } while (again);
    })().finally(() => { pulling = undefined; });
  };
  return feed.subscribe(notice => {
    if (notice.kind === "findings") { pull(); return; }
    if (notice.kind === "all") { pull(); for (const kind of ["sentinel", "workflow", "report", "conversation"] as const) tell(kind, "*"); return; }
    tell(notice.kind, notice.id);
  });
}
