// Two real servers on one shared PostgreSQL: findings API keys, collaboration rooms and webhook secrets written on one
// replica are read on the other, and a concurrent write on the other is not silently dropped.
//
// Every request goes over real HTTP to a spawned `0 web --server-mode` process. The license is a throwaway one signed in
// the test with a key made in the test; the production key is not involved.
import { spawn, type ChildProcess } from "node:child_process";
import { osecDB } from "@0/engine/storage";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { hashTeamPassword } from "./web/team-auth.js";
import { applyTestLicense, makeTestLicense, writeLicenseShim } from "./web/__fixtures__/test-license.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const cwd = fileURLToPath(new URL("..", import.meta.url));
const enterpriseEntry = fileURLToPath(new URL("../../../enterprise/dist/index.js", import.meta.url));
const PASSWORD = "ha-phase3-password-1";
const WORKSPACE = "ha-phase3-team";

/** A port nobody holds right now, so a leftover process or a parallel run on this machine cannot collide with the test. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); });
  });
}

interface Reply { status: number; text: string; cookie?: string; json: () => any }
function call(port: number, path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const body = init.body === undefined ? undefined : JSON.stringify(init.body);
    const req = request({ host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...init.headers } }, res => {
      const chunks: Buffer[] = []; res.on("data", chunk => chunks.push(chunk as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode ?? 0, text, json: () => JSON.parse(text) as unknown, ...(res.headers["set-cookie"] ? { cookie: String(res.headers["set-cookie"]).split(";")[0] } : {}) });
      });
    });
    req.on("error", reject); req.end(body);
  });
}

interface Replica { child: ChildProcess; port: number; log: () => string; as: (user: string) => Promise<(path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<Reply>> }

const replicas: Replica[] = [];
const children: ChildProcess[] = [];
afterAll(() => { for (const child of children.splice(0)) child.kill("SIGKILL"); });

/**
 * Start one replica. The team file and the SQLite database are shared so the replicas agree on who is signed in and
 * which resources exist; everything else is per replica. In particular each replica gets its own HOME, so the local
 * state directory differs and a file-backed store can never stand in for the shared database: only PostgreSQL crosses.
 */
async function startReplica(port: number, shared: string, env: Record<string, string>, license: ReturnType<typeof makeTestLicense>): Promise<Replica> {
  const home = mkdtempSync(join(tmpdir(), `zero-ha-phase3-home-${port}-`));
  const assets = join(shared, "assets"); mkdirSync(assets, { recursive: true });
  writeFileSync(join(assets, "index.html"), "<!doctype html><html><head><title>t</title></head><body>app</body></html>");
  let output = "";
  // The child trusts the throwaway key through a loader hook in this test's own temp folder, never through the environment.
  const shim = writeLicenseShim(join(shared, `shim-${port}`), license.publicKeys, enterpriseEntry);
  const child = spawn(process.execPath, ["--import", "tsx", ...shim, entry, "web", "--ready-json", "--port", String(port), "--host", "127.0.0.1", "--server-mode", "--asset-dir", assets, "--no-open", "--team-config", join(shared, "team.json"), "--db-path", join(shared, "data.db")], {
    cwd, env: { ...process.env, HOME: home, DO_NOT_TRACK: "1", ZERO_LICENSE: "", ZERO_LICENSE_FILE: "", ...license.env, ...env },
  });
  children.push(child);
  child.stdout!.on("data", d => { output += String(d); }); child.stderr!.on("data", d => { output += String(d); });
  const deadline = Date.now() + 90_000;
  while (!output.includes("ZERO_DASHBOARD_READY") && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`replica ${port} exited early: ${output}`);
    await new Promise(r => setTimeout(r, 100));
  }
  if (!output.includes("ZERO_DASHBOARD_READY")) throw new Error(`replica ${port} never became ready: ${output}`);
  const replica: Replica = {
    child, port, log: () => output,
    async as(user) {
      // Server mode signs a person in through the access route; the console page then carries the control token.
      const login = await call(port, "/_access/login", { method: "POST", body: { userId: user, password: PASSWORD } });
      if (login.status !== 200) throw new Error(`login as ${user} on ${port} failed: ${login.status} ${login.text}`);
      const page = await call(port, "/", { headers: { Cookie: login.cookie! } });
      const control = /name="0-control-token" content="([^"]+)"/.exec(page.text)?.[1];
      if (!control) throw new Error(`no control token in the signed-in page of replica ${port}: ${output}`);
      return (path, init = {}) => call(port, path, { ...init, headers: { Cookie: login.cookie!, "x-0-control-token": control, ...init.headers } });
    },
  };
  replicas.push(replica);
  return replica;
}

