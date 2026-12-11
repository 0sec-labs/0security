import { execFile } from "node:child_process";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diag } from "../diagnostics/channel.js";
import { EgressLease, egressProxyWanted, targetHostEntry } from "./egress-lease.js";

const leases: EgressLease[] = [];
afterEach(async () => { await Promise.all(leases.splice(0).map(lease => lease.release())); });
const lease = (key: object, host: ConstructorParameters<typeof EgressLease>[1], env: NodeJS.ProcessEnv, audit = () => {}) => {
  const made = new EgressLease(key, host, audit, env); leases.push(made); return made;
};

describe("egress lease", () => {
  it("under vitest it is off unless asked, and opens no socket", async () => {
    expect(egressProxyWanted({}, { VITEST: "true" })).toBe(false);
    expect(egressProxyWanted({}, { VITEST: "true", ZERO_EGRESS_PROXY: "floor" })).toBe(true);
    expect(await lease({}, { target: "example.com" }, { VITEST: "true" }).shellEnv()).toEqual({});
  });
  it("is on by default outside tests, and off only when told", () => {
    expect(egressProxyWanted({}, {})).toBe(true);
    expect(egressProxyWanted({}, { ZERO_EGRESS_PROXY: "off" })).toBe(false);
    expect(egressProxyWanted({ egressScope: ["a.com"] }, { ZERO_EGRESS_PROXY: "off" })).toBe(false);
    expect(egressProxyWanted({ egressScope: ["a.com"] }, { VITEST: "1" })).toBe(true);
  });
  it("starts a floor by default: a local server is reachable, metadata is refused", async () => {
    const decisions: Array<{ decision: string }> = [];
    const server = http.createServer((_req, res) => res.end("local-ok"));
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const env = await lease({}, { target: "/some/folder" }, {}, d => decisions.push(d)).shellEnv();
      const port = (server.address() as { port: number }).port;
      const out = await new Promise<string>(resolve => execFile("curl", ["-s", "--max-time", "5", `http://127.0.0.1:${port}/`], { env: { ...process.env, ...env } }, (_e, stdout) => resolve(stdout)));
      expect(out).toBe("local-ok");
      const meta = await rawRequest(Number(new URL(env.HTTP_PROXY!).port), "GET http://169.254.169.254/ HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n");
      expect(meta).toContain("403");
    } finally { server.closeAllConnections(); server.close(); }
  });
  it("strict from ZERO_EGRESS_PROXY=strict uses the URL target as the scope; a folder target stays floor", async () => {
    const strictEnv = await lease({}, { target: "https://app.example.com" }, { ZERO_EGRESS_PROXY: "strict" }).shellEnv();
    const denied = await rawRequest(Number(new URL(strictEnv.HTTP_PROXY!).port), "GET http://other.test:1/ HTTP/1.1\r\nHost: other.test\r\n\r\n");
    expect(denied).toContain("403");
    const floorEnv = await lease({}, { target: "/some/folder" }, { ZERO_EGRESS_PROXY: "strict" }).shellEnv();
    const local = await rawRequest(Number(new URL(floorEnv.HTTP_PROXY!).port), "GET http://127.0.0.1:1/ HTTP/1.1\r\nHost: 127.0.0.1:1\r\n\r\n");
    expect(local).toContain("502");
  });
  it("an explicit scope list in the env makes it strict, and a bad scope degrades to the floor with a warning", async () => {
    const warnSpy = vi.spyOn(diag, "warn");
    try {
      const strictEnv = await lease({}, { target: "/x" }, { ZERO_EGRESS_SCOPE: "app.test" }).shellEnv();
      expect(await rawRequest(Number(new URL(strictEnv.HTTP_PROXY!).port), "GET http://127.0.0.1:1/ HTTP/1.1\r\nHost: x\r\n\r\n")).toContain("403");
      const bad = await lease({}, { target: "/x" }, { ZERO_EGRESS_SCOPE: "http://bad/path" }).shellEnv();
      expect(bad.HTTP_PROXY).toBeDefined();
      expect(warnSpy).toHaveBeenCalledWith("egress_proxy", expect.stringContaining("scope ignored"));
    } finally { warnSpy.mockRestore(); }
  });
  it("a proxy that fails to start falls back to no proxy with a warning", async () => {
    const warnSpy = vi.spyOn(diag, "warn");
    const listen = vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server) { queueMicrotask(() => this.emit("error", new Error("EADDRINUSE"))); return this; });
    try {
      expect(await lease({}, { target: "x" }, {}).shellEnv()).toEqual({});
      expect(warnSpy).toHaveBeenCalledWith("egress_proxy", expect.stringContaining("did not start"));
    } finally { listen.mockRestore(); warnSpy.mockRestore(); }
  });
  it("records denials always and allowed decisions sampled", async () => {
    const sink: Array<{ decision: string; count?: number }> = [];
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const env = await lease({}, { target: "/x" }, {}, d => sink.push(d)).shellEnv();
      const port = (server.address() as { port: number }).port;
      for (let i = 0; i < 9; i++) await rawRequest(Number(new URL(env.HTTP_PROXY!).port), `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      await rawRequest(Number(new URL(env.HTTP_PROXY!).port), "GET http://169.254.169.254/ HTTP/1.1\r\nHost: x\r\n\r\n");
      expect(sink.filter(d => d.decision === "allow").map(d => d.count)).toEqual([1, 2, 4, 8]);
      expect(sink.filter(d => d.decision === "deny")).toHaveLength(1);
    } finally { server.closeAllConnections(); server.close(); }
  });
  it("shares one proxy across leases on the same tree and stops after the last release", async () => {
    const key = {};
    const a = lease(key, { target: "x" }, { ZERO_EGRESS_PROXY: "floor" });
    const b = lease(key, { target: "x" }, { ZERO_EGRESS_PROXY: "floor" });
    const envA = await a.shellEnv(), envB = await b.shellEnv();
    expect(envA.HTTP_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
    expect(envB.HTTP_PROXY).toBe(envA.HTTP_PROXY);
    await a.release();
    await expect(fetchStatus(envB.HTTP_PROXY!)).resolves.not.toBe("down");
    await b.release();
    await expect(fetchStatus(envB.HTTP_PROXY!)).resolves.toBe("down");
  });
  it("allows the scan target host and audits a denial", async () => {
    const decisions: unknown[] = [];
    const warnSpy = vi.spyOn(diag, "warn");
    try {
      const l = lease({}, { target: "http://127.0.0.1:9" }, { ZERO_EGRESS_PROXY: "floor" }, d => decisions.push(d));
      const env = await l.shellEnv();
      const url = new URL(env.HTTP_PROXY!);
      const status = await rawRequest(Number(url.port), "GET http://169.254.169.254/ HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n");
      expect(status).toContain("403");
      expect(decisions).toEqual([expect.objectContaining({ decision: "deny", host: "169.254.169.254" })]);
      expect(warnSpy).toHaveBeenCalledWith(
        "egress_blocked",
        expect.stringContaining("169.254.169.254:80"),
        expect.objectContaining({ host: "169.254.169.254", port: 80 }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
  it("derives a host entry from a target", () => {
    expect(targetHostEntry("https://app.example.com:8443/x")).toBe("app.example.com:8443");
    expect(targetHostEntry("localhost:3000")).toBe("localhost:3000");
    expect(targetHostEntry("/Users/me/repo")).toBeUndefined();
    expect(targetHostEntry("some free text")).toBeUndefined();
    expect(targetHostEntry("console")).toBeUndefined();
  });
});

import { connect } from "node:net";
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(request));
    let out = ""; socket.on("data", chunk => { out += chunk; if (out.includes("\r\n\r\n")) { socket.destroy(); resolve(out); } });
    socket.on("error", reject); socket.on("close", () => resolve(out));
  });
}
async function fetchStatus(proxyUrl: string): Promise<string> {
  const port = Number(new URL(proxyUrl).port);
  return new Promise(resolve => { const s = connect(port, "127.0.0.1", () => { s.destroy(); resolve("up"); }); s.on("error", () => resolve("down")); });
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolExecutor } from "./tools.js";

describe("bash through a real ToolExecutor", () => {
  const run = async (env: Record<string, string | undefined>, ctx: Record<string, unknown> = {}) => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    const folder = mkdtempSync(join(tmpdir(), "0-egress-"));
    const executor = new ToolExecutor({ target: "", scanId: "egress-scan", role: "audit", consoleSession: true, scopePath: folder, workspaceRoot: folder, findings: [], attackResults: [], targetInfo: {}, ...ctx }, null);
    try {
      const result = await executor.execute({ id: "1", name: "bash", arguments: { command: "printf '%s' \"$HTTP_PROXY\"" } });
      return String(result.output ?? "");
    } finally {
      await executor.cleanup();
      rmSync(folder, { recursive: true, force: true });
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };
  it("gives bash the proxy env only when configured, and stops the proxy on cleanup", async () => {
    expect(await run({ ZERO_EGRESS_PROXY: undefined, HTTP_PROXY: undefined })).not.toContain("127.0.0.1");
    const url = (await run({ ZERO_EGRESS_PROXY: "floor", HTTP_PROXY: undefined })).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    expect(url).toBeDefined();
    await expect(fetchStatus(url!)).resolves.toBe("down");
    expect(await run({ ZERO_EGRESS_PROXY: undefined, HTTP_PROXY: undefined }, { egressScope: ["example.com"] })).toMatch(/127\.0\.0\.1/);
  });
});
