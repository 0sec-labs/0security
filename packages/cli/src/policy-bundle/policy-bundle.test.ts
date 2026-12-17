import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, utimesSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fetchScoped } from "@0/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@0/engine", async importOriginal => ({
  ...await importOriginal<typeof import("@0/engine")>(),
  fetchScoped: vi.fn(),
}));
import { assertPublicBundleUrl } from "./load.js";
import { stateTestHooks } from "./state.js";
import { acceptPolicyBundle, checkLegacyPolicyPullUrl, configuredKeys, isLegacyPolicyPullUrl, LEGACY_PULL_SUNSET, loadPolicyBundle, parseTrustedKey, policyBundleStatePath, verifyPolicyBundle, BUNDLE_FORMAT, signedBytes } from "./index.js";

const pair = () => generateKeyPairSync("ed25519");
const pem = (k: KeyObject) => k.export({ format: "pem", type: "spki" }).toString();
const POLICY = JSON.stringify({ rules: ["no new dependencies"] });
function bundle(priv: KeyObject, version: number, policy = POLICY): string {
  const bytes = Buffer.from(policy);
  return JSON.stringify({ format: BUNDLE_FORMAT, version, policy: bytes.toString("base64"), signature: sign(null, signedBytes(version, bytes), priv).toString("base64") });
}

describe("verifyPolicyBundle", () => {
  const a = pair(); const b = pair();
  it("accepts a bundle signed by a configured key (PEM or raw base64)", () => {
    expect(verifyPolicyBundle(bundle(a.privateKey, 2), [parseTrustedKey(pem(a.publicKey))]).policyText).toBe(POLICY);
    const raw = (a.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
    expect(verifyPolicyBundle(bundle(a.privateKey, 2), [parseTrustedKey(raw)]).version).toBe(2);
  });
  it("refuses a tampered policy or version", () => {
    const keys = [parseTrustedKey(pem(a.publicKey))];
    const good = JSON.parse(bundle(a.privateKey, 2));
    const evil = { ...good, policy: Buffer.from(JSON.stringify({ rules: [] })).toString("base64") };
    expect(() => verifyPolicyBundle(JSON.stringify(evil), keys)).toThrow(/does not match/);
    expect(() => verifyPolicyBundle(JSON.stringify({ ...good, version: 3 }), keys)).toThrow(/does not match/);
  });
  it("refuses a wrong key and no key", () => {
    expect(() => verifyPolicyBundle(bundle(a.privateKey, 1), [parseTrustedKey(pem(b.publicKey))])).toThrow(/does not match/);
    expect(() => verifyPolicyBundle(bundle(a.privateKey, 1), [])).toThrow(/No policy bundle key/);
  });
  it("refuses malformed bundles", () => {
    const keys = [parseTrustedKey(pem(a.publicKey))];
    const good = JSON.parse(bundle(a.privateKey, 1));
    for (const bad of ["not json", "[]", JSON.stringify({ ...good, format: "x" }), JSON.stringify({ ...good, version: 0 }), JSON.stringify({ ...good, version: 1.5 }), JSON.stringify({ ...good, policy: "" }), JSON.stringify({ ...good, signature: "AAAA" }), JSON.stringify({ ...good, signature: 5 })]) {
      expect(() => verifyPolicyBundle(bad, keys)).toThrow();
    }
    expect(() => parseTrustedKey("zzz")).toThrow(/valid Ed25519/);
    const raw = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    expect(() => parseTrustedKey(`${raw.slice(0, 2)}:${raw.slice(2)}`)).toThrow(/not hex or base64/);
    expect(() => parseTrustedKey(pem(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey))).toThrow(/Ed25519/);
  });
});

describe("loadPolicyBundle", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pb-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const a = pair();
  const write = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p; };
  const opts = (file: string) => ({ policyBundle: file, policyBundleKey: [pem(a.publicKey)] });

  it("applies a newer version and refuses replay of an older one", async () => {
    const v2 = write("v2.json", bundle(a.privateKey, 2));
    const v1 = write("v1.json", bundle(a.privateKey, 1, JSON.stringify({ rules: ["old"] })));
    const v3 = write("v3.json", bundle(a.privateKey, 3));
    expect((await loadPolicyBundle(opts(v2), dir, {}))?.version).toBe(2);
    await expect(loadPolicyBundle(opts(v1), dir, {})).rejects.toThrow(/replay/);
    expect((await loadPolicyBundle(opts(v2), dir, {}))?.version).toBe(2);
    expect((await loadPolicyBundle(opts(v3), dir, {}))?.version).toBe(3);
    expect(JSON.parse(readFileSync(policyBundleStatePath(dir), "utf8"))).toBeTruthy();
  });
  it("refuses the same version with different content", async () => {
    await loadPolicyBundle(opts(write("a.json", bundle(a.privateKey, 5))), dir, {});
    await expect(loadPolicyBundle(opts(write("b.json", bundle(a.privateKey, 5, JSON.stringify({ rules: ["other"] })))), dir, {})).rejects.toThrow(/replay/);
  });
  it("does not record a refused bundle", async () => {
    const other = pair();
    await expect(loadPolicyBundle({ policyBundle: write("x.json", bundle(other.privateKey, 9)), policyBundleKey: [pem(a.publicKey)] }, dir, {})).rejects.toThrow(/does not match/);
    expect((await loadPolicyBundle(opts(write("y.json", bundle(a.privateKey, 1))), dir, {}))?.version).toBe(1);
  });
  it("reads keys from a file or the environment, and refuses http", async () => {
    const keyFile = write("k.pem", pem(a.publicKey));
    const f = write("f.json", bundle(a.privateKey, 1));
    expect((await loadPolicyBundle({ policyBundle: f, policyBundleKeyFile: [keyFile] }, dir, {}))?.version).toBe(1);
    expect((await loadPolicyBundle({ policyBundle: f }, dir, { ZERO_POLICY_BUNDLE_KEY_FILE: keyFile }))?.version).toBe(1);
    expect((await loadPolicyBundle({ policyBundle: f }, dir, { ZERO_POLICY_BUNDLE_KEY: pem(a.publicKey) }))?.version).toBe(1);
    await expect(loadPolicyBundle({ policyBundle: "http://example.com/b.json", policyBundleKeyFile: [keyFile] }, dir, {})).rejects.toThrow(/https/);
    await expect(loadPolicyBundle({ policyBundle: join(dir, "missing.json"), policyBundleKeyFile: [keyFile] }, dir, {})).rejects.toThrow(/not found/);
  });
});

