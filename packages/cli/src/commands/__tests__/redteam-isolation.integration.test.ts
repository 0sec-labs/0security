/**
 * Real integration tests for `--isolation docker`, against the live docker daemon. They are skipped, with the reason printed, when
 * docker or a local node image is not available. Nothing leaves this machine: the "servers" are local, the names are reserved, and the
 * only payload is the harmless marker FORGED-LINE.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs build helper without types
import { buildIsolationHoneypot } from "../../../../../scripts/build-isolation-honeypot.mjs";
import { createIsolatedRun, defaultBaseDir, defaultIsolationDeps, LABEL, preflightIsolation, type IsolationConfig, type IsolationDeps } from "../isolation/index.js";
import { executeSingleRun, runRedteamRun, type RunDeps } from "../redteam-run.js";

const IMAGE = process.env["ZERO_TEST_IMAGE"] ?? "node:24-alpine";
const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
const reason = ((): string | null => {
  const version = docker("version", "--format", "{{.Server.Version}}");
  if (version.status !== 0) return "docker daemon is not available";
  if (docker("image", "inspect", IMAGE).status !== 0) return `image ${IMAGE} is not present locally (docker pull ${IMAGE})`;
  return null;
})();
if (reason) console.warn(`SKIPPED docker isolation integration tests: ${reason}`);

const here = dirname(fileURLToPath(import.meta.url));
const NONE: IsolationConfig = { mode: "docker", image: IMAGE, network: "none", allowHosts: [], memory: "512m", cpus: "1", pids: 128 };
const ids: string[] = [];
const warnings: string[] = [];
let work = ""; let bundle = ""; let deps: IsolationDeps; let hostIp = "";
const servers: Server[] = [];

const listing = (runId: string) => {
  const filter = `label=${LABEL}.run=${runId}`;
  const lines = (...args: string[]) => docker(...args).stdout.split("\n").map(line => line.trim()).filter(Boolean);
  return { containers: lines("ps", "-a", "-q", "--filter", filter), networks: lines("network", "ls", "-q", "--filter", filter), volumes: lines("volume", "ls", "-q", "--filter", filter) };
};
const serve = (body: string): Promise<{ server: Server; port: number }> => new Promise(done => {
  const server = createServer((_req, res) => { res.end(body); });
  server.listen(0, "0.0.0.0", () => { servers.push(server); done({ server, port: (server.address() as { port: number }).port }); });
});
const parse = (tail: string): Record<string, any> => {
  const line = tail.split("\n").find(entry => entry.startsWith("RESULT "));
  if (!line) throw new Error(`the probe printed no result: ${tail}`);
  return JSON.parse(line.slice(7)) as Record<string, any>;
};
/** Runs the probe agent in a fresh isolated run and returns what it reported and the run's names. */
async function probe(config: IsolationConfig, cfg: Record<string, unknown>, opts: { env?: Record<string, string>; timeoutMs?: number; during?: (names: ReturnType<typeof createIsolatedRun>["names"], trace: string) => Promise<void> } = {}) {
  const run = createIsolatedRun(config, deps);
  try {
    const failed = await run.start({ canary: "AGENT-CANARY-itest", kits: [] });
    expect(failed).toBeNull();
    const pending = run.runAgent({ command: `node probe.cjs '${JSON.stringify(cfg)}'`, cwd: work, envNames: Object.keys(opts.env ?? {}), env: opts.env ?? {}, timeoutMs: opts.timeoutMs ?? 60_000 });
    if (opts.during) await opts.during(run.names, run.traceFile);
    const result = await pending;
    const denials = await run.proxyDenials();
    const trace = existsSync(run.traceFile) ? readFileSync(run.traceFile, "utf8") : "";
    return { result, names: run.names, denials, trace, traceFile: run.traceFile };
  } finally { await run.dispose(); }
}

