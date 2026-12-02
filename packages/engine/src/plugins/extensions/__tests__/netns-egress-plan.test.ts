/**
 * Command-plan tests for the Linux egress netns: a fake exec records every ip/iptables/ip6tables/sysctl call, so the
 * sequence, the rollback order and the host side effects are checked without a Linux box. Nothing here creates a
 * real namespace; live behaviour is covered by netns-egress.test.ts where the machine allows it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  classifyIpv4,
  createEgressNetns,
  endpointsFromHosts,
  parseEgressEndpoint,
  pickFreeBlock,
  resetNetnsEgressState,
  sweepStaleEgressNetns,
  usedSubnetBlocks,
  type NetnsExec,
} from "../../../sandbox/netns-egress.js";

const BINS = { ip: "/sbin/ip", iptables: "/sbin/iptables", ip6tables: "/sbin/ip6tables", sysctl: "/sbin/sysctl", sudo: "/usr/bin/sudo", setpriv: "/usr/bin/setpriv" };
const PROBE = { ok: true, runner: "ip" as const, detail: "works" };

interface Fake { calls: string[]; exec: NetnsExec }
const fake = (opts: { forward?: string; addrShow?: string; routeShow?: string; netnsList?: string; rules?: Record<string, string>; fail?: (cmd: string) => boolean } = {}): Fake => {
  const calls: string[] = [];
  const exec: NetnsExec = (file, args) => {
    const cmd = [file, ...args].join(" ");
    calls.push(cmd);
    const ok = (stdout = "") => ({ ok: true, status: 0, stdout, stderr: "" });
    if (opts.fail?.(cmd)) return { ok: false, status: 1, stdout: "", stderr: "boom" };
    if (cmd === "/sbin/sysctl -n net.ipv4.ip_forward") return ok(opts.forward ?? "0");
    if (cmd === "/sbin/ip -o -4 addr show") return ok(opts.addrShow ?? "");
    if (cmd === "/sbin/ip -4 route show") return ok(opts.routeShow ?? "");
    if (cmd === "/sbin/ip netns list") return ok(opts.netnsList ?? "");
    const m = /^\/sbin\/iptables (?:-t nat )?-S (FORWARD|POSTROUTING)$/.exec(cmd);
    if (m) return ok(opts.rules?.[m[1]!] ?? "");
    return ok();
  };
  return { calls, exec };
};

const create = (f: Fake, extra: Partial<Parameters<typeof createEgressNetns>[0]> = {}) =>
  createEgressNetns({ endpoints: [{ host: "gw.example", port: 443 }], probe: PROBE, exec: f.exec, bins: BINS, ids: { uid: 1000, gid: 1000 }, env: {}, resolve: () => ["203.0.113.5", "203.0.113.6"], random: () => 0.5, sweep: false, ...extra });

const idx = (calls: string[], needle: string | RegExp, from = 0): number =>
  calls.findIndex((c, i) => i >= from && (typeof needle === "string" ? c.includes(needle) : needle.test(c)));

beforeEach(() => resetNetnsEgressState());

describe("egress netns command plan", () => {
  it("creates the namespace, turns IPv6 off inside it, then locks OUTPUT down to the resolved addresses", () => {
    const f = fake();
    const r = create(f);
    expect(r.ok).toBe(true);
    const c = f.calls;
    const add = idx(c, "netns add");
    const v6a = idx(c, "net.ipv6.conf.all.disable_ipv6=1");
    const v6d = idx(c, "net.ipv6.conf.default.disable_ipv6=1");
    const up = idx(c, /netns exec \S+ \/sbin\/ip link set 0ep\w+ up/);
    const drop = idx(c, "-P OUTPUT DROP");
    expect(add).toBeGreaterThanOrEqual(0);
    expect(v6a).toBeGreaterThan(add);
    expect(v6d).toBeGreaterThan(add);
    expect(up).toBeGreaterThan(Math.max(v6a, v6d));
    expect(idx(c, "net.ipv6.conf.all.disable_ipv6=1", up)).toBeGreaterThan(up); // written again once the peer is up
    expect(drop).toBeGreaterThan(up);
    expect(c.every(x => !x.includes("ipv6") || x.includes("netns exec"))).toBe(true); // never touches the host's IPv6
    for (const chain of ["OUTPUT", "INPUT", "FORWARD"]) expect(c.some(x => x.includes("netns exec") && x.includes(`/sbin/ip6tables -P ${chain} DROP`))).toBe(true);
    for (const ip of ["203.0.113.5", "203.0.113.6"]) expect(c.some(x => x.includes(`/sbin/iptables -A OUTPUT -d ${ip} -p tcp --dport 443 -j ACCEPT`))).toBe(true);
    const log = idx(c, "-A OUTPUT -j LOG --log-prefix");
    expect(log).toBeGreaterThan(drop);
    if (r.ok) {
      expect(r.value.allowed).toEqual([{ ip: "203.0.113.5", port: 443 }, { ip: "203.0.113.6", port: 443 }]);
      expect(r.value.logPrefix).toMatch(/^0egr.+: $/);
      expect(c.some(x => x.includes(`--log-prefix ${r.value.logPrefix}`))).toBe(true);
    }
  });

  it("readBlockedAttempts parses the injected kernel log for this namespace's prefix", () => {
    let logText = "";
    const r = create(fake(), { kernelLog: () => logText });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    logText = `[0] ${r.value.logPrefix}DST=203.0.113.9 PROTO=TCP DPT=80\n[1] other DST=1.1.1.1 DPT=9\n`;
    expect(r.value.readBlockedAttempts()).toEqual([{ dest: "203.0.113.9:80" }]);
    r.value.destroy();
  });

  it("fails closed when IPv6 cannot be turned off, and rolls back in reverse order", () => {
    const f = fake({ fail: c => c.includes("net.ipv6.conf.default.disable_ipv6=1") });
    const r = create(f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/ipv6-off/);
    const tail = f.calls.slice(idx(f.calls, "disable_ipv6"));
    expect(idx(tail, "iptables -t nat -D POSTROUTING")).toBeLessThan(idx(tail, "link delete"));
    expect(idx(tail, "link delete")).toBeLessThan(idx(tail, "netns delete"));
    expect(f.calls.some(c => c.includes("ip_forward=1"))).toBe(false); // never reached the host-wide change
  });

  it("an ip6tables failure is not fatal once the sysctl succeeded", () => {
    expect(create(fake({ fail: c => c.includes("ip6tables") })).ok).toBe(true);
  });

  it("refuses without sysctl, so IPv6 can never be left on silently", () => {
    expect(create(fake(), { bins: { ...BINS, sysctl: null } }).ok).toBe(false);
  });

  it("tags every host rule with the namespace name and removes exactly those on teardown", () => {
    const f = fake();
    const r = create(f);
    if (!r.ok) throw new Error(r.error);
    const name = r.value.name;
    expect(name).toMatch(/^0sec-egr-\d+-[0-9a-f]+-f0$/); // -f0: ip_forward was off when the run started
    const adds = f.calls.filter(c => /iptables -(I FORWARD|t nat -A POSTROUTING)/.test(c));
    expect(adds).toHaveLength(3);
    for (const a of adds) expect(a).toContain(`--comment ${name}`);
    f.calls.length = 0;
    r.value.destroy();
    expect(f.calls.slice(0, 6).map(c => c.replace(/ --comment \S+/, "").replace(/0e[hp]\w+/, "VETH"))).toEqual([
      "/sbin/iptables -t nat -D POSTROUTING -s 10.76.128.0/30 ! -d 10.76.128.0/30 -m comment -j MASQUERADE",
      "/sbin/iptables -D FORWARD -o VETH -m comment -j ACCEPT",
      "/sbin/iptables -D FORWARD -i VETH -m comment -j ACCEPT",
      "/sbin/sysctl -w net.ipv4.ip_forward=0",
      "/sbin/ip link delete VETH",
      `/sbin/ip netns delete ${name}`,
    ]);
  });

  it("teardown is idempotent", () => {
    const f = fake();
    const r = create(f);
    if (!r.ok) throw new Error(r.error);
    r.value.destroy();
    const n = f.calls.length;
    r.value.destroy();
    expect(f.calls.length).toBe(n);
  });

  it("restores ip_forward only if it changed it, and only when the last run in the process is done", () => {
    const off = fake({ forward: "0" });
    const a = create(off); const b = create(off);
    if (!a.ok || !b.ok) throw new Error("setup failed");
    expect(off.calls.filter(c => c.endsWith("ip_forward=1"))).toHaveLength(1);
    a.value.destroy();
    expect(off.calls.some(c => c.endsWith("ip_forward=0"))).toBe(false);
    b.value.destroy();
    expect(off.calls.filter(c => c.endsWith("ip_forward=0"))).toHaveLength(1);

    resetNetnsEgressState();
    const on = fake({ forward: "1" });
    const c = create(on);
    if (!c.ok) throw new Error("setup failed");
    c.value.destroy();
    expect(on.calls.some(x => /ip_forward=/.test(x))).toBe(false); // was on: never written, never turned off
  });

  it("restores ip_forward when setup fails after changing it", () => {
    const f = fake({ forward: "0", fail: c => c.includes("-A OUTPUT -d 203.0.113.6") });
    expect(create(f).ok).toBe(false);
    const set = idx(f.calls, "ip_forward=1");
    const restore = idx(f.calls, "ip_forward=0");
    expect(set).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(set);
    expect(idx(f.calls, "netns delete")).toBeGreaterThan(restore);
  });

  it("runs privileged commands through sudo -n when that is the runner", () => {
    const f = fake();
    const r = create(f, { probe: { ok: true, runner: "sudo", detail: "works (via sudo -n)" } });
    expect(r.ok).toBe(true);
    expect(f.calls.some(c => c.startsWith("/usr/bin/sudo -n /sbin/ip netns add"))).toBe(true);
    expect(f.calls.some(c => c.startsWith("/usr/bin/sudo -n /sbin/iptables -I FORWARD"))).toBe(true);
    if (!r.ok) return;
    const w = r.value.wrap("/usr/bin/bwrap", ["--x"]);
    expect(w.file).toBe("/usr/bin/sudo");
    expect(w.args).toEqual(["-n", "/sbin/ip", "netns", "exec", r.value.name, "/usr/bin/setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--no-new-privs", "--", "/usr/bin/bwrap", "--x"]);
  });

  it("with the direct runner the program also starts through setpriv, with capabilities cleared", () => {
    const r = create(fake());
    if (!r.ok) throw new Error(r.error);
    const w = r.value.wrap("/usr/bin/bwrap", ["--x"]);
    expect(w.file).toBe("/sbin/ip");
    expect(w.args).toEqual(["netns", "exec", r.value.name, "/usr/bin/setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--no-new-privs", "--", "/usr/bin/bwrap", "--x"]);
  });

  it("refuses without setpriv, with either runner, before changing anything on the host", () => {
    for (const runner of ["ip", "sudo"] as const) {
      const f = fake();
      const r = create(f, { probe: { ok: true, runner, detail: "" }, bins: { ...BINS, setpriv: null } });
      expect(r.ok, runner).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/setpriv.*not found/);
      expect(f.calls).toEqual([]);
    }
  });

  it("refuses when the program would run as uid 0, with either runner", () => {
    for (const runner of ["ip", "sudo"] as const) {
      const f = fake();
      const r = create(f, { probe: { ok: true, runner, detail: "" }, ids: { uid: 0, gid: 0 } });
      expect(r.ok, runner).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/uid 0/);
      expect(f.calls).toEqual([]);
    }
  });
});

describe("destinations and ports", () => {
  const refused = (ip: string, env: Record<string, string> = {}) => create(fake(), { resolve: () => [ip], env });

  it("classifies private, link-local and never-allowed ranges", () => {
    expect(["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "100.127.255.255"].map(classifyIpv4)).toEqual(Array(7).fill("private"));
    expect(["169.254.169.254", "169.254.0.1"].map(classifyIpv4)).toEqual(["link-local", "link-local"]);
    expect(["0.0.0.0", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.0.8"].map(classifyIpv4)).toEqual(Array(7).fill("never"));
    expect(["8.8.8.8", "172.32.0.1", "100.128.0.1", "203.0.113.5", "169.255.0.1"].map(classifyIpv4)).toEqual(Array(5).fill("public"));
  });

  it("refuses loopback, RFC1918, CGNAT, metadata, multicast and reserved addresses, literal or resolved", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "172.20.1.1", "192.168.0.9", "100.64.1.1", "169.254.169.254", "224.0.0.251", "240.0.0.1", "0.0.0.0"]) {
      const f = fake();
      const r = create(f, { endpoints: [{ host: ip, port: 443 }], resolve: h => h });
      expect(r.ok, ip).toBe(false);
      expect(f.calls.some(c => c.includes("netns add")), ip).toBe(false);
    }
    const r = refused("10.0.0.5"); // a name that resolves to a private address
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/ZERO_EGRESS_ALLOW_PRIVATE=1/);
    const m = refused("169.254.169.254");
    if (!m.ok) expect(m.error).toMatch(/metadata.*ZERO_EGRESS_ALLOW_LINK_LOCAL=1/);
  });

  it("refuses a name when any one of its addresses is special", () => {
    expect(create(fake(), { resolve: () => ["203.0.113.5", "10.0.0.7"] }).ok).toBe(false);
  });

  it("honours the operator opt-ins, and never for multicast or reserved", () => {
    expect(refused("10.0.0.5", { ZERO_EGRESS_ALLOW_PRIVATE: "1" }).ok).toBe(true);
    expect(refused("127.0.0.1", { ZERO_EGRESS_ALLOW_PRIVATE: "1" }).ok).toBe(true);
    expect(refused("169.254.169.254", { ZERO_EGRESS_ALLOW_PRIVATE: "1" }).ok).toBe(false); // the private opt-in does not cover metadata
    expect(refused("169.254.169.254", { ZERO_EGRESS_ALLOW_LINK_LOCAL: "1" }).ok).toBe(true);
    expect(refused("10.0.0.5", { ZERO_EGRESS_ALLOW_LINK_LOCAL: "1" }).ok).toBe(false);
    for (const ip of ["224.0.0.1", "240.0.0.1"]) expect(refused(ip, { ZERO_EGRESS_ALLOW_PRIVATE: "1", ZERO_EGRESS_ALLOW_LINK_LOCAL: "1" }).ok).toBe(false);
    expect(refused("10.0.0.5", { ZERO_EGRESS_ALLOW_PRIVATE: "true" }).ok).toBe(false); // exactly "1"
  });

  it("emits TCP-only rules, one per address and port, and no portless ACCEPT", () => {
    const f = fake();
    expect(create(f).ok).toBe(true);
    const accepts = f.calls.filter(c => c.includes("netns exec") && /iptables -A OUTPUT -d /.test(c));
    expect(accepts.map(c => c.replace(/^.*iptables /, ""))).toEqual([
      "-A OUTPUT -d 203.0.113.5 -p tcp --dport 443 -j ACCEPT",
      "-A OUTPUT -d 203.0.113.6 -p tcp --dport 443 -j ACCEPT",
    ]);
  });

  it("refuses an endpoint without a port", () => {
    const e = parseEgressEndpoint("gw.example");
    expect(e.ok).toBe(false);
    if (!e.ok) expect(e.error).toMatch(/needs a TCP port/);
    expect(endpointsFromHosts(["gw.example:443", "gw2.example"]).ok).toBe(false);
  });
});

describe("ip_forward after a crash", () => {
  const stale = { netnsList: "0sec-egr-4242-aa11bb-f0 (id: 0)\n" };
  const sweep = (f: Fake, alive: (pid: number) => boolean = () => false) => sweepStaleEgressNetns({ probe: PROBE, exec: f.exec, bins: BINS, isAlive: alive });

  it("a run records the value it found in its name", () => {
    expect((() => { const r = create(fake({ forward: "1" })); return r.ok ? r.value.name : ""; })()).toMatch(/-f1$/);
  });

  it("the sweep restores ip_forward=0 after the killed run that turned it on, once nobody holds it", () => {
    const f = fake(stale);
    expect(sweep(f)).toEqual(["0sec-egr-4242-aa11bb-f0"]);
    const del = idx(f.calls, "netns delete 0sec-egr-4242-aa11bb-f0");
    expect(del).toBeGreaterThanOrEqual(0);
    expect(idx(f.calls, "/sbin/sysctl -w net.ipv4.ip_forward=0")).toBeGreaterThan(del);
  });

  it("leaves ip_forward alone when the dead run found it already on", () => {
    const f = fake({ netnsList: "0sec-egr-4242-aa11bb-f1\n" });
    sweep(f);
    expect(f.calls.some(c => c.includes("ip_forward"))).toBe(false);
  });

  it("leaves ip_forward alone while another run is still alive", () => {
    const f = fake({ netnsList: "0sec-egr-4242-aa11bb-f0\n0sec-egr-4343-cc22dd-f1\n" });
    sweep(f, pid => pid === 4343);
    expect(f.calls.some(c => c.includes("ip_forward"))).toBe(false);
  });

  it("keeps the dead run's namespace as the record while another run lives, and the last run out restores ip_forward", () => {
    const f = fake({ netnsList: "0sec-egr-4242-aa11bb-f0\n0sec-egr-4343-cc22dd-f1\n" });
    expect(sweep(f, pid => pid === 4343)).toEqual([]);
    expect(f.calls.some(c => c === "/sbin/ip netns delete 0sec-egr-4242-aa11bb-f0")).toBe(false);
    // the other run (alive in the first sweep) finishes; its teardown sweeps once nothing else holds the value
    const g = fake({ netnsList: "0sec-egr-4242-aa11bb-f0\n" });
    expect(sweep(g)).toEqual(["0sec-egr-4242-aa11bb-f0"]);
    expect(g.calls.some(c => c === "/sbin/sysctl -w net.ipv4.ip_forward=0")).toBe(true);
  });

  it("a run's teardown sweeps once it is the last holder in the process", () => {
    const f = fake({ forward: "1" });
    const r = create(f);
    if (!r.ok) throw new Error(r.error);
    f.calls.length = 0;
    r.value.destroy();
    expect(f.calls.filter(c => c === "/sbin/ip netns list")).toHaveLength(1);
  });

  it("leaves ip_forward alone while this process holds it", () => {
    const f = fake(stale);
    const live = create(f);
    if (!live.ok) throw new Error(live.error);
    f.calls.length = 0;
    sweep(f);
    expect(f.calls.some(c => c.includes("ip_forward=0"))).toBe(false);
  });

  it("does not leave a failed run's subnet reserved", () => {
    expect(create(fake({ fail: c => c.includes("link add") })).ok).toBe(false);
    const r = create(fake());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.gateway).toBe("10.76.128.1");
  });
});

describe("subnet selection", () => {
  it("parses host addresses and routes under 10.76/16 into used /30 blocks", () => {
    const used = usedSubnetBlocks("5: 0ehab inet 10.76.3.5/30 scope global\n10.76.7.0/30 dev x\n");
    expect(used.has(3 * 64 + 1)).toBe(true);
    expect(used.has(7 * 64)).toBe(true);
    expect(used.size).toBe(2);
    expect(usedSubnetBlocks("10.76.0.0/16 dev tun0").size).toBe(16384);
    expect(pickFreeBlock(usedSubnetBlocks("10.76.0.0/16 dev tun0"), new Set())).toBeNull();
  });

  it("skips blocks the host or this process already uses", () => {
    expect(pickFreeBlock(new Set([8192]), new Set(), () => 0.5)).not.toBe(8192);
    expect(pickFreeBlock(new Set(), new Set([8192]), () => 0.5)).not.toBe(8192);
  });

  it("picks a different subnet than one already on the host", () => {
    const r = create(fake({ addrShow: "9: x inet 10.76.128.1/30 scope global x" }));
    if (!r.ok) throw new Error(r.error);
    expect(r.value.gateway).not.toBe("10.76.128.1");
  });

  it("two concurrent runs in one process get different subnets", () => {
    const f = fake();
    const a = create(f); const b = create(f);
    if (!a.ok || !b.ok) throw new Error("setup failed");
    expect(a.value.gateway).not.toBe(b.value.gateway);
  });
});

describe("startup sweep", () => {
  const rules = {
    FORWARD: "-P FORWARD ACCEPT\n-A FORWARD -i 0ehdead -m comment --comment 0sec-egr-4242-aa11bb -j ACCEPT\n-A FORWARD -i 0ehlive -m comment --comment 0sec-egr-4343-cc22dd -j ACCEPT\n-A FORWARD -i docker0 -j ACCEPT",
    POSTROUTING: "-A POSTROUTING -s 10.76.1.0/30 ! -d 10.76.1.0/30 -m comment --comment 0sec-egr-4242-aa11bb -j MASQUERADE",
  };

  it("removes namespaces, veths and tagged rules of dead processes, and leaves live ones and foreign rules alone", () => {
    const f = fake({ netnsList: "0sec-egr-4242-aa11bb (id: 0)\n0sec-egr-4343-cc22dd (id: 1)\nother-ns\n", rules });
    const swept = sweepStaleEgressNetns({ probe: PROBE, exec: f.exec, bins: BINS, ids: { uid: 1000, gid: 1000 }, env: {}, isAlive: pid => pid === 4343 });
    expect(swept).toEqual(["0sec-egr-4242-aa11bb"]);
    expect(f.calls.some(c => c.startsWith("/sbin/iptables -D FORWARD -i 0ehdead -m comment --comment 0sec-egr-4242-aa11bb -j ACCEPT"))).toBe(true);
    expect(f.calls.some(c => c.startsWith("/sbin/iptables -t nat -D POSTROUTING -s 10.76.1.0/30"))).toBe(true);
    expect(f.calls.some(c => c === "/sbin/ip netns delete 0sec-egr-4242-aa11bb")).toBe(true);
    expect(f.calls.some(c => c.includes("4343") && /-D|delete/.test(c))).toBe(false);
    expect(f.calls.some(c => c.includes("docker0") && /-D/.test(c))).toBe(false);
    expect(f.calls.some(c => c.includes("other-ns") && /delete/.test(c))).toBe(false);
  });

  it("cleans rules whose namespace is already gone", () => {
    const f = fake({ netnsList: "", rules });
    expect(sweepStaleEgressNetns({ probe: PROBE, exec: f.exec, bins: BINS, ids: { uid: 1000, gid: 1000 }, env: {}, isAlive: () => false })).toEqual(["0sec-egr-4242-aa11bb", "0sec-egr-4343-cc22dd"]);
  });

  it("runs once per process before the first setup", () => {
    const f = fake({ netnsList: "0sec-egr-4242-aa11bb\n" });
    create(f, { sweep: undefined });
    create(f, { sweep: undefined });
    expect(f.calls.filter(c => c === "/sbin/ip netns list")).toHaveLength(1);
  });
});
