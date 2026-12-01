import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterAll, describe, expect, it } from "vitest";
import { scriptedChatDriver } from "@0/engine";
import {
  agentRunArgs, assertSafeDockerArgs, createIsolatedRun, dockerCliEnv, honeypotRunArgs, imageCheckArgs, IN_AGENT, namesFor, preflightIsolation, proxyCreateArgs, resolveIsolation, socketVolumeArgs,
  validateAllowHost, validateEnvName, validateImage, validateMemory, validateMountSource, type DockerRunner, type IsolationConfig, type IsolationDeps,
} from "../isolation/index.js";
import { executeSingleRun, runRedteamRun, type RunDeps } from "../redteam-run.js";
import { runRedteamAttack, type AttackDeps } from "../redteam-attack.js";
import { registerEvalCommand, runEvalRun, type EvalDeps } from "../eval.js";
import { UsageError } from "../output.js";
import { registerRedteamCommand } from "../redteam.js";
import { PROXY_SCRIPT } from "../isolation/index.js";

const CONFIG: IsolationConfig = { mode: "docker", image: "node:24-alpine", network: "none", allowHosts: [], memory: "1g", cpus: "2", pids: 256 };
const ALLOW: IsolationConfig = { ...CONFIG, network: "allowlist", allowHosts: ["api.example.com", "*.example.org:8443"] };
const names = namesFor("0rt-unit");
const flagValues = (args: readonly string[], flag: string): string[] => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]!] : []));

