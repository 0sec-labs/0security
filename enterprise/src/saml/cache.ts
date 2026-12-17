// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
import type { CacheItem, CacheProvider } from "@node-saml/node-saml";
import { SamlError } from "./errors.js";

const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** The part of a shared sign-in state store this cache uses. A Postgres store matches it. */
export interface SharedStateCache {
  put(kind: "saml-cache", key: string, value: unknown, expiresAt: number, now: number, options?: { ifAbsent?: boolean }): Promise<boolean>;
  get(kind: "saml-cache", key: string, now: number): Promise<{ value: unknown; createdAt: number } | null>;
  take(kind: "saml-cache", key: string, now: number): Promise<{ value: unknown } | null>;
  delete(kind: "saml-cache", key: string): Promise<boolean>;
  count(kind: "saml-cache", now: number): Promise<number>;
  deleteExpired(kind: "saml-cache", now: number): Promise<number>;
}

/**
 * In-memory store for outstanding request ids and for the ids of assertions already accepted.
 * Bounded, so an anonymous visitor cannot grow it without limit. It lives in one process; a restart
 * forgets it, which is safe because every entry also expires on its own clock.
 */
export class BoundedCache implements CacheProvider {
  private readonly entries = new Map<string, { value: string; createdAt: number; expiresAt: number }>();
  constructor(private readonly capacity: number, private readonly now: () => number = Date.now) {}

  private prune(): void {
    const t = this.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= t) this.entries.delete(key);
  }

  private live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= this.now()) { this.entries.delete(key); return undefined; }
    return entry;
  }

  private store(key: string, value: string, expiresAt: number): CacheItem {
    if (this.entries.size >= this.capacity) this.prune();
    if (this.entries.size >= this.capacity) throw new SamlError("pending-full", "Too many pending sign-ins.", 429);
    const entry = { value, createdAt: this.now(), expiresAt };
    this.entries.set(key, entry);
    return { value, createdAt: entry.createdAt };
  }

  async saveAsync(key: string, value: string): Promise<CacheItem | null> {
    if (this.live(key)) return null;
    return this.store(key, value, this.now() + DEFAULT_TTL_MS);
  }
  async getAsync(key: string): Promise<string | null> { return this.live(key)?.value ?? null; }
  async removeAsync(key: string | null): Promise<string | null> {
    if (key === null) return null;
    const entry = this.live(key); this.entries.delete(key); return entry?.value ?? null;
  }
  async consumeAsync(key: string): Promise<string | null> { return this.removeAsync(key); }
  async saveIfAbsentAsync(key: string, value: string, expiresAtMs: number): Promise<boolean> {
    if (this.live(key)) return false;
    this.store(key, value, expiresAtMs);
    return true;
  }
  get size(): number { return this.entries.size; }
}

/**
 * The same cache contract on a shared store, so request ids and accepted assertion ids are seen by every replica.
 * The capacity check counts, then writes, so parallel writes can pass it by the number of writers in flight.
 */
export class SharedBoundedCache implements CacheProvider {
  constructor(private readonly store: SharedStateCache, private readonly capacity: number, private readonly now: () => number = Date.now) {}

  private async storeEntry(key: string, value: string, expiresAt: number): Promise<CacheItem> {
    const t = this.now();
    if (await this.store.count("saml-cache", t) >= this.capacity) await this.store.deleteExpired("saml-cache", t);
    if (await this.store.count("saml-cache", t) >= this.capacity) throw new SamlError("pending-full", "Too many pending sign-ins.", 429);
    await this.store.put("saml-cache", key, value, expiresAt, t);
    return { value, createdAt: t };
  }

  async saveAsync(key: string, value: string): Promise<CacheItem | null> {
    if (await this.getAsync(key) !== null) return null;
    return this.storeEntry(key, value, this.now() + DEFAULT_TTL_MS);
  }
  async getAsync(key: string): Promise<string | null> {
    const row = await this.store.get("saml-cache", key, this.now());
    return row ? String(row.value) : null;
  }
  async removeAsync(key: string | null): Promise<string | null> {
    if (key === null) return null;
    const row = await this.store.take("saml-cache", key, this.now());
    return row ? String(row.value) : null;
  }
  async consumeAsync(key: string): Promise<string | null> { return this.removeAsync(key); }
  async saveIfAbsentAsync(key: string, value: string, expiresAtMs: number): Promise<boolean> {
    const t = this.now();
    if (await this.store.get("saml-cache", key, t)) return false;
    if (await this.store.count("saml-cache", t) >= this.capacity) await this.store.deleteExpired("saml-cache", t);
    if (await this.store.count("saml-cache", t) >= this.capacity) throw new SamlError("pending-full", "Too many pending sign-ins.", 429);
    return this.store.put("saml-cache", key, value, expiresAtMs, t, { ifAbsent: true });
  }
}