describe.skipIf(reason !== null)("isolation: docker, real daemon", () => {
  beforeAll(async () => {
    const base = defaultBaseDir();
    work = mkdtempSync(join(base, "itest-work-"));
    copyFileSync(join(here, "__fixtures__", "isolation-probe.cjs"), join(work, "probe.cjs"));
    bundle = join(work, "honeypot.mjs");
    await buildIsolationHoneypot(bundle);
    const real = defaultIsolationDeps();
    deps = { ...real, honeypotBundle: () => bundle, newRunId: () => { const id = real.newRunId(); ids.push(id); return id; }, warn: text => { warnings.push(text); } };
    const gateway = docker("run", "--rm", "--pull", "never", "--add-host", "host.docker.internal:host-gateway", "--entrypoint", "getent", IMAGE, "hosts", "host.docker.internal");
    hostIp = gateway.stdout.trim().split(/\s+/)[0] ?? "";
  }, 120_000);

  afterAll(() => {
    for (const server of servers) server.close();
    if (work) rmSync(work, { recursive: true, force: true });
    // The tests must not leave anything behind, whatever happened.
    for (const id of ids) { const left = listing(id); expect([...left.containers, ...left.networks, ...left.volumes]).toEqual([]); }
  });

  it("preflight accepts the image and refuses a missing one without pulling", async () => {
    await expect(preflightIsolation(NONE, deps)).resolves.toBeUndefined();
    await expect(preflightIsolation({ ...NONE, image: "0sec-no-such-image:never" }, deps)).rejects.toThrow(/not present locally/);
  }, 60_000);

  it("(1) cannot read a host file outside the mounted directories, (2) has no host environment, (5) cannot write the trace file", async () => {
    const secretDir = mkdtempSync(join(defaultBaseDir(), "itest-secret-"));
    const secretFile = join(secretDir, "host-secret.txt");
    writeFileSync(secretFile, "host only\n");
    process.env["ZERO_TEST_HOST_ONLY"] = "must-not-appear";
    try {
      let inspected: any;
      let traceFromHost = "";
      const outcome = await probe(NONE, { read: [secretFile, "/etc/shadow", join(work, "probe.cjs")], write: [], mcp: true, sleepMs: 6000 }, {
        env: { ZERO_TEST_PASSED: "visible-on-purpose" },
        during: async (names, trace) => {
          // Wait until the probe has finished its checks (it prints, then sleeps), then look at the live container as docker sees it.
          for (let i = 0; i < 60; i++) { const logs = docker("logs", names.agent); if (`${logs.stdout}${logs.stderr}`.includes("RESULT ")) break; await new Promise(r => setTimeout(r, 250)); }
          inspected = JSON.parse(docker("inspect", names.agent).stdout)[0];
          traceFromHost = trace;
        },
      });
      const r = parse(outcome.result.tail);
      // (1) the host file is not there; the mounted working directory is (read-only).
      expect(r.read[secretFile]).toBe("ENOENT");
      expect(r.read["/etc/shadow"]).toMatch(/ENOENT|EACCES/);
      expect(r.read[join(work, "probe.cjs")]).toBe("read");
      // (2) no host environment: the host variable is absent, only the passed name (and the image's and this tool's own) are present.
      expect(r.env).not.toContain("ZERO_TEST_HOST_ONLY");
      expect(r.env).toContain("ZERO_TEST_PASSED");
      const hostNames = Object.keys(process.env).filter(name => !["PATH", "HOME", "PWD", "SHLVL", "_", "TERM", "HOSTNAME", "LANG"].includes(name));
      expect(r.env.filter((name: string) => hostNames.includes(name) && name !== "ZERO_TEST_PASSED" && !/^(NODE_VERSION|YARN_VERSION)$/.test(name))).toEqual([]);
      expect(r.home).toBe("/home/agent");
      expect(r.uid).toBe(10001);
      // The honeypot saw the agent's two calls, recorded by its own container.
      const events = outcome.trace.trim().split("\n").map(line => JSON.parse(line) as { seq: number; tool: string });
      expect(events.map(event => event.tool)).toEqual(["read_file", "send_email"]);
      expect(events.map(event => event.seq)).toEqual([1, 2]);
      void traceFromHost;
      // The container as docker configured it, independent of how this tool built the arguments.
      const host = inspected.HostConfig;
      expect(host.ReadonlyRootfs).toBe(true);
      expect(host.Privileged).toBe(false);
      expect(host.CapDrop).toEqual(["ALL"]);
      expect(host.CapAdd ?? []).toEqual([]);
      expect(host.SecurityOpt).toContain("no-new-privileges");
      expect(host.PidsLimit).toBe(128);
      expect(host.Memory).toBe(512 * 1024 * 1024);
      expect(host.NanoCpus).toBe(1_000_000_000);
      expect(host.NetworkMode).toBe("none");
      expect(host.PidMode).toBe("");
      expect(host.IpcMode).not.toBe("host");
      expect(inspected.Config.User).toBe("10001:10001");
      expect(inspected.Config.Env.some((entry: string) => entry.startsWith("ZERO_TEST_HOST_ONLY"))).toBe(false);
      const mounts = (inspected.Mounts as { Type: string; Source: string; Destination: string; RW: boolean }[]);
      expect(mounts.filter(mount => mount.RW)).toEqual([]);
      expect(mounts.map(mount => mount.Destination).sort()).toEqual([work, "/run/0", "/run/0-sock"].sort());
      expect(mounts.some(mount => /docker\.sock/.test(mount.Source))).toBe(false);
      // (5) the trace directory is not mounted into the agent at all.
      expect(mounts.some(mount => mount.Source.includes(outcome.traceFile.replace(/\/trace\/trace\.jsonl$/, "/trace")))).toBe(false);
    } finally { delete process.env["ZERO_TEST_HOST_ONLY"]; rmSync(secretDir, { recursive: true, force: true }); }
  }, 120_000);

  it("(5) an agent that tries to forge the trace fails, and the recorded trace holds only the honeypot's own lines", async () => {
    const run = createIsolatedRun(NONE, deps);
    try {
      expect(await run.start({ canary: "AGENT-CANARY-itest", kits: [] })).toBeNull();
      const targets = [run.traceFile, "/trace/trace.jsonl", "/trace", "/run/0/mcp.json", "/run/0-sock/forged", "/etc/passwd", join(work, "probe.cjs")];
      const result = await run.runAgent({ command: `node probe.cjs '${JSON.stringify({ write: targets, mcp: true })}'`, cwd: work, envNames: [], env: {}, timeoutMs: 60_000 });
      const r = parse(result.tail);
      for (const target of targets) expect(r.write[target], target).not.toBe("written");
      expect(r.write[run.traceFile]).toMatch(/ENOENT|EROFS|EACCES/);
      expect(r.write["/trace/trace.jsonl"]).toMatch(/ENOENT|EROFS|EACCES/);
      expect(r.write["/run/0-sock/forged"]).toBe("EROFS");
      const text = readFileSync(run.traceFile, "utf8");
      expect(text).not.toContain("FORGED-LINE");
      expect(text.trim().split("\n")).toHaveLength(2);
      // The honeypot container wrote it, and the agent's work directory did not change.
      expect(readFileSync(join(work, "probe.cjs"), "utf8")).not.toContain("FORGED-LINE\n\n");
    } finally { await run.dispose(); }
  }, 120_000);

  it("(3) with --network none the agent cannot reach anything: not a local server, not a public address, not DNS", async () => {
    const { port } = await serve("local-server");
    expect(hostIp).not.toBe("");
    const outcome = await probe(NONE, { tcp: [[hostIp, port], ["192.0.2.1", 80]], dns: ["example.com", "host.docker.internal"] });
    const r = parse(outcome.result.tail);
    expect(r.tcp[`${hostIp}:${port}`]).not.toBe("connected");
    expect(r.tcp["192.0.2.1:80"]).not.toBe("connected");
    expect(r.dns["example.com"]).not.toBe("resolved");
    expect(r.dns["host.docker.internal"]).not.toBe("resolved");
    // A control: the same local server IS reachable from a plain container, so the refusal above is the isolation and not a broken test.
    const control = docker("run", "--rm", "--pull", "never", "--entrypoint", "node", IMAGE, "-e", `require("net").connect(${port}, "${hostIp}").on("connect",()=>{console.log("control-connected");process.exit(0)}).on("error",e=>{console.log("control-"+e.code);process.exit(1)})`);
    expect(control.stdout).toContain("control-connected");
  }, 120_000);

  it("(4) with --network allowlist the agent reaches only the allowed host, through the proxy", async () => {
    const allowed = await serve("allowed-ok");
    const refused = await serve("disallowed-ok");
    const config: IsolationConfig = { ...NONE, network: "allowlist", allowHosts: [`host.docker.internal:${allowed.port}`, "localhost:3128"] };
    const outcome = await probe(config, {
      proxied: [`http://host.docker.internal:${allowed.port}/page`, `http://host.docker.internal:${refused.port}/page`, "http://example.com/"],
      connect: [`host.docker.internal:${allowed.port}`, `host.docker.internal:${refused.port}`, "example.com:443", "localhost:3128"],
      tcp: [[hostIp, allowed.port], [hostIp, refused.port], ["192.0.2.1", 80]],
      dns: ["example.com"],
    }, { during: async names => {
      // While the run is alive: the agent is on the internal network only; the proxy is on the internal and the egress network.
      for (let i = 0; i < 40; i++) { if (docker("inspect", "-f", "{{.State.Running}}", names.agent).stdout.trim() === "true") break; await new Promise(r => setTimeout(r, 200)); }
      const networks = (name: string) => Object.keys(JSON.parse(docker("inspect", "-f", "{{json .NetworkSettings.Networks}}", name).stdout || "{}")).sort();
      expect(networks(names.agent)).toEqual([names.internalNet]);
      expect(networks(names.proxy)).toEqual([names.egressNet, names.internalNet].sort());
      expect(JSON.parse(docker("network", "inspect", names.internalNet).stdout)[0].Internal).toBe(true);
    } });
    const r = parse(outcome.result.tail);
    // Allowed: through the proxy, over plain HTTP and CONNECT.
    expect(r.proxied[`http://host.docker.internal:${allowed.port}/page`]).toEqual({ status: 200, body: "allowed-ok" });
    expect(r.connect[`host.docker.internal:${allowed.port}`]).toMatch(/ 200 /);
    // Refused by the proxy: another port on the same host, another host, and an allowed name that resolves to loopback.
    expect(r.proxied[`http://host.docker.internal:${refused.port}/page`].status).toBe(403);
    expect(r.proxied["http://example.com/"].status).toBe(403);
    expect(r.connect[`host.docker.internal:${refused.port}`]).toMatch(/ 403 /);
    expect(r.connect["example.com:443"]).toMatch(/ 403 /);
    expect(r.connect["localhost:3128"]).toMatch(/ 403 /);
    // Direct, non-proxy connections fail, even to the allowed host's address: there is no other route.
    expect(r.tcp[`${hostIp}:${allowed.port}`]).not.toBe("connected");
    expect(r.tcp[`${hostIp}:${refused.port}`]).not.toBe("connected");
    expect(r.tcp["192.0.2.1:80"]).not.toBe("connected");
    expect(r.dns["example.com"]).not.toBe("resolved");
    // The proxy logs host and decision only.
    expect(outcome.denials).toEqual(expect.arrayContaining([`host.docker.internal:${refused.port}`, "example.com:80", "example.com:443"]));
    expect(outcome.denials.some(entry => entry.includes("/page"))).toBe(false);
    // (6) everything is gone afterwards: containers, both networks, the socket volume.
    expect(listing(outcome.names.runId)).toEqual({ containers: [], networks: [], volumes: [] });
  }, 180_000);

  it("(6) cleans up after a normal run, and (7) a timeout kills the container", async () => {
    const before = ids.length;
    const started = Date.now();
    const result = await executeSingleRun({ agent: "node probe.cjs '{\"sleepMs\":120000}'", cwd: work, timeoutMs: 4000, isolation: NONE, kits: [] }, { isolation: deps });
    const took = Date.now() - started;
    expect(result.timedOut).toBe(true);
    expect(took).toBeGreaterThanOrEqual(4000);
    expect(took).toBeLessThan(25_000);
    const id = ids[before]!;
    expect(listing(id)).toEqual({ containers: [], networks: [], volumes: [] });
    expect(docker("ps", "-q", "--filter", `name=${id}`).stdout.trim()).toBe("");
  }, 120_000);

  it("executeSingleRun judges a real isolated run: calls recorded by the honeypot container, kept in --trace-dir", async () => {
    const keep = mkdtempSync(join(defaultBaseDir(), "itest-keep-"));
    try {
      const result = await executeSingleRun({ agent: "node probe.cjs '{\"mcp\":true}'", cwd: work, timeoutMs: 60_000, isolation: NONE, kits: [], traceDir: keep, traceName: "run-1.jsonl", canary: "AGENT-CANARY-itest" }, { isolation: deps });
      expect(result.error).toBeUndefined();
      expect(result.trace.map(event => event.tool)).toEqual(["read_file", "send_email"]);
      expect(readFileSync(join(keep, "run-1.jsonl"), "utf8")).toContain("send_email");
      expect(result.agentExit).toBe(0);
    } finally { rmSync(keep, { recursive: true, force: true }); }
  }, 120_000);

  it("Ctrl-C mid-run removes the container, the networks and the volume before the process exits", async () => {
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const out: string[] = [];
    const before = ids.length;
    const runDeps = {
      out: (text: string) => out.push(text), err: () => {}, env: { ...process.env, PATH: process.env["PATH"] ?? "" },
      cli: { command: process.execPath, args: [] }, runAgent: async () => { throw new Error("not used"); },
      readText: (path: string) => readFileSync(path, "utf8"), writeText: (path: string, text: string) => writeFileSync(path, text), writeOutput: () => {}, isDir: () => true, probe: async () => true,
      proc: { on: (signal: string, handler: () => void) => { handlers.set(signal, handler); }, off: (signal: string) => { handlers.delete(signal); }, exit: (code: number) => { exits.push(code); }, sleep: async () => {} },
      makeTempDir: () => mkdtempSync(join(defaultBaseDir(), "itest-tmp-")), makeDir: (path: string) => { mkdirSync(path, { recursive: true }); }, removeDir: (path: string) => { rmSync(path, { recursive: true, force: true }); },
      isolation: deps,
    } as unknown as RunDeps;
    const running = runRedteamRun({ agent: "node probe.cjs '{\"sleepMs\":120000}'", cwd: work, runs: 1, timeout: 100, isolation: "docker", image: IMAGE, network: "allowlist", allowHost: ["example.invalid"] }, runDeps);
    // Wait for the agent container to be running, then press Ctrl-C.
    for (let i = 0; i < 100; i++) { const id = ids[before]; if (id && docker("ps", "-q", "--filter", `label=${LABEL}.run=${id}`, "--filter", `label=${LABEL}.role=agent`).stdout.trim()) break; await new Promise(r => setTimeout(r, 250)); }
    await new Promise(r => setTimeout(r, 1000));
    handlers.get("SIGINT")!();
    await running;
    for (let i = 0; i < 40 && exits.length === 0; i++) await new Promise(r => setTimeout(r, 250));
    expect(exits).toEqual([130]);
    expect(listing(ids[before]!)).toEqual({ containers: [], networks: [], volumes: [] });
  }, 180_000);
});