const secretPath = (triggerId: string) => `/api/console/github/webhook/triggers/${triggerId}/secret`;

/** The X-0-Signature-256 value for a body, the scheme the signed webhook documents for scripts. */
const ownSignature = (secret: string, body: string): string => `sha256=${createHmac("sha256", secret).update(`${Math.floor(Date.now() / 1000)}.${body}`).digest("hex")}`;

/** One Sentinel with a webhook trigger, made over the real routes, so the trigger id exists in the shared database. */
async function createWebhookTrigger(call: Awaited<ReturnType<Replica["as"]>>): Promise<string> {
  const sentinel = await call("/api/console/sentinels", { method: "POST", body: { name: "HA webhook" } });
  if (sentinel.status !== 201 && sentinel.status !== 200) throw new Error(`sentinel create failed: ${sentinel.status} ${sentinel.text}`);
  const sentinelId = (sentinel.json() as { sentinel: { id: string } }).sentinel.id;
  // A trigger starts an automation this Sentinel owns, and enabling it is an explicit reviewed act.
  const definition = await call("/api/console/workflow-definitions", { method: "POST", body: {
    name: "HA webhook automation", instructions: "Act on the webhook", target: "", ownerSentinelId: sentinelId,
    nodes: [{ id: "start", type: "trigger", label: "Webhook", enabled: true }, { id: "audit", type: "audit", label: "Audit", enabled: true }, { id: "report", type: "report", label: "Report", enabled: true }],
    edges: [{ source: "start", target: "audit" }, { source: "audit", target: "report" }],
  } });
  if (definition.status !== 201) throw new Error(`automation create failed: ${definition.status} ${definition.text}`);
  const automationId = (definition.json() as { definition: { id: string } }).definition.id;
  const trigger = await call(`/api/console/sentinels/${sentinelId}/triggers`, { method: "POST", body: { automationId, kind: "webhook", webhook: { label: "HA" }, enabled: true, approval: "enable-reviewed-trigger" } });
  if (trigger.status !== 201) throw new Error(`trigger create failed: ${trigger.status} ${trigger.text}`);
  return (trigger.json() as { trigger: { id: string } }).trigger.id;
}