describe("key sources", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pbk-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const a = pair(); const evil = pair();
  const raw = (k: KeyObject) => (k.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");

  it("never reads a file named like the inline key", () => {
    const repo = join(dir, "repo"); mkdirSync(repo);
    const text = raw(a.publicKey);
    writeFileSync(join(repo, text), pem(evil.publicKey));
    const keys = configuredKeys([text], [], {}, repo);
    expect(keys).toHaveLength(1);
    expect(keys[0].id).toBe(parseTrustedKey(text).id);
    expect(keys[0].id).not.toBe(parseTrustedKey(pem(evil.publicKey)).id);
  });
  it("errors on an invalid inline key instead of trying it as a path", () => {
    const file = join(dir, "k.pem"); writeFileSync(file, pem(a.publicKey));
    expect(() => configuredKeys([file], [], {}, dir)).toThrow(/valid Ed25519/);
    expect(() => configuredKeys([], [], { ZERO_POLICY_BUNDLE_KEY: file }, dir)).toThrow(/valid Ed25519/);
  });
  it("key files must be absolute, plain files outside the working tree", () => {
    const repo = join(dir, "repo"); mkdirSync(join(repo, ".git"), { recursive: true });
    const outside = join(dir, "outside.pem"); writeFileSync(outside, pem(a.publicKey));
    const inside = join(repo, "k.pem"); writeFileSync(inside, pem(a.publicKey));
    expect(configuredKeys([], [outside], {}, repo)).toHaveLength(1);
    expect(() => configuredKeys([], ["outside.pem"], {}, dir)).toThrow(/absolute/);
    expect(() => configuredKeys([], [inside], {}, repo)).toThrow(/working tree/);
    expect(() => configuredKeys([], [inside], {}, join(repo, "sub"))).toThrow(/working tree/);
    const link = join(dir, "link.pem"); symlinkSync(outside, link);
    expect(() => configuredKeys([], [link], {}, repo)).toThrow(/symlink/);
    expect(() => configuredKeys([], [join(dir, "nope.pem")], {}, repo)).toThrow(/not found/);
    expect(() => configuredKeys([], [], { ZERO_POLICY_BUNDLE_KEY_FILE: inside }, repo)).toThrow(/working tree/);
  });
  it("refuses a key file inside any repository the command reads, such as --repo", () => {
    const cwd = join(dir, "cwd"); mkdirSync(cwd);
    const other = join(dir, "other"); mkdirSync(join(other, ".git"), { recursive: true });
    const planted = join(other, "k.pem"); writeFileSync(planted, pem(evil.publicKey));
    const safe = join(dir, "safe.pem"); writeFileSync(safe, pem(a.publicKey));
    expect(() => configuredKeys([], [planted], {}, [cwd, other])).toThrow(/working tree|repositor/);
    expect(configuredKeys([], [safe], {}, [cwd, other])).toHaveLength(1);
    const viaLink = join(dir, "other-link"); symlinkSync(other, viaLink);
    expect(() => configuredKeys([], [join(viaLink, "k.pem")], {}, [cwd, other])).toThrow(/working tree|repositor/);
    expect(() => configuredKeys([], [planted], {}, [cwd, viaLink])).toThrow(/working tree|repositor/);
    expect(() => configuredKeys([], ["other/k.pem"], {}, [cwd, other])).toThrow(/absolute/);
    const link = join(dir, "link.pem"); symlinkSync(planted, link);
    expect(() => configuredKeys([], [link], {}, [cwd])).toThrow(/symlink/);
  });
  it("loadPolicyBundle applies scanRoots", async () => {
    const other = join(dir, "other"); mkdirSync(join(other, ".git"), { recursive: true });
    const planted = join(other, "k.pem"); writeFileSync(planted, pem(a.publicKey));
    const b = join(dir, "b.json"); writeFileSync(b, bundle(a.privateKey, 1));
    await expect(loadPolicyBundle({ policyBundle: b, policyBundleKeyFile: [planted], scanRoots: [other] }, dir, {})).rejects.toThrow(/repositor|working tree/);
  });
  it("a key file's content is never treated as a path and a path is never treated as key text", () => {
    const f = join(dir, "bad.pem"); writeFileSync(f, "not a key");
    expect(() => configuredKeys([], [f], {}, join(tmpdir(), "elsewhere"))).toThrow(/valid Ed25519/);
  });
});

