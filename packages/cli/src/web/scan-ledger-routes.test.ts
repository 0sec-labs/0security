import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger } from "@0/engine/storage";
import { handleApiRequest } from "./dashboard-api.js";
import { parseScanLedgerPath } from "./scan-ledger-routes.js";

const TOKEN = "control-token";
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function listen(dbPath: string): Promise<{ port: number; base: string }> {
  const server = createServer((req, res) => {
    void handleApiRequest(req, res, new URL(req.url ?? "/", "http://x").pathname, dbPath, TOKEN).then(handled => {
      if (!handled) { res.statusCode = 404; res.end("{}"); }
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { port: address.port, base: `http://127.0.0.1:${address.port}` };
}

async function post(base: string, path: string, body: unknown, token = TOKEN) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-0-Control-Token": token },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}

describe("parseScanLedgerPath", () => {
  it("parses claim, lease and result routes", () => {
    expect(parseScanLedgerPath("/api/scans/scan-1/claim")).toEqual({ scanId: "scan-1", action: "claim" });
    expect(parseScanLedgerPath("/api/scans/scan%2F1/batches/3/lease")).toEqual({ scanId: "scan/1", action: "lease", batch: 3 });
    expect(parseScanLedgerPath("/api/scans/s/batches/0/result")).toEqual({ scanId: "s", action: "result", batch: 0 });
    expect(parseScanLedgerPath("/api/scans/s/findings")).toBeNull();
  });
});

describe("scan ledger HTTP routes", () => {
  it("lets fake workers claim, renew and complete without opening the DB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-http-"));
    dirs.push(dir);
    const dbPath = join(dir, "db.sqlite");
    const ledger = new CoverageLedger(dbPath);
    const scan = ledger.createScan(
      { folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 2, budgetUsd: 5 },
      [
        { id: "a", kind: "http-route", path: "a.js", batch: 0 },
        { id: "b", kind: "http-route", path: "b.js", batch: 1 },
      ],
    );
    ledger.close();

    const { base } = await listen(dbPath);
    const claimed = await post(base, `/api/scans/${scan.id}/claim`, { gitHead: "abc" });
    expect(claimed.status).toBe(200);
    const claim = (claimed.json.claim as { batch: number; leaseId: string; budgetShareUsd: number });
    expect(claim.batch).toBe(0);
    expect(claim.leaseId).toMatch(/^lease-/);

    const renewed = await post(base, `/api/scans/${scan.id}/batches/0/lease`, { leaseId: claim.leaseId });
    expect(renewed.status).toBe(200);

    const done = await post(base, `/api/scans/${scan.id}/batches/0/result`, {
      leaseId: claim.leaseId,
      reviewed: true,
      costUsd: 0.5,
      threadId: "thread-a",
      findings: [{ title: "x" }],
    });
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({ accepted: "complete", unitsMarkedReviewed: true });

    const check = new CoverageLedger(dbPath);
    expect(check.getScan(scan.id)?.spentUsd).toBe(0.5);
    expect(check.getScan(scan.id)?.threadIds).toEqual(["thread-a"]);
    expect(check.units(scan.id, "reviewed").map(unit => unit.unitId)).toEqual(["a"]);
    check.close();
  });

  it("refuses forged leases and bad costs with 4xx, and says why a claim came back empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-http-"));
    dirs.push(dir);
    const dbPath = join(dir, "db.sqlite");
    const ledger = new CoverageLedger(dbPath);
    const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 1, budgetUsd: 2 }, [{ id: "a", kind: "exec", path: "a.js", batch: 0 }, { id: "b", kind: "exec", path: "b.js", batch: 1 }]);
    ledger.close();

    const { base } = await listen(dbPath);
    const claim = (await post(base, `/api/scans/${scan.id}/claim`, {})).json.claim as { leaseId: string };
    const url = `/api/scans/${scan.id}/batches/0/result`;
    expect((await post(base, url, { leaseId: "lease-forged", reviewed: true, costUsd: -5 })).status).toBe(400);
    expect((await post(base, url, { leaseId: "lease-forged", reviewed: true, costUsd: 0.1 })).status).toBe(404);
    expect((await post(base, url, { leaseId: claim.leaseId, reviewed: true, costUsd: -5 })).status).toBe(400);
    expect((await post(base, url, { leaseId: claim.leaseId, reviewed: true, findings: "x" })).status).toBe(400);
    expect((await post(base, url, { leaseId: claim.leaseId, reviewed: true, findings: [{ t: "x".repeat(2_000_000) }] })).status).toBe(413);

    const check = new CoverageLedger(dbPath);
    check.addSpend(scan.id, 2);
    check.close();
    expect((await post(base, `/api/scans/${scan.id}/claim`, { excludeBatches: ["1"] })).status).toBe(400);
    const empty = await post(base, `/api/scans/${scan.id}/claim`, {});
    expect(empty.json).toMatchObject({ claim: null, reason: "budget_exhausted" });
  });
});
