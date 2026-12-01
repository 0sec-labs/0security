import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditSinkConfigError, closeAuditLog, recordAudit, type AuditSink } from "@0/engine/storage";
import { startAuditPush } from "./audit-push.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";

const DAY = 86_400_000;
const restores: Array<() => void> = [];
const sinks: AuditSink[] = [];
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const sink of sinks.splice(0)) await sink.stop();
  for (const server of servers.splice(0)) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
  while (restores.length) restores.pop()!();
  closeAuditLog();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const license = (features: string[], expiredDays?: number) => {
  while (restores.length) restores.pop()!();
  restores.push(applyTestLicense(features, expiredDays === undefined ? {} : { issuedAt: new Date(Date.now() - 400 * DAY).toISOString(), expires: new Date(Date.now() - expiredDays * DAY).toISOString() }));
};
const noLicense = () => {
  while (restores.length) restores.pop()!();
  const a = process.env.ZERO_LICENSE; const b = process.env.ZERO_LICENSE_FILE;
  delete process.env.ZERO_LICENSE; delete process.env.ZERO_LICENSE_FILE;
  restores.push(() => { if (a !== undefined) process.env.ZERO_LICENSE = a; else delete process.env.ZERO_LICENSE; if (b !== undefined) process.env.ZERO_LICENSE_FILE = b; });
};

async function collector() {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c as Buffer));
    req.on("end", () => { bodies.push(Buffer.concat(chunks).toString("utf8")); res.statusCode = 200; res.end(); });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  return { bodies, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/ingest` };
}
const db = () => { const dir = mkdtempSync(join(tmpdir(), "zero-audit-push-")); dirs.push(dir); return { dbPath: join(dir, "audit.db") }; };
const SIEM = "https://siem.example.net/in";

describe("startAuditPush (SIEM push gate)", () => {
  it("does nothing when no URL is set, licensed or not", () => {
    noLicense();
    const warnings: string[] = [];
    expect(startAuditPush({ env: {}, getDbPath: () => undefined, warn: l => warnings.push(l) })).toBeNull();
    expect(warnings).toEqual([]);
  });

  it("without a key does not start, warns naming the feature and the enterprise page, and does not throw", () => {
    noLicense();
    const warnings: string[] = [];
    const sink = startAuditPush({ env: { ZERO_AUDIT_SINK_URL: SIEM }, getDbPath: () => undefined, warn: l => warnings.push(l) });
    expect(sink).toBeNull();
    expect(warnings.join("\n")).toMatch(/ZERO_AUDIT_SINK_URL is set but the audit push is not running\. The SIEM push needs an enterprise license.*https:\/\/0\.security\/enterprise\//);
  });

  it("asks for the license before it reads the setting, so even a bad URL does not stop an unlicensed server", () => {
    noLicense();
    expect(() => startAuditPush({ env: { ZERO_AUDIT_SINK_URL: "ftp://x" }, getDbPath: () => undefined, warn: () => {} })).not.toThrow();
  });

  it("refuses a key without siem-push and a forged key", () => {
    license(["audit-export"]);
    const warnings: string[] = [];
    expect(startAuditPush({ env: { ZERO_AUDIT_SINK_URL: SIEM }, getDbPath: () => undefined, warn: l => warnings.push(l) })).toBeNull();
    expect(warnings.join("\n")).toMatch(/does not include the SIEM push/);
    noLicense();
    process.env.ZERO_LICENSE = "e30.AAAA";
    const forged: string[] = [];
    expect(startAuditPush({ env: { ZERO_AUDIT_SINK_URL: SIEM }, getDbPath: () => undefined, warn: l => forged.push(l) })).toBeNull();
    expect(forged.join("\n")).toMatch(/not valid/);
  });

  it("with a key starts and pushes; a refused setting still throws", async () => {
    license(["siem-push"]);
    const { bodies, url } = await collector();
    const target = db();
    const sink = startAuditPush({ env: { ZERO_AUDIT_SINK_URL: url }, getDbPath: () => target.dbPath, warn: () => {}, intervalMs: 3_600_000 });
    expect(sink).not.toBeNull();
    sinks.push(sink!);
    recordAudit({ actor: "system", action: "pushed.event" }, target);
    await sink!.poll();
    expect(bodies.join("")).toContain("pushed.event");
    expect(() => startAuditPush({ env: { ZERO_AUDIT_SINK_URL: "udp://x" }, getDbPath: () => undefined, warn: () => {} })).toThrow(AuditSinkConfigError);
  });

  it("starts in the grace period; past it does not start", () => {
    license(["siem-push"], 5);
    const env = { ZERO_AUDIT_SINK_URL: SIEM };
    const graceSink = startAuditPush({ env, getDbPath: () => undefined, warn: () => {}, intervalMs: 3_600_000 });
    expect(graceSink).not.toBeNull();
    sinks.push(graceSink!);
    license(["siem-push"], 60);
    const warnings: string[] = [];
    expect(startAuditPush({ env, getDbPath: () => undefined, warn: l => warnings.push(l) })).toBeNull();
    expect(warnings.join("\n")).toMatch(/grace period has ended.*local audit log.*keep working.*https:\/\/0\.security\/enterprise\//);
  });

  it("pauses a running push when the license ends, without touching the local log", async () => {
    license(["siem-push"]);
    const { bodies, url } = await collector();
    const target = db();
    const warnings: string[] = [];
    const sink = startAuditPush({ env: { ZERO_AUDIT_SINK_URL: url }, getDbPath: () => target.dbPath, warn: l => warnings.push(l), intervalMs: 3_600_000 })!;
    sinks.push(sink);
    license(["siem-push"], 60);
    recordAudit({ actor: "system", action: "after.expiry" }, target);
    await sink.poll();
    expect(bodies).toEqual([]);
    expect(warnings.join("\n")).toMatch(/audit push paused/);
    expect(sink.status()).toMatchObject({ sent: 0, dropped: 0 });
  });
});
