/**
 * Linux netns egress allowlist: unit coverage always, live probes when this machine can create namespaces.
 * A skipped live suite prints the probe reason; it never fakes a pass.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { detectSandbox, planSandbox } from "../../../sandbox/backend.js";
import {
  createEgressNetns,
  formatEgressAllow,
  parseEgressAllowEnv,
  parseEgressEndpoint,
  probeNetnsEgress,
  resetNetnsEgressProbe,
  type EgressNetns,
} from "../../../sandbox/netns-egress.js";
import type { SandboxDecl } from "../../../sandbox/policy.js";

describe("egress allowlist parsing", () => {
  it("parses host:port, refuses a missing port, URLs and URLs and wildcards", () => {
    expect(parseEgressEndpoint("Model.Example:443")).toEqual({ ok: true, value: { host: "model.example", port: 443 } });
    expect(parseEgressEndpoint("10.0.0.5:8080")).toEqual({ ok: true, value: { host: "10.0.0.5", port: 8080 } });
    expect(parseEgressEndpoint("10.0.0.5").ok).toBe(false); // a port is required
    expect(parseEgressEndpoint("model.example").ok).toBe(false);
    expect(parseEgressEndpoint("https://x").ok).toBe(false);
    expect(parseEgressEndpoint("*.example.com").ok).toBe(false);
    expect(parseEgressEndpoint("host:99999").ok).toBe(false);
  });
  it("parses ZERO_EGRESS_ALLOW and rejects an empty value", () => {
    expect(parseEgressAllowEnv({})).toEqual({ ok: true, value: null });
    expect(parseEgressAllowEnv({ ZERO_EGRESS_ALLOW: " gw.example:443, 10.1.2.3:80 ,gw.example:443" })).toEqual({
      ok: true,
      value: [{ host: "gw.example", port: 443 }, { host: "10.1.2.3", port: 80 }],
    });
    expect(parseEgressAllowEnv({ ZERO_EGRESS_ALLOW: "  ," }).ok).toBe(false);
    expect(parseEgressAllowEnv({ ZERO_EGRESS_ALLOW: "gw.example:443,other.example" }).ok).toBe(false);
    expect(formatEgressAllow([{ host: "a", port: 1 }, { host: "b", port: 2 }])).toBe("a:1,b:2");
  });
});

resetNetnsEgressProbe();
const probe = probeNetnsEgress({ cache: false });
const linux = process.platform === "linux";
const hostIp = (() => {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const e of entries ?? []) if (e.family === "IPv4" && !e.internal) return e.address;
  }
  return null;
})();
const root = typeof process.getuid === "function" && process.getuid() === 0;
const live = linux && probe.ok && Boolean(hostIp) && !root;
const skipReason = !linux
  ? "not Linux"
  : !probe.ok
    ? `egress netns unavailable: ${probe.detail}`
    : root
      ? "running as root (uid 0): the egress netns refuses to run the program as root"
      : "no non-loopback IPv4 on this host to stand in as the gateway";

describe.skipIf(live)("real Linux egress netns (skipped)", () => {
  it(`skips live netns checks: ${skipReason}`, () => {
    // With ZERO_REQUIRE_NETNS_LIVE=1 a skip is a failure, so a CI lane that is meant to exercise the namespace cannot pass without it.
    if (process.env.ZERO_REQUIRE_NETNS_LIVE === "1") throw new Error(`ZERO_REQUIRE_NETNS_LIVE=1 but the live netns checks cannot run: ${skipReason}`);
    expect(live).toBe(false);
    console.log(`[netns-egress] skipped live checks: ${skipReason}`);
  });
});

/** Python listener: Node's http.Server on the primary interface is unreliable in this environment. */
const listenPython = (host: string, port: number): Promise<{ stop(): void }> =>
  new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", `
import socket
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
s.bind((${JSON.stringify(host)}, ${port}))
s.listen(16)
print("ready", flush=True)
while True:
  c,_=s.accept()
  try:
    c.recv(1024)
    c.sendall(b"HTTP/1.0 200 OK\\r\\nContent-Length:10\\r\\n\\r\\nGATEWAY-OK")
  finally:
    c.close()
`], { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => { child.kill(); reject(new Error("python listener did not start")); }, 4000);
    child.stdout.on("data", d => {
      if (d.toString().includes("ready")) { clearTimeout(timer); resolve({ stop: () => child.kill("SIGTERM") }); }
    });
    child.stderr.on("data", d => process.stderr.write(`[py-listener] ${d}`));
    child.on("error", reject);
  });

const freePort = (): number => {
  // Bind briefly with python to pick an unused port on hostIp.
  const r = spawnSync("python3", ["-c", `
