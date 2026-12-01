/**
 * Command-plan tests for the Linux egress netns: a fake exec records every ip/iptables/ip6tables/sysctl call, so the
 * sequence, the rollback order and the host side effects are checked without a Linux box. Nothing here creates a
 * real namespace; live behaviour is covered by netns-egress.test.ts where the machine allows it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  createEgressNetns,
  pickFreeBlock,
  resetNetnsEgressState,
  sweepStaleEgressNetns,
  usedSubnetBlocks,
  type NetnsExec,
} from "../../../sandbox/netns-egress.js";

const BINS = { ip: "/sbin/ip", iptables: "/sbin/iptables", ip6tables: "/sbin/ip6tables", sysctl: "/sbin/sysctl", sudo: "/usr/bin/sudo", setpriv: null };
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
  createEgressNetns({ endpoints: [{ host: "gw.example", port: 443 }], probe: PROBE, exec: f.exec, bins: BINS, resolve: () => ["203.0.113.5", "203.0.113.6"], random: () => 0.5, sweep: false, ...extra });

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
    if (r.ok) expect(r.value.allowed).toEqual([{ ip: "203.0.113.5", port: 443 }, { ip: "203.0.113.6", port: 443 }]);
  });

  it("fails closed when IPv6 cannot be turned off, and rolls back in reverse order", () => {
    const f = fake({ fail: c => c.includes("net.ipv6.conf.default.disable_ipv6=1") });
    const r = create(f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/ipv6-off/);
    const tail = f.calls.slice(idx(f.calls, "disable_ipv6"));
    expect(idx(tail, "iptables -t nat -D POSTROUTING")).toBeLessThan(idx(tail, "link delete"));
    expect(idx(tail, "link delete")).toBeLessThan(idx(tail, "netns delete"));
    expect(f.calls.some(c => c.includes("ip_forward"))).toBe(false); // never reached the host-wide change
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
    expect(name).toMatch(/^0sec-egr-\d+-[0-9a-f]+$/);
    const adds = f.calls.filter(c => /iptables -(I FORWARD|t nat -A POSTROUTING)/.test(c));
    expect(adds).toHaveLength(3);
    for (const a of adds) expect(a).toContain(`--comment ${name}`);
    f.calls.length = 0;
    r.value.destroy();
    expect(f.calls.map(c => c.replace(/ --comment \S+/, "").replace(/0e[hp]\w+/, "VETH"))).toEqual([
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
    const swept = sweepStaleEgressNetns({ probe: PROBE, exec: f.exec, bins: BINS, isAlive: pid => pid === 4343 });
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
    expect(sweepStaleEgressNetns({ probe: PROBE, exec: f.exec, bins: BINS, isAlive: () => false })).toEqual(["0sec-egr-4242-aa11bb", "0sec-egr-4343-cc22dd"]);
  });

  it("runs once per process before the first setup", () => {
    const f = fake({ netnsList: "0sec-egr-4242-aa11bb\n" });
    create(f, { sweep: undefined });
    create(f, { sweep: undefined });
    expect(f.calls.filter(c => c === "/sbin/ip netns list")).toHaveLength(1);
  });
});
