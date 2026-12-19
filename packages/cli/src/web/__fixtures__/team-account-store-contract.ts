import { describe, expect, it } from "vitest";
import type { ScimStore, TeamUserStore } from "@0/engine/storage";

export interface TeamAccountHarness {
  /** Two handles on the same storage, like two replicas. */
  open(): Promise<{ users: TeamUserStore; scim: ScimStore; done(): Promise<void> }>;
}

/** One behaviour suite for TeamUserStore + ScimStore. */
export function teamAccountStoreContract(name: string, harness: () => Promise<TeamAccountHarness>, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`Team account stores contract: ${name}`, () => {
    const each = async (fn: (a: { users: TeamUserStore; scim: ScimStore }, b: { users: TeamUserStore; scim: ScimStore }) => Promise<void>) => {
      const h = await harness();
      const a = await h.open();
      const b = await h.open();
      try { await fn(a, b); } finally { await a.done(); await b.done(); }
    };

    it("stores and lists team accounts across handles", () => each(async (a, b) => {
      await a.users.insert({ id: "ada", name: "Ada", role: "owner", passwordHash: null, oidcSub: null, source: "local" });
      expect((await b.users.get("ada"))?.name).toBe("Ada");
      expect(await b.users.count()).toBe(1);
      expect((await b.users.list())[0]?.id).toBe("ada");
    }));

    it("refuses a duplicate id or oidc subject", () => each(async a => {
      await a.users.insert({ id: "ada", name: "Ada", role: "owner", passwordHash: null, oidcSub: "sub-1", source: "oidc" });
      await expect(a.users.insert({ id: "ada", name: "Other", role: "viewer", passwordHash: null, oidcSub: null, source: "local" }))
        .rejects.toMatchObject({ name: "TeamUserConflictError", field: "id" });
      await expect(a.users.insert({ id: "bo", name: "Bo", role: "viewer", passwordHash: null, oidcSub: "sub-1", source: "oidc" }))
        .rejects.toMatchObject({ name: "TeamUserConflictError", field: "oidcSub" });
    }));

    it("updates access and profile, and shares the change", () => each(async (a, b) => {
      await a.users.insert({ id: "ada", name: "Ada", role: "owner", passwordHash: null, oidcSub: null, source: "local" });
      await a.users.updateAccess("ada", { role: "editor", roleSource: "admin" });
      expect((await b.users.get("ada"))?.role).toBe("editor");
      await a.users.updateProfile("ada", { name: "Ada Lovelace", active: false });
      expect(await b.users.get("ada")).toMatchObject({ name: "Ada Lovelace", active: false });
    }));

    it("imports only missing accounts", () => each(async a => {
      await a.users.insert({ id: "ada", name: "Ada", role: "owner", passwordHash: null, oidcSub: null, source: "file" });
      const added = await a.users.importMissing([
        { id: "ada", name: "Changed", role: "viewer", passwordHash: null, oidcSub: null, source: "file" },
        { id: "bo", name: "Bo", role: "editor", passwordHash: null, oidcSub: null, source: "file" },
      ]);
      expect(added.map(row => row.id)).toEqual(["bo"]);
      expect((await a.users.get("ada"))?.role).toBe("owner");
    }));

    it("creates, verifies and revokes a SCIM token; only a hash is enough to authenticate", () => each(async (a, b) => {
      const created = await a.scim.createToken("okta");
      expect((await b.scim.listTokens())[0]?.name).toBe("okta");
      expect(await b.scim.verifyToken(created.token)).toMatchObject({ id: created.record.id, name: "okta" });
      await a.scim.revokeToken(created.record.id);
      expect(await b.scim.verifyToken(created.token)).toBeNull();
    }));

    it("saves and shares SCIM groups, including member lists", () => each(async (a, b) => {
      const group = await a.scim.saveGroup({ displayName: "sec-admins", externalId: "g1", memberIds: ["ada", "bo"] });
      expect(await b.scim.groupNameTaken("SEC-ADMINS")).toBe(true);
      expect((await b.scim.getGroup(group.id))?.memberIds).toEqual(["ada", "bo"]);
      expect(await a.scim.deleteGroup(group.id)).toBe(true);
      expect(await b.scim.getGroup(group.id)).toBeNull();
    }));
  });
}
