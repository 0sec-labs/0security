import { describe, expect, it } from "vitest";
import { createEgressPolicy, EgressPolicyError, parseEgressScope, splitHostPort } from "./egress-policy.js";
import { resolveEgressProxyConfig } from "./egress-config.js";

describe("egress policy floor", () => {
  const policy = createEgressPolicy();
  it("is floor mode without scope", () => expect(policy.mode).toBe("floor"));
  it.each(["169.254.169.254", "fd00:ec2::254", "100.100.100.200", "192.0.0.192", "169.254.1.1", "fe80::1", "::ffff:169.254.169.254"])("denies metadata/link-local %s", address => {
    const verdict = policy.checkAddresses("x.test", 80, [address]);
    expect(verdict.allowed).toBe(false);
  });
  it("labels metadata addresses", () => expect(policy.checkAddresses("x.test", 80, ["169.254.169.254"])).toMatchObject({ allowed: false, code: "metadata" }));
  it("denies metadata names before resolving", () => expect(policy.checkName("metadata.google.internal", 80)).toMatchObject({ allowed: false, code: "metadata" }));
  it("denies loopback and private not in scope", () => {
    for (const address of ["127.0.0.1", "::1", "10.0.0.5", "192.168.1.1", "fd12::1", "100.64.0.1"]) expect(policy.checkAddresses("x.test", 80, [address]).allowed).toBe(false);
  });
  it("allows public addresses", () => expect(policy.checkAddresses("example.org", 443, ["93.184.216.34", "2606:2800:220:1::1"]).allowed).toBe(true));
  it("denies when any answer is private (mixed answers)", () => expect(policy.checkAddresses("example.org", 443, ["93.184.216.34", "10.0.0.1"]).allowed).toBe(false));
  it("allowHosts can open a private host but never metadata", () => {
    const open = createEgressPolicy({ allowHosts: ["internal.test", "169.254.169.254"] });
    expect(open.checkAddresses("internal.test", 80, ["10.0.0.9"]).allowed).toBe(true);
    expect(open.checkAddresses("internal.test", 80, ["169.254.169.254"]).allowed).toBe(false);
    expect(open.checkAddresses("169.254.169.254", 80, ["169.254.169.254"]).allowed).toBe(false);
  });
});

describe("egress policy strict", () => {
  const policy = createEgressPolicy({ scope: ["app.test", "api.test:8443", "*.corp.test", ".lab.test", "10.1.0.0/16", "[fd00::1]", "192.168.7.7"], allowHosts: ["registry.npmjs.org"] });
  it("is strict with scope", () => expect(policy.mode).toBe("strict"));
  it("authorises names, ports, suffixes and CIDRs", () => {
    expect(policy.checkAddresses("app.test", 80, ["10.9.9.9"]).allowed).toBe(true); // exact host listed
    expect(policy.checkAddresses("api.test", 8443, ["93.184.216.34"]).allowed).toBe(true);
    expect(policy.checkAddresses("api.test", 443, ["93.184.216.34"]).allowed).toBe(false);
    expect(policy.checkAddresses("a.corp.test", 443, ["93.184.216.34"]).allowed).toBe(true);
    expect(policy.checkAddresses("corp.test", 443, ["93.184.216.34"]).allowed).toBe(false); // *. is subdomains only
    expect(policy.checkAddresses("lab.test", 443, ["93.184.216.34"]).allowed).toBe(true); // . includes apex
    expect(policy.checkAddresses("10.1.2.3", 80, ["10.1.2.3"]).allowed).toBe(true);
    expect(policy.checkAddresses("10.2.2.3", 80, ["10.2.2.3"]).allowed).toBe(false);
    expect(policy.checkAddresses("fd00::1", 80, ["fd00::1"]).allowed).toBe(true);
    expect(policy.checkAddresses("192.168.7.7", 80, ["192.168.7.7"]).allowed).toBe(true);
  });
  it("a suffix match does not authorise a private answer", () => expect(policy.checkAddresses("x.corp.test", 80, ["10.0.0.1"]).allowed).toBe(false));
  it("denies outside scope but allows allowHosts", () => {
    expect(policy.checkAddresses("evil.test", 443, ["93.184.216.34"])).toMatchObject({ allowed: false, code: "out-of-scope" });
    expect(policy.checkAddresses("registry.npmjs.org", 443, ["104.16.0.1"]).allowed).toBe(true);
  });
  it("refuses unlisted names before any lookup when scope has no IP entries", () => {
    const names = createEgressPolicy({ scope: ["app.test"] });
    expect(names.checkName("evil.test", 80)).toMatchObject({ allowed: false, code: "out-of-scope" });
    expect(names.checkName("app.test", 80).allowed).toBe(true);
  });
  it("keeps the floor even when scope names a metadata address", () => {
    const meta = createEgressPolicy({ scope: ["169.254.169.254", "169.254.0.0/16"] });
    expect(meta.checkAddresses("169.254.169.254", 80, ["169.254.169.254"])).toMatchObject({ allowed: false, code: "metadata" });
  });
  it("an exact host entry authorises every answer, a CIDR-only match needs each answer inside", () => {
    expect(policy.checkAddresses("app.test", 80, ["10.1.0.1", "93.184.216.34"]).allowed).toBe(true);
    expect(policy.checkAddresses("cidr-only.test", 80, ["10.1.0.1", "93.184.216.34"]).allowed).toBe(false);
  });
});

describe("scope parsing", () => {
  it("rejects bad entries", () => {
    for (const bad of ["http://a.test", "a.test/path", "*.com", "10.0.0.0/33", "a b", "*.1.2.3"]) expect(() => parseEgressScope([bad])).toThrow(EgressPolicyError);
  });
  it("splits host and port", () => {
    expect(splitHostPort("[::1]:443")).toEqual({ host: "::1", port: 443 });
    expect(splitHostPort("::1")).toEqual({ host: "::1" });
    expect(splitHostPort("a.test:80")).toEqual({ host: "a.test", port: 80 });
    expect(splitHostPort("a.test:99999")).toBeUndefined();
  });
});

describe("egress config", () => {
  it("floor without scope, strict with scope", () => {
    expect(resolveEgressProxyConfig({ env: {} })).toMatchObject({ enabled: true, mode: "floor" });
    expect(resolveEgressProxyConfig({ scope: ["a.test"], env: {} })).toMatchObject({ enabled: true, mode: "strict" });
  });
  it("can be switched off", () => {
    for (const value of ["off", "0", "false"]) expect(resolveEgressProxyConfig({ scope: ["a.test"], env: { ZERO_EGRESS_PROXY: value } }).enabled).toBe(false);
  });
  it("floor override and strict without scope", () => {
    expect(resolveEgressProxyConfig({ scope: ["a.test"], env: { ZERO_EGRESS_PROXY: "floor" } })).toMatchObject({ mode: "floor", scope: [] });
    expect(resolveEgressProxyConfig({ env: { ZERO_EGRESS_PROXY: "strict" } })).toMatchObject({ mode: "floor" });
  });
  it("reads the allowlist and registries", () => {
    const config = resolveEgressProxyConfig({ allowHosts: ["x.test"], env: { ZERO_EGRESS_ALLOW_HOSTS: "a.test, b.test", ZERO_EGRESS_ALLOW_REGISTRIES: "1" } });
    expect(config.allowHosts).toEqual(expect.arrayContaining(["x.test", "a.test", "b.test", "pypi.org"]));
    expect(resolveEgressProxyConfig({ env: {} }).allowHosts).toEqual([]);
  });
});