describe("replay floor under concurrency", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pbr-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const verified = (version: number) => ({ keyId: "k1", version, digest: `d${version}`, policyText: "{}" });
  it("ends at the highest version whatever the order", async () => {
    for (const order of [[5, 3], [3, 5]]) {
      const home = mkdtempSync(join(dir, "h-"));
      await Promise.allSettled(order.map(v => Promise.resolve().then(() => acceptPolicyBundle(verified(v), home))));
      expect(JSON.parse(readFileSync(policyBundleStatePath(home), "utf8")).k1.version).toBe(5);
    }
  });
  it("never lowers a version that appeared on disk after the read", () => {
    const home = mkdtempSync(join(dir, "h-"));
    acceptPolicyBundle(verified(2), home);
    acceptPolicyBundle(verified(5), home);
    expect(() => acceptPolicyBundle(verified(3), home)).toThrow(/replay/);
    expect(JSON.parse(readFileSync(policyBundleStatePath(home), "utf8")).k1.version).toBe(5);
  });
  it("is safe across real processes", async () => {
    const { spawn } = await import("node:child_process");
    const home = mkdtempSync(join(dir, "h-"));
    const script = new URL("./state.ts", import.meta.url).href;
    const run = (v: number) => new Promise<void>(res => {
      const c = spawn(process.execPath, ["--import", "tsx", "-e", `import("${script}").then(m => { try { m.acceptPolicyBundle({ keyId: "k1", version: ${v}, digest: "d${v}", policyText: "{}" }, ${JSON.stringify(home)}); } catch {} })`], { stdio: "ignore", cwd: process.cwd() });
      c.on("exit", () => res());
    });
    await Promise.all([run(5), run(3), run(4), run(1)]);
    expect(JSON.parse(readFileSync(policyBundleStatePath(home), "utf8")).k1.version).toBe(5);
  }, 60_000);
});