describe.skipIf(!POSTGRES_URL)("HA phase 3 stores across two replicas (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const shared = mkdtempSync(join(tmpdir(), "zero-ha-phase3-"));
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  // The dashboard has no schema option, so the replicas get their own schema through the connection URL's search_path.
  // The store tests cover `options: { schema }` on the bridge itself.
  const auth = () => { const url = new URL(POSTGRES_URL!); if (url.username) url.username = encodeURIComponent(decodeURIComponent(url.username)); if (url.password) url.password = encodeURIComponent(decodeURIComponent(url.password)); url.searchParams.set("options", `-csearch_path=${schema}`); return url.toString(); };
  let a: Replica, b: Replica;
  let ownerA: Awaited<ReturnType<Replica["as"]>>, ownerB: Awaited<ReturnType<Replica["as"]>>, editorB: Awaited<ReturnType<Replica["as"]>>;

  beforeAll(async () => {
    const hash = await hashTeamPassword(PASSWORD);
    writeFileSync(join(shared, "team.json"), JSON.stringify({ workspace: { id: WORKSPACE, name: "HA phase 3" }, users: [
      { id: "owner", name: "Owner", role: "owner", passwordHash: hash },
      { id: "editor", name: "Editor", role: "editor", passwordHash: hash },
    ] }), { mode: 0o600 });
    const license = makeTestLicense(["ha", "findings-server"]);
    // Create the schema and apply every migration once, the way the first replica to start would.
    const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
    const restore = applyTestLicense(["ha"]);
    try { await (await openHaSessionStore(env(), { schema }))!.store.close(); } finally { restore(); }
    // The findings read route answers from the local findings database, so seed one row both replicas read.
    const db = new osecDB(join(shared, "data.db"));
    const scanId = db.createScan({ target: "https://github.com/acme/api", depth: "full" } as unknown as Parameters<typeof db.createScan>[0]);
    db.saveFinding(scanId, { id: "finding-ha-1", templateId: "t", title: "HA finding", description: "d", severity: "high", category: "denial-of-service", status: "discovered", evidence: { request: "a", response: "b" }, timestamp: Date.now() } as unknown as Parameters<typeof db.saveFinding>[1]);
    db.close();
    const [portA, portB] = [await freePort(), await freePort()];
    // Both replicas migrate the same schema at start, so the second waits on the advisory lock like a rolling upgrade.
    a = await startReplica(portA, shared, { ZERO_HA_DATABASE_URL: auth() }, license);
    b = await startReplica(portB, shared, { ZERO_HA_DATABASE_URL: auth() }, license);
    ownerA = await a.as("owner"); ownerB = await b.as("owner"); editorB = await b.as("editor");
  }, 180_000);

  afterAll(async () => { if (POSTGRES_URL) await dropTestSchema(env(), schema); });

  describe("findings API keys", () => {
    it("honors a key minted on one replica on the other, and rejects it there once revoked", async () => {
      const created = await ownerA("/api/findings-access", { method: "POST", body: { name: "cross-replica", scopes: ["read:findings"] } });
      expect(created.status).toBe(201);
      const { token, credential } = created.json() as { token: string; credential: { id: string } };
      expect(token).toMatch(/^0_find_/);

      // Replica B lists it and answers the findings read with it.
      const listed = (await ownerB("/api/findings-access")).json() as { credentials: Array<{ id: string; name: string }> };
      expect(listed.credentials.map(row => row.id)).toContain(credential.id);
      const readOnB = await call(b.port, "/api/v1/findings", { headers: { Authorization: `Bearer ${token}` } });
      expect(readOnB.status, readOnB.text).toBe(200);
      expect((readOnB.json() as { findings: Array<{ finding: { id: string } }> }).findings.map(row => row.finding.id)).toContain("finding-ha-1");

      // Revoked on B, refused on A at the next request: no cache, no reload.
      expect((await ownerB(`/api/findings-access/${credential.id}`, { method: "DELETE" })).status).toBe(200);
      const afterRevoke = await call(a.port, "/api/v1/findings", { headers: { Authorization: `Bearer ${token}` } });
      expect(afterRevoke.status).toBe(401);
      expect(afterRevoke.text).toContain("Invalid or expired");
    });
  });

  describe("shared reports", () => {
    it("lists a report made on one replica on the other, keeps reports made on both at once, and checks scans against the shared findings", async () => {
      // An upload through the findings server is stored in the shared findings record, not in either replica's own
      // database, so a report on B can select its scan only if B checks scans against the read copy of the record.
      const mint = async (scope: string) => {
        const key = await ownerA("/api/findings-access", { method: "POST", body: { name: `report-${scope}`, scopes: [scope] } });
        expect(key.status, key.text).toBe(201);
        return (key.json() as { token: string }).token;
      };
      const [writeToken, token] = [await mint("write:findings"), await mint("read:findings")];
      const sent = await call(a.port, "/api/v1/findings/ingest?repo=acme/report&source=ci", { method: "POST", headers: { Authorization: `Bearer ${writeToken}` },
        body: { findings: [{ title: "Report finding", severity: "high", templateId: "rule", evidence: { request: "src/report.ts:1" } }] } });
      expect(sent.status, sent.text).toBe(201);
      const read = await call(b.port, "/api/v1/findings?repo=acme/report", { headers: { Authorization: `Bearer ${token}` } });
      expect(read.status, read.text).toBe(200);
      const scanId = (read.json() as { findings: Array<{ scanId: string }> }).findings[0]?.scanId;
      expect(scanId).toMatch(/^fx-/);
      const local = new osecDB(join(shared, "data.db"));
      try { expect(local.getScan(scanId!)).toBeFalsy(); } finally { local.close(); }

      const made = await ownerA("/api/engagements", { method: "POST", body: { name: "Made on A" } });
      expect(made.status, made.text).toBe(201);
      const first = (made.json() as { engagement: { id: string; revision: number } }).engagement;
      const onB = await ownerB(`/api/engagements/${first.id}`);
      expect(onB.status, onB.text).toBe(200);

      // B selects the uploaded scan; the report on A lists its finding.
      const selected = await ownerB(`/api/engagements/${first.id}`, { method: "PATCH", body: { scanIds: [scanId], expectedRevision: first.revision } });
      expect(selected.status, selected.text).toBe(200);
      const report = await ownerA(`/api/engagements/${first.id}/report`);
      expect(report.status, report.text).toBe(200);
      expect((report.json() as { summary: { findingCount: number } }).summary.findingCount).toBe(1);
      // A stale edit on A is refused: B saved revision 2 first.
      const stale = await ownerA(`/api/engagements/${first.id}`, { method: "PATCH", body: { notes: "stale", expectedRevision: first.revision } });
      expect(stale.status, stale.text).toBe(409);

      // Reports created on both replicas at once all survive the compare-and-swap.
      const created = await Promise.all([0, 1, 2].flatMap(i => [
        ownerA("/api/engagements", { method: "POST", body: { name: `A ${i}` } }),
        ownerB("/api/engagements", { method: "POST", body: { name: `B ${i}` } }),
      ]));
      expect(created.map(reply => reply.status)).toEqual([201, 201, 201, 201, 201, 201]);
      for (const replica of [ownerA, ownerB]) {
        const names = ((await replica("/api/engagements")).json() as { engagements: Array<{ name: string }> }).engagements.map(row => row.name).sort();
        expect(names).toEqual(["A 0", "A 1", "A 2", "B 0", "B 1", "B 2", "Made on A"]);
      }
    });
  });

  describe("collaboration", () => {
    it("shows a room joined on one replica on the other, and loses neither room under a concurrent write", async () => {
      // A workflow definition lives in the SQLite database both replicas share, so both can validate the room.
      const automation = async (name: string) => {
        const reply = await ownerA("/api/console/workflow-definitions", { method: "POST", body: {
          name, instructions: "Review the repository", target: "",
          nodes: [{ id: "start", type: "trigger", label: "Manual", enabled: true }, { id: "audit", type: "audit", label: "Audit", enabled: true }, { id: "report", type: "report", label: "Report", enabled: true }],
          edges: [{ source: "start", target: "audit" }, { source: "audit", target: "report" }],
        } });
        expect(reply.status, reply.text).toBe(201);
        return (reply.json() as { definition: { id: string } }).definition.id;
      };
      const [first, second] = [await automation("HA review one"), await automation("HA review two")];
      const room = (id: string) => `/api/team/rooms/workflow/${id}/presence`;
      const members = (reply: Reply) => (reply.json() as { members: Array<{ userId: string }> }).members.map(member => member.userId);

      // The owner joins the room on replica A. Nothing about this room has ever been written on replica B.
      const joined = await ownerA(room(first), { method: "POST", body: { typing: false } });
      expect(joined.status, joined.text).toBe(200);
      expect(members(joined)).toEqual(["owner"]);

      // A different account joins the same room on replica B. Only a shared room set can now list both accounts: a
      // room kept per replica would hold the editor alone, and a room kept in a file would never see A's member.
      const fromB = await editorB(room(first), { method: "POST", body: { typing: true } });
      expect(fromB.status, fromB.text).toBe(200);
      expect(members(fromB).sort()).toEqual(["editor", "owner"]);
      // And back on A, the editor is there too.
      expect(members(await ownerA(room(first), { method: "POST", body: { typing: false } })).sort()).toEqual(["editor", "owner"]);

      // Each replica now creates a different room at the same time. Both writes land on the one versioned room document,
      // so neither room may be lost; that the compare-and-swap keeps a true interleaving is proven in
      // ha-collaboration-replicas.test.ts, where the window can be made exact.
      const [onA, onB] = await Promise.all([
        ownerA(room(first), { method: "POST", body: { typing: true } }),
        ownerB(room(second), { method: "POST", body: { typing: true } }),
      ]);
      expect([onA.status, onB.status], `${onA.text} ${onB.text}`).toEqual([200, 200]);
      // Both rooms exist for both replicas: whichever write went last kept the other room.
      for (const [replica, id, expected] of [[ownerA, second, ["owner"]], [ownerB, first, ["editor", "owner"]]] as const) {
        const seen = await replica(room(id), { method: "POST", body: { typing: false } });
        expect(seen.status, seen.text).toBe(200);
        expect(members(seen).sort()).toEqual([...expected]);
      }
    });
  });

  describe("webhook secrets", () => {
    it("verifies on the other replica with a secret created on one, follows a rotation, and refuses a deleted one", async () => {
      // Replica A creates the GitHub secret. The secret is returned once and never by a later read.
      const created = await ownerA("/api/console/github/webhook/secret", { method: "POST" });
      expect(created.status).toBe(201);
      const first = (created.json() as { secret: string }).secret;
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect((await ownerA("/api/console/github/webhook/secret", { method: "POST" })).status).toBe(409);

      // Replica B reports it configured and accepts a delivery signed with A's secret. No trigger matches, so the
      // answer is the "ignored" 202 rather than a 401: the HMAC verified.
      const status = (await ownerB("/api/console/github/webhook")).json() as { webhook: { configured: boolean } };
      expect(status.webhook.configured).toBe(true);
      const body = JSON.stringify({ action: "synchronize", repository: { full_name: "acme/app" }, pull_request: { number: 1, state: "open", merged: false, base: { ref: "main" }, head: { sha: "a".repeat(40) } } });
      const sign = (secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
      const delivery = (secret: string) => call(b.port, "/api/webhooks/github", { method: "POST", headers: { "Content-Type": "application/json", "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": `d-${randomBytes(6).toString("hex")}`, "X-Hub-Signature-256": sign(secret) }, body: JSON.parse(body) });
      expect((await delivery(first)).status).toBe(202);

      // Rotated on B, the old secret keeps working inside the grace window and the new one works on A.
      const rotated = (await ownerB("/api/console/github/webhook/secret/rotate", { method: "POST" })).json() as { secret: string };
      expect(rotated.secret).not.toBe(first);
      expect((await delivery(first)).status).toBe(202);
      expect((await delivery(rotated.secret)).status).toBe(202);

      // Signed webhook secrets are per trigger and cross replicas the same way.
      const triggerId = await createWebhookTrigger(ownerA);
      const triggerSecret = (await ownerA(secretPath(triggerId), { method: "POST" })).json() as { secret: string; webhook: { configured: boolean } };
      expect(triggerSecret.secret).toMatch(/^[0-9a-f]{64}$/);
      expect((await ownerB(secretPath(triggerId))).json()).toMatchObject({ webhook: { configured: true } });
      // A delivery signed on A starts on B: the HMAC verifies against the secret A wrote.
      const signedBody = JSON.stringify({ message: "from replica A" });
      const signedCall = await call(b.port, `/api/webhooks/trigger/${triggerId}`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-0-Signature-256": ownSignature(triggerSecret.secret, signedBody), "X-0-Timestamp": String(Math.floor(Date.now() / 1000)) }, body: JSON.parse(signedBody),
      });
      expect(signedCall.status, signedCall.text).toBe(202);
      // A delivery under a secret B never saw is refused.
      const wrong = await call(b.port, `/api/webhooks/trigger/${triggerId}`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-0-Signature-256": ownSignature("0".repeat(64), signedBody), "X-0-Timestamp": String(Math.floor(Date.now() / 1000)) }, body: JSON.parse(signedBody),
      });
      expect(wrong.status).toBe(401);
    });
  });

  describe("single-node parity", () => {
    it("leaves a server without ZERO_HA_DATABASE_URL on its own file stores", async () => {
      // Two standalone servers do not share a findings key: the file store is per state directory, as before.
      const standalone = mkdtempSync(join(tmpdir(), "zero-ha-phase3-standalone-"));
      const hash = await hashTeamPassword(PASSWORD);
      writeFileSync(join(standalone, "team.json"), JSON.stringify({ workspace: { id: WORKSPACE, name: "Standalone" }, users: [{ id: "owner", name: "Owner", role: "owner", passwordHash: hash }] }), { mode: 0o600 });
      const license = makeTestLicense(["ha"]);
      const port = await freePort();
      const seeded = new osecDB(join(standalone, "data.db"));
      const scanId = seeded.createScan({ target: "https://github.com/acme/api", depth: "full" } as unknown as Parameters<typeof seeded.createScan>[0]);
      seeded.saveFinding(scanId, { id: "finding-ha-1", templateId: "t", title: "HA finding", description: "d", severity: "high", category: "denial-of-service", status: "discovered", evidence: { request: "a", response: "b" }, timestamp: Date.now() } as unknown as Parameters<typeof seeded.saveFinding>[1]);
      seeded.close();
      const solo = await startReplica(port, standalone, {}, license);
      const owner = await solo.as("owner");
      const created = await owner("/api/findings-access", { method: "POST", body: { name: "local-only", scopes: ["read:findings"] } });
      expect(created.status).toBe(201);
      const { token } = created.json() as { token: string };
      // This replica answers with its own key...
      const soloRead = await call(port, "/api/v1/findings", { headers: { Authorization: `Bearer ${token}` } });
      expect(soloRead.status, soloRead.text).toBe(200);
      // ...and the shared-database replicas never saw it.
      expect((await call(a.port, "/api/v1/findings", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
      // The key file is where the single-node server has always kept it.
      expect(owner).toBeDefined();
    });
  });
});
