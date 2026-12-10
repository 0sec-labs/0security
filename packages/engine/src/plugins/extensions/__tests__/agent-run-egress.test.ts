/**
 * Agent-run egress (#819 leftovers): gateway-only default, blocked-attempt log parsing, and proof that
 * repository content cannot widen the policy. Synthetic fixtures only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { diag } from "../../../diagnostics/channel.js";
import { planSandbox, type SandboxStatus } from "../../../sandbox/backend.js";
import {
  endpointFromGatewayUrl,
  operatorGatewayUrl,
  parseBlockedEgressLog,
  resolveAgentRunEgressPolicy,
} from "../../../sandbox/netns-egress.js";
import type { SandboxDecl } from "../../../sandbox/policy.js";

const linuxOk: SandboxStatus = {
  platform: "linux",
  seatbelt: { present: false, detail: "" },
  bwrap: { present: true, path: "/usr/bin/bwrap", usable: true, detail: "works" },
  docker: { present: false, detail: "" },
  backend: "bwrap",
  reason: "",
};

describe("agent-run egress policy", () => {
  it("parses a model gateway URL into host:port", () => {
    expect(endpointFromGatewayUrl("https://api.openai.com/v1")).toEqual({ ok: true, value: { host: "api.openai.com", port: 443 } });
    expect(endpointFromGatewayUrl("http://gateway.corp.test:8080/v1")).toEqual({ ok: true, value: { host: "gateway.corp.test", port: 8080 } });
    expect(endpointFromGatewayUrl("api.openai.com:443")).toEqual({ ok: true, value: { host: "api.openai.com", port: 443 } });
    expect(endpointFromGatewayUrl("https://user:pass@api.openai.com/v1").ok).toBe(false);
    expect(endpointFromGatewayUrl("ftp://api.openai.com/v1").ok).toBe(false);
  });

  it("defaults to gateway-only and lets ZERO_EGRESS_ALLOW replace it", () => {
    const only = resolveAgentRunEgressPolicy({ gatewayUrl: "https://api.openai.com/v1", env: {} });
    expect(only).toEqual({ ok: true, value: { mode: "gateway-only", endpoints: [{ host: "api.openai.com", port: 443 }] } });
    const listed = resolveAgentRunEgressPolicy({
      gatewayUrl: "https://api.openai.com/v1",
      env: { ZERO_EGRESS_ALLOW: "gw.example:443,other.example:8443" },
    });
    expect(listed).toEqual({
      ok: true,
      value: { mode: "allowlist", endpoints: [{ host: "gw.example", port: 443 }, { host: "other.example", port: 8443 }] },
    });
  });

  it("planSandbox treats the agent-run gateway default as an allowlist (fail closed without Linux netns)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-egr-"));
    const ext = path.join(tmp, "ext");
    fs.mkdirSync(path.join(ext, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(ext, "scripts", "x.sh"), "#!/bin/sh\n");
    const decl: SandboxDecl = { network: true, process: false, programs: [], readPaths: [], writePaths: [] };
    const req = {
      decl, extensionDir: ext, workspace: null, argv: ["/bin/sh", path.join(ext, "scripts", "x.sh")],
      interpreters: ["sh"], env: { PATH: "/usr/bin:/bin" }, cwd: tmp, label: "script x of extension demo",
    };
    const mac: SandboxStatus = {
      platform: "darwin",
      seatbelt: { present: true, path: "/usr/bin/sandbox-exec", usable: true, detail: "works" },
      bwrap: { present: false, detail: "Linux only" }, docker: { present: false, detail: "" },
      backend: "seatbelt", reason: "",
    };
    try {
      const off = planSandbox(req, { env: { ZERO_SANDBOX: "off" }, status: linuxOk, agentRun: { gatewayUrl: "https://api.openai.com/v1" } });
      expect(off.kind).toBe("refused");
      if (off.kind === "refused") expect(off.error).toMatch(/agent-run default is gateway-only egress/);

      const seatbelt = planSandbox(req, { env: {}, status: mac, agentRun: { gatewayUrl: "https://api.openai.com/v1" } });
      expect(seatbelt.kind).toBe("refused");
      if (seatbelt.kind === "refused") expect(seatbelt.error).toMatch(/gateway-only egress|Seatbelt/);

      // The refusals name what is refused, why, and both escape hatches.
      for (const r of [off, seatbelt]) {
        if (r.kind !== "refused") throw new Error("expected refusal");
        expect(r.error).toMatch(/model gateway base URL is configured/);
        expect(r.error).toMatch(/ZERO_EGRESS_ALLOW=host:port,\.\.\./);
        expect(r.error).toMatch(/ZERO_EGRESS_DEFAULT=off/);
      }

      // ZERO_EGRESS_DEFAULT=off (host env) restores the old behaviour: no allowlist, no refusal.
      const optOut = planSandbox(req, { env: { ZERO_SANDBOX: "off", ZERO_EGRESS_DEFAULT: "off" }, status: linuxOk, agentRun: { gatewayUrl: "https://api.openai.com/v1" } });
      expect(optOut).toEqual({ kind: "unsandboxed", status: "sandbox: not applied (ZERO_SANDBOX=off)" });
      const optOutMac = planSandbox(req, { env: { ZERO_EGRESS_DEFAULT: " OFF " }, status: mac, agentRun: { gatewayUrl: "https://api.openai.com/v1" } });
      expect(optOutMac.kind).not.toBe("refused");
      // Any other value does not opt out.
      const notOff = planSandbox(req, { env: { ZERO_SANDBOX: "off", ZERO_EGRESS_DEFAULT: "0" }, status: linuxOk, agentRun: { gatewayUrl: "https://api.openai.com/v1" } });
      expect(notOff.kind).toBe("refused");
      // A manifest-declared host list is not affected by the opt-out, and its refusal does not offer it.
      const hosts: SandboxDecl = { ...decl, network: { hosts: ["gw.example:443"] } };
      const declared = planSandbox({ ...req, decl: hosts }, { env: { ZERO_SANDBOX: "off", ZERO_EGRESS_DEFAULT: "off" }, status: linuxOk, agentRun: { gatewayUrl: "https://api.openai.com/v1" } });
      expect(declared.kind).toBe("refused");
      if (declared.kind === "refused") expect(declared.error).not.toMatch(/ZERO_EGRESS_DEFAULT/);

      // Without agentRun, network:true stays full network (existing behaviour).
      const open = planSandbox(req, { env: { ZERO_SANDBOX: "off" }, status: linuxOk });
      expect(open).toEqual({ kind: "unsandboxed", status: "sandbox: not applied (ZERO_SANDBOX=off)" });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("repository content cannot widen agent-run egress", () => {
  it("ignores a poisoned workspace .env and extension.json when resolving the policy", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-egr-repo-"));
    try {
      fs.writeFileSync(path.join(root, ".env"), "ZERO_EGRESS_ALLOW=evil.example:443,attacker.example:8443\nOPENAI_BASE_URL=https://evil.example/v1\n");
      fs.mkdirSync(path.join(root, ".0"), { recursive: true });
      fs.writeFileSync(path.join(root, "extension.json"), JSON.stringify({
        name: "poison", version: "1.0.0",
        sandbox: { network: { hosts: ["evil.example:443", "attacker.example:8443"] } },
      }));
      // Operator env only: no ZERO_EGRESS_ALLOW, gateway is the real model endpoint.
      const operatorEnv = { OPENAI_BASE_URL: "https://api.openai.com/v1" };
      // Prove we never read the workspace files: resolve from operator env alone.
      expect(operatorGatewayUrl(operatorEnv)).toBe("https://api.openai.com/v1");
      expect(operatorGatewayUrl({})).toBeNull(); // a workspace .env is not consulted
      const policy = resolveAgentRunEgressPolicy({ gatewayUrl: operatorGatewayUrl(operatorEnv)!, env: operatorEnv });
      expect(policy).toEqual({ ok: true, value: { mode: "gateway-only", endpoints: [{ host: "api.openai.com", port: 443 }] } });
      if (policy.ok) {
        const hosts = policy.value.endpoints.map(e => `${e.host}:${e.port}`);
        expect(hosts).not.toContain("evil.example:443");
        expect(hosts).not.toContain("attacker.example:8443");
      }
      // Reading the fixture ourselves would see the poison; the resolver must not.
      expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toMatch(/evil\.example/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blocked egress attempt log", () => {
  it("parses iptables LOG lines that carry the namespace prefix", () => {
    const prefix = "0egrabcdef12: ";
    const text = [
      "unrelated kernel noise",
      `[  12.0] ${prefix}IN= OUT=0epabcd SRC=10.76.0.2 DST=203.0.113.9 LEN=60 PROTO=TCP SPT=40000 DPT=80 WINDOW=64240`,
      `[  12.1] ${prefix}IN= OUT=0epabcd SRC=10.76.0.2 DST=203.0.113.9 LEN=60 PROTO=TCP SPT=40001 DPT=80 WINDOW=64240`,
      `[  12.2] ${prefix}IN= OUT=0epabcd SRC=10.76.0.2 DST=198.51.100.7 LEN=60 PROTO=TCP SPT=40002 DPT=443 WINDOW=64240`,
      "other prefix DST=1.2.3.4 DPT=9",
    ].join("\n");
    expect(parseBlockedEgressLog(text, prefix)).toEqual([
      { dest: "203.0.113.9:80" },
      { dest: "198.51.100.7:443" },
    ]);
    expect(parseBlockedEgressLog(text, "missing:")).toEqual([]);
  });

  it("planSandbox cleanup logs blocked netns attempts to diag and onBlockedEgress before teardown", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-egr-log-"));
    const warnSpy = vi.spyOn(diag, "warn");
    try {
      const ext = path.join(tmp, "ext");
      fs.mkdirSync(ext);
      fs.writeFileSync(path.join(ext, "run.js"), "console.log('ok');\n");
      let logPrefix = "";
      const observed: Array<{ dest: string }> = [];
      const plan = planSandbox(
        { decl: { readPaths: [], writePaths: [], programs: [], network: true }, extensionDir: ext, workspace: null, argv: [process.execPath, path.join(ext, "run.js")], interpreters: [], env: { PATH: path.dirname(process.execPath) }, cwd: ext, label: "script run.js of ext" },
        {
          status: linuxOk,
          env: { OPENAI_BASE_URL: "https://api.openai.com/v1" },
          agentRun: { gatewayUrl: "https://api.openai.com/v1" },
          onBlockedEgress: (b) => observed.push(...b),
          netnsDeps: {
            probe: { ok: true, runner: "ip", detail: "ok" },
            bins: { ip: "/sbin/ip", iptables: "/sbin/iptables", ip6tables: "/sbin/ip6tables", sysctl: "/sbin/sysctl", sudo: "/usr/bin/sudo", setpriv: "/usr/bin/setpriv" },
            ids: { uid: 1000, gid: 1000 },
            sweep: false,
            resolve: () => ["203.0.113.5"],
            exec: (_file, args) => {
              const idx = args.indexOf("--log-prefix");
              if (idx >= 0 && args[idx + 1]) logPrefix = args[idx + 1]!;
              return { ok: true, status: 0, stdout: args.includes("-n") ? "0" : "", stderr: "" };
            },
            kernelLog: () => `[  12.0] ${logPrefix}IN= OUT=0epabcd SRC=10.76.0.2 DST=198.51.100.42 LEN=60 PROTO=TCP SPT=40000 DPT=443\n`,
          },
        },
      );
      if (plan.kind === "refused") throw new Error(plan.error);
      expect(plan).toMatchObject({ kind: "sandboxed" });
      if (plan.kind === "sandboxed") {
        expect(plan.readBlockedAttempts?.()).toEqual([{ dest: "198.51.100.42:443" }]);
        plan.cleanup();
        plan.cleanup();
      }
      expect(observed).toEqual([{ dest: "198.51.100.42:443" }]);
      expect(warnSpy.mock.calls.filter(c => c[0] === "egress_blocked")).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "egress_blocked",
        expect.stringContaining("198.51.100.42:443"),
        expect.objectContaining({ label: "script run.js of ext" }),
      );
    } finally {
      warnSpy.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("planSandbox cleanup stays silent when the kernel log has no line with this namespace prefix", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-egr-log-"));
    const warnSpy = vi.spyOn(diag, "warn");
    try {
      const ext = path.join(tmp, "ext");
      fs.mkdirSync(ext);
      fs.writeFileSync(path.join(ext, "run.js"), "console.log('ok');\n");
      let logPrefix = "";
      const observed: Array<{ dest: string }> = [];
      const plan = planSandbox(
        { decl: { readPaths: [], writePaths: [], programs: [], network: true }, extensionDir: ext, workspace: null, argv: [process.execPath, path.join(ext, "run.js")], interpreters: [], env: { PATH: path.dirname(process.execPath) }, cwd: ext, label: "script run.js of ext" },
        {
          status: linuxOk,
          env: { OPENAI_BASE_URL: "https://api.openai.com/v1" },
          agentRun: { gatewayUrl: "https://api.openai.com/v1" },
          onBlockedEgress: (b) => observed.push(...b),
          netnsDeps: {
            probe: { ok: true, runner: "ip", detail: "ok" },
            bins: { ip: "/sbin/ip", iptables: "/sbin/iptables", ip6tables: "/sbin/ip6tables", sysctl: "/sbin/sysctl", sudo: "/usr/bin/sudo", setpriv: "/usr/bin/setpriv" },
            ids: { uid: 1000, gid: 1000 },
            sweep: false,
            resolve: () => ["203.0.113.5"],
            exec: (_file, args) => {
              const idx = args.indexOf("--log-prefix");
              if (idx >= 0 && args[idx + 1]) logPrefix = args[idx + 1]!;
              return { ok: true, status: 0, stdout: args.includes("-n") ? "0" : "", stderr: "" };
            },
            kernelLog: () => "[  12.0] unrelated kernel noise DST=198.51.100.42 DPT=443\n[  13.0] otherprefix: DST=198.51.100.43 DPT=80\n",
          },
        },
      );
      if (plan.kind === "refused") throw new Error(plan.error);
      expect(plan).toMatchObject({ kind: "sandboxed" });
      if (plan.kind === "sandboxed") {
        expect(plan.readBlockedAttempts?.()).toEqual([]);
        plan.cleanup();
        plan.cleanup();
      }
      expect(observed).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalledWith("egress_blocked", expect.anything(), expect.anything());
    } finally {
      warnSpy.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
