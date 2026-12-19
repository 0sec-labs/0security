// The durable SIEM push end to end on the real audit log and the real on-disk queue (SQLite), with a fake collector.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeAuditLog, closeSiemQueue, openSiemQueue, recordAudit, verifyAuditLog } from "@0/engine/storage";
import { startSiemPushFromEnv, requestBackfill } from "./siem-push.js";
import { handleAuditLogRequest, setSiemHealth } from "./web/audit.js";
import { runSiemBackfill } from "./commands/audit-log.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import type { SiemPush } from "./enterprise-bridge.js";

const restores: Array<() => void> = [];
const pushes: SiemPush[] = [];
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const push of pushes.splice(0)) await push.stop();
  for (const server of servers.splice(0)) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
  while (restores.length) restores.pop()!();
  setSiemHealth(undefined);
  closeAuditLog(); closeSiemQueue();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const license = (features: string[]) => { restores.push(applyTestLicense(features)); };
const noLicense = () => {
  const a = process.env.ZERO_LICENSE; const b = process.env.ZERO_LICENSE_FILE;
  delete process.env.ZERO_LICENSE; delete process.env.ZERO_LICENSE_FILE;
  restores.push(() => { if (a !== undefined) process.env.ZERO_LICENSE = a; if (b !== undefined) process.env.ZERO_LICENSE_FILE = b; });
};

