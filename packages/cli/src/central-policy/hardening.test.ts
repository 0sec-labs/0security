/** Regression tests for the weaknesses an independent review found: rotation rollback, a floor that is not durable, cache metadata, scoping identity. */
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAuditLog, listAudit } from "@0/engine/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTrustedKey } from "../policy-bundle/index.js";
import { repoIdentifier } from "../scan-tiers.js";
import { CENTRAL_BUNDLE_FORMAT, centralSignedBytes } from "./bundle.js";
import { readCentralConfig, type CentralConfig } from "./config.js";
import { enforceCentralPolicy, type EnforceInput } from "./enforce.js";
import { ciRepository } from "./identity.js";
import type { RunRequest } from "./precedence.js";
import { resolveCentralPolicy, type HttpGet, type HttpReply } from "./resolve.js";
import { scopeRules } from "./scope.js";
import { parsePolicyDocument } from "./schema.js";
import { policyStatus, statusLines } from "./status.js";

const NOW = new Date("2026-06-01T12:00:00Z");
const DAY = 86_400_000;
const iso = (d: number) => new Date(NOW.getTime() + d * DAY).toISOString().replace(".000Z", "Z");
const pair = () => generateKeyPairSync("ed25519");
const pem = (k: KeyObject) => k.export({ format: "pem", type: "spki" }).toString();
const DOC = { schemaVersion: 1, defaults: { budgets: { maxScanUsd: 5, maxTimeoutSeconds: 60 } }, scopes: [] };
function bundle(priv: KeyObject, o: { version?: number; doc?: unknown; expiresAt?: string } = {}): string {
  const version = o.version ?? 1, issuedAt = iso(-1), expiresAt = o.expiresAt ?? iso(7);
  const bytes = Buffer.from(JSON.stringify(o.doc ?? DOC));
  return JSON.stringify({ format: CENTRAL_BUNDLE_FORMAT, version, issuedAt, expiresAt, policy: bytes.toString("base64"), signature: sign(null, centralSignedBytes(version, issuedAt, expiresAt, bytes), priv).toString("base64") });
}

