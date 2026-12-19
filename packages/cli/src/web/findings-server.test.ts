import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listAudit, osecDB } from "@0/engine/storage";

// The license state is the only thing replaced: "full" is a valid license, "read-only" is past the grace period, "none" is no key.
const license = vi.hoisted(() => ({ mode: "none" as "full" | "read-only" | "none" }));
vi.mock("../findings-server-bridge.js", async importOriginal => {
  const original = await importOriginal<typeof import("../findings-server-bridge.js")>();
  return {
    ...original,
    hasFindingsServer: () => license.mode === "full",
    canReadFindingsServer: () => license.mode !== "none",
    findingsServerMessage: () => license.mode === "none" ? "The shared findings server needs an enterprise license. Get a key at https://0.security/enterprise/." : "Your 0security enterprise license expired. The shared findings server is read-only until you renew.",
  };
});

import { FindingsAccessTokenStore } from "./findings-access-tokens.js";
import { FindingsReadApi, handleFindingsReadRequest } from "./findings-read-api.js";
import { handleFindingsIngest } from "./findings-ingest.js";
import { handleFindingFamilyRequest } from "./finding-family-routes.js";
import { handleFindingsOrgRequest, parseFindingsOrgPath } from "./findings-org-routes.js";
import { errorStatusCode, json } from "./dashboard-http.js";
import { handleFindingsApiDelete, handleFindingsDeleteRequest, parseFindingsDeletePath, pruneFindingsServer } from "./findings-delete.js";
import { configureAudit } from "./audit.js";
import type { TeamIdentity } from "./team-auth.js";

let directory: string, dbPath: string, server: Server, base: string, store: FindingsAccessTokenStore;
/** The signed-in browser account for the delete routes; null is the single-user console. */
let account: TeamIdentity | null = null;

beforeEach(async () => {
  license.mode = "none";
  account = null;
  directory = mkdtempSync(join(tmpdir(), "0-findings-server-"));
  dbPath = join(directory, "findings.db");
  new osecDB(dbPath).close();
  store = new FindingsAccessTokenStore({ workspaceId: "w", stateDir: join(directory, "keys") });
  const read = new FindingsReadApi({ workspaceId: "w", dbPath });
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const removal = parseFindingsDeletePath(req.method ?? "GET", url.pathname);
      if (removal) { const reply = await handleFindingsDeleteRequest(url, removal, { dbPath, account, actor: "operator (browser)" }); json(res, reply.status, reply.data); return; }
      const org = parseFindingsOrgPath(url.pathname);
      if (org) { await handleFindingsOrgRequest(req, res, url, org, dbPath); return; }
      const family = /^\/api\/finding-family\/([^/]+)\/(triage|workflow)$/.exec(url.pathname);
      if (family) { await handleFindingFamilyRequest(req, res, decodeURIComponent(family[1]!), family[2] as "triage" | "workflow", dbPath, "control", undefined, { engineRequest: false, userId: "user-1" }); return; }
      const credential = await store.authenticate(req, url);
      if (!credential) throw Object.assign(new Error("A findings API key is required."), { statusCode: 401 });
      const deleted = await handleFindingsApiDelete(req.method ?? "GET", url, credential, dbPath);
      if (deleted) { json(res, deleted.status, deleted.data); return; }
      if (url.pathname === "/api/v1/findings/ingest") { const reply = await handleFindingsIngest(req, url, credential, dbPath); json(res, reply.status, reply.data); return; }
      const reply = handleFindingsReadRequest(req, url, read);
      json(res, reply?.status ?? 404, reply?.data ?? { error: "not found" });
    } catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : String(error) }); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { configureAudit(null); await new Promise(done => server.close(done)); rmSync(directory, { recursive: true, force: true }); });

const sarif = (...rules: string[]) => JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "foxguard", rules: rules.map(id => ({ id })) } }, results: rules.map((ruleId, index) => ({ ruleId, level: "error", message: { text: `problem ${ruleId}` }, locations: [{ physicalLocation: { artifactLocation: { uri: `src/${ruleId}.ts` }, region: { startLine: index + 3 } } }] })) }] });
const writeKey = async () => { license.mode = "full"; const token = (await store.create({ name: "ci-main", scopes: ["write:findings"] }, "owner")).token; return token; };
const readKey = async () => (await store.create({ name: "reader" }, "owner")).token;
const send = (path: string, token: string, body: string, method = "POST") => fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(method === "POST" ? { body } : {}) });
const get = (path: string, token: string) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });

