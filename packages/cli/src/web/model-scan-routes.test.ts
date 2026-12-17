import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { osecDB } from "@0/engine/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routePermission } from "../enterprise-bridge.js";
import { runScanModels } from "../commands/sbom-scan-models.js";
import { errorStatusCode, json } from "./dashboard-http.js";
import { scopedRouteDenied } from "./findings-scope.js";
import { isBrowserOnlyRoute } from "./privileged-routes.js";
import { handleRedteamRequest } from "./redteam-routes.js";
import { scanModelsArgs, type ModelScanContext, type ModelScanRunner } from "./model-scan-routes.js";
import { listRecords, loadRecord, MODEL_SCAN_LIMITS, MODEL_SCAN_SCHEMA, newScanId, parseRecord, saveRecord, type ModelScanRecord } from "./model-scan-store.js";

// os.system("echo x"), protocol 0: a dangerous pickle. Nothing here ever loads it.
const EVIL = Buffer.from("cos\nsystem\n(S'echo x'\ntR.", "latin1");
const temps: string[] = [];
const tmp = (prefix: string): string => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); temps.push(dir); return dir; };
afterAll(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

/** The CLI scan in this process, with the same arguments the console passes to the child (cwd and target as given). */
const inProcess: ModelScanRunner = async job => {
  let stdout = ""; let stderr = "";
  const cwd = process.cwd();
  process.chdir(job.cwd);
  try {
    const exitCode = runScanModels(job.target, { format: "json", timeout: String(job.timeoutSeconds), weightStats: job.settings.weightStats, metadata: job.settings.metadata, blocklist: job.settings.blocklist }, {
      out: text => { stdout += text; }, err: text => { stderr += text; }, write: () => undefined, read: () => "",
    });
    return { exitCode, stdout, stderr };
  } finally { process.chdir(cwd); }
};

async function serve(context: ModelScanContext): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      try { if (!await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), context)) json(res, 404, { error: "Not found" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }) };
}