describe("hardening", () => {
  const oldKey = pair(), newKey = pair();
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "cph-")); });
  afterEach(() => { closeAuditLog(); rmSync(home, { recursive: true, force: true }); });
  const cfg = (extra: Partial<CentralConfig> = {}): CentralConfig => ({ url: "https://p.example.com/x", keys: [parseTrustedKey(pem(newKey.publicKey)), parseTrustedKey(pem(oldKey.publicKey))], offline: "fail-closed", ...extra });
  const get = (replies: Array<HttpReply | Error>): HttpGet => async () => { const r = replies.shift()!; if (r instanceof Error) throw r; return r; };
  const ok = (text: string, etag?: string): HttpReply => ({ status: 200, text, ...(etag ? { etag } : {}) });
  const run = (c: CentralConfig, g: HttpGet, now = NOW) => resolveCentralPolicy(c, { get: g, now: () => now, home });
  const dir = () => join(home, ".0", "central-policy");
  const metaFile = () => join(dir(), readdirSync(dir()).find(f => f.endsWith(".meta.json"))!);

  it("1: an old key's bundle cannot be replayed after a newer key's bundle was applied (one floor across keys)", async () => {
    await run(cfg(), get([ok(bundle(oldKey.privateKey, { version: 3 }))]));
    await run(cfg(), get([ok(bundle(newKey.privateKey, { version: 5 }))]));
    await expect(run(cfg(), get([ok(bundle(oldKey.privateKey, { version: 3 }))]))).rejects.toMatchObject({ kind: "rollback" });
    await expect(run(cfg(), get([ok(bundle(oldKey.privateKey, { version: 4, doc: { ...DOC, org: "x" } }))]))).rejects.toMatchObject({ kind: "rollback" });
    // Rotation keeps the version counter going: the new key's next version is accepted.
    expect((await run(cfg(), get([ok(bundle(newKey.privateKey, { version: 6 }))]))).bundle.version).toBe(6);
  });

  it("2: deleting the state file does not defeat ZERO_POLICY_MIN_VERSION, and the loss is reported", async () => {
    await run(cfg(), get([ok(bundle(newKey.privateKey, { version: 9 }))]));
    unlinkSync(join(home, ".0", "policy-bundle-state.json"));
    // Without an operator floor the replay is accepted, but the run is told the floor was missing.
    const replay = await run(cfg(), get([ok(bundle(newKey.privateKey, { version: 2 }))]));
    expect(replay.floorMissing).toBe(true);
    unlinkSync(join(home, ".0", "policy-bundle-state.json"));
    await expect(run(cfg({ minVersion: 9 }), get([ok(bundle(newKey.privateKey, { version: 2 }))]))).rejects.toMatchObject({ kind: "rollback" });
    expect((await run(cfg({ minVersion: 9 }), get([ok(bundle(newKey.privateKey, { version: 9 }))]))).bundle.version).toBe(9);
  });

  it("2: ZERO_POLICY_MIN_VERSION is read from the environment, applies to a file bundle, and status shows a missing floor", async () => {
    expect(readCentralConfig({ ZERO_POLICY_URL: "https://p.example.com/x", ZERO_POLICY_KEY: pem(newKey.publicKey), ZERO_POLICY_MIN_VERSION: "7" }).minVersion).toBe(7);
    expect(() => readCentralConfig({ ZERO_POLICY_URL: "https://p.example.com/x", ZERO_POLICY_KEY: pem(newKey.publicKey), ZERO_POLICY_MIN_VERSION: "0" })).toThrow();
    const file = join(home, "b.json");
    writeFileSync(file, bundle(newKey.privateKey, { version: 3 }));
    await expect(resolveCentralPolicy({ file, keys: cfg().keys, offline: "fail-closed", minVersion: 4 }, { now: () => NOW, home })).rejects.toMatchObject({ kind: "rollback" });
    const env = { ZERO_POLICY_URL: "https://p.example.com/x", ZERO_POLICY_KEY: pem(newKey.publicKey) };
    await run(cfg(), get([ok(bundle(newKey.privateKey, { version: 3 }))]));
    unlinkSync(join(home, ".0", "policy-bundle-state.json"));
    const text = statusLines(policyStatus(env, { ok: true }, NOW, home)).join("\n");
    expect(text).toMatch(/Rollback floor: MISSING/);
    expect(policyStatus(env, { ok: true }, NOW, home).floorMissing).toBe(true);
  });

  it("5: a forged future checkedAt makes the cache unusable instead of defeating the staleness limit", async () => {
    const lkg = cfg({ offline: "last-known-good", maxStaleHours: 1 });
    await run(lkg, get([ok(bundle(newKey.privateKey))]));
    writeFileSync(metaFile(), JSON.stringify({ checkedAt: "2999-01-01T00:00:00Z", version: 1 }));
    await expect(resolveCentralPolicy(lkg, { get: get([new Error("down")]), now: () => new Date(NOW.getTime() + 5 * DAY), home })).rejects.toMatchObject({ kind: "unreachable" });
  });

  it("5: staleness uses the earlier of checkedAt and the metadata file's modification time", async () => {
    const lkg = cfg({ offline: "last-known-good", maxStaleHours: 1 });
    await run(lkg, get([ok(bundle(newKey.privateKey, { expiresAt: iso(30) }))]));
    // checkedAt says "just now" at the later time, but the file was last written long ago.
    const later = new Date(NOW.getTime() + 3 * DAY);
    writeFileSync(metaFile(), JSON.stringify({ checkedAt: later.toISOString(), version: 1 }));
    utimesSync(metaFile(), NOW, NOW);
    expect(statSync(metaFile()).mtimeMs).toBeLessThan(later.getTime());
    await expect(resolveCentralPolicy(lkg, { get: get([new Error("down")]), now: () => later, home })).rejects.toMatchObject({ kind: "expired" });
  });

  it("5: an ETag with control characters is dropped, not sent and not thrown on", async () => {
    const sent: Array<Record<string, string>> = [];
    const spy: HttpGet = async (_url, headers) => { sent.push(headers); return sent.length === 1 ? ok(bundle(newKey.privateKey), '"a"\r\nX-Evil: 1') : { status: 304, text: "" }; };
    await run(cfg(), spy);
    await run(cfg(), spy);
    expect(sent[1]!["if-none-match"]).toBeUndefined();
    // A cache file edited to carry one is cleaned the same way.
    writeFileSync(metaFile(), JSON.stringify({ checkedAt: NOW.toISOString(), version: 1, etag: '"x"\r\nHost: evil' }));
    await run(cfg(), spy).catch(() => undefined);
    expect(sent[2]!["if-none-match"]).toBeUndefined();
  });

  it("a redirect and an oversize body are refused, and a missing state file does not break a first run", async () => {
    await expect(run(cfg({ offline: "last-known-good" }), get([{ status: 301, text: "" }]))).rejects.toMatchObject({ kind: "refused" });
    await expect(run(cfg(), get([ok("x".repeat(600 * 1024))]))).rejects.toMatchObject({ kind: "integrity" });
    expect((await run(cfg(), get([ok(bundle(newKey.privateKey))]))).floorMissing).toBeUndefined();
  });
});