describe("keys and scopes", () => {
  it("refuses to mint a write key without a license, and mints a read key as before", async () => {
    await expect(store.create({ name: "ci", scopes: ["write:findings"] }, "owner")).rejects.toThrow(/needs an enterprise license/);
    expect((await store.create({ name: "reader" }, "owner")).credential.scopes).toEqual(["read:findings"]);
  });
  it("lets a write key send findings and nothing else, and a read key read and nothing else", async () => {
    const write = await writeKey();
    const read = await readKey();
    expect((await send("/api/v1/findings/ingest?repo=acme/api", read, sarif("R1"))).status).toBe(403);
    expect((await get("/api/v1/findings", write)).status).toBe(403);
    expect((await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1"))).status).toBe(201);
    expect((await get("/api/v1/findings", read)).status).toBe(200);
  });
});

describe("license gating", () => {
  it("answers 'needs an enterprise license' without a key and stores nothing", async () => {
    const write = await writeKey();
    license.mode = "none";
    const reply = await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1"));
    expect(reply.status).toBe(403);
    expect((await reply.json() as { error: string }).error).toMatch(/needs an enterprise license/);
    const db = new osecDB(dbPath, { readOnly: true });
    try { expect(db.listOrgFindings()).toEqual([]); } finally { db.close(); }
  });
  it("leaves the plain read API free, and gates repo filters and history", async () => {
    const read = await readKey();
    expect((await get("/api/v1/findings", read)).status).toBe(200);
    expect((await get("/api/v1/findings?repo=acme/api", read)).status).toBe(403);
    expect((await get("/api/v1/findings/fx:abc/history", read)).status).toBe(403);
  });
  it("stops ingest after expiry but keeps stored data readable", async () => {
    const write = await writeKey();
    expect((await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1"))).status).toBe(201);
    license.mode = "read-only";
    const refused = await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R2"));
    expect(refused.status).toBe(403);
    expect((await refused.json() as { error: string }).error).toMatch(/expired/);
    const read = await readKey();
    expect(((await (await get("/api/v1/findings?repo=acme/api", read)).json()) as { findings: unknown[] }).findings).toHaveLength(1);
    const overview = await (await fetch(`${base}/api/findings-server/overview`)).json() as { available: boolean; canWrite: boolean; summary: { total: number } };
    expect(overview).toMatchObject({ available: true, canWrite: false, summary: { total: 1 } });
  });
  it("tells the browser there is no license without failing", async () => {
    expect(await (await fetch(`${base}/api/findings-server/overview`)).json()).toMatchObject({ available: false });
  });
});

describe("ingest", () => {
  it("stores SARIF with repo and source labels, and is idempotent", async () => {
    const write = await writeKey();
    const first = await send("/api/v1/findings/ingest?repo=acme/api&source=nightly&commit=abc1234&ref=main", write, sarif("R1", "R2"));
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ created: 2, known: 0, alreadyImported: false, repo: "acme/api", source: "nightly", format: "sarif" });
    const again = await send("/api/v1/findings/ingest?repo=acme/api&source=nightly&commit=abc1234&ref=main", write, sarif("R1", "R2"));
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ alreadyImported: true, created: 0 });
    // A later upload with one new finding adds only that one.
    const later = await send("/api/v1/findings/ingest?repo=acme/api&source=nightly", write, sarif("R1", "R2", "R3"));
    expect(await later.json()).toMatchObject({ created: 1, known: 2 });
    const read = await readKey();
    const list = await (await get("/api/v1/findings?repo=acme/api&source=nightly", read)).json() as { findings: Array<{ repo: string; source: string }> };
    expect(list.findings).toHaveLength(3);
    expect(list.findings[0]).toMatchObject({ repo: "acme/api", source: "nightly" });
    expect(((await (await get("/api/v1/findings?repo=acme/other", read)).json()) as { findings: unknown[] }).findings).toHaveLength(0);
  });
  it.each(["json", "sarif"])("retains partial PR coverage for an empty %s upload", async format => {
    const coverage = { schema: 1, scope: { kind: "partial-pr" } };
    const body = JSON.stringify(format === "json" ? { findings: [], coverage }
      : { ...JSON.parse(sarif()), properties: { zeroCoverage: coverage } });
    const reply = await send("/api/v1/findings/ingest?repo=acme/api", await writeKey(), body);
    expect(reply.status).toBe(201);
    const { scanId } = await reply.json() as { scanId: string };
    const overview = await fetch(`${base}/api/findings-server/overview?repo=acme/api`);
    expect(await overview.json()).toMatchObject({
      repos: ["acme/api"], uploads: [{ id: scanId, repo: "acme/api", coverageScope: "partial-pr" }],
    });
    const other = await fetch(`${base}/api/findings-server/overview?repo=acme/other`);
    expect(await other.json()).toMatchObject({ uploads: [] });
    const db = new osecDB(dbPath);
    try {
      expect(JSON.parse(db.getScan(scanId)!.summary!)).toMatchObject({
        totalFindings: 0, ciImport: { trust: "unverified", coverageScope: "partial-pr" },
      });
    } finally {
      db.close();
    }
  });
  it("defaults the source to the key name and accepts findings JSON", async () => {
    const write = await writeKey();
    const body = JSON.stringify({ findings: [{ title: "Hardcoded key", severity: "high", templateId: "secrets", evidence: { request: "a.ts:4", response: "key=..." } }] });
    const reply = await send("/api/v1/findings/ingest?repo=acme/api", write, body);
    expect(await reply.json()).toMatchObject({ created: 1, source: "ci-main", format: "findings-json" });
  });
  it("accepts a findings rollup export, and does not let it set a triage state", async () => {
    const write = await writeKey();
    const row = (fingerprint: string, triage: string) => ({ repository: "acme/api", fingerprint, title: `Rolled up ${fingerprint}`, severity: "medium", category: "xss", status: "discovered", triage, owner: null, firstSeen: "2026-01-01T00:00:00Z", lastSeen: "2026-01-02T00:00:00Z" });
    const body = JSON.stringify({ schema: "0.findings-rollup.v1", exportedAt: "2026-01-03T00:00:00Z", findings: [row("a", "new"), row("b", "suppressed")] });
    const reply = await send("/api/v1/findings/ingest?repo=acme/api", write, body);
    expect(await reply.json()).toMatchObject({ created: 2, format: "findings-json" });
    const rows = (await (await fetch(`${base}/api/findings-server/overview`)).json() as { findings: Array<{ triageStatus: string }> }).findings;
    expect(rows.map(item => item.triageStatus)).toEqual(["new", "new"]);
  });
  it("rejects bad labels, bad JSON, wrong shapes, bad severities and too many findings", async () => {
    const write = await writeKey();
    for (const [query, body, status] of [
      ["", sarif("R1"), 400], ["?repo=nope", sarif("R1"), 400], ["?repo=a/b&commit=zz", sarif("R1"), 400],
      ["?repo=a/b", "{", 400], ["?repo=a/b", "[]", 400], ["?repo=a/b", "{}", 400],
      ["?repo=a/b", JSON.stringify({ findings: [{ title: "x", severity: "bad" }] }), 400],
      ["?repo=a/b", JSON.stringify({ findings: new Array(5001).fill({ title: "x", severity: "low" }) }), 413],
    ] as const) {
      expect((await send(`/api/v1/findings/ingest${query}`, write, body)).status, `${query} ${body.slice(0, 20)}`).toBe(status);
    }
  });
  it("refuses a body over 20 MB before storing it", async () => {
    const write = await writeKey();
    const reply = await send("/api/v1/findings/ingest?repo=a/b", write, " ".repeat(20 * 1024 * 1024 + 10)).catch(() => undefined);
    // The server may close the connection once it has refused; a status, when seen, is 413.
    if (reply) expect(reply.status).toBe(413);
    const db = new osecDB(dbPath, { readOnly: true });
    try { expect(db.listOrgFindings()).toEqual([]); } finally { db.close(); }
  });
});