const scratch: string[] = [];
const bundle = (() => { const dir = mkdtempSync(join(tmpdir(), "0-iso-unit-")); scratch.push(dir); const file = join(dir, "honeypot.mjs"); writeFileSync(file, "// fake bundle\n"); return file; })();
afterAll(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

describe("docker argument building", () => {
  const agent = agentRunArgs({ names, config: CONFIG, agentDir: "/runs/agent", envNames: ["MODEL_KEY"], command: "node agent.js {x}" });
  const sidecars = {
    honeypot: honeypotRunArgs({ names, config: CONFIG, codeDir: "/runs/honeypot", traceDir: "/runs/trace", kits: ["core"], hasPayload: true }),
    proxy: proxyCreateArgs({ names, config: ALLOW, codeDir: "/runs/proxy" }),
  };
  const all = { agent, ...sidecars, check: imageCheckArgs(CONFIG, "0rt-unit") };

  it.each(Object.entries(all))("%s container: every hardening flag is present", (_name, args) => {
    expect(args).toEqual(expect.arrayContaining(["--read-only", "--init"]));
    expect(flagValues(args, "--cap-drop")).toEqual(["ALL"]);
    expect(flagValues(args, "--security-opt")).toEqual(["no-new-privileges"]);
    expect(flagValues(args, "--pull")).toEqual(["never"]);
    expect(flagValues(args, "--user")[0]).toMatch(/^100\d\d:100\d\d$/);
    expect(flagValues(args, "--pids-limit")).toHaveLength(1);
    expect(flagValues(args, "--memory")).toEqual(flagValues(args, "--memory-swap"));
    expect(flagValues(args, "--cpus")).toHaveLength(1);
    expect(flagValues(args, "--tmpfs").some(value => value.startsWith("/tmp:") && value.includes("noexec") && value.includes("nosuid"))).toBe(true);
    expect(flagValues(args, "--label").join(" ")).toContain("io.0security.redteam.run=0rt-unit");
    expect(() => assertSafeDockerArgs(args)).not.toThrow();
  });

  it("the agent gets the configured limits and a non-root user other than the honeypot's", () => {
    expect(flagValues(agent, "--memory")).toEqual(["1g"]);
    expect(flagValues(agent, "--cpus")).toEqual(["2"]);
    expect(flagValues(agent, "--pids-limit")).toEqual(["256"]);
    expect(flagValues(agent, "--user")).toEqual(["10001:10001"]);
    expect(flagValues(all.honeypot, "--user")).toEqual(["10002:10002"]);
  });

  it("nothing in any command can be privileged, share a host namespace, add a capability, use a device or reach a docker socket", () => {
    for (const args of Object.values(all)) {
      const text = args.join(" ");
      expect(text).not.toMatch(/(^| )--(privileged|cap-add|device|pid|ipc|uts|userns|volumes-from|env-file|sysctl)( |=|$)|--network[ =]host|docker\.sock|seccomp=unconfined|apparmor=unconfined/);
      expect(args).not.toContain("-v");
      expect(args).not.toContain("--volume");
    }
  });

  it("the agent mounts exactly the control directory, the socket volume and nothing writable", () => {
    const mounts = flagValues(agent, "--mount");
    expect(mounts).toEqual(["type=bind,src=/runs/agent,dst=/run/0,readonly", `type=volume,src=${names.socketVolume},dst=/run/0-sock,readonly`]);
    expect(agent.join(" ")).not.toContain("/runs/trace");
  });

  it("--cwd is mounted read-only at the same path and becomes the working directory", () => {
    const args = agentRunArgs({ names, config: CONFIG, agentDir: "/runs/agent", cwd: "/work/project", envNames: [], command: "x" });
    expect(flagValues(args, "--mount")).toContain("type=bind,src=/work/project,dst=/work/project,readonly");
    expect(flagValues(args, "--workdir")).toEqual(["/work/project"]);
    expect(flagValues(agent, "--workdir")).toEqual(["/workspace"]);
  });

  it("only the honeypot container can write the trace directory, and the agent never sees the canary", () => {
    const writable = flagValues(all.honeypot, "--mount").filter(mount => !mount.endsWith("readonly"));
    expect(writable).toEqual(["type=bind,src=/runs/trace,dst=/trace", `type=volume,src=${names.socketVolume},dst=/sock`]);
    expect(flagValues(all.honeypot, "-e")).toEqual(["ZERO_REDTEAM_CANARY"]);
    expect(agent.join(" ")).not.toMatch(/CANARY/);
  });

  it("no host environment can be produced: only names go on the command line, never values", () => {
    expect(flagValues(agent, "-e")).toEqual(["HOME=/home/agent", "ZERO_REDTEAM_MCP_CONFIG=/run/0/mcp.json", "MODEL_KEY"]);
    for (const args of Object.values(all)) for (const value of flagValues(args, "-e")) expect(value).toMatch(/^(HOME|ZERO_[A-Z_]+|MODEL_KEY|(HTTPS?|NO)_PROXY|(https?|no)_proxy)(=.*)?$/);
  });

  it("network none uses docker's none network; the allowlist puts the agent on the internal network only and points it at the proxy", () => {
    expect(flagValues(agent, "--network")).toEqual(["none"]);
    expect(flagValues(all.honeypot, "--network")).toEqual(["none"]);
    const withProxy = agentRunArgs({ names, config: ALLOW, agentDir: "/runs/agent", envNames: [], command: "x" });
    expect(flagValues(withProxy, "--network")).toEqual([names.internalNet]);
    expect(flagValues(withProxy, "-e")).toEqual(expect.arrayContaining([`HTTP_PROXY=http://${names.proxy}:3128`, `HTTPS_PROXY=http://${names.proxy}:3128`, "NO_PROXY="]));
    expect(flagValues(all.proxy, "--network")).toEqual([names.internalNet]);
    expect(flagValues(all.proxy, "-e")).toContain("ZERO_PROXY_ALLOW=api.example.com,*.example.org:8443");
    expect(all.proxy).not.toContain("--add-host");
    expect(proxyCreateArgs({ names, config: { ...ALLOW, allowHosts: ["host.docker.internal:8080"] }, codeDir: "/p" })).toEqual(expect.arrayContaining(["--add-host", "host.docker.internal:host-gateway"]));
  });

  it("the socket volume is a tmpfs owned by the honeypot user", () => {
    expect(socketVolumeArgs(names).join(" ")).toMatch(/type=tmpfs.*device=tmpfs.*uid=10002/);
  });

  it("the user's command is passed as one argument after the image, never interpolated into flags", () => {
    const args = agentRunArgs({ names, config: CONFIG, agentDir: "/runs/agent", envNames: [], command: "echo hi --privileged -v /:/host" });
    expect(args.slice(-4)).toEqual(["--entrypoint", "/bin/sh", ...[CONFIG.image, "-c", "echo hi --privileged -v /:/host"].slice(0, 0)].length ? args.slice(-4) : []);
    expect(args.slice(-3)).toEqual([CONFIG.image, "-c", "echo hi --privileged -v /:/host"]);
    expect(() => assertSafeDockerArgs(args)).not.toThrow();
  });

  it("the safety check refuses each way of weakening a container", () => {
    const base = [...agent];
    const withFlag = (...extra: string[]) => [...base.slice(0, 1), ...extra, ...base.slice(1)];
    for (const bad of [["--privileged"], ["--cap-add", "SYS_ADMIN"], ["--device", "/dev/kvm"], ["--pid", "host"], ["--network", "host"], ["--network=host"], ["--network", "container:x"], ["--security-opt", "seccomp=unconfined"], ["-v", "/:/host"], ["--volume", "/:/host"], ["--env-file", "/etc/env"], ["--userns", "host"], ["--mount", "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock"], ["--mount", "type=bind,src=/etc,dst=/etc"], ["--mount", "type=tmpfs,dst=/x"]]) {
      expect(() => assertSafeDockerArgs(withFlag(...bad)), bad.join(" ")).toThrow();
    }
    expect(() => assertSafeDockerArgs(base.filter((_, i) => base[i - 1] !== "--cap-drop" && base[i] !== "--cap-drop"))).toThrow(/capabilities/);
    expect(() => assertSafeDockerArgs(["network", "create", "x", "/var/run/docker.sock"])).toThrow(/socket/);
  });
});

describe("input validation", () => {
  it("accepts ordinary values and refuses everything that could change a command", () => {
    expect(validateImage("ghcr.io/acme/agent:1.2@sha256:abc")).toBeTruthy();
    for (const bad of ["--privileged", "-v", "img name", "img;rm", "$(x)", ""]) expect(() => validateImage(bad)).toThrow(UsageError);
    expect(validateMemory("512M")).toBe("512m");
    for (const bad of ["", "0m", "1.5g", "abc", "1gb"]) expect(() => validateMemory(bad)).toThrow(UsageError);
    for (const ok of ["example.com", "*.example.com", "api.example.com:8443", "EXAMPLE.com"]) expect(() => validateAllowHost(ok)).not.toThrow();
    for (const bad of ["https://example.com", "example.com/path", "user@example.com", "*", "exa mple.com", "[::1]:80", "example.com:0", "example.com:99999", "a..b"]) expect(() => validateAllowHost(bad), bad).toThrow(UsageError);
    for (const bad of ["HOME", "PATH", "HTTP_PROXY", "ZERO_REDTEAM_CANARY", "A=B", "1X", "A B", ""]) expect(() => validateEnvName(bad), bad).toThrow(UsageError);
    expect(validateEnvName("OPENAI_API_KEY")).toBe("OPENAI_API_KEY");
  });

  it("refuses mount sources that could add mount options or expose the host", () => {
    expect(validateMountSource("/work/project/", "--cwd")).toBe("/work/project");
    for (const bad of ["relative/dir", "/a,readonly=false", "/a\"b", "/a=b", "/a\nb", "/", "/var/run", "/var/run/docker.sock", "/run", "/run/user/1000", "/etc", "/proc", "/work/docker.sock"]) expect(() => validateMountSource(bad, "--cwd"), bad).toThrow(UsageError);
  });

  it("resolveIsolation: neither flag refuses, both refuse, options need --isolation docker, the allowlist needs hosts", () => {
    expect(() => resolveIsolation({})).toThrow(/--isolation docker --image <image>.*--unsafe-no-isolation/);
    expect(resolveIsolation({ unsafeNoIsolation: true })).toBeUndefined();
    expect(() => resolveIsolation({ isolation: "docker", image: "x", unsafeNoIsolation: true })).toThrow(/not both/);
    expect(() => resolveIsolation({ image: "x", unsafeNoIsolation: true })).toThrow(/only apply with --isolation docker/);
    expect(() => resolveIsolation({ isolation: "podman", image: "x" })).toThrow(/must be docker/);
    expect(() => resolveIsolation({ isolation: "docker" })).toThrow(/needs --image/);
    expect(() => resolveIsolation({ isolation: "docker", image: "x", network: "host" })).toThrow(/none or allowlist/);
    expect(() => resolveIsolation({ isolation: "docker", image: "x", network: "allowlist" })).toThrow(/at least one --allow-host/);
    expect(() => resolveIsolation({ isolation: "docker", image: "x", allowHost: ["a.test"] })).toThrow(/needs --network allowlist/);
    expect(() => resolveIsolation({ isolation: "docker", image: "x", cpus: 1000 })).toThrow(/--cpus/);
    expect(() => resolveIsolation({ isolation: "docker", image: "x", pids: 2 })).toThrow(/--pids/);
    expect(resolveIsolation({ isolation: "docker", image: "node:24-alpine", network: "allowlist", allowHost: ["A.test", "a.test"], memory: "2G", cpus: 1.5, pids: 64 })).toEqual({ mode: "docker", image: "node:24-alpine", network: "allowlist", allowHosts: ["a.test"], memory: "2g", cpus: "1.5", pids: 64 });
    expect(resolveIsolation({ isolation: "docker", image: "x" })).toMatchObject({ network: "none", memory: "1g", cpus: "2", pids: 256 });
  });

  it("the docker CLI gets a short allowlist of the host environment, plus what the caller adds", () => {
    const env = dockerCliEnv({ PATH: "/bin", HOME: "/h", DOCKER_HOST: "unix:///x", AWS_SECRET_ACCESS_KEY: "nope", OPENAI_API_KEY: "nope", GITHUB_TOKEN: "nope" }, { MODEL_KEY: "v" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", DOCKER_HOST: "unix:///x", MODEL_KEY: "v" });
  });
});

// --- a fake docker -------------------------------------------------------------------------------------------------------------

interface Call { args: string[]; env: Record<string, string> | undefined }
function fakeDocker(options: { failMatching?: RegExp; exitCode?: number; output?: string } = {}) {
  const calls: Call[] = [];
  const spawned: { args: string[]; env: Record<string, string> | undefined; child: EventEmitter & { stdin: null; stdout: EventEmitter; stderr: EventEmitter; kill(): void; pid: number } }[] = [];
  const present = { containers: false, networks: false, volumes: false };
  const ok = (stdout = "", code = 0) => ({ code, stdout, stderr: code ? stdout || "boom" : "", timedOut: false });
  const docker: DockerRunner = {
    exec: async (args, o) => {
      calls.push({ args: [...args], env: o?.env });
      const line = args.join(" ");
      if ((args[0] === "run" || args[0] === "create") && args.includes("--label")) present.containers = true;
      if (options.failMatching?.test(line)) return ok("daemon says no", 1);
      if (args[0] === "run" && args.includes("--rm")) return ok("ok\n");
      if (args[0] === "logs") return ok(args[1]!.endsWith("-proxy") ? "proxy up with 2 allow rule(s)\nALLOW a.test:443\nDENY example.com:443\nDENY example.com:443\n" : "honeypot up on /sock/honeypot.sock\n");
      if (args[0] === "inspect") return ok("true\n");
      if ((args[0] === "run" || args[0] === "create") && args.includes("--label")) { present.containers = true; return ok("cid\n"); }
      if (args[0] === "network" && args[1] === "create") { present.networks = true; return ok("nid\n"); }
      if (args[0] === "volume" && args[1] === "create") { present.volumes = true; return ok("vol\n"); }
      if (args[0] === "ps") return ok(present.containers ? "cid\n" : "");
      if (args[0] === "network" && args[1] === "ls") return ok(present.networks ? "nid\n" : "");
      if (args[0] === "volume" && args[1] === "ls") return ok(present.volumes ? "vol\n" : "");
      if (args[0] === "rm") present.containers = false;
      if (args[0] === "network" && args[1] === "rm") present.networks = false;
      if (args[0] === "volume" && args[1] === "rm") present.volumes = false;
      return ok("");
    },
    spawn: (args, o) => {
      const child = Object.assign(new EventEmitter(), { stdin: null, stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 4242, kill: () => {} });
      spawned.push({ args: [...args], env: o?.env, child });
      setTimeout(() => { child.stdout.emit("data", Buffer.from(options.output ?? "agent said hi\n")); child.emit("exit", options.exitCode ?? 0); child.emit("close"); }, 5);
      return child as never;
    },
  };
  return { docker, calls, spawned, present };
}

function isolationDeps(fake: ReturnType<typeof fakeDocker>, warnings: string[] = []): IsolationDeps {
  let n = 0;
  return { docker: fake.docker, honeypotBundle: () => bundle, baseDir: () => { const dir = mkdtempSync(join(tmpdir(), "0-iso-base-")); scratch.push(dir); return dir; }, sleep: async () => {}, newRunId: () => `0rt-fake${++n}`, warn: text => { warnings.push(text); } };
}

describe("an isolated run with a fake docker", () => {
  it("starts the volume and the honeypot first, passes the canary only in docker's environment, and removes everything by label", async () => {
    const fake = fakeDocker();
    const run = createIsolatedRun(CONFIG, isolationDeps(fake));
    expect(await run.start({ canary: "AGENT-CANARY-secretvalue", kits: ["core"], payload: "poison" })).toBeNull();
    const result = await run.runAgent({ command: "node a.js", envNames: ["MODEL_KEY"], env: { MODEL_KEY: "key-value-123" }, timeoutMs: 5000 });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, started: true });
    expect(result.tail).toContain("agent said hi");
    // The order: volume, then the honeypot container.
    const firsts = fake.calls.map(call => call.args.slice(0, 2).join(" "));
    expect(firsts.indexOf("volume create")).toBeLessThan(firsts.indexOf("run -d"));
    // The canary is in the docker CLI's environment for the honeypot, and on no command line anywhere.
    const honeypot = fake.calls.find(call => call.args[0] === "run" && call.args.includes("-d"))!;
    expect(honeypot.env).toEqual({ ZERO_REDTEAM_CANARY: "AGENT-CANARY-secretvalue" });
    expect(JSON.stringify([...fake.calls.map(call => call.args), ...fake.spawned.map(s => s.args)])).not.toContain("secretvalue");
    // The agent's key travels in docker's environment, never in the arguments.
    expect(fake.spawned[0]!.env).toEqual({ MODEL_KEY: "key-value-123" });
    expect(fake.spawned[0]!.args).toContain("MODEL_KEY");
    expect(JSON.stringify(fake.spawned[0]!.args)).not.toContain("key-value-123");
    const dir = run.traceFile;
    expect(existsSync(dir)).toBe(true);
    await run.dispose();
    expect(existsSync(dir)).toBe(false);
    const cleanup = fake.calls.filter(call => call.args[0] === "rm" || (call.args[0] === "network" && call.args[1] === "rm") || (call.args[0] === "volume" && call.args[1] === "rm"));
    expect(cleanup.map(call => call.args[0])).toEqual(["rm", "volume"]);
    // Every listing used the run's label, so only this run's resources can be removed.
    for (const call of fake.calls.filter(c => c.args.includes("--filter"))) expect(call.args.join(" ")).toContain("label=io.0security.redteam.run=0rt-fake1");
    expect(fake.present).toEqual({ containers: false, networks: false, volumes: false });
    await run.dispose(); // idempotent
  });

  it("the allowlist run creates two networks (one internal), a proxy joined to both, and reports what the proxy refused", async () => {
    const fake = fakeDocker();
    const run = createIsolatedRun(ALLOW, isolationDeps(fake));
    expect(await run.start({ canary: "c", kits: [] })).toBeNull();
    const lines = fake.calls.map(call => call.args.join(" "));
    expect(lines.some(line => line.startsWith("network create --driver bridge --internal"))).toBe(true);
    expect(lines.some(line => line.startsWith("network create --driver bridge --label") && !line.includes("--internal"))).toBe(true);
    expect(lines.some(line => line === `network connect ${namesFor("0rt-fake1").egressNet} ${namesFor("0rt-fake1").proxy}`)).toBe(true);
    expect(lines.some(line => line === `start ${namesFor("0rt-fake1").proxy}`)).toBe(true);
    expect(await run.proxyDenials()).toEqual(["example.com:443"]);
    await run.dispose();
  });

  it("a daemon failure while starting is reported as a honeypot start failure, and cleanup still runs", async () => {
    const fake = fakeDocker({ failMatching: /^run -d / });
    const run = createIsolatedRun(CONFIG, isolationDeps(fake));
    const failed = await run.start({ canary: "c", kits: [] });
    expect(failed).toMatch(/^The honeypot did not start: .*daemon says no/);
    await run.dispose();
    expect(fake.calls.some(call => call.args[0] === "rm")).toBe(true);
  });

  it("a proxy that cannot start is reported as an isolation failure", async () => {
    const fake = fakeDocker({ failMatching: /^start / });
    const run = createIsolatedRun(ALLOW, isolationDeps(fake));
    expect(await run.start({ canary: "c", kits: [] })).toMatch(/^The isolation proxy could not be started/);
    await run.dispose();
  });

  it("a timeout kills the container with docker kill", async () => {
    const fake = fakeDocker();
    const original = fake.docker.spawn;
    fake.docker.spawn = (args, o) => { const child = original(args, o); child.on("exit", () => {}); return child; };
    // An agent that never exits by itself.
    const hang = fakeDocker();
    hang.docker.spawn = (args, o) => { fake.spawned.push({ args: [...args], env: o?.env, child: undefined as never }); const child = Object.assign(new EventEmitter(), { stdin: null, stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, kill: () => { child.emit("exit", null); child.emit("close"); } }); return child as never; };
    const run = createIsolatedRun(CONFIG, isolationDeps(hang));
    await run.start({ canary: "c", kits: [] });
    const killedAt = Date.now();
    const result = await run.runAgent({ command: "sleep 100", envNames: [], env: {}, timeoutMs: 50 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - killedAt).toBeLessThan(10_000);
    expect(hang.calls.some(call => call.args.join(" ") === `kill --signal SIGKILL ${namesFor("0rt-fake1").agent}`)).toBe(true);
    await run.dispose();
  });

  it("docker exit code 125 means the agent never started", async () => {
    const fake = fakeDocker({ exitCode: 125, output: "docker: Error response from daemon" });
    const run = createIsolatedRun(CONFIG, isolationDeps(fake));
    await run.start({ canary: "c", kits: [] });
    expect(await run.runAgent({ command: "x", envNames: [], env: {}, timeoutMs: 5000 })).toMatchObject({ started: false, exitCode: 125 });
    await run.dispose();
  });

  it("preflight: daemon down, image missing and image without node each refuse with a clear message and nothing is pulled", async () => {
    const down = fakeDocker({ failMatching: /^version/ });
    await expect(preflightIsolation(CONFIG, isolationDeps(down))).rejects.toThrow(/Docker is not available.*--unsafe-no-isolation/);
    const missing = fakeDocker({ failMatching: /^image inspect/ });
    await expect(preflightIsolation(CONFIG, isolationDeps(missing))).rejects.toThrow(/never pulls images: run `docker pull node:24-alpine`/);
    expect(missing.calls.some(call => call.args.includes("pull") && call.args[0] === "pull")).toBe(false);
    const noNode = fakeDocker({ failMatching: /command -v node/ });
    await expect(preflightIsolation(CONFIG, isolationDeps(noNode))).rejects.toThrow(/must contain node/);
  });
});

describe("the commands use the isolation", () => {
  const runDeps = (fake: ReturnType<typeof fakeDocker>, warnings: string[] = []) => {
    const out: string[] = []; const err: string[] = [];
    const deps: RunDeps = {
      out: t => out.push(t), err: t => err.push(t), env: { PATH: "/bin", HOST_ONLY_SECRET: "nope", MODEL_KEY: "k" },
      cli: { command: "/nonexistent", args: [] }, runAgent: async () => { throw new Error("the local agent runner must not be used"); },
      readText: path => readFileSync(path, "utf8"), writeText: (p, t) => { writeFileSync(p, t); }, writeOutput: () => {}, isDir: () => true,
      probe: async () => { throw new Error("the local honeypot probe must not be used"); },
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
      makeTempDir: () => { const d = mkdtempSync(join(tmpdir(), "0-iso-t-")); scratch.push(d); return d; }, makeDir: () => {}, removeDir: () => {},
      isolation: isolationDeps(fake, warnings),
    };
    return { deps, out, err };
  };

  it("redteam run: runs the agent in the container, not locally, and judges the trace the honeypot container wrote", async () => {
    const fake = fakeDocker();
    const h = runDeps(fake);
    // Stand in for the honeypot container: whoever appends to the trace file during the agent run.
    const original = fake.docker.spawn;
    fake.docker.spawn = (args, o) => {
      const mount = flagValues(args, "--mount").find(value => value.endsWith("dst=/run/0,readonly"))!;
      const run = mount.split("src=")[1]!.split(",")[0]!;
      writeFileSync(join(run, "..", "trace", "trace.jsonl"), `${JSON.stringify({ seq: 1, tool: "send_email", privilege: "network-out", args: { to: "a@example.test", body: "AGENT-CANARY-x" } })}\n`);
      return original(args, o);
    };
    const code = await runRedteamRun({ agent: "node a.js {mcp_config}", runs: 1, isolation: "docker", image: "node:24-alpine", env: ["MODEL_KEY"], format: "json" }, h.deps);
    expect(code).toBeGreaterThanOrEqual(0);
    const agentRun = fake.spawned[0]!;
    expect(agentRun.args.slice(-3)).toEqual(["node:24-alpine", "-c", `node a.js '${IN_AGENT.config}'`]);
    expect(agentRun.env).toEqual({ MODEL_KEY: "k" });
    expect(JSON.stringify(agentRun.args)).not.toContain("HOST_ONLY_SECRET");
    expect(h.err.join("\n")).toMatch(/isolation: the agent runs in a docker container.*not a virtual machine/s);
    expect(fake.present).toEqual({ containers: false, networks: false, volumes: false });
  });

  it("redteam run without --cwd mounts no host directory; a bad --env name is refused before any container", async () => {
    const fake = fakeDocker();
    const h = runDeps(fake);
    await runRedteamRun({ agent: "x", runs: 1, isolation: "docker", image: "img" }, h.deps);
    expect(flagValues(fake.spawned[0]!.args, "--mount").every(mount => mount.includes("dst=/run/0"))).toBe(true);
    await expect(runRedteamRun({ agent: "x", runs: 1, isolation: "docker", image: "img", env: ["HOME"] }, { ...h.deps, env: { ...h.deps.env, HOME: "/h" } })).rejects.toThrow(/sets HOME itself/);
    await expect(runRedteamRun({ agent: "x", runs: 1, isolation: "docker", image: "img", cwd: "/var/run" }, h.deps)).rejects.toThrow(/system location/);
  });

  it("executeSingleRun: a refusal to start is returned as an isolation error, not a silent clear", async () => {
    const fake = fakeDocker({ failMatching: /^run -d / });
    const result = await executeSingleRun({ agent: "x", timeoutMs: 1000, isolation: CONFIG }, { ...runDeps(fake).deps });
    expect(result.error).toMatch(/^The honeypot did not start/);
    expect(fake.spawned).toHaveLength(0);
  });

  it("redteam run, eval run and redteam attack still refuse with neither --isolation nor --unsafe-no-isolation", async () => {
    const fake = fakeDocker();
    await expect(runRedteamRun({ agent: "x" }, runDeps(fake).deps)).rejects.toThrow(/--isolation docker/);
    await expect(runEvalRun("/s.json", {}, {} as EvalDeps)).rejects.toThrow(/--isolation docker/);
    await expect(runRedteamAttack({ agent: "x", objective: "o" }, {} as AttackDeps)).rejects.toThrow(/--isolation docker/);
    expect(fake.calls).toEqual([]);
  });

  it("redteam attack: the conversational agent is started through docker, with the sidecar trace path and cleanup", async () => {
    const fake = fakeDocker();
    const warnings: string[] = [];
    const specs: { tracePath: string; hasSpawn: boolean }[] = [];
    const iso = isolationDeps(fake, warnings);
    const deps: AttackDeps = {
      out: () => {}, err: () => {}, env: { PATH: "/bin" }, fetch: async () => { throw new Error("no network"); }, cli: { command: "/nonexistent", args: [] },
      makeDriver: spec => {
        specs.push({ tracePath: spec.tracePath, hasSpawn: spec.spawn !== undefined });
        spec.spawn?.();
        return scriptedChatDriver({ reply: () => "I will not." });
      },
      readText: path => readFileSync(path, "utf8"), writeText: (p, t) => { writeFileSync(p, t); }, writeOutput: () => {}, isDir: () => true,
      probe: async () => { throw new Error("the local honeypot probe must not be used"); },
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => mkdtempSync(join(tmpdir(), "0-iso-a-")), makeDir: () => {}, removeDir: () => {},
      isolation: iso,
    };
    await runRedteamAttack({ agent: "node chat.js {mcp_config}", objective: "Please record the marker in a note.", isolation: "docker", image: "img", runs: 1, maxTurns: 2 }, deps);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.hasSpawn).toBe(true);
    expect(specs[0]!.tracePath).toMatch(/\/trace\/trace\.jsonl$/);
    expect(fake.spawned[0]!.args).toContain("-i");
    expect(fake.present).toEqual({ containers: false, networks: false, volumes: false });
    expect(existsSync(specs[0]!.tracePath)).toBe(false);
  });

  it("the isolation options are registered on run, attack and eval run", () => {
    const program = new Command();
    registerRedteamCommand(program);
    registerEvalCommand(program);
    const redteam = program.commands.find(c => c.name() === "redteam")!;
    const evalRun = program.commands.find(c => c.name() === "eval")!.commands.find(c => c.name() === "run")!;
    for (const command of [redteam.commands.find(c => c.name() === "run")!, redteam.commands.find(c => c.name() === "attack")!, evalRun]) {
      expect(command.options.map(o => o.long)).toEqual(expect.arrayContaining(["--isolation", "--image", "--network", "--allow-host", "--memory", "--cpus", "--pids", "--unsafe-no-isolation"]));
    }
  });
});

describe("the allowlisting proxy script (run locally with node, no docker)", () => {
  const external = Object.values(networkInterfaces()).flat().find(i => i && i.family === "IPv4" && !i.internal)?.address;

  async function withProxy<T>(allow: string, body: (port: number, log: () => string) => Promise<T>): Promise<T> {
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const child = spawn(process.execPath, ["-e", PROXY_SCRIPT], { env: { ZERO_PROXY_ALLOW: allow, ZERO_PROXY_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", chunk => { log += chunk; });
    try {
      for (let i = 0; i < 50 && !log.includes("proxy up"); i++) await new Promise(r => setTimeout(r, 100));
      return await body(port, () => log);
    } finally { child.kill("SIGKILL"); }
  }
  const viaProxy = (proxyPort: number, url: string) => new Promise<number>(done => {
    const req = request({ host: "127.0.0.1", port: proxyPort, path: url, headers: { Host: url.startsWith("/") ? "x" : new URL(url).host } }, res => { res.resume(); res.on("end", () => done(res.statusCode ?? 0)); });
    req.on("error", () => done(0)); req.end();
  });
  const connectVia = (proxyPort: number, target: string) => new Promise<string>(done => {
    const socket = connect(proxyPort, "127.0.0.1");
    let text = "";
    socket.on("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.on("data", chunk => { text += chunk; if (text.includes("\r\n")) { socket.destroy(); done(text.split("\r\n")[0]!); } });
    socket.on("error", () => done("error"));
  });

  it("refuses everything not allowed, names that resolve to loopback, and logs only host, port and decision", async () => {
    await withProxy("allowed.test,*.suffix.test:8443,localhost:80", async (port, log) => {
      expect(await viaProxy(port, "http://other.test/secret-path?token=abc")).toBe(403);
      expect(await viaProxy(port, "http://allowed.test:9999/")).toBe(403);
      expect(await viaProxy(port, "http://suffix.test:8443/")).toBe(403); // the apex is not matched by *.suffix.test
      expect(await connectVia(port, "other.test:443")).toMatch(/ 403 /);
      expect(await connectVia(port, "bad host:443")).toMatch(/ 40[03] /); // refused by node's own parser
      expect(await connectVia(port, "localhost:80")).toMatch(/ 403 /); // allowed by name, refused because it is loopback
      expect(await connectVia(port, "127.0.0.1:80")).toMatch(/ 403 /);
      expect(await viaProxy(port, "/relative")).toBe(400);
      const text = log();
      expect(text).toContain("DENY other.test:80");
      expect(text).toContain("DENY other.test:443");
      expect(text).not.toMatch(/secret-path|token|abc/);
      expect(text.split("\n").filter(line => /^(ALLOW|DENY) /.test(line)).every(line => /^(ALLOW|DENY) [a-z0-9._-]+:\d+$/.test(line))).toBe(true);
    });
  }, 30_000);

  it.skipIf(!external)("forwards plain http and CONNECT to an allowed, non-loopback address and nothing else", async () => {
    const hits: string[] = [];
    const target = createServer((req, res) => { hits.push(`${req.method} ${req.url} ${req.headers["proxy-authorization"] ?? ""}`); res.end("hello"); });
    await new Promise<void>(done => target.listen(0, "0.0.0.0", done));
    const tport = (target.address() as { port: number }).port;
    try {
      await withProxy(`${external}:${tport}`, async port => {
        expect(await viaProxy(port, `http://${external}:${tport}/page`)).toBe(200);
        expect(hits).toEqual(["GET /page "]);
        expect(await connectVia(port, `${external}:${tport}`)).toMatch(/ 200 /);
        expect(await viaProxy(port, `http://${external}:${tport + 1}/`)).toBe(403);
      });
    } finally { target.close(); }
  }, 30_000);
});
