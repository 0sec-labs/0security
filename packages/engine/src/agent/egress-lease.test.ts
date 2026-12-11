import { afterEach, describe, expect, it, vi } from "vitest";
import { diag } from "../diagnostics/channel.js";
import { EgressLease, egressProxyWanted, targetHostEntry } from "./egress-lease.js";

const leases: EgressLease[] = [];
afterEach(async () => { await Promise.all(leases.splice(0).map(lease => lease.release())); });
const lease = (key: object, host: ConstructorParameters<typeof EgressLease>[1], env: NodeJS.ProcessEnv, audit = () => {}) => {
  const made = new EgressLease(key, host, audit, env); leases.push(made); return made;
};

describe("egress lease", () => {
  it("defaults to the egress floor outside tests", async () => {
    expect(egressProxyWanted({}, {})).toBe(true);
    expect(egressProxyWanted({}, { VITEST: "true" })).toBe(false);
    expect(await lease({}, { target: "example.com" }, { VITEST: "true" }).shellEnv()).toEqual({});
  });
  it("is wanted by ZERO_EGRESS_PROXY or a declared scope", () => {
    expect(egressProxyWanted({}, { ZERO_EGRESS_PROXY: "floor" })).toBe(true);
    expect(egressProxyWanted({}, { ZERO_EGRESS_SCOPE: "allowed.example" })).toBe(true);
    expect(egressProxyWanted({ egressScope: ["a.com"] }, {})).toBe(true);
    expect(egressProxyWanted({ egressScope: ["a.com"] }, { ZERO_EGRESS_PROXY: "off" })).toBe(false);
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
  it("isolates different scopes in the same audit tree", async () => {
    const key = {};
    const floor = lease(key, { target: "fixture" }, { ZERO_EGRESS_PROXY: "floor" });
    const strict = lease(key, { target: "fixture", egressScope: ["allowed.invalid"] }, {});
    const sameScope = lease(key, { target: "fixture", egressScope: ["allowed.invalid"] }, {});
    const floorEnv = await floor.shellEnv();
    const strictEnv = await strict.shellEnv();
    expect(strictEnv.HTTP_PROXY).not.toBe(floorEnv.HTTP_PROXY);
    expect((await sameScope.shellEnv()).HTTP_PROXY).toBe(strictEnv.HTTP_PROXY);

    const port = Number(new URL(strictEnv.HTTP_PROXY!).port);
    const status = await rawRequest(port, "GET http://outside.invalid/ HTTP/1.1\r\nHost: outside.invalid\r\n\r\n");
    expect(status).toContain("403");
    await floor.release();
    expect(await fetchStatus(strictEnv.HTTP_PROXY!)).toBe("up");
    await strict.release();
    expect(await fetchStatus(strictEnv.HTTP_PROXY!)).toBe("up");
    await sameScope.release();
    expect(await fetchStatus(strictEnv.HTTP_PROXY!)).toBe("down");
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
  it("uses the operator's declared scope file for proxy admission", async () => {
    const folder = mkdtempSync(join(tmpdir(), "0-egress-scope-"));
    const scopeFile = join(folder, "allowed.txt");
    const audit = vi.fn();
    const scoped = lease({}, { target: folder }, { ZERO_EGRESS_SCOPE_FILE: scopeFile }, audit);
    try {
      writeFileSync(scopeFile, "# local fixture\nlocalhost:9\n");
      const env = await scoped.shellEnv();
      const port = Number(new URL(env.HTTP_PROXY!).port);
      const status = await rawRequest(port, "GET http://outside.invalid/ HTTP/1.1\r\nHost: outside.invalid\r\n\r\n");
      expect(status).toContain("403");
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ decision: "deny", host: "outside.invalid", mode: "strict" }));
    } finally {
      await scoped.release();
      rmSync(folder, { recursive: true, force: true });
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

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
      return String(result.output ?? result.error ?? "");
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
    expect(await run({ ZERO_EGRESS_PROXY: undefined, ZERO_EGRESS_SCOPE: "example.com" })).toMatch(/127\.0\.0\.1/);
    expect(await run({ ZERO_EGRESS_PROXY: undefined, ZERO_EGRESS_SCOPE: "https://invalid.example/path" }))
      .toBe("Bash refused because its configured network scope could not be loaded or enforced.");
  });
});