describe("triage reason and history", () => {
  const triage = (fingerprint: string, body: object) => fetch(`${base}/api/finding-family/${encodeURIComponent(fingerprint)}/triage`, { method: "POST", headers: { "Content-Type": "application/json", "X-0-Control-Token": "control" }, body: JSON.stringify(body) });
  const fingerprintOf = async () => {
    const reply = await (await fetch(`${base}/api/findings-server/overview`)).json() as { findings: Array<{ fingerprint: string }> };
    return reply.findings[0]!.fingerprint;
  };

  it("requires a reason to suppress, records who and why, and shows the history", async () => {
    const write = await writeKey();
    await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1"));
    const fingerprint = await fingerprintOf();
    const refused = await triage(fingerprint, { triageStatus: "suppressed" });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toMatch(/reason/);
    expect((await triage(fingerprint, { triageStatus: "suppressed", triageNote: "test fixture, not shipped" })).status).toBe(200);
    expect((await triage(fingerprint, { triageStatus: "new" })).status).toBe(200);
    const history = (await (await fetch(`${base}/api/findings-server/history/${encodeURIComponent(fingerprint)}`)).json() as { history: Array<{ action: string; actor: string; reason: string | null; prevState: string; newState: string; repo: string }> }).history;
    expect(history.map(row => row.action)).toEqual(["open", "suppress", "reopen"]);
    expect(history[1]).toMatchObject({ actor: "user-1", reason: "test fixture, not shipped", prevState: "new", newState: "suppressed", repo: "acme/api" });
    const viaApi = await (await get(`/api/v1/findings/${fingerprint}/history`, await readKey())).json() as { history: unknown[] };
    expect(viaApi.history).toHaveLength(3);
  });

  it("does not let Cancelled suppress without a reason, and records Done as an acceptance", async () => {
    const write = await writeKey();
    await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1", "R2"));
    const rows = (await (await fetch(`${base}/api/findings-server/overview`)).json() as { findings: Array<{ fingerprint: string }> }).findings;
    const workflow = (fingerprint: string, workflowStatus: string) => fetch(`${base}/api/finding-family/${encodeURIComponent(fingerprint)}/workflow`, { method: "POST", headers: { "Content-Type": "application/json", "X-0-Control-Token": "control" }, body: JSON.stringify({ workflowStatus }) });
    const refused = await workflow(rows[0]!.fingerprint, "cancelled");
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toMatch(/reason/);
    expect((await workflow(rows[1]!.fingerprint, "done")).status).toBe(200);
    const history = (await (await fetch(`${base}/api/findings-server/history/${encodeURIComponent(rows[1]!.fingerprint)}`)).json() as { history: Array<{ action: string }> }).history;
    expect(history.map(row => row.action)).toEqual(["open", "accept"]);
  });

  it("leaves the free behaviour alone: no reason needed and no history without a license", async () => {
    const write = await writeKey();
    await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1"));
    const fingerprint = await fingerprintOf();
    license.mode = "none";
    expect((await triage(fingerprint, { triageStatus: "suppressed" })).status).toBe(200);
    const db = new osecDB(dbPath, { readOnly: true });
    try { expect(db.listFindingHistory(fingerprint).map(row => row.action)).toEqual(["open"]); } finally { db.close(); }
  });
});

