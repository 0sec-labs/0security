import { describe, expect, it } from "vitest";
import type { AuthStateStore, CounterStore } from "@0/engine/storage";

const NOW = 1_800_000_000_000;

export function authStateContract(name: string, open: () => Promise<{ a: AuthStateStore; b: AuthStateStore; done(): Promise<void> }>): void {
  describe(`AuthStateStore contract: ${name}`, () => {
    const each = async (fn: (a: AuthStateStore, b: AuthStateStore) => Promise<void>) => { const h = await open(); try { await fn(h.a, h.b); } finally { await h.done(); } };

    it("returns what it stored until it expires", () => each(async a => {
      await a.put("oidc-pending", "s1", { nonce: "n" }, NOW + 1000, NOW);
      expect(await a.get("oidc-pending", "s1", NOW)).toMatchObject({ value: { nonce: "n" }, createdAt: NOW, expiresAt: NOW + 1000 });
      expect(await a.get("oidc-pending", "s1", NOW + 1000)).toBeNull();
    }));

    it("lets exactly one caller take an entry", () => each(async (a, b) => {
      await a.put("saml-ticket", "t1", { userId: "alex" }, NOW + 1000, NOW);
      const [x, y] = await Promise.all([a.take("saml-ticket", "t1", NOW), b.take("saml-ticket", "t1", NOW)]);
      expect([x, y].filter(Boolean)).toHaveLength(1);
      expect(await a.get("saml-ticket", "t1", NOW)).toBeNull();
    }));

    it("keeps kinds apart", () => each(async a => {
      await a.put("saml-ticket", "same", 1, NOW + 1000, NOW);
      expect(await a.get("oidc-pending", "same", NOW)).toBeNull();
    }));

    it("refuses to replace a live entry when asked to store only if absent", () => each(async (a, b) => {
      expect(await a.put("saml-cache", "as1", "v", NOW + 1000, NOW, { ifAbsent: true })).toBe(true);
      expect(await b.put("saml-cache", "as1", "w", NOW + 1000, NOW, { ifAbsent: true })).toBe(false);
      expect((await a.get("saml-cache", "as1", NOW))?.value).toBe("v");
      expect(await b.put("saml-cache", "as1", "w", NOW + 5000, NOW + 1000, { ifAbsent: true })).toBe(true);
    }));

    it("counts live entries, by field, and shares them between handles", () => each(async (a, b) => {
      await a.put("saml-pending", "r1", { client: "c1" }, NOW + 1000, NOW);
      await a.put("saml-pending", "r2", { client: "c2" }, NOW + 1000, NOW);
      await a.put("saml-pending", "r3", { client: "c1" }, NOW + 10, NOW);
      expect(await b.count("saml-pending", NOW + 20)).toBe(2);
      expect(await b.countWhere("saml-pending", "client", "c1", NOW + 20)).toBe(1);
      expect(await b.deleteExpired("saml-pending", NOW + 20)).toBe(1);
      expect(await b.delete("saml-pending", "r2")).toBe(true);
      expect(await a.count("saml-pending", NOW)).toBe(1);
      expect(await a.count("saml-pending", NOW + 1000)).toBe(0);
    }));
  });
}

export function counterContract(name: string, open: () => Promise<{ a: CounterStore; b: CounterStore; done(): Promise<void> }>): void {
  describe(`CounterStore contract: ${name}`, () => {
    const each = async (fn: (a: CounterStore, b: CounterStore) => Promise<void>) => { const h = await open(); try { await fn(h.a, h.b); } finally { await h.done(); } };

    it("updates a row and shares it between handles", () => each(async (a, b) => {
      expect(await a.get("team-login", "k")).toBeNull();
      await a.update("team-login", "k", () => ({ count: 1, windowEnd: NOW, lockedUntil: 0 }));
      expect(await b.get("team-login", "k")).toEqual({ count: 1, windowEnd: NOW, lockedUntil: 0 });
      await b.update("team-login", "k", () => null);
      expect(await a.get("team-login", "k")).toBeNull();
    }));

    it("loses no increment when two handles count at once", () => each(async (a, b) => {
      const bump = (s: CounterStore) => s.update("scim-failures", "ip", row => ({ count: (row?.count ?? 0) + 1, windowEnd: NOW, lockedUntil: 0 }));
      await Promise.all(Array.from({ length: 20 }, (_, i) => bump(i % 2 ? a : b)));
      expect((await a.get("scim-failures", "ip"))?.count).toBe(20);
    }));

    it("counts rows per kind and drops ended windows", () => each(async a => {
      await a.update("team-login", "a", () => ({ count: 1, windowEnd: NOW, lockedUntil: 0 }));
      await a.update("team-login", "b", () => ({ count: 1, windowEnd: NOW + 100, lockedUntil: 0 }));
      await a.update("access-login", "a", () => ({ count: 1, windowEnd: NOW, lockedUntil: 0 }));
      expect(await a.size("team-login")).toBe(2);
      expect(await a.deleteEnded("team-login", NOW)).toBe(1);
      expect(await a.size("team-login")).toBe(1);
      expect(await a.size("access-login")).toBe(1);
      await a.clearKind("team-login");
      expect(await a.size("team-login")).toBe(0);
    }));

    it("keeps the most recently touched rows", () => each(async a => {
      for (const k of ["a", "b", "c"]) await a.update("scim-failures", k, () => ({ count: 1, windowEnd: NOW, lockedUntil: 0 }));
      await a.touch("scim-failures", "a", 1);
      await a.touch("scim-failures", "b", 2);
      await a.touch("scim-failures", "c", 3);
      await a.touch("scim-failures", "a", 4);
      expect(await a.trimOldest("scim-failures", 2)).toBe(1);
      expect(await a.get("scim-failures", "b")).toBeNull();
      expect(await a.get("scim-failures", "a")).not.toBeNull();
      expect(await a.get("scim-failures", "c")).not.toBeNull();
    }));
  });
}
