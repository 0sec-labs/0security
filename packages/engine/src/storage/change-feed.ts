// Change notices between server replicas that share one database (docs/design/ha-server.md, Phase 5 "Event fan-out").
// A replica that changes shared state publishes a small notice (a kind and an id, never the data); every other replica
// receives it and tells the browsers it serves to read again. The data itself stays in the shared tables, so a notice
// that is lost costs only latency: clients still poll. The shared database (PostgreSQL LISTEN and NOTIFY, enterprise
// feature `ha`) carries the notices between machines; the in-memory hub below does the same inside one process for tests.

/** What changed. `all` asks a receiver to read everything again, for example after its connection was lost. */
export const CHANGE_KINDS = ["findings", "sentinel", "workflow", "report", "conversation", "all"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface ChangeNotice {
  kind: ChangeKind;
  /** The changed item, or `*` for any item of the kind. At most 160 characters. */
  id: string;
}

export interface ChangeFeed {
  /** Tell the other replicas. Never throws and never waits: a lost notice is covered by polling. */
  publish(notice: ChangeNotice): void;
  /** Notices from other replicas, never this one's own. Returns the unsubscribe. */
  subscribe(listener: (notice: ChangeNotice) => void): () => void;
}

/** A notice as it arrives from outside: checked, or null when it is not one. */
export function parseChangeNotice(value: unknown): ChangeNotice | null {
  if (!value || typeof value !== "object") return null;
  const { kind, id } = value as Record<string, unknown>;
  if (typeof kind !== "string" || !(CHANGE_KINDS as readonly string[]).includes(kind)) return null;
  if (typeof id !== "string" || !id || id.length > 160) return null;
  return { kind: kind as ChangeKind, id };
}

/** Feeds that reach each other inside one process. Each `feed()` is one replica. */
export class MemoryChangeHub {
  readonly #feeds = new Set<Set<(notice: ChangeNotice) => void>>();
  feed(): ChangeFeed {
    const listeners = new Set<(notice: ChangeNotice) => void>();
    this.#feeds.add(listeners);
    return {
      publish: notice => {
        const checked = parseChangeNotice(notice);
        if (!checked) return;
        for (const other of this.#feeds) {
          if (other === listeners) continue;
          for (const listener of other) queueMicrotask(() => { try { listener({ ...checked }); } catch { /* one listener cannot stop the others */ } });
        }
      },
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
  }
}