describe("redaction on ingest", () => {
  const stored = () => { const db = new osecDB(dbPath); try { return JSON.stringify(db.listOrgFindings().map(row => db.getFinding(row.id))); } finally { db.close(); } };
  it("removes secret-shaped strings from SARIF and findings JSON before storing", async () => {
    const write = await writeKey();
    const github = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const aws = "AKIA" + "ABCDEFGHIJKLMNOP";
    const log = JSON.parse(sarif("R1"));
    log.runs[0].results[0].message.text = `Token ${github} committed`;
    expect((await send("/api/v1/findings/ingest?repo=acme/api", write, JSON.stringify(log))).status).toBe(201);
    const body = JSON.stringify({ findings: [{ title: `Key ${aws}`, severity: "high", description: "db password=hunter2hunter2", evidence: { request: "GET https://api.example/x?api_key=s3cr3tValue123456789012345 HTTP/1.1\nAuthorization: Bearer abcdefghijklmnop", response: "postgres://admin:pa55word@db.internal/app" } }] });
    expect((await send("/api/v1/findings/ingest?repo=acme/api&source=json", write, body)).status).toBe(201);
    const text = stored();
    for (const secret of [github, aws, "hunter2hunter2", "s3cr3tValue123456789012345", "abcdefghijklmnop", "pa55word"]) expect(text).not.toContain(secret);
    expect(text).toContain("REDACTED");
  });
});