interface Hit { seq: number; eventId: string; chainHash: string; chainPrevHash: string }
async function collector() {
  const state = { up: true, hits: [] as Hit[], requests: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c as Buffer));
    req.on("end", () => {
      state.requests++;
      if (!state.up) { res.statusCode = 503; res.end(); return; }
      for (const line of Buffer.concat(chunks).toString("utf8").trim().split("\n")) state.hits.push(JSON.parse(line) as Hit);
      res.statusCode = 200; res.end();
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  return { state, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/in` };
}
function setup(url: string) {
  const dir = mkdtempSync(join(tmpdir(), "zero-siem-push-")); dirs.push(dir);
  const dbPath = join(dir, "server.db");
  const configPath = join(dir, "siem.json");
  writeFileSync(configPath, JSON.stringify({ intervalMs: 600_000, sinks: [{ name: "hook", type: "webhook", url, tokenEnv: "ZERO_TEST_SIEM_TOKEN" }] }));
  return { dbPath, env: { ZERO_SIEM_CONFIG: configPath, ZERO_TEST_SIEM_TOKEN: "t0k" } };
}
const start = (dbPath: string, env: NodeJS.ProcessEnv, warn: (line: string) => void = () => {}) => {
  const push = startSiemPushFromEnv({ getDbPath: () => dbPath, host: "srv", version: "9.9.9", env, warn });
  if (push) pushes.push(push);
  return push;
};
const record = (dbPath: string, n: number) => { for (let i = 0; i < n; i++) recordAudit({ actor: "owner", action: "settings.update", subject: `k${i}`, detail: { key: "k" } }, { dbPath }); };

describe("SIEM push (server wiring)", () => {
  it("does nothing without ZERO_SIEM_CONFIG", () => {
    license(["siem-push"]);
    expect(startSiemPushFromEnv({ getDbPath: () => undefined, host: "h", env: {} })).toBeNull();
  });

  it("without the entitlement it does not start, says why and never reads the config (a bad file does not stop the server)", () => {
    noLicense();
    const warnings: string[] = [];
    expect(() => start("/nonexistent/db", { ZERO_SIEM_CONFIG: "/nonexistent/siem.json" }, line => warnings.push(line))).not.toThrow();
    expect(warnings.join("\n")).toMatch(/ZERO_SIEM_CONFIG is set but the SIEM push is not running.*license/);
    license(["audit-export"]);
    const other: string[] = [];
    expect(start("/nonexistent/db", { ZERO_SIEM_CONFIG: "/nonexistent/siem.json" }, line => other.push(line))).toBeNull();
    expect(other.join("\n")).toMatch(/does not include the SIEM push/);
  });

  it("licensed, a refused config stops the start", () => {
    license(["siem-push"]);
    expect(() => start("/nonexistent/db", { ZERO_SIEM_CONFIG: "/nonexistent/siem.json" })).toThrow(/could not be read/);
  });

  it("delivers real audit events with their chain hashes, survives an outage and a restart on the on-disk queue, and serves health", async () => {
    license(["siem-push"]);
    const c = await collector();
    const { dbPath, env } = setup(c.url);
    record(dbPath, 2); // history before the push starts is not sent on its own
    const first = start(dbPath, env)!;
    expect(first).not.toBeNull();
    record(dbPath, 3);
    await first.poll();
    expect(c.state.hits.map(hit => hit.seq)).toEqual([3, 4, 5]);
    c.state.up = false;
    record(dbPath, 4);
    await first.poll();
    expect(first.health().sinks[0]).toMatchObject({ state: "retrying", lagEvents: 4, lastDeliveredId: 5 });
    await first.stop();
    closeSiemQueue(); closeAuditLog(); // the process ends

    c.state.up = true;
    const second = start(dbPath, env)!;
    setSiemHealth(() => second.health());
    await second.poll();
    const seqs = c.state.hits.map(hit => hit.seq);
    expect(seqs).toEqual([3, 4, 5, 6, 7, 8, 9]);
    // The chain hashes are the log's own: each event links to the one before, and the log still verifies.
    for (let i = 1; i < c.state.hits.length; i++) expect(c.state.hits[i]!.chainPrevHash).toBe(c.state.hits[i - 1]!.chainHash);
    expect(verifyAuditLog({ dbPath }).ok).toBe(true);
    expect(openSiemQueue(dbPath).count()).toBe(0);

    const health = await handleAuditLogRequest("siem-health", "GET", new URLSearchParams(), { teamEnabled: false });
    expect(health).toMatchObject({ status: 200, data: { schema: "0.siem.health.v1", sinks: [{ name: "hook", state: "ok", lastDeliveredId: 9, lagEvents: 0 }] } });
    const denied = await handleAuditLogRequest("siem-health", "GET", new URLSearchParams(), { teamEnabled: true, role: "member", permissions: [] });
    expect(denied?.status).toBe(403);

    // Backfill from another process (the CLI command), picked up by the running server.
    const out: string[] = [];
    runSiemBackfill({ from: "1", db: dbPath }, { out: line => out.push(line), err: line => out.push(line), setExitCode: () => {} });
    expect(out.join("\n")).toMatch(/Backfill requested from audit id 1/);
    await second.poll();
    expect(c.state.hits.map(hit => hit.seq).slice(7)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("siem-health answers 404 when the push is off", async () => {
    expect((await handleAuditLogRequest("siem-health", "GET", new URLSearchParams(), { teamEnabled: false }))?.status).toBe(404);
  });

  it("backfill: refuses an unknown sink, a bad id and an unlicensed install", async () => {
    license(["siem-push"]);
    const c = await collector();
    const { dbPath, env } = setup(c.url);
    const saved = process.env.ZERO_SIEM_CONFIG; process.env.ZERO_SIEM_CONFIG = env.ZERO_SIEM_CONFIG; process.env.ZERO_TEST_SIEM_TOKEN = "t0k";
    restores.push(() => { if (saved === undefined) delete process.env.ZERO_SIEM_CONFIG; else process.env.ZERO_SIEM_CONFIG = saved; delete process.env.ZERO_TEST_SIEM_TOKEN; });
    expect(requestBackfill(dbPath, 1, "nope")).toMatchObject({ ok: false, message: expect.stringMatching(/No sink is named nope.*Sinks: hook/) });
    const errors: string[] = []; let code = -1;
    runSiemBackfill({ from: "0", db: dbPath }, { out: () => {}, err: line => errors.push(line), setExitCode: n => { code = n; } });
    expect(code).toBe(2);
    while (restores.length > 1) restores.splice(0, 1)[0]!();
    noLicense();
    expect(requestBackfill(dbPath, 1)).toMatchObject({ ok: false, message: expect.stringMatching(/license/i) });
  });
});