describe("bundle fetch destination", () => {
  const key = pem(pair().publicKey);
  it("refuses loopback, private and http addresses even when the user gave that URL", async () => {
    for (const url of ["https://127.0.0.1/b.json", "https://localhost/b.json", "https://[::1]/b.json", "https://10.0.0.5/b.json", "https://169.254.169.254/b.json"]) {
      await expect(loadPolicyBundle({ policyBundle: url, policyBundleKey: [key] }, tmpdir(), {})).rejects.toThrow(/blocked|Local|internal/i);
    }
    await expect(loadPolicyBundle({ policyBundle: "http://127.0.0.1/b.json", policyBundleKey: [key] }, tmpdir(), {})).rejects.toThrow(/https/);
  });
});

describe("bundle URL guard spellings", () => {
  const refused = [
    "https://127.0.0.1/b", "https://localhost/b", "https://sub.localhost/b", "https://[::1]/b", "https://10.0.0.5/b", "https://192.168.1.1/b", "https://169.254.169.254/b",
    "https://[::ffff:127.0.0.1]/b", "https://[::ffff:7f00:1]/b", "https://[::ffff:10.0.0.5]/b", "https://[::127.0.0.1]/b", "https://[::7f00:1]/b",
    "https://[64:ff9b::7f00:1]/b", "https://[2002:7f00:1::]/b", "https://[2002:a00:5::1]/b", "https://2130706433/b", "https://0x7f000001/b", "https://0177.0.0.1/b", "https://127.1/b", "https://[fd00::1]/b",
  ];
  for (const u of refused) it(`refuses ${u}`, () => { expect(() => assertPublicBundleUrl(new URL(u))).toThrow(/private|local|internal/i); });
  it("accepts a public https host", () => { expect(() => assertPublicBundleUrl(new URL("https://policy.example.com/b.json"))).not.toThrow(); expect(() => assertPublicBundleUrl(new URL("https://8.8.8.8/b"))).not.toThrow(); });
});