import socket
s=socket.socket(); s.bind((${JSON.stringify(hostIp)}, 0)); print(s.getsockname()[1]); s.close()
`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || "could not allocate port");
  return Number(r.stdout.trim());
};

const fetchVia = (ns: EgressNetns, url: string, timeoutMs = 2500): { ok: boolean; body: string; detail: string } => {
  const script = `const http=require("http"); const req=http.get(${JSON.stringify(url)}, res=>{let d=""; res.on("data", c=>d+=c); res.on("end", ()=>process.stdout.write(d));}); req.setTimeout(${timeoutMs}, ()=>{console.error("timeout"); process.exit(2)}); req.on("error", e=>{console.error(e.code||e.message); process.exit(1)});`;
  const inner = ns.wrap(process.execPath, ["-e", script]);
  const r = spawnSync(inner.file, inner.args, { encoding: "utf8", timeout: timeoutMs + 2000 });
  return { ok: r.status === 0 && (r.stdout || "").includes("GATEWAY-OK"), body: (r.stdout || "").trim(), detail: ((r.stderr || "") + (r.status !== 0 ? ` exit=${r.status}` : "")).trim().slice(0, 200) };
};

describe.skipIf(!live)("real Linux egress netns", () => {
  const stops: Array<() => void> = [];
  afterAll(() => { for (const s of stops) try { s(); } catch { /* done */ } });

  it("allows the gateway endpoint and blocks a disallowed destination", async () => {
    const allowPort = freePort();
    const denyPort = freePort();
    const allow = await listenPython(hostIp!, allowPort); stops.push(allow.stop);
    const deny = await listenPython(hostIp!, denyPort); stops.push(deny.stop);

    const netns = createEgressNetns({
      endpoints: [{ host: hostIp!, port: allowPort }],
      resolve: h => h,
      probe,
      env: { ...process.env, ZERO_EGRESS_ALLOW_PRIVATE: "1" }, // the test host's own address is usually private
    });
    expect(netns.ok, netns.ok ? "" : netns.error).toBe(true);
    if (!netns.ok) return;
    try {
      const ok = fetchVia(netns.value, `http://${hostIp}:${allowPort}/`);
      console.log("[netns-egress] allowlisted gateway:", ok.body || ok.detail);
      expect(ok.ok).toBe(true);

      const denied = fetchVia(netns.value, `http://${hostIp}:${denyPort}/`);
      console.log("[netns-egress] disallowed port:", denied.detail || denied.body);
      expect(denied.ok).toBe(false);

      const external = fetchVia(netns.value, "http://1.1.1.1/", 1500);
      console.log("[netns-egress] external host:", external.detail || external.body);
      expect(external.ok).toBe(false);

      // Blocked-attempt log: a denied packet should leave a kernel LOG line for this namespace.
      const blocked = netns.value.readBlockedAttempts();
      console.log("[netns-egress] blocked attempts:", blocked.map(b => b.dest).join(",") || "(none readable)");
      if (blocked.length === 0) {
        console.log(`[netns-egress] blocked-attempt log empty (kernel log may be unreadable); prefix=${JSON.stringify(netns.value.logPrefix)}`);
      } else {
        expect(blocked.some(b => b.dest.includes(hostIp!) || b.dest.startsWith("1.1.1.1"))).toBe(true);
      }
    } finally {
      netns.value.destroy();
    }
  });

  it("planSandbox wraps bwrap in the egress netns so allow works and deny fails", async () => {
    const status = detectSandbox();
    if (status.backend !== "bwrap") {
      console.log(`[netns-egress] planSandbox live wrap skipped: backend is ${status.backend ?? "none"} (${status.reason})`);
      expect(status.backend === "bwrap").toBe(false);
      return;
    }

    const allowPort = freePort();
    const denyPort = freePort();
    const allow = await listenPython(hostIp!, allowPort); stops.push(allow.stop);
    const deny = await listenPython(hostIp!, denyPort); stops.push(deny.stop);

    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "egr-plan-")));
    const ext = path.join(tmp, "ext");
    fs.mkdirSync(path.join(ext, "scripts"), { recursive: true });
    // process:false so bubblewrap ro-binds the exact node binary (nvm paths under $HOME are not in /usr).
    const nodeBin = fs.realpathSync(process.execPath);
    const decl: SandboxDecl = { network: { hosts: [`${hostIp}:${allowPort}`] }, process: false, programs: [], readPaths: [], writePaths: [] };
    const pathEnv = `${path.dirname(nodeBin)}:/usr/bin:/bin:${process.env.PATH ?? ""}`;

    const runFetch = (url: string) => {
      const body = `const http=require("http"); const req=http.get(${JSON.stringify(url)}, res=>{let d=""; res.on("data", c=>d+=c); res.on("end", ()=>process.stdout.write(d));}); req.setTimeout(2500, ()=>{console.error("timeout"); process.exit(2)}); req.on("error", e=>{console.error(e.code||e.message); process.exit(1)});`;
      const plan = planSandbox({
        decl, extensionDir: ext, workspace: null, argv: [nodeBin, "-e", body], interpreters: ["node"],
        env: { PATH: pathEnv }, cwd: tmp, label: "egress node",
      }, { env: { ZERO_EGRESS_ALLOW_PRIVATE: "1" }, status });
      expect(plan.kind).toBe("sandboxed");
      if (plan.kind !== "sandboxed") return { status: 1, stdout: "", stderr: "not sandboxed" };
      try {
        expect(plan.status).toMatch(/allowlist/);
        expect(plan.status).toMatch(/egress netns/);
        expect(plan.args.join(" ")).toMatch(/netns exec/);
        expect(plan.args).toContain("--share-net");
        const r = spawnSync(plan.file, plan.args, { encoding: "utf8", timeout: 8000, env: { ...process.env, ...plan.env } });
        return { status: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
      } finally {
        plan.cleanup();
      }
    };

    try {
      const ok = runFetch(`http://${hostIp}:${allowPort}/`);
      console.log("[netns-egress] bwrap+netns allow:", ok.stdout.trim(), ok.stderr.trim().slice(0, 160));
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain("GATEWAY-OK");

      const denied = runFetch(`http://${hostIp}:${denyPort}/`);
      console.log("[netns-egress] bwrap+netns deny:", denied.stderr.trim().slice(0, 160), "exit", denied.status);
      expect(denied.status).not.toBe(0);
      expect(denied.stdout).not.toContain("GATEWAY-OK");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