describe("admin:findings key", () => {
  const rows = () => { const db = new osecDB(dbPath); try { return db.listOrgFindings(); } finally { db.close(); } };
  const remove = (path: string, token: string) => fetch(`${base}${path}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  const adminKey = async (name = "cleanup") => (await store.create({ name, scopes: ["admin:findings"] }, "owner")).token;
  const seed = async () => {
    const write = await writeKey();
    await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1", "R2"));
    await send("/api/v1/findings/ingest?repo=acme/web", write, sarif("R3"));
    return write;
  };

  it("is minted only with findings server data, and is not implied by or implying another scope", async () => {
    await expect(store.create({ name: "cleanup", scopes: ["admin:findings"] }, "owner")).rejects.toThrow(/needs an enterprise license/);
    await expect(store.create({ name: "both", scopes: ["write:findings", "admin:findings"] }, "owner")).rejects.toThrow(/admin:findings scope/);
    license.mode = "read-only";
    expect((await store.create({ name: "cleanup", scopes: ["admin:findings"] }, "owner")).credential.scopes).toEqual(["admin:findings"]);
  });

  it("deletes one finding and one repository with an audit row naming the key", async () => {
    await seed();
    const admin = await adminKey();
    configureAudit(dbPath);
    const target = rows().find(row => row.repo === "acme/api")!;
    const one = await remove(`/api/v1/findings/${encodeURIComponent(target.id)}`, admin);
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ deleted: { kind: "finding", id: target.id, repo: "acme/api" } });
    const repo = await remove("/api/v1/findings?repo=acme/web", admin);
    expect(await repo.json()).toMatchObject({ deleted: { kind: "repo", repo: "acme/web", findings: 1 } });
    expect(rows().map(row => row.repo)).toEqual(["acme/api"]);
    expect(listAudit({}, { dbPath }).events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "findings.delete", actor: "findings API key cleanup", subject: "acme/api", outcome: "ok", detail: expect.objectContaining({ kind: "finding", fingerprint: target.fingerprint }) }),
      expect.objectContaining({ action: "findings.delete", actor: "findings API key cleanup", subject: "acme/web", detail: expect.objectContaining({ kind: "repo" }) }),
    ]));
    expect((await remove("/api/v1/findings?repo=acme/web", admin)).status).toBe(404);
    for (const bad of ["/api/v1/findings", "/api/v1/findings?repo=bad", "/api/v1/findings?repo=acme/api&x=1"]) expect((await remove(bad, admin)).status).toBe(400);
  });

  it("can only delete: no reads, no uploads, no browser delete routes", async () => {
    await seed();
    const admin = await adminKey();
    for (const path of ["/api/v1/findings", "/api/v1/findings/export"]) expect((await get(path, admin)).status).toBe(403);
    const upload = await send("/api/v1/findings/ingest?repo=acme/api", admin, sarif("R9"));
    expect(upload.status).toBe(403);
    expect((await upload.json() as { error: string }).error).toBe("This API credential only permits deleting findings.");
    expect((await fetch(`${base}/api/v1/findings?repo=acme/api`, { method: "POST", headers: { Authorization: `Bearer ${admin}` } })).status).toBe(403);
    expect(rows()).toHaveLength(3);
  });

  it("is the only key that deletes: read and write keys are refused and delete nothing", async () => {
    const write = await seed();
    const read = await readKey();
    const target = rows()[0]!;
    for (const token of [read, write]) {
      expect((await remove(`/api/v1/findings/${encodeURIComponent(target.id)}`, token)).status).toBe(403);
      expect((await remove("/api/v1/findings?repo=acme/api", token)).status).toBe(403);
    }
    expect(rows()).toHaveLength(3);
  });

  it("stops when revoked or without a license, and still deletes after expiry", async () => {
    await seed();
    const admin = await adminKey();
    license.mode = "none";
    expect((await remove("/api/v1/findings?repo=acme/api", admin)).status).toBe(403);
    license.mode = "read-only";
    expect((await remove("/api/v1/findings?repo=acme/api", admin)).status).toBe(200);
    const id = (await store.list()).find(key => key.name === "cleanup")!.id;
    await store.revoke(id);
    expect((await remove("/api/v1/findings?repo=acme/web", admin)).status).toBe(401);
    expect(rows().map(row => row.repo)).toEqual(["acme/web"]);
  });
});

describe("delete and retention", () => {
  const owner = (scope: string[] | null = null): TeamIdentity => ({ workspaceId: "w", userId: "o", displayName: "Olive", role: "owner", roleName: "owner", permissions: ["findings.read", "findings.triage", "settings.write"], scope });
  const remove = (path: string) => fetch(`${base}${path}`, { method: "DELETE" });
  const rows = () => { const db = new osecDB(dbPath); try { return db.listOrgFindings(); } finally { db.close(); } };
  const seed = async () => {
    const write = await writeKey();
    await send("/api/v1/findings/ingest?repo=acme/api", write, sarif("R1", "R2"));
    await send("/api/v1/findings/ingest?repo=acme/web", write, sarif("R3"));
  };

  it("deletes one finding and writes an audit row", async () => {
    await seed();
    configureAudit(dbPath);
    const target = rows().find(row => row.repo === "acme/api")!;
    const reply = await remove(`/api/findings/${encodeURIComponent(target.id)}`);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ deleted: { kind: "finding", id: target.id, repo: "acme/api", findings: 1 } });
    expect(rows().map(row => row.fingerprint)).not.toContain(target.fingerprint);
    expect(rows()).toHaveLength(2);
    expect(listAudit({}, { dbPath }).events).toEqual(expect.arrayContaining([expect.objectContaining({ action: "findings.delete", subject: "acme/api", outcome: "ok", detail: expect.objectContaining({ kind: "finding", fingerprint: target.fingerprint }) })]));
    expect((await remove(`/api/findings/${encodeURIComponent(target.id)}`)).status).toBe(404);
  });

  it("deletes every finding of one repository", async () => {
    await seed();
    configureAudit(dbPath);
    const reply = await remove("/api/findings?repo=acme/api");
    expect(await reply.json()).toMatchObject({ deleted: { kind: "repo", repo: "acme/api", findings: 2, uploads: 1 } });
    expect(rows().map(row => row.repo)).toEqual(["acme/web"]);
    expect(listAudit({}, { dbPath }).events).toEqual(expect.arrayContaining([expect.objectContaining({ action: "findings.delete", subject: "acme/api" })]));
    expect((await remove("/api/findings?repo=acme/api")).status).toBe(404);
    for (const bad of ["/api/findings", "/api/findings?repo=bad", "/api/findings?repo=acme/api&x=1"]) expect((await remove(bad)).status).toBe(400);
  });

  it("answers 404 for a finding or repository outside the account's scope and deletes nothing", async () => {
    await seed();
    account = owner(["acme/web"]);
    const other = rows().find(row => row.repo === "acme/api")!;
    expect((await remove(`/api/findings/${encodeURIComponent(other.id)}`)).status).toBe(404);
    expect((await remove("/api/findings?repo=acme/api")).status).toBe(404);
    expect(rows()).toHaveLength(3);
    const own = rows().find(row => row.repo === "acme/web")!;
    expect((await remove(`/api/findings/${encodeURIComponent(own.id)}`)).status).toBe(200);
  });

  it("needs the owner permission and a license, and still deletes after expiry", async () => {
    await seed();
    account = { ...owner(), role: "editor", roleName: "editor", permissions: ["findings.read", "findings.triage"] };
    expect((await remove("/api/findings?repo=acme/api")).status).toBe(403);
    account = owner();
    license.mode = "none";
    expect((await remove("/api/findings?repo=acme/api")).status).toBe(403);
    license.mode = "read-only";
    expect((await remove("/api/findings?repo=acme/api")).status).toBe(200);
  });

  it("does not delete a finding a local scan saved", async () => {
    const db = new osecDB(dbPath);
    try { const scan = db.createScan({ target: "https://t.example", depth: "quick", format: "json" } as never); db.saveFinding(scan, { id: "local-1", fingerprint: "l1", templateId: "x", title: "t", description: "d", category: "xss", severity: "low", evidence: { request: "", response: "" }, timestamp: Date.now(), status: "discovered" } as never); }
    finally { db.close(); }
    license.mode = "full";
    expect((await remove("/api/findings/local-1")).status).toBe(404);
  });

  it("shows the retention period in the overview", async () => {
    license.mode = "full";
    const overview = async () => (await (await fetch(`${base}/api/findings-server/overview`)).json()) as { retentionDays: number | null };
    expect((await overview()).retentionDays).toBeNull();
    vi.stubEnv("ZERO_FINDINGS_RETENTION_DAYS", "90");
    try { expect((await overview()).retentionDays).toBe(90); } finally { vi.unstubAllEnvs(); }
  });

  it("prunes findings not seen within the retention period", async () => {
    await seed();
    configureAudit(dbPath);
    expect(await pruneFindingsServer(dbPath, 30, Date.now() - 30 * 86_400_000)).toMatchObject({ findings: 0 });
    expect(rows()).toHaveLength(3);
    expect(await pruneFindingsServer(dbPath, 30, Date.now() + 1000)).toMatchObject({ findings: 3, families: 3 });
    expect(rows()).toHaveLength(0);
    expect(listAudit({}, { dbPath }).events).toEqual(expect.arrayContaining([expect.objectContaining({ action: "findings.prune", actor: "retention" })]));
  });
});