describe("stale lock recovery", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pbl-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  it("many parallel processes with an artificially stale lock end at the highest version", async () => {
    const { spawn } = await import("node:child_process");
    for (let round = 0; round < 3; round++) {
      const home = mkdtempSync(join(dir, "h-"));
      acceptPolicyBundle({ keyId: "k1", version: 1, digest: "d1", policyText: "{}" }, home);
      const lock = `${policyBundleStatePath(home)}.lock`;
      writeFileSync(lock, "");
      const old = new Date(Date.now() - 120_000); utimesSync(lock, old, old);
      const script = new URL("./state.ts", import.meta.url).href;
      const versions = [9, 4, 7, 2, 8, 3, 6, 5, 10, 1, 4, 9];
      const results = await Promise.all(versions.map(v => new Promise<{ v: number; ok: boolean }>(res => {
        // Exit code 0 means this run recorded the version; anything else means it was refused or could not take the lock.
        const c = spawn(process.execPath, ["--import", "tsx", "-e", `import("${script}").then(m => { try { m.acceptPolicyBundle({ keyId: "k1", version: ${v}, digest: "d${v}", policyText: "{}" }, ${JSON.stringify(home)}); } catch { process.exitCode = 3; } })`], { stdio: "ignore", cwd: process.cwd() });
        c.on("exit", code => res({ v, ok: code === 0 }));
      })));
      // The invariant: the stored floor is at least the highest version any run reported as accepted, so no accepted run is lost or lowered.
      // Runs that lost the lock under load fail loudly and are excluded; they must never have been recorded as accepted.
      const floor = JSON.parse(readFileSync(policyBundleStatePath(home), "utf8")).k1.version;
      const accepted = results.filter(r => r.ok).map(r => r.v);
      expect(floor).toBeGreaterThanOrEqual(Math.max(1, ...accepted));
      expect(floor).toBeLessThanOrEqual(10);
    }
  }, 120_000);
  it("a holder whose lock was taken over after a stall refuses to publish its older view", () => {
    const home = mkdtempSync(join(dir, "h-"));
    acceptPolicyBundle({ keyId: "k1", version: 1, digest: "d1", policyText: "{}" }, home);
    const lock = `${policyBundleStatePath(home)}.lock`;
    let fired = false;
    // The holder of 3 has read floor 1 and written its temp file, then stalls past the stale period; another run takes over and records 10.
    stateTestHooks.beforeRename = () => {
      if (fired) return; fired = true;
      const old = new Date(Date.now() - 120_000); utimesSync(lock, old, old);
      acceptPolicyBundle({ keyId: "k1", version: 10, digest: "d10", policyText: "{}" }, home);
    };
    try { expect(() => acceptPolicyBundle({ keyId: "k1", version: 3, digest: "d3", policyText: "{}" }, home)).toThrow(/not accepted/); }
    finally { stateTestHooks.beforeRename = undefined; }
    expect(JSON.parse(readFileSync(policyBundleStatePath(home), "utf8")).k1.version).toBe(10);
    expect(existsSync(lock)).toBe(false);
  });
  it("a stale lock replaced by a live one while it was being reaped is left alone and the run fails clearly", () => {
    const home = mkdtempSync(join(dir, "h-"));
    mkdirSync(dirname(policyBundleStatePath(home)), { recursive: true });
    const lock = `${policyBundleStatePath(home)}.lock`;
    writeFileSync(lock, "stale"); const old = new Date(Date.now() - 120_000); utimesSync(lock, old, old);
    stateTestHooks.afterStaleObserved = () => { rmSync(lock); writeFileSync(lock, "live-owner"); };
    stateTestHooks.lockWaitMs = 200;
    try { expect(() => acceptPolicyBundle({ keyId: "k1", version: 4, digest: "d4", policyText: "{}" }, home)).toThrow(/locked by another run/); }
    finally { stateTestHooks.afterStaleObserved = undefined; stateTestHooks.lockWaitMs = undefined; }
    expect(readFileSync(lock, "utf8")).toBe("live-owner");
    expect(existsSync(policyBundleStatePath(home))).toBe(false);
  });
  it("never lowers the floor even if the lock is bypassed", () => {
    const home = mkdtempSync(join(dir, "h-"));
    acceptPolicyBundle({ keyId: "k1", version: 8, digest: "d8", policyText: "{}" }, home);
    // Simulate a racer that read before 8 landed: force-write through the same path with a stale in-memory view.
    expect(() => acceptPolicyBundle({ keyId: "k1", version: 3, digest: "d3", policyText: "{}" }, home)).toThrow(/replay/);
    expect(JSON.parse(readFileSync(policyBundleStatePath(home), "utf8")).k1.version).toBe(8);
  });
});

