import { createHash } from "node:crypto";

/** Short-lived sign-in state: OIDC pending sign-ins, SAML RelayState, SAML tickets, SAML request ids and accepted assertion ids. */
export type AuthStateKind = "oidc-pending" | "saml-pending" | "saml-ticket" | "saml-cache";

export interface AuthStateEntry {
  value: unknown;
  createdAt: number;
  expiresAt: number;
}

export interface AuthStateStore {
  /** Store an entry. With `ifAbsent`, a live entry under the same key is kept and the call returns false. */
  put(kind: AuthStateKind, key: string, value: unknown, expiresAt: number, now: number, options?: { ifAbsent?: boolean }): Promise<boolean>;
  get(kind: AuthStateKind, key: string, now: number): Promise<AuthStateEntry | null>;
  /** Read and remove in one step, so two replicas cannot both spend the same entry. */
  take(kind: AuthStateKind, key: string, now: number): Promise<AuthStateEntry | null>;
  delete(kind: AuthStateKind, key: string): Promise<boolean>;
  /** Live entries of one kind. */
  count(kind: AuthStateKind, now: number): Promise<number>;
  /** Live entries of one kind whose value has `field` equal to `match`. */
  countWhere(kind: AuthStateKind, field: string, match: string, now: number): Promise<number>;
  deleteExpired(kind: AuthStateKind, now: number): Promise<number>;
  close(): Promise<void>;
}

/** Counters that guard sign-in, SCIM and the webhook routes: attempts per client or route in a window, with a lock-out time. */
export type CounterKind = "team-login" | "access-login" | "access-login-global" | "scim-failures" | "webhook-source" | "webhook-global";

export interface CounterRow {
  count: number;
  /** Epoch milliseconds. Meaning depends on the counter: window end, last seen. */
  windowEnd: number;
  lockedUntil: number;
}

export interface CounterStore {
  get(kind: CounterKind, key: string): Promise<CounterRow | null>;
  /**
   * Read, change and write one row while no other replica can change it. `change` gets the stored row, or null.
   * Returning null deletes the row. Returns the row as stored afterwards.
   */
  update(kind: CounterKind, key: string, change: (row: CounterRow | null) => CounterRow | null): Promise<CounterRow | null>;
  /** Number of rows of one kind. */
  size(kind: CounterKind): Promise<number>;
  /** Drop rows of one kind whose window ended at or before `before`. Returns how many were removed. */
  deleteEnded(kind: CounterKind, before: number): Promise<number>;
  clearKind(kind: CounterKind): Promise<void>;
  /** Record that a row was used at `at`, for least-recently-used eviction. */
  touch(kind: CounterKind, key: string, at: number): Promise<void>;
  /** Keep the `keep` most recently touched rows of one kind. Returns how many were removed. */
  trimOldest(kind: CounterKind, keep: number): Promise<number>;
  close(): Promise<void>;
}

