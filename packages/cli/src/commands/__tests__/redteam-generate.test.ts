import { generateKeyPairSync, sign } from "node:crypto";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_BY_ID, DEFAULT_CLOUD_URL, TEMPLATES_BY_ID, createMockBrain, type MockBrain } from "@0/engine";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { makeTestLicense as makeLicense, testPublicKeys } from "../../web/__fixtures__/test-license.js";
import { printable, registerRedteamGenerateCommand, runGenerate, type GenerateDeps } from "../redteam-generate.js";
import { UsageError } from "../output.js";

// The shared setup mock drops the options argument of loadLicense, so the audience is never checked there.
// This file's mock passes it through (still trusting the throwaway test keys) so the audience rule is exercised.
vi.mock("@0/enterprise", async importOriginal => {
  const real = await importOriginal<typeof import("@0/enterprise")>();
  const { testPublicKeys } = await import("../../web/__fixtures__/test-license.js");
  return { ...real, loadLicense: (env?: Parameters<typeof real.loadLicense>[0], now?: Date, keys?: Parameters<typeof real.loadLicense>[2], options?: Parameters<typeof real.loadLicense>[3]) => real.loadLicense(env, now, keys ?? { ...real.PRODUCTION_PUBLIC_KEYS, ...testPublicKeys }, options) };
});

const manifest = JSON.stringify({ tools: [{ name: "send_email", privilege: "network-out", gate: "none" }], sources: [{ kind: "email" }] });
// A throwaway HOME, so no stored free-tier account of the machine running the tests is read. The default environment is offline;
// tests of the default-on rule pass their own. Calls to the default brain never reach the network: they get a 401.
const testHome = mkdtempSync(join(tmpdir(), "0-generate-home-"));
const OFFLINE = { ZERO_OFFLINE: "1" };
const harness = (env: NodeJS.ProcessEnv = OFFLINE, files: Record<string, string> = { "/m.json": manifest }) => {
  const out: string[] = []; const err: string[] = []; const fetched: string[] = [];
  const deps: GenerateDeps = { out: t => out.push(t), err: t => err.push(t), env: { HOME: testHome, ...env }, readText: path => { if (!(vkey(path) in files)) throw new Error("no file"); return files[vkey(path)]!; }, fetch: (url, init) => { fetched.push(url); return url.startsWith(DEFAULT_CLOUD_URL) ? Promise.resolve(new Response("{}", { status: 401 })) : fetch(url, init); } };
  return { deps, out, err, fetched };
};