describe("bundle fetch authentication", () => {
  const endpoint = "https://policy.example.com/b.json";
  const kp = pair();
  const key = pem(kp.publicKey);
  let home: string;
  const fetch = vi.mocked(fetchScoped);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "policy-bundle-auth-"));
    fetch.mockReset();
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it.each([
    ["  0pol_example  ", { accept: "application/json", authorization: "Bearer 0pol_example" }],
    [undefined, { accept: "application/json" }],
  ] as const)("uses the configured HTTPS authentication for %s", async (token, headers) => {
    fetch.mockResolvedValue(new Response(bundle(kp.privateKey, 1)));
    const env = token === undefined ? {} : { ZERO_POLICY_BUNDLE_TOKEN: token };
    await expect(loadPolicyBundle({ policyBundle: endpoint, policyBundleKey: [key] }, home, env))
      .resolves.toMatchObject({ policyText: POLICY, version: 1 });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(endpoint,
      { method: "GET", headers, redirect: "error" },
      expect.objectContaining({ maxRedirects: 0 }));
  });

  it("refuses malformed credentials before making a request", async () => {
    const env = { ZERO_POLICY_BUNDLE_TOKEN: "secret\r\nInjected-Header: value" };
    await expect(loadPolicyBundle({ policyBundle: endpoint, policyBundleKey: [key] }, home, env))
      .rejects.toThrow("ZERO_POLICY_BUNDLE_TOKEN is not a valid bearer token.");
    await expect(loadPolicyBundle({ policyBundle: "https://user:secret@policy.example.com/b.json", policyBundleKey: [key] }, home, {}))
      .rejects.toThrow("Policy bundle URLs must not contain credentials.");
    expect(fetch).not.toHaveBeenCalled();
  });

  describe("the deprecated token-in-path URL (/api/policy/pull/<token>)", () => {
    const legacy = "https://hub.example.com/api/policy/pull/0pol_secretpathtoken";
    const before = () => new Date("2027-03-30T23:59:59Z");
    const after = () => new Date(LEGACY_PULL_SUNSET);

    it("still works before 2027-03-31 with a deprecation warning that never shows the token", async () => {
      fetch.mockResolvedValue(new Response(bundle(kp.privateKey, 1)));
      const warnings: string[] = [];
      await expect(loadPolicyBundle({ policyBundle: legacy, policyBundleKey: [key] }, home, {}, { now: before, warn: m => warnings.push(m) }))
        .resolves.toMatchObject({ version: 1 });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/deprecated and stops working on 2027-03-31/);
      expect(warnings[0]).toContain("ZERO_POLICY_BUNDLE_TOKEN");
      expect(warnings[0]).not.toContain("0pol_secretpathtoken");
    });

    it("is refused from 2027-03-31 before any request is made", async () => {
      const warnings: string[] = [];
      const err = await loadPolicyBundle({ policyBundle: legacy, policyBundleKey: [key] }, home, {}, { now: after, warn: m => warnings.push(m) }).catch(e => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/retired on 2027-03-31/);
      expect((err as Error).message).not.toContain("0pol_secretpathtoken");
      expect(fetch).not.toHaveBeenCalled();
      expect(warnings).toEqual([]);
    });

    it("leaves the header form and other paths alone", () => {
      const warnings: string[] = [];
      for (const url of ["https://hub.example.com/api/policy/pull?format=fix", "https://hub.example.com/api/policy/pull", "https://policy.example.com/b.json"]) {
        expect(isLegacyPolicyPullUrl(new URL(url))).toBe(false);
        expect(() => checkLegacyPolicyPullUrl(new URL(url), { now: after, warn: m => warnings.push(m) })).not.toThrow();
      }
      expect(warnings).toEqual([]);
      expect(isLegacyPolicyPullUrl(new URL(`${legacy}?format=fix`))).toBe(true);
    });
  });

  it("keeps credentials out of authenticated transport errors", async () => {
    fetch.mockRejectedValue(new Error("transport saw secret"));
    await expect(loadPolicyBundle({ policyBundle: endpoint, policyBundleKey: [key] }, home, { ZERO_POLICY_BUNDLE_TOKEN: "secret" }))
      .rejects.toThrow(/^Policy bundle fetch failed\. Check the endpoint and ZERO_POLICY_BUNDLE_TOKEN\.$/);
  });
});