/** Keys are stored hashed, like session cookies, so a database copy does not hand out usable state or tickets. */
export function authStateKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export class MemoryAuthStateStore implements AuthStateStore {
  readonly #rows = new Map<string, AuthStateEntry>();
  readonly #id = (kind: AuthStateKind, key: string) => `${kind}:${authStateKey(key)}`;

  #live(id: string, now: number): AuthStateEntry | undefined {
    const row = this.#rows.get(id);
    if (row && row.expiresAt <= now) { this.#rows.delete(id); return undefined; }
    return row;
  }

  async put(kind: AuthStateKind, key: string, value: unknown, expiresAt: number, now: number, options: { ifAbsent?: boolean } = {}): Promise<boolean> {
    const id = this.#id(kind, key);
    if (options.ifAbsent && this.#live(id, now)) return false;
    this.#rows.set(id, { value: structuredClone(value), createdAt: now, expiresAt });
    return true;
  }

  async get(kind: AuthStateKind, key: string, now: number): Promise<AuthStateEntry | null> {
    const row = this.#live(this.#id(kind, key), now);
    return row ? { ...row, value: structuredClone(row.value) } : null;
  }

  async take(kind: AuthStateKind, key: string, now: number): Promise<AuthStateEntry | null> {
    const id = this.#id(kind, key);
    const row = this.#live(id, now);
    this.#rows.delete(id);
    return row ? { ...row, value: structuredClone(row.value) } : null;
  }

  async delete(kind: AuthStateKind, key: string): Promise<boolean> {
    return this.#rows.delete(this.#id(kind, key));
  }

  #entries(kind: AuthStateKind, now: number): AuthStateEntry[] {
    const prefix = `${kind}:`;
    const out: AuthStateEntry[] = [];
    for (const [id, row] of this.#rows) {
      if (!id.startsWith(prefix)) continue;
      if (row.expiresAt <= now) continue;
      out.push(row);
    }
    return out;
  }

  async count(kind: AuthStateKind, now: number): Promise<number> { return this.#entries(kind, now).length; }

  async countWhere(kind: AuthStateKind, field: string, match: string, now: number): Promise<number> {
    return this.#entries(kind, now).filter(row => (row.value as Record<string, unknown> | null)?.[field] === match).length;
  }

  async deleteExpired(kind: AuthStateKind, now: number): Promise<number> {
    const prefix = `${kind}:`;
    let removed = 0;
    for (const [id, row] of this.#rows) if (id.startsWith(prefix) && row.expiresAt <= now) { this.#rows.delete(id); removed++; }
    return removed;
  }

  async close(): Promise<void> { this.#rows.clear(); }
}

export class MemoryCounterStore implements CounterStore {
  readonly #rows = new Map<string, CounterRow>();
  readonly #touched = new Map<string, number>();

  async get(kind: CounterKind, key: string): Promise<CounterRow | null> {
    const row = this.#rows.get(`${kind}:${key}`);
    return row ? { ...row } : null;
  }

  async update(kind: CounterKind, key: string, change: (row: CounterRow | null) => CounterRow | null): Promise<CounterRow | null> {
    const id = `${kind}:${key}`;
    const current = this.#rows.get(id);
    const next = change(current ? { ...current } : null);
    if (next === null) { this.#rows.delete(id); return null; }
    this.#rows.set(id, { ...next });
    return { ...next };
  }

  async size(kind: CounterKind): Promise<number> {
    let n = 0;
    for (const id of this.#rows.keys()) if (id.startsWith(`${kind}:`)) n++;
    return n;
  }

  async deleteEnded(kind: CounterKind, before: number): Promise<number> {
    let n = 0;
    for (const [id, row] of this.#rows) if (id.startsWith(`${kind}:`) && row.windowEnd <= before) { this.#rows.delete(id); n++; }
    return n;
  }

  async clearKind(kind: CounterKind): Promise<void> {
    for (const id of [...this.#rows.keys()]) if (id.startsWith(`${kind}:`)) this.#rows.delete(id);
  }

  async touch(kind: CounterKind, key: string, at: number): Promise<void> {
    const id = `${kind}:${key}`;
    this.#touched.delete(id); this.#touched.set(id, at);
  }

  async trimOldest(kind: CounterKind, keep: number): Promise<number> {
    const ids = [...this.#rows.keys()].filter(id => id.startsWith(`${kind}:`));
    // Rows never touched count as oldest, in insertion order.
    const order = [...this.#touched.keys()].filter(id => ids.includes(id));
    const untouched = ids.filter(id => !this.#touched.has(id));
    const ranked = [...untouched, ...order];
    const drop = ranked.slice(0, Math.max(0, ranked.length - keep));
    for (const id of drop) { this.#rows.delete(id); this.#touched.delete(id); }
    return drop.length;
  }

  async close(): Promise<void> { this.#rows.clear(); this.#touched.clear(); }
}