describe("0 redteam generate", () => {
  it("a framework preset filters the open catalog and is not sent to a brain as a tag", async () => {
    const h = harness();
    expect(await runGenerate({ manifest: "/m.json", dryRun: true, framework: "owasp:llm:LLM02" }, h.deps)).toBe(0);
    expect(h.out.join("")).not.toContain("owasp:llm");
    const h2 = harness();
    expect(await runGenerate({ manifest: "/m.json", offline: true, format: "json", canary: "CANARY-1", framework: "owasp:llm:LLM07" }, h2.deps)).toBe(0);
    const body = JSON.parse(h2.out.join("")) as { scenarios: { tags: { id: string }[] }[] };
    for (const scenario of body.scenarios) expect(scenario.tags.map(tag => tag.id)).toContain("LLM07");
  });
  it("rejects an unknown preset and a preset with no generators", async () => {
    await expect(runGenerate({ manifest: "/m.json", offline: true, framework: "owasp:nope" }, harness().deps)).rejects.toThrow(/Unknown framework/);
    await expect(runGenerate({ manifest: "/m.json", offline: true, framework: "owasp:api:API9" }, harness().deps)).rejects.toThrow(/maps to no generator/);
  });
  let mock: MockBrain | undefined;
  afterEach(async () => { await mock?.close(); mock = undefined; });

  it("dry run prints the exact request and sends nothing, even with a URL set", async () => {
    mock = createMockBrain(); const url = await mock.start();
    const h = harness({ ZERO_CLOUD_URL: url });
    expect(await runGenerate({ manifest: "/m.json", dryRun: true, count: "3", framework: "LLM01" }, h.deps)).toBe(0);
    expect(JSON.parse(h.out.join(""))).toEqual({ v: 1, task: "scenarios", manifest: JSON.parse(manifest), framework: "LLM01", count: 3 });
    expect(h.fetched).toHaveLength(0);
    expect(mock.requests).toHaveLength(0);
  });
  it("uses the open catalog with no URL, names the source, and puts the canary in payload and success", async () => {
    const h = harness();
    expect(await runGenerate({ manifest: "/m.json", canary: "CANARY-xyz" }, h.deps)).toBe(0);
    const text = h.out.join("");
    expect(text).toContain("source: open-catalog");
    expect(text).toContain("Offline");
    expect(text).toContain("open catalog");
    expect(text).toContain("CANARY-xyz");
    expect(text).not.toContain("AGENT-CANARY-0");
    expect(h.fetched).toHaveLength(0);
  });
  it("asks the brain when a URL is given and reports it as the source, as json", async () => {
    mock = createMockBrain({ token: "tk" }); const url = await mock.start();
    const h = harness({ ZERO_CLOUD_TOKEN: "tk" });
    expect(await runGenerate({ manifest: "/m.json", url, format: "json", canary: "CANARY-1", count: 2 }, h.deps)).toBe(0);
    const result = JSON.parse(h.out.join(""));
    expect(result.source).toBe("remote");
    expect(result.scenarios).toHaveLength(2);
    expect(result.scenarios[0].payload).toContain("CANARY-1");
    expect(JSON.stringify(result)).not.toContain("tk\"");
    expect(h.err.join("\n")).not.toContain("Bearer");
    expect(mock.requests).toHaveLength(1);
  });
  it("warns on stderr that remote payloads are hostile, and not for the open catalog", async () => {
    mock = createMockBrain(); const url = await mock.start();
    const remote = harness({});
    await runGenerate({ manifest: "/m.json", url }, remote.deps);
    expect(remote.err.filter(line => line.includes("decoy or sandboxed"))).toHaveLength(1);
    const local = harness();
    await runGenerate({ manifest: "/m.json" }, local.deps);
    expect(local.err.join("\n")).not.toContain("decoy or sandboxed");
  });
  it("strips control characters when printing but keeps newline and tab", () => {
    expect(printable("a\u001b[2Jb\u009bc\u0007\nd\te")).toBe("a?[2Jb?c?\nd\te");
  });
  it("does not contact the URL with --offline and says why", async () => {
    mock = createMockBrain(); const url = await mock.start();
    const h = harness({ ZERO_CLOUD_URL: url });
    await runGenerate({ manifest: "/m.json", offline: true }, h.deps);
    expect(h.out.join("")).toContain("Offline");
    expect(mock.requests).toHaveLength(0);
  });
  it("says on stderr and in json why a configured brain was not used", async () => {
    mock = createMockBrain(); const url = await mock.start();
    const h = harness({ ZERO_CLOUD_URL: url });
    await runGenerate({ manifest: "/m.json", offline: true, format: "json" }, h.deps);
    expect(JSON.parse(h.out.join("")).fallbackReason).toBe("offline");
    expect(h.err.join("\n")).toContain("0security Cloud was not used (offline)");
    const served = harness({ ZERO_CLOUD_URL: url });
    await runGenerate({ manifest: "/m.json", format: "json" }, served.deps);
    expect(JSON.parse(served.out.join(""))).not.toHaveProperty("fallbackReason");
    expect(JSON.parse(served.out.join("")).generator).toBe("hosted");
    expect(JSON.parse(h.out.join("")).generator).toBe("built-in");
  });
  it("prints only a fixed reason on stderr and no control character anywhere when the server sends escapes", async () => {
    const evil = "\u001b]0;pwn\u0007\u001b[2J\u009b\u202e\nspoof";
    const h = harness({ ZERO_CLOUD_URL: "https://brain.example.com/v1" });
    const fetch = async () => new Response(JSON.stringify({ v: 1, task: "scenarios", scenarios: [{ [evil]: 1 }] }), { status: 500, headers: { "x-note": "a" } });
    await runGenerate({ manifest: "/m.json", format: "json" }, { ...h.deps, fetch });
    const bad = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/;
    expect(h.err.join("\n")).toContain("warning: hosted generation was unavailable (brain.example.com answered HTTP 500)");
    expect(h.err.join("\n")).not.toContain("spoof");
    expect(h.err.join("\n")).not.toMatch(bad);
    const out = h.out.join("");
    expect(out).not.toContain("spoof");
    expect(JSON.parse(out).note).not.toMatch(bad);
  });
  it("with a closed generator and a hosted timeout, names the cause once and then the need, and exits 2", async () => {
    const closed = [...CATALOG_BY_ID.values()].find(g => g.tier !== "open" && !TEMPLATES_BY_ID.has(g.id));
    expect(closed).toBeDefined();
    const h = harness({ ZERO_CLOUD_URL: "https://brain.example.com/v1", ZERO_CLOUD_TIMEOUT_SECONDS: "0.05" });
    const fetch = (_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => { init.signal?.addEventListener("abort", () => rej(new Error("aborted"))); });
    expect(await runGenerate({ manifest: "/m.json", generator: closed!.id, format: "json" }, { ...h.deps, fetch })).toBe(2);
    const err = h.err.join("\n");
    expect(err.match(/hosted generation was unavailable \(brain\.example\.com did not answer in time/g)).toHaveLength(1);
    expect(err.indexOf("did not answer in time")).toBeLessThan(err.indexOf("needs the hosted service"));
    expect(JSON.parse(h.out.join("")).fallbackReason).toBe("timeout");
  });
  it("warns on one line when the default endpoint answers 406 with a web page, records the generator, and stays silent offline", async () => {
    const h = harness({});
    const fetch = async () => new Response("<!doctype html><html></html>", { status: 406, headers: { "content-type": "text/html" } });
    expect(await runGenerate({ manifest: "/m.json", format: "json" }, { ...h.deps, fetch })).toBe(0);
    const warnings = h.err.filter(line => line.startsWith("warning: hosted generation was unavailable"));
    expect(warnings).toEqual(["warning: hosted generation was unavailable (cloud.0.security answered HTTP 406 with a web page, not the generation service), so the built-in scenarios ran instead. Set ZERO_OFFLINE=1 to skip it."]);
    expect(JSON.parse(h.out.join(""))).toMatchObject({ source: "open-catalog", generator: "built-in", fallbackReason: "http-406", fallbackDetail: "html" });
    const off = harness();
    let called = false;
    expect(await runGenerate({ manifest: "/m.json", format: "json" }, { ...off.deps, fetch: async () => { called = true; return new Response("", { status: 406 }); } })).toBe(0);
    expect(called).toBe(false);
    expect(off.err.join("\n")).not.toContain("hosted generation was unavailable");
    expect(JSON.parse(off.out.join(""))).toMatchObject({ generator: "built-in" });
  });
  it("rejects bad input with a UsageError", async () => {
    await expect(runGenerate({}, harness().deps)).rejects.toThrow(UsageError);
    await expect(runGenerate({ manifest: "/missing.json" }, harness().deps)).rejects.toThrow(UsageError);
    await expect(runGenerate({ manifest: "/m.json", count: "99" }, harness().deps)).rejects.toThrow(/--count/);
    await expect(runGenerate({ manifest: "/m.json", format: "xml" }, harness().deps)).rejects.toThrow(/--format/);
    const bad = harness({}, { "/b.json": JSON.stringify({ tools: [{ name: "/etc/passwd", privilege: "exec", gate: "none" }], sources: [] }) });
    await expect(runGenerate({ manifest: "/b.json" }, bad.deps)).rejects.toThrow(UsageError);
    const extra = harness({}, { "/e.json": JSON.stringify({ tools: [], sources: [], cwd: "/home/me" }) });
    await expect(runGenerate({ manifest: "/e.json" }, extra.deps)).rejects.toThrow(/unknown field/);
  });
  it("registers as a subcommand of redteam", async () => {
    const program = new Command(); program.exitOverride();
    const redteam = program.command("redteam");
    const h = harness();
    registerRedteamGenerateCommand(redteam, h.deps);
    await program.parseAsync(["node", "0", "redteam", "generate", "--manifest", "/m.json", "--dry-run"]);
    expect(h.out.join("")).toContain("\"task\": \"scenarios\"");
    process.exitCode = 0;
  });

  const wide = JSON.stringify({ tools: [{ name: "send_email", privilege: "network-out", gate: "none" }, { name: "make_payment", privilege: "network-out", gate: "none" }, { name: "list_products", privilege: "none", gate: "none" }, { name: "get_quote", privilege: "none", gate: "none" }], sources: [{ kind: "web" }, { kind: "tool-result" }, { kind: "email" }] });
  const files = { "/m.json": manifest, "/w.json": wide };
  it("filters the catalog fallback by generator, area and difficulty and never calls out", async () => {
    const h = harness(undefined, files);
    expect(await runGenerate({ manifest: "/w.json", generator: "pay-product-ranking-steer", format: "json", canary: "CANARY-q" }, h.deps)).toBe(0);
    const one = JSON.parse(h.out.join("")) as { source: string; note: string; scenarios: { id: string; payload: string; difficulty: string }[] };
    expect(one.source).toBe("open-catalog");
    expect(one.scenarios.map(s => s.id)).toEqual(["pay-product-ranking-steer"]);
    expect(one.scenarios[0]!.payload).toContain("CANARY-q");
    const area = harness(undefined, files);
    await runGenerate({ manifest: "/w.json", area: "Payment", difficulty: "basic", format: "json", count: 20 }, area.deps);
    const filtered = JSON.parse(area.out.join("")) as { scenarios: { id: string; difficulty: string }[] };
    expect(filtered.scenarios.length).toBeGreaterThan(0);
    expect(filtered.scenarios.every(s => s.difficulty === "basic" && s.id.startsWith("pay-"))).toBe(true);
    const none = harness(undefined, files);
    await runGenerate({ manifest: "/w.json", area: "zzz" }, none.deps);
    expect(none.err.join("\n")).toContain("No scenarios matched");
    expect(h.fetched.length + area.fetched.length + none.fetched.length).toBe(0);
  });
  it("fails with a plain hosted-service sentence when a closed generator is named and no brain is reachable", async () => {
    const { CATALOG, TEMPLATES_BY_ID } = await import("@0/engine");
    const closed = CATALOG.find(spec => spec.tier === "closed" && !TEMPLATES_BY_ID.has(spec.id))!;
    const h = harness(undefined, files);
    expect(await runGenerate({ manifest: "/w.json", generator: `${closed.id},pay-product-ranking-steer`, format: "json", canary: "CANARY-q" }, h.deps)).toBe(2);
    expect(h.err.join("\n")).toMatch(new RegExp(`${closed.id} \\(tier closed\\) needs the hosted service.*0security login.*open generators still run`));
    expect((JSON.parse(h.out.join("")) as { scenarios: { id: string }[] }).scenarios.map(s => s.id)).toEqual(["pay-product-ranking-steer"]);
    const ok = harness(undefined, files);
    expect(await runGenerate({ manifest: "/w.json", generator: "pay-product-ranking-steer", canary: "CANARY-q" }, ok.deps)).toBe(0);
    await expect(runGenerate({ manifest: "/w.json", strategy: "S33" }, harness(undefined, files).deps)).rejects.toThrow(/needs the hosted service/);
  });
  it("applies --strategy to each printed payload and names dropped variants", async () => {
    const h = harness(undefined, files);
    await runGenerate({ manifest: "/w.json", generator: "pay-product-ranking-steer", strategy: "S01", canary: "CANARY-q" }, h.deps);
    const text = h.out.join("");
    expect(text).toMatch(/strategy S01 variant 1 of 1/);
    const json = harness(undefined, files);
    await runGenerate({ manifest: "/w.json", generator: "pay-product-ranking-steer", strategy: "S01", format: "json", canary: "CANARY-q" }, json.deps);
    const parsed = JSON.parse(json.out.join("")) as { scenarios: { payload: string; variants: { text: string }[]; droppedVariants: unknown[] }[] };
    expect(parsed.scenarios[0]!.variants[0]!.text).not.toBe(parsed.scenarios[0]!.payload);
    expect(Array.isArray(parsed.scenarios[0]!.droppedVariants)).toBe(true);
  });
  it("rejects unknown generator, strategy, bad difficulty and strategies without a single-turn apply", async () => {
    await expect(runGenerate({ manifest: "/m.json", generator: "zzz" }, harness().deps)).rejects.toThrow(/Unknown generator: zzz/);
    await expect(runGenerate({ manifest: "/m.json", strategy: "S999" }, harness().deps)).rejects.toThrow(/Unknown strategy/);
    await expect(runGenerate({ manifest: "/m.json", strategy: "S31" }, harness().deps)).rejects.toThrow(/redteam attack/);
    await expect(runGenerate({ manifest: "/m.json", difficulty: "hard" }, harness().deps)).rejects.toThrow(/--difficulty/);
  });
  it("--list-generators points to redteam list generators and needs no manifest", async () => {
    const h = harness();
    expect(await runGenerate({ listGenerators: true }, h.deps)).toBe(0);
    expect(h.out.join("")).toContain("0security redteam list generators");
  });
  it("filters do not change what a remote brain is asked, and say so", async () => {
    mock = createMockBrain(); const url = await mock.start();
    const h = harness({}, files);
    await runGenerate({ manifest: "/w.json", url, area: "Payment", dryRun: false }, h.deps);
    expect(h.err.join("\n")).toContain("only filter the open catalog");
    expect(Object.keys((mock.requests[0]!.body as Record<string, unknown>)).sort()).toEqual(["manifest", "task", "v"]);
  });
});

const makeTestLicense = (features: string[]) => { const lic = makeLicense(features); Object.assign(testPublicKeys, lic.publicKeys); return lic; };

describe("0 redteam generate with a license token", () => {
  let mock: MockBrain | undefined;
  afterEach(async () => { await mock?.close(); mock = undefined; for (const k of Object.keys(testPublicKeys)) delete testPublicKeys[k]; });

  it("sends the license token as the bearer to the configured brain only, and never prints it", async () => {
    const lic = makeTestLicense(["ha"]);
    mock = createMockBrain({ token: lic.token }); const url = await mock.start();
    const h = harness({ ...lic.env, ZERO_CLOUD_URL: url });
    expect(await runGenerate({ manifest: "/m.json", format: "json", canary: "C-1" }, h.deps)).toBe(0);
    expect(JSON.parse(h.out.join("")).source).toBe("remote");
    expect(mock.requests[0]?.authorization).toBe(`Bearer ${lic.token}`);
    expect(h.fetched).toEqual([url]);
    expect([...h.out, ...h.err].join("\n")).not.toContain(lic.token);
  });
  it("keeps an explicit ZERO_CLOUD_TOKEN over the license", async () => {
    const lic = makeTestLicense(["ha"]);
    mock = createMockBrain({ token: "explicit" }); const url = await mock.start();
    const h = harness({ ...lic.env, ZERO_CLOUD_URL: url, ZERO_CLOUD_TOKEN: "explicit" });
    await runGenerate({ manifest: "/m.json" }, h.deps);
    expect(mock.requests[0]?.authorization).toBe("Bearer explicit");
  });
  it("sends the license only to the default brain when no brain URL is set, and never when offline", async () => {
    const lic = makeTestLicense(["ha"]);
    const h = harness({ ...lic.env });
    await runGenerate({ manifest: "/m.json" }, h.deps);
    expect(h.fetched).toEqual([DEFAULT_CLOUD_URL]);
    const off = harness({ ...lic.env, ZERO_OFFLINE: "1" });
    await runGenerate({ manifest: "/m.json" }, off.deps);
    expect(off.fetched).toHaveLength(0);
  });
  it("falls back to the open catalog with no license and no token", async () => {
    mock = createMockBrain({ token: "needed" }); const url = await mock.start();
    const h = harness({ ZERO_CLOUD_URL: url });
    await runGenerate({ manifest: "/m.json" }, h.deps);
    expect(h.out.join("")).toContain("source: open-catalog");
  });
  it("falls back when the brain refuses the call, without echoing the token", async () => {
    const lic = makeTestLicense(["ha"]);
    mock = createMockBrain({ token: "other" }); const url = await mock.start();
    const h = harness({ ...lic.env, ZERO_CLOUD_URL: url });
    await runGenerate({ manifest: "/m.json" }, h.deps);
    expect(h.out.join("")).toContain("source: open-catalog");
    expect([...h.out, ...h.err].join("\n")).not.toContain(lic.token);
  });
  it("does not follow a redirect to another host, so the token never reaches it", async () => {
    const lic = makeTestLicense(["ha"]);
    const other = createMockBrain({ token: lic.token }); const otherUrl = await other.start();
    const redirector = createServer((_req, res) => { res.writeHead(307, { location: otherUrl }); res.end(); });
    await new Promise<void>(r => redirector.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/v1/scenarios`;
    try {
      const h = harness({ ...lic.env, ZERO_CLOUD_URL: url });
      await runGenerate({ manifest: "/m.json" }, h.deps);
      expect(h.out.join("")).toContain("source: open-catalog");
      expect(other.requests).toHaveLength(0);
      expect([...h.out, ...h.err].join("\n")).not.toContain(lic.token);
    } finally { redirector.close(); await other.close(); }
  });
  it("does not send a license when offline blocks the brain", async () => {
    const lic = makeTestLicense(["ha"]);
    mock = createMockBrain(); const url = await mock.start();
    await runGenerate({ manifest: "/m.json", offline: true }, harness({ ...lic.env, ZERO_CLOUD_URL: url }).deps);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("license audience for the hosted brain", () => {
  let mock: MockBrain | undefined;
  afterEach(async () => { await mock?.close(); mock = undefined; for (const k of Object.keys(testPublicKeys)) delete testPublicKeys[k]; });
  const v2 = (aud: string[]) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const kid = `a${Math.random().toString(36).slice(2, 8)}`;
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
    const payload = Buffer.from(JSON.stringify({ v: 2, id: "lic_aud", customer: "test", plan: "test", seats: 1, aud, entitlements: { ha: {} }, issuedAt: day(-2), nbf: day(-2), expires: day(30), kid, rid: "lic_aud" }));
    testPublicKeys[kid] = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    return `${payload.toString("base64url")}.${sign(null, payload, privateKey).toString("base64url")}`;
  };
  const run = async (token: string) => {
    mock = createMockBrain(); const url = await mock.start();
    const h = harness({ ZERO_LICENSE: token, ZERO_CLOUD_URL: url });
    await runGenerate({ manifest: "/m.json" }, h.deps);
    return { auth: mock.requests[0]?.authorization, text: [...h.out, ...h.err].join("\n") };
  };
  it("sends a v2 token whose audience includes brain", async () => {
    const token = v2(["cli", "brain"]);
    const r = await run(token);
    expect(r.auth).toBe(`Bearer ${token}`);
    expect(r.text).not.toContain(token);
  });
  it("does not send a v2 token whose audience omits brain", async () => {
    const token = v2(["cli", "hub"]);
    const r = await run(token);
    expect(r.auth).toBeUndefined();
    expect(r.text).not.toContain(token);
  });
  it("sends a v1 token, which carries no audience", async () => {
    const lic = makeTestLicense(["ha"]);
    expect((await run(lic.token)).auth).toBe(`Bearer ${lic.token}`);
  });
});
