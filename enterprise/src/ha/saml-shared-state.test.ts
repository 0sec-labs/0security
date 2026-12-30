// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// SAML sign-in started on one replica and finished on another, and replay refused across replicas.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { SamlError, SamlServiceProvider, parseIdpMetadata } from "../saml/index.js";
import { TestIdp, readAuthnRequest } from "../saml/idp.testkit.js";
import { HA_DATABASE_URL_ENV, parseHaDatabaseConfig } from "./config.js";
import { runMigrations } from "./migrate.js";
import { PostgresAuthStateStore } from "./postgres-auth-state.js";
import { createHaPool, setHaSchema } from "./postgres.js";

const idp = new TestIdp();
const URL_UNDER_TEST = process.env.ZERO_TEST_POSTGRES_URL;

const reason = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (error) { return error instanceof SamlError ? error.reason : "non-saml:" + String(error); }
  return "accepted";
};

describe.skipIf(!URL_UNDER_TEST)("SAML across replicas on Postgres (needs ZERO_TEST_POSTGRES_URL)", () => {
  const config = URL_UNDER_TEST ? parseHaDatabaseConfig({ [HA_DATABASE_URL_ENV]: URL_UNDER_TEST })! : (null as never);
  const schemas: string[] = [];
  const pools: Array<ReturnType<typeof createHaPool>> = [];
  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end();
    for (const schema of schemas.splice(0)) await setHaSchema(config, schema, "drop");
  });

  async function replicas(): Promise<[SamlServiceProvider, SamlServiceProvider]> {
    const schema = "t_" + randomBytes(6).toString("hex");
    schemas.push(schema);
    await setHaSchema(config, schema, "create");
    const a = createHaPool(config, { schema, max: 4 });
    const b = createHaPool(config, { schema, max: 4 });
    pools.push(a, b);
    await runMigrations(a);
    const settings = { ...idp.sp, idp: parseIdpMetadata(idp.metadataXml()) };
    return [
      new SamlServiceProvider(settings, { state: new PostgresAuthStateStore(a) }),
      new SamlServiceProvider(settings, { state: new PostgresAuthStateStore(b) }),
    ];
  }

  it("finishes on the other replica a sign-in that began on the first", async () => {
    const [a, b] = await replicas();
    const { url, relayState } = await a.begin("browser-1");
    const request = await readAuthnRequest(url);
    const result = await b.consume({ SAMLResponse: TestIdp.encode(idp.response({ requestId: request.id })), RelayState: relayState });
    expect(result.binding).toBe("browser-1");
    expect(result.identity.nameId).toBe("alex@corp.test");
  });

  it("spends the RelayState once across replicas", async () => {
    const [a, b] = await replicas();
    const { url, relayState } = await a.begin("browser-1");
    const request = await readAuthnRequest(url);
    const body = { SAMLResponse: TestIdp.encode(idp.response({ requestId: request.id })), RelayState: relayState };
    expect((await b.consume(body)).identity.nameId).toBe("alex@corp.test");
    expect(await reason(a.consume(body))).toBe("unknown-relay-state");
  });

  it("refuses on the other replica an assertion the first already accepted", async () => {
    const [a, b] = await replicas();
    const first = await a.begin("browser-1");
    const firstRequest = await readAuthnRequest(first.url);
    expect((await a.consume({ SAMLResponse: TestIdp.encode(idp.response({ requestId: firstRequest.id, assertionId: "_shared-assertion" })), RelayState: first.relayState })).identity.assertionId).toBe("_shared-assertion");
    const second = await b.begin("browser-2");
    const secondRequest = await readAuthnRequest(second.url);
    expect(await reason(b.consume({ SAMLResponse: TestIdp.encode(idp.response({ requestId: secondRequest.id, assertionId: "_shared-assertion" })), RelayState: second.relayState }))).toBe("verification");
  });

  it("still refuses a response for a sign-in nobody started", async () => {
    const [, b] = await replicas();
    expect(await reason(b.consume({ SAMLResponse: TestIdp.encode(idp.response({ requestId: "_none" })), RelayState: "x".repeat(32) }))).toBe("unknown-relay-state");
  });
});