describe("repository identity and scoping", () => {
  it("4c: a GitLab subgroup keeps its whole path, other hosts keep owner/name", () => {
    expect(repoIdentifier("https://gitlab.com/group/sub/proj.git")).toBe("group/sub/proj");
    expect(repoIdentifier("git@gitlab.example.com:Group/Sub/Deep/Proj.git")).toBe("group/sub/deep/proj");
    expect(repoIdentifier("https://github.com/acme/api")).toBe("acme/api");
    expect(repoIdentifier("https://bitbucket.example.com/scm/PROJ/repo.git")).toBe("proj/repo");
    const doc = parsePolicyDocument(JSON.stringify({ schemaVersion: 1, scopes: [{ name: "strict", match: { repos: ["group/**"] }, rules: { budgets: { maxScanUsd: 1 } } }] }));
    expect(scopeRules(doc, { repo: repoIdentifier("https://gitlab.com/group/sub/proj") }).matched).toEqual(["strict"]);
  });

  it("4a: the CI platform's identity is used, and wins over a remote the repository could have faked", () => {
    expect(ciRepository({ GITHUB_REPOSITORY: "Acme/Api" })).toBe("acme/api");
    expect(ciRepository({ CI_PROJECT_PATH: "group/sub/proj" })).toBe("group/sub/proj");
    expect(ciRepository({ BITBUCKET_REPO_FULL_NAME: "acme/api" })).toBe("acme/api");
    expect(ciRepository({ SYSTEM_TEAMPROJECT: "Proj X", BUILD_REPOSITORY_NAME: "api" })).toBe("proj-x/api");
    expect(ciRepository({ GIT_URL: "https://github.com/acme/api.git" })).toBe("acme/api");
    expect(ciRepository({})).toBeUndefined();
    expect(ciRepository({ GITHUB_REPOSITORY: "not a repo" })).toBeUndefined();
  });

  describe("through enforce", () => {
    let home: string, db: string;
    const key = pair();
    beforeEach(() => { home = mkdtempSync(join(tmpdir(), "cpi-")); db = join(home, "audit.db"); });
    afterEach(() => { closeAuditLog(); rmSync(home, { recursive: true, force: true }); });
    const doc = { schemaVersion: 1, unknownRepository: "defaults", defaults: { budgets: { maxScanUsd: 9 } }, scopes: [{ name: "lab", match: { repos: ["acme/sandbox-*"] }, rules: { budgets: { maxScanUsd: 900 } } }] };
    const env = (extra: Record<string, string> = {}) => { const f = join(home, "p.json"); writeFileSync(f, bundle(key.privateKey, { doc: JSON.parse(JSON.stringify(doc)) })); return { ZERO_POLICY_FILE: f, ZERO_POLICY_KEY: pem(key.publicKey), ...extra }; };
    const req: RunRequest = { command: "scan", model: "m", modelTyped: false, provider: "p", providerKeyInEnv: true, skill: "scan", budgetUsd: 500, budgetTyped: true, timeoutSeconds: 1, timeoutTyped: false, exploit: [], sandboxNetwork: false, repoIgnores: false, scopeSuppress: false };
    const input = (detect: () => Promise<string | undefined>): EnforceInput => ({ command: "scan", scanRoots: [], detectRepo: detect, request: () => req, dbPath: db, err: () => {} });
    const deps = { get home() { return home; }, license: () => null, now: () => NOW };

    it("4a: a faked git remote does not reach a looser scope when the CI platform names the repository", async () => {
      const out = await enforceCentralPolicy(input(async () => "acme/sandbox-x"), env({ GITHUB_REPOSITORY: "acme/payments" }), deps);
      expect(out?.scoped.matched).toEqual([]);
      expect(out?.outcome.effective.budgetUsd).toBe(9);
    });

    it("4b: with unknownRepository deny, a run whose repository is unknown stops; with defaults it runs on defaults only", async () => {
      const f = join(home, "deny.json");
      writeFileSync(f, bundle(key.privateKey, { version: 2, doc: { ...doc, unknownRepository: "deny" } }));
      const e = { ZERO_POLICY_FILE: f, ZERO_POLICY_KEY: pem(key.publicKey) };
      await expect(enforceCentralPolicy(input(async () => undefined), e, deps)).rejects.toThrow(/cannot be determined/);
      expect(listAudit({}, { dbPath: db }).events.map(x => x.action)).toContain("policy.run_blocked");
      // A known repository still runs under deny.
      expect(await enforceCentralPolicy(input(async () => undefined), { ...e, ZERO_POLICY_REPOSITORY: "acme/api" }, deps)).toBeDefined();
      // The default keeps compatibility: scoped restrictions are skipped and defaults apply.
      const lenient = await enforceCentralPolicy(input(async () => undefined), env(), { ...deps, home: mkdtempSync(join(tmpdir(), "cpi2-")) });
      expect(lenient?.scoped.matched).toEqual([]);
      expect(lenient?.outcome.effective.budgetUsd).toBe(9);
    });

    it("2: a missing floor file is audited and warned about", async () => {
      const e = env({ ZERO_POLICY_REPOSITORY: "acme/api" });
      const logs: string[] = [];
      const i = { ...input(async () => undefined), err: (t: string) => logs.push(t) };
      await enforceCentralPolicy(i, e, deps);
      unlinkSync(join(home, ".0", "policy-bundle-state.json"));
      await enforceCentralPolicy(i, e, deps);
      expect(listAudit({}, { dbPath: db }).events.map(x => x.action)).toContain("policy.floor_missing");
      expect(logs.join("\n")).toMatch(/ZERO_POLICY_MIN_VERSION/);
    });
  });
});
