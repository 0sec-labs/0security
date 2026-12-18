// SAML sign-in through TeamAuth with the real enterprise provider, on memory and on Postgres.
// The ticket from the ACS and the replay cache are shared between two TeamAuth objects only on Postgres.
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryAuthStateStore, type AuthStateStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { TeamAuth, type TeamConfig } from "./web/team-auth.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
// The signed-response helper lives with the enterprise SAML tests; load it by path so this package does not compile it.
const testkit = await import(new URL("../../../enterprise/src/saml/idp.testkit.ts", import.meta.url).href);
const TestIdp = testkit.TestIdp as new () => { metadataXml(): string; response(o: { requestId: string; assertionId?: string }): string };
const readAuthnRequest = testkit.readAuthnRequest as (url: string) => Promise<{ id: string }>;
const encodeResponse = testkit.TestIdp.encode as (xml: string) => string;

const origin = "https://0.test";
const idp = new TestIdp();
const dir = mkdtempSync(join(tmpdir(), "ha-saml-"));
const metadataFile = join(dir, "idp.xml");
writeFileSync(metadataFile, idp.metadataXml());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const config = (): TeamConfig => ({
  workspace: { id: "team", name: "Team" },
  users: [{ id: "alex", name: "Alex", role: "viewer", samlNameId: "alex@corp.test" }],
  saml: { entityId: origin + "/saml", acsUrl: origin + "/api/team/auth/saml/acs", metadataFile },
} as TeamConfig);

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

async function pgStates(): Promise<{ states: AuthStateStore[]; done(): Promise<void> }> {
  const schema = "t_" + randomBytes(6).toString("hex");
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  const restore = applyTestLicense(["ha", "saml"]);
  const handles = [await openHaSessionStore(env(), { schema }), await openHaSessionStore(env(), { schema })];
  return { states: handles.map(h => h!.state), done: async () => { for (const h of handles) await h!.store.close(); await dropTestSchema(env(), schema); restore(); } };
}

for (const name of ["memory", ...(POSTGRES_URL ? ["Postgres"] : [])]) {
  const shared = name === "Postgres";
  describe("SAML tickets on " + name, () => {
    it("completes on the other replica a SAML sign-in posted to the first, once", async () => {
      const restoreSaml = applyTestLicense(["saml", "ha"]);
      const pg = shared ? await pgStates() : null;
      try {
        const a = new TeamAuth({ origin, config: config(), ...(pg ? { state: pg.states[0] } : { state: new MemoryAuthStateStore() }) });
        const b = new TeamAuth({ origin, config: config(), ...(pg ? { state: pg.states[1] } : { state: new MemoryAuthStateStore() }) });
        const begin = await a.beginSAML();
        const relay = new URL(begin.url).searchParams.get("RelayState")!;
        const request = await readAuthnRequest(begin.url);
        const cookie = begin.setCookie.split(";")[0]!;
        const acs = await a.samlAcs({ SAMLResponse: encodeResponse(idp.response({ requestId: request.id })), RelayState: relay });
        const ticket = new URL(acs.redirect, origin).searchParams.get("ticket");
        if (shared) {
          const done = await b.samlComplete(ticket, { headers: { cookie } });
          expect(done.user.userId).toBe("alex");
        } else {
          await expect(b.samlComplete(ticket, { headers: { cookie } })).rejects.toThrow(/Invalid or expired/);
        }
        if (shared) await expect(a.samlComplete(ticket, { headers: { cookie } })).rejects.toThrow(/Invalid or expired/);
        else expect((await a.samlComplete(ticket, { headers: { cookie } })).user.userId).toBe("alex");
      } finally { await pg?.done(); restoreSaml(); }
    });

    it("refuses a replayed SAML response posted to the other replica", async () => {
      const restoreSaml = applyTestLicense(["saml", "ha"]);
      const pg = shared ? await pgStates() : null;
      try {
        const a = new TeamAuth({ origin, config: config(), ...(pg ? { state: pg.states[0] } : { state: new MemoryAuthStateStore() }) });
        const b = new TeamAuth({ origin, config: config(), ...(pg ? { state: pg.states[1] } : { state: new MemoryAuthStateStore() }) });
        const begin = await a.beginSAML();
        const relay = new URL(begin.url).searchParams.get("RelayState")!;
        const request = await readAuthnRequest(begin.url);
        const form = { SAMLResponse: encodeResponse(idp.response({ requestId: request.id })), RelayState: relay };
        await (shared ? b : a).samlAcs(form);
        await expect(a.samlAcs(form)).rejects.toThrow();
        if (!shared) expect((await b.beginSAML()).url).toContain("RelayState");
      } finally { await pg?.done(); restoreSaml(); }
    });
  });
}
