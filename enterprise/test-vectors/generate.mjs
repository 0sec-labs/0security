#!/usr/bin/env node
// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Regenerates license-vectors.json, the contract every license checker must pass (this repo's
// enterprise/src/license.ts and the closed entitlements package, which copies the file).
//   node enterprise/test-vectors/generate.mjs           write license-vectors.json
//   node enterprise/test-vectors/generate.mjs --check   exit 1 when the file on disk differs
// The signing key is derived from a fixed public test seed so the output is reproducible (Ed25519
// is deterministic). It trusts nothing: its public key is listed only inside the vectors file.
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { FEATURE_REGISTRY } from "../tools/feature-registry.mjs";
import { buildV2Payload } from "../tools/license-lib.mjs";

const out = fileURLToPath(new URL("./license-vectors.json", import.meta.url));
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const seed = Buffer.alloc(32, 7);
const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
const pubB64 = createPublicKey(priv).export({ type: "spki", format: "der" }).toString("base64");

const NOW = "2027-01-15T12:00:00Z";
const day = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().replace(/\.\d+Z$/, "Z");

const mint = (payload, key = priv) => {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, key).toString("base64url")}`;
};
const v1 = (over = {}) => ({ v: 1, id: "lic_v1", customer: "Vector Customer", seats: 25, features: ["findings-server", "rbac"], issuedAt: "2026-12-01T00:00:00Z", expires: "2027-12-01T00:00:00Z", kid: "t1", ...over });
const v2 = (over = {}) => ({
  v: 2, id: "lic_v2", customer: "Vector Customer", plan: "team", seats: 25, aud: ["cli", "hub"],
  entitlements: { "findings-server": {}, saml: {}, ha: { nodes: 3 } },
  issuedAt: "2026-12-01T00:00:00Z", nbf: "2026-12-01T00:00:00Z", expires: "2027-12-01T00:00:00Z", kid: "t1", rid: "rid_v2", ...over,
});
const ALL = FEATURE_REGISTRY.map((f) => f.name);
const ALL_AUD = ["cli", "hub", "brain", "runner"];
// A trial key: every feature, 30 days, marked trial, optionally bound to an organisation. The extension adds 30 days once.
const trial = (over = {}) => v2({ id: "lic_trial", rid: "rid_trial", plan: "trial", seats: 10, aud: ALL_AUD, entitlements: Object.fromEntries(ALL.map((n) => [n, {}])), issuedAt: NOW, nbf: NOW, expires: day(NOW, 30), trial: true, org: "vector-org", ...over });
const tamper = (token) => {
  const [p, s] = token.split(".");
  const b = Buffer.from(s, "base64url");
  b[0] ^= 1;
  return `${p}.${b.toString("base64url")}`;
};
const wrongKid = (over) => v2({ kid: "nope", ...over });
// Tenant binding (#3775): a token the issuing tool builds today, bound to one organisation or hub tenant. Built with the
// tool's own payload builder, so the vectors and the issuer cannot drift apart.
const TENANT = "org_vector_a";
const issued = (over = {}) => buildV2Payload(
  { customer: "Vector Customer", tenant: TENANT, plan: "team", seats: 25, aud: ["cli", "hub", "runner"], entitlements: { saml: {}, "bb-runner": { repos: 20 } }, expires: "2027-12-01T00:00:00Z", rid: "rid_bound", ...over },
  { issuedAt: "2026-12-01T00:00:00Z", id: "lic_bound", kid: "t1" },
);

const cases = [
  { name: "v1 valid", token: mint(v1()), expect: { ok: true, state: "valid", reason: null, features: ["findings-server", "rbac"], unknownFeatures: [], entitlements: { "findings-server": {}, rbac: {} }, expires: "2027-12-01T00:00:00Z" } },
  { name: "v1 audience is not checked", audience: "brain", token: mint(v1()), expect: { ok: true, state: "valid", reason: null, features: ["findings-server", "rbac"] } },
  { name: "v1 expired within grace", now: "2027-12-10T00:00:00Z", token: mint(v1()), expect: { ok: true, state: "grace", reason: null, features: ["findings-server", "rbac"], graceEndsAt: "2027-12-31T00:00:00.000Z" } },
  { name: "v1 expired past grace", now: "2028-02-01T00:00:00Z", token: mint(v1()), expect: { ok: false, state: "expired", reason: null, features: ["findings-server", "rbac"] } },
  { name: "v1 unknown feature ignored", token: mint(v1({ features: ["rbac", "future-thing"] })), expect: { ok: true, state: "valid", features: ["rbac"], unknownFeatures: ["future-thing"] } },
  { name: "v2 valid", audience: "cli", token: mint(v2()), expect: { ok: true, state: "valid", reason: null, features: ["findings-server", "saml", "ha"], unknownFeatures: [], entitlements: { "findings-server": {}, saml: {}, ha: { nodes: 3 } }, expires: "2027-12-01T00:00:00Z", plan: "team", rid: "rid_v2" } },
  { name: "v2 valid without an asking component", token: mint(v2()), expect: { ok: true, state: "valid", reason: null } },
  { name: "v2 rid defaults to id", token: mint((({ rid, ...rest }) => rest)(v2())), expect: { ok: true, state: "valid", rid: "lic_v2" } },
  { name: "v2 expired within grace", now: "2027-12-10T00:00:00Z", audience: "hub", token: mint(v2()), expect: { ok: true, state: "grace", reason: null, features: ["findings-server", "saml", "ha"], graceEndsAt: "2027-12-31T00:00:00.000Z" } },
  { name: "v2 expired past grace", now: "2028-02-01T00:00:00Z", audience: "hub", token: mint(v2()), expect: { ok: false, state: "expired", reason: null } },
  { name: "v2 bad signature", token: tamper(mint(v2())), expect: { ok: false, state: "invalid", reason: "bad-signature", features: [] } },
  { name: "v2 signed by another key", token: mint(v2(), createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.alloc(32, 9)]), format: "der", type: "pkcs8" })), expect: { ok: false, state: "invalid", reason: "bad-signature" } },
  { name: "v2 wrong kid", token: mint(wrongKid()), expect: { ok: false, state: "invalid", reason: "unknown-key", features: [] } },
  { name: "v2 unknown entitlement ignored", token: mint(v2({ entitlements: { saml: {}, "future-thing": { widgets: 5 }, "from-tomorrow": { repos: 200 } } })), expect: { ok: true, state: "valid", features: ["saml"], unknownFeatures: ["future-thing", "from-tomorrow"], entitlements: { saml: {} } } },
  { name: "v2 fleet and managed-runs with limits", audience: "hub", token: mint(v2({ entitlements: { fleet: { repos: 300, seats: 50 }, "managed-runs": { runsPerMonth: 4000 } } })), expect: { ok: true, state: "valid", reason: null, features: ["fleet", "managed-runs"], unknownFeatures: [], entitlements: { fleet: { repos: 300, seats: 50 }, "managed-runs": { runsPerMonth: 4000 } } } },
  { name: "v2 brain with limits", audience: "brain", token: mint(v2({ aud: ["brain"], entitlements: { brain: { callsPerDay: 1000, callsPerWindow: 60, brainCallsPerMonth: 20000, maxBodyBytes: 1048576, nextMoveMaxBodyBytes: 65536 } } })), expect: { ok: true, state: "valid", features: ["brain"], unknownFeatures: [], entitlements: { brain: { callsPerDay: 1000, callsPerWindow: 60, brainCallsPerMonth: 20000, maxBodyBytes: 1048576, nextMoveMaxBodyBytes: 65536 } } } },
  { name: "v2 every registry name is granted", audience: "hub", token: mint(v2({ aud: ["cli", "hub", "brain", "runner"], entitlements: Object.fromEntries(FEATURE_REGISTRY.map((f) => [f.name, {}])) })), expect: { ok: true, state: "valid", features: FEATURE_REGISTRY.map((f) => f.name), unknownFeatures: [] } },
  { name: "v2 new names ignored next to an unknown one", audience: "hub", token: mint(v2({ entitlements: { "org-audit": {}, "ticket-sync": { ticketSyncsPerMonth: 500 }, "future-thing": {} } })), expect: { ok: true, state: "valid", features: ["org-audit", "ticket-sync"], unknownFeatures: ["future-thing"], entitlements: { "org-audit": {}, "ticket-sync": { ticketSyncsPerMonth: 500 } } } },
  { name: "v1 with a new name", token: mint(v1({ features: ["saml", "fleet", "nope"] })), expect: { ok: true, state: "valid", features: ["saml", "fleet"], unknownFeatures: ["nope"] } },
  { name: "trial valid with every feature", audience: "hub", token: mint(trial()), expect: { ok: true, state: "valid", reason: null, features: ALL, unknownFeatures: [], expires: day(NOW, 30), plan: "trial", rid: "rid_trial" } },
  { name: "trial on the last day", now: day(NOW, 29), token: mint(trial()), expect: { ok: true, state: "valid", features: ALL } },
  { name: "trial expired within grace keeps working", now: day(NOW, 40), token: mint(trial()), expect: { ok: true, state: "grace", features: ALL, graceEndsAt: new Date(Date.parse(day(NOW, 60))).toISOString() } },
  { name: "trial expired past grace", now: day(NOW, 61), token: mint(trial()), expect: { ok: false, state: "expired", features: ALL } },
  { name: "trial extended once is valid for 60 days in all", now: day(NOW, 45), token: mint(trial({ expires: day(NOW, 60), trialExtension: { reason: "security review slipped", at: day(NOW, 25) } })), expect: { ok: true, state: "valid", features: ALL, expires: day(NOW, 60) } },
  { name: "trial fields this build does not know are ignored", token: mint(trial({ trialCohort: "spring", trialExtension: "not an object", org: 42, futureTrialField: { a: 1 } })), expect: { ok: true, state: "valid", features: ALL, unknownFeatures: [] } },
  { name: "v2 audience mismatch", audience: "brain", token: mint(v2()), expect: { ok: false, state: "invalid", reason: "audience-mismatch", features: [] } },
  { name: "v2 nbf in the future", token: mint(v2({ nbf: day(NOW, 10) })), expect: { ok: false, state: "invalid", reason: "not-yet-valid", features: [] } },
  { name: "v2 nbf reached", now: day(NOW, 10), token: mint(v2({ nbf: day(NOW, 10), expires: day(NOW, 400) })), expect: { ok: true, state: "valid" } },
  { name: "v2 negative limit is malformed", token: mint(v2({ entitlements: { saml: { repos: -1 } } })), expect: { ok: false, state: "invalid", reason: "malformed" } },
  { name: "v2 empty audience is malformed", token: mint(v2({ aud: [] })), expect: { ok: false, state: "invalid", reason: "malformed" } },
  { name: "unsupported version", token: mint({ ...v2(), v: 3 }), expect: { ok: false, state: "invalid", reason: "unsupported-version" } },
  // v2 tenant binding. `tenant` on a case is the organisation or hub tenant asking; `expect.tenant` is the token's binding (or null).
  { name: "v2 bound token for its own tenant", audience: "hub", tenant: TENANT, token: mint(issued()), expect: { ok: true, state: "valid", reason: null, features: ["saml", "bb-runner"], entitlements: { saml: {}, "bb-runner": { repos: 20 } }, rid: "rid_bound", tenant: TENANT, binding: "bound" } },
  { name: "v2 bound token for another tenant is refused", audience: "hub", tenant: "org_vector_b", token: mint(issued()), expect: { ok: false, state: "invalid", reason: "tenant-mismatch", features: [], binding: null } },
  { name: "v2 bound token is refused by another tenant also in grace", now: "2027-12-10T00:00:00Z", audience: "runner", tenant: "org_vector_b", token: mint(issued()), expect: { ok: false, state: "invalid", reason: "tenant-mismatch" } },
  { name: "v2 bound token without an asking tenant reports the binding", audience: "cli", token: mint(issued()), expect: { ok: true, state: "valid", reason: null, tenant: TENANT, binding: "bound" } },
  { name: "v2 bound token expired past grace", now: "2028-02-01T00:00:00Z", tenant: TENANT, token: mint(issued()), expect: { ok: false, state: "expired", reason: null, tenant: TENANT, binding: "bound" } },
  { name: "v2 unbound token stays valid with a warning", audience: "hub", tenant: TENANT, token: mint(v2()), expect: { ok: true, state: "valid", reason: null, tenant: null, binding: "unbound" } },
  { name: "v2 unbound token expires like any other", now: "2028-02-01T00:00:00Z", tenant: TENANT, token: mint(v2()), expect: { ok: false, state: "expired", reason: null, binding: "unbound" } },
  { name: "v2 tenant is compared exactly", audience: "hub", tenant: "ORG_VECTOR_A", token: mint(issued()), expect: { ok: false, state: "invalid", reason: "tenant-mismatch" } },
  { name: "v2 empty tenant is malformed", token: mint(v2({ tenant: "" })), expect: { ok: false, state: "invalid", reason: "malformed" } },
  { name: "v2 non-string tenant is malformed", token: mint(v2({ tenant: 42 })), expect: { ok: false, state: "invalid", reason: "malformed" } },
  { name: "v2 bound trial key", audience: "hub", tenant: TENANT, token: mint(trial({ tenant: TENANT })), expect: { ok: true, state: "valid", features: ALL, plan: "trial", tenant: TENANT, binding: "bound" } },
  { name: "v1 carries no binding and is not compared", tenant: TENANT, token: mint(v1()), expect: { ok: true, state: "valid", reason: null, tenant: null, binding: null } },
];

const doc = {
  description: "License token vectors. A checker passes when, for every case, verifying `token` at `now` (default defaultNow) against `keys`, with `audience` and `tenant` (the organisation or hub tenant asking) when present, yields every field listed in `expect` (deep equality per field). `known` is the entitlement list the checker is built with and `registry` the full feature registry (name, label, gates, honouredBy, limits) both implementations must carry unchanged; any other name must land in unknownFeatures and be otherwise ignored. `expect.tenant` is the token's tenant binding (null when it names none) and `expect.binding` is bound, unbound (a v2 token issued before binding, valid until it expires, with a warning) or null (no genuine v2 token); a v2 token bound to another tenant than the one asking is refused with tenant-mismatch. Regenerate with node enterprise/test-vectors/generate.mjs; the key is a public test seed and signs nothing real.",
  defaultNow: NOW,
  keys: { t1: pubB64 },
  known: FEATURE_REGISTRY.map((f) => f.name),
  registry: FEATURE_REGISTRY,
  cases: cases.map((c) => ({ ...c, now: c.now ?? NOW })),
};
const text = `${JSON.stringify(doc, null, 2)}\n`;
if (process.argv.includes("--check")) {
  let disk = "";
  try { disk = readFileSync(out, "utf8"); } catch {}
  if (disk !== text) {
    console.error("license-vectors.json is stale; run node enterprise/test-vectors/generate.mjs");
    process.exit(1);
  }
} else {
  writeFileSync(out, text);
  console.log(`wrote ${out} (${cases.length} cases)`);
}