describe("model scan routes", () => {
  let root: string; let state: string; let dbPath: string; let handle: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    root = tmp("0-msr-root-"); state = tmp("0-msr-state-"); dbPath = join(tmp("0-msr-db-"), "data.db");
    mkdirSync(join(root, "models", "sub"), { recursive: true });
    writeFileSync(join(root, "models", "bad.pkl"), EVIL);
    writeFileSync(join(root, "models", "sub", "empty.npy"), Buffer.from("\x93NUMPY\x01\x00\x76\x00{'descr': '<f4', 'fortran_order': False, 'shape': (0,), }" + " ".repeat(60) + "\n", "latin1"));
    writeFileSync(join(root, "clean.safetensors"), Buffer.concat([Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]), Buffer.from("{}")]));
    handle = await serve({ root, stateDir: state, dbPath, runModelScan: inProcess });
  });
  afterAll(async () => { await handle.close(); });
  const call = (path: string, method = "GET", body?: unknown) => fetch(`${handle.base}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });

  it("scans a fixture folder, shows its findings and keeps them in the history", async () => {
    expect(await (await call("/api/redteam/model-scans")).json()).toMatchObject({ root, scans: [], skipped: [] });
    const started = await call("/api/redteam/model-scans", "POST", { path: "models", blocklist: ["evil-org"] });
    expect(started.status).toBe(201);
    const record = await started.json() as ModelScanRecord;
    expect(record).toMatchObject({ path: "models", folder: true, root, exitCode: 1, settings: { weightStats: false, metadata: true, blocklist: ["evil-org"] } });
    expect(record.counts).toMatchObject({ files: 2, dangerous: 1 });
    const bad = record.files.find(file => file.path === "bad.pkl")!;
    expect(bad.verdict).toBe("dangerous");
    expect(bad.findings[0]).toMatchObject({ risk: "dangerous", qualified: "os.system" });

    const file = join(state, "model-scans", `${record.id}.json`);
    // Windows has no POSIX permission bits (Node reports 0o666 for any writable file); ACLs protect it there.
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const list = await (await call("/api/redteam/model-scans")).json() as { scans: { id: string; counts: { dangerous: number } }[] };
    expect(list.scans.map(scan => scan.id)).toEqual([record.id]);
    expect(list.scans[0]).not.toHaveProperty("files");
    const again = await (await call(`/api/redteam/model-scans/${record.id}`)).json() as ModelScanRecord;
    expect(again.files.find(item => item.path === "bad.pkl")?.verdict).toBe("dangerous");
  });

  it("scans one file and keeps its path relative to the project folder", async () => {
    const record = await (await call("/api/redteam/model-scans", "POST", { path: "./clean.safetensors" })).json() as ModelScanRecord;
    expect(record).toMatchObject({ path: "clean.safetensors", folder: false, exitCode: 0 });
    expect(record.files.map(file => file.path)).toEqual(["clean.safetensors"]);
    const list = await (await call("/api/redteam/model-scans")).json() as { scans: { id: string }[] };
    expect(list.scans[0]!.id).toBe(record.id);
  });

  it("refuses paths outside the project folder, through links too, and bad bodies", async () => {
    const outside = tmp("0-msr-outside-");
    writeFileSync(join(outside, "x.pkl"), EVIL);
    symlinkSync(outside, join(root, "linked"));
    for (const path of ["..", "../x", "/", outside, "linked", "linked/x.pkl", "missing.pkl"]) {
      const response = await call("/api/redteam/model-scans", "POST", { path });
      expect(response.status, path).toBe(400);
    }
    expect((await call("/api/redteam/model-scans", "POST", { path: "models", remote: true })).status).toBe(400);
    expect((await call("/api/redteam/model-scans", "POST", { path: "models", blocklist: "x" })).status).toBe(400);
    expect((await call("/api/redteam/model-scans", "POST", { path: "models", weightStats: "yes" })).status).toBe(400);
    expect((await call("/api/redteam/model-scans", "POST", {})).status).toBe(400);
    rmSync(join(root, "linked"));
  });

  it("sends a scan to Findings once, and refuses a scan with nothing to send", async () => {
    const { scans } = await (await call("/api/redteam/model-scans")).json() as { scans: { id: string; path: string }[] };
    const dangerous = scans.find(scan => scan.path === "models")!;
    const first = await call(`/api/redteam/model-scans/${dangerous.id}/findings`, "POST");
    expect(first.status).toBe(200);
    const sent = await first.json() as { scanId: string; findings: number; alreadyImported: boolean };
    expect(sent).toMatchObject({ alreadyImported: false });
    expect(sent.findings).toBeGreaterThanOrEqual(1);
    const db = new osecDB(dbPath, { readOnly: true });
    try { expect(db.getFindings(sent.scanId).some(item => /bad\.pkl/.test(JSON.stringify(item)))).toBe(true); } finally { db.close(); }
    expect(await (await call(`/api/redteam/model-scans/${dangerous.id}/findings`, "POST")).json()).toMatchObject({ scanId: sent.scanId, alreadyImported: true });
    expect(await (await call(`/api/redteam/model-scans/${dangerous.id}`)).json()).toMatchObject({ finding: { scanId: sent.scanId } });
    const clean = scans.find(scan => scan.path === "clean.safetensors")!;
    expect((await call(`/api/redteam/model-scans/${clean.id}/findings`, "POST")).status).toBe(400);
  });

  it("deletes a scan, and answers 404 for unknown and malformed ids", async () => {
    const { scans } = await (await call("/api/redteam/model-scans")).json() as { scans: { id: string }[] };
    expect((await call(`/api/redteam/model-scans/${scans[0]!.id}`, "DELETE")).status).toBe(200);
    expect((await call(`/api/redteam/model-scans/${scans[0]!.id}`)).status).toBe(404);
    expect((await call("/api/redteam/model-scans/20261231T000000Z-00000000")).status).toBe(404);
    expect((await call("/api/redteam/model-scans/..%2F..%2Fetc")).status).toBe(404);
  });

  it("reports a failed scan instead of storing it", async () => {
    const failing = await serve({ root, stateDir: state, runModelScan: async () => ({ exitCode: 2, stdout: "", stderr: "Error: something broke\n" }) });
    try {
      const response = await fetch(`${failing.base}/api/redteam/model-scans`, { method: "POST", body: JSON.stringify({ path: "models" }) });
      expect(response.status).toBe(502);
      expect((await response.json() as { error: string }).error).toContain("something broke");
    } finally { await failing.close(); }
  });

  it("hides scans of another project folder", async () => {
    const other = tmp("0-msr-other-");
    writeFileSync(join(other, "m.pkl"), EVIL);
    const second = await serve({ root: other, stateDir: state, runModelScan: inProcess });
    try {
      const record = await (await fetch(`${second.base}/api/redteam/model-scans`, { method: "POST", body: JSON.stringify({ path: "." }) })).json() as ModelScanRecord;
      expect(record.counts.dangerous).toBe(1);
      expect((await call(`/api/redteam/model-scans/${record.id}`)).status).toBe(404);
      const mine = await (await call("/api/redteam/model-scans")).json() as { scans: { id: string }[] };
      expect(mine.scans.map(scan => scan.id)).not.toContain(record.id);
    } finally { await second.close(); }
  });
});

describe("model scan store", () => {
  const record = (id: string, root = "/r"): ModelScanRecord => ({
    schema: MODEL_SCAN_SCHEMA, id, createdAt: "2026-12-10T10:00:00.000Z", root, path: ".", folder: true, settings: { weightStats: false, metadata: true, blocklist: [] },
    exitCode: 0, counts: { files: 0, dangerous: 0, unrecognised: 0, noneFound: 0, notPickle: 0, notScanned: 0, incomplete: 0, findings: 0, hints: 0 }, skippedSymlinks: 0, truncated: false, durationMs: 1, files: [],
  });

  it("cleans hostile file results: control characters, credentials, unknown verdicts and fields", () => {
    const id = newScanId(new Date("2026-12-10T10:00:00Z"));
    expect(id).toMatch(/^20261210T100000Z-[0-9a-f]{8}$/);
    const raw = { ...record(id), files: [
      { path: "a‮.pkl", size: 3, format: "pickle", verdict: "pwned", summary: "token=ghp_abcdefghijklmnopqrstuvwxyz0123 \u0007", findings: [{ risk: "dangerous", module: "os", name: "system", qualified: "os.system", reason: "runs commands", opcodes: ["GLOBAL"], called: true, extra: 1 }, { risk: "nope" }], expectedImports: 0, warnings: [], complete: true, script: "<x>" },
      "not a file",
    ] };
    const back = parseRecord(JSON.stringify(raw), id);
    expect(back.files).toHaveLength(1);
    expect(back.files[0]).toMatchObject({ path: "a.pkl", verdict: "not-scanned" });
    expect(back.files[0]!.summary).not.toContain("ghp_");
    expect(back.files[0]!.summary).not.toContain("\u0007");
    expect(back.files[0]!.findings).toHaveLength(1);
    expect(back.files[0]!.findings[0]).not.toHaveProperty("extra");
    expect(back.files[0]).not.toHaveProperty("script");
    expect(back.counts.files).toBe(1);
    expect(() => parseRecord(JSON.stringify(raw), newScanId())).toThrow(/does not match/);
    expect(() => parseRecord("{", id)).toThrow(/not JSON/);
  });

  it("refuses links and bad ids, keeps only the newest records", () => {
    const dir = join(tmp("0-msr-store-"), "model-scans");
    saveRecord(dir, record("20261201T000000Z-00000001"));
    const target = join(dir, "..", "elsewhere.json");
    writeFileSync(target, JSON.stringify(record("20261201T000000Z-00000002")));
    symlinkSync(target, join(dir, "20261201T000000Z-00000002.json"));
    expect(() => loadRecord(dir, "20261201T000000Z-00000002")).toThrow(/regular file/);
    expect(() => loadRecord(dir, "../../etc/passwd")).toThrow(/scan id/);
    const listed = listRecords(dir, "/r");
    expect(listed.scans.map(scan => scan.id)).toEqual(["20261201T000000Z-00000001"]);
    expect(listed.skipped.map(item => item.id)).toEqual(["20261201T000000Z-00000002"]);
    rmSync(join(dir, "20261201T000000Z-00000002.json"));
    for (let index = 0; index < MODEL_SCAN_LIMITS.kept + 3; index++) saveRecord(dir, record(`20261202T000000Z-${index.toString(16).padStart(8, "0")}`));
    const kept = readdirSync(dir).filter(name => name.endsWith(".json"));
    expect(kept).toHaveLength(MODEL_SCAN_LIMITS.kept);
    expect(kept).not.toContain("20261201T000000Z-00000001.json");
    expect(JSON.parse(readFileSync(join(dir, kept.at(-1)!), "utf8"))).toHaveProperty("schema", MODEL_SCAN_SCHEMA);
  });
});

describe("model scan wiring", () => {
  it("passes the options to scan-models, never --remote, and the path after --", () => {
    const args = scanModelsArgs({ cwd: "/r", target: "-weird", timeoutSeconds: 300, settings: { weightStats: true, metadata: false, blocklist: ["-x", "evil"] } });
    expect(args).toEqual(["sbom", "scan-models", "--format", "json", "--timeout", "300", "--weight-stats", "--no-metadata", "--blocklist=-x", "--blocklist=evil", "--", "-weird"]);
    expect(args).not.toContain("--remote");
  });

  it("sits behind the red team guards: reading is workspace data, scanning needs redteam.run, sending is the owner's", () => {
    expect(routePermission("GET", "/api/redteam/model-scans")).toBe("workspace.read");
    expect(routePermission("POST", "/api/redteam/model-scans")).toBe("redteam.run");
    expect(routePermission("POST", "/api/redteam/model-scans/20261201T000000Z-00000001/findings")).toBe("settings.write");
    expect(scopedRouteDenied("/api/redteam/model-scans")).toBe(true);
    expect(isBrowserOnlyRoute("/api/redteam/model-scans", "POST")).toBe(true);
  });
});
