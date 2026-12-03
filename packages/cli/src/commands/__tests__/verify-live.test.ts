import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseFindingLiveVerification, validateReplayRecipe, type FindingLiveVerification, type ReplayRecipe } from "@0/engine/storage";
import { authorizeMutatingReplay, parseTargets, type LiveTarget } from "../../live-verify.js";
import { runVerifyLive, type VerifyCandidate, type VerifyDeps, type VerifyOptions } from "../verify.js";

let server: Server;
let origin = "";
let hits: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const url = req.url ?? "/";
    if (url.startsWith("/vuln")) { res.writeHead(200, { "x-leak": "yes" }); res.end("debug: secret-token-123 visible"); return; }
    if (url.startsWith("/safe")) { res.writeHead(403); res.end("denied"); return; }
    if (url === "/echo") { res.writeHead(200, { "set-cookie": "sid=abcdef123456789; HttpOnly" }); res.end(`you sent ${req.headers.authorization ?? "nothing"} and ${req.headers["x-other"] ?? "nothing"} marker`); return; }
    if (url === "/off") { res.writeHead(302, { location: "http://example.invalid/steal" }); res.end(); return; }
    if (url === "/limited") { res.writeHead(429); res.end("slow down"); return; }
    res.writeHead(200); res.end("ok");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
afterEach(() => { hits = []; });

const targetsFile = (extra = "") => `targets:\n  - origin: ${origin}\n    kind: local\n${extra}`;
const options = (extra: Partial<VerifyOptions> = {}): VerifyOptions => ({ live: origin, targets: "targets.yaml", budget: "2", perFinding: "0.3", concurrency: "1", batch: "1", maxConsecutiveFailures: "3", timeout: "60", ...extra });
const recipe = (extra: Partial<ReplayRecipe> = {}): ReplayRecipe => validateReplayRecipe({ method: "GET", path: "/vuln?x=1", expect: { type: "body-contains", text: "secret-token-123" }, control: { path: "/safe" }, ...extra });
const cand = (id: string, live?: FindingLiveVerification): VerifyCandidate => ({
  id, dbPath: "/db", fingerprint: `fp-${id}`, title: `Title ${id}`, severity: "high", category: "info-leak", tool: null, description: "d",
  scanId: "s1", status: "discovered", triage: "new", timestamp: 1, ...(live ? { live } : {}),
});

function harness(candidates: VerifyCandidate[], extra: { targets?: string; env?: NodeJS.ProcessEnv; files?: Record<string, string>; resolve?: VerifyDeps["liveResolve"]; transport?: VerifyDeps["liveTransport"] } = {}) {
  const saved: Array<[string, FindingLiveVerification]> = [];
  const sleeps: number[] = [];
  const deps = {
    open: async () => { throw new Error("no console for a live check"); }, err: () => {}, sleep: async (ms: number) => { sleeps.push(ms); }, startConsole: async () => () => {}, out: () => {},
    loadCandidates: () => candidates, save: () => { throw new Error("the static verdict must not be written"); },
    saveLive: (c: VerifyCandidate, patch: FindingLiveVerification) => { saved.push([c.id, patch]); },
    readText: (path: string) => { const files: Record<string, string> = { "targets.yaml": extra.targets ?? targetsFile(), ...extra.files }; if (!(path in files)) throw new Error("ENOENT"); return files[path]!; },
    now: () => new Date("2026-11-30T00:00:00Z"), ...(extra.env ? { env: extra.env } : {}), ...(extra.resolve ? { liveResolve: extra.resolve } : {}), ...(extra.transport ? { liveTransport: extra.transport } : {}),
  } as unknown as VerifyDeps;
  return { deps, saved, sleeps };
}

describe("findings verify --live", () => {
  it("confirms when the matcher holds on the attack and not on the control, and stores the live verdict only", async () => {
    const h = harness([cand("a", { recipe: recipe({ baseline: { method: "GET", path: "/" } }) })]);
    const report = await runVerifyLive([], options(), h.deps);
    expect(report.counts).toMatchObject({ confirmed: 1, blocked: 0 });
    expect(report.requestsSent).toBe(3);
    expect(hits).toEqual(["GET /", "GET /vuln?x=1", "GET /safe"]);
    expect(report.items[0]!.evidence).toMatchObject({ baselineStatus: 200, attackStatus: 200, controlStatus: 403 });
    expect(report.items[0]!.evidence!.matched).toContain("secret-token-123");
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]![1]).toHaveProperty("live.verdict", "confirmed");
    expect(h.saved[0]![1]).not.toHaveProperty("recipe");
    expect(h.sleeps.every(ms => ms >= 200)).toBe(true);
  });

  it("records not-reproduced when the matcher fails, or also holds on the control", async () => {
    const miss = harness([cand("a", { recipe: recipe({ expect: { type: "body-contains", text: "absent" } }) }), cand("b", { recipe: recipe({ expect: { type: "status", equals: 200 }, control: { method: "GET", path: "/vuln-2" } }) })]);
    const report = await runVerifyLive([], options(), miss.deps);
    expect(report.items.map(i => i.verdict)).toEqual(["not-reproduced", "not-reproduced"]);
    expect(report.items[1]!.reason).toContain("control");
  });

  it("matches a response header", async () => {
    const h = harness([cand("a", { recipe: recipe({ expect: { type: "header-equals", name: "X-Leak", value: "yes" } }) })]);
    expect((await runVerifyLive([], options(), h.deps)).counts.confirmed).toBe(1);
  });

  it("is blocked, with no request sent, when the scope guard refuses the address", async () => {
    const h = harness([cand("a", { recipe: recipe() })], { targets: "targets:\n  - origin: http://metadata.preview.test\n    kind: preview\n", resolve: async () => ["169.254.169.254"] });
    const report = await runVerifyLive([], options({ live: "http://metadata.preview.test" }), h.deps);
    expect(report.counts.blocked).toBe(1);
    expect(report.items[0]!.reason).toContain("scope guard refused");
    expect(hits).toEqual([]);
    expect(h.saved[0]![1].live?.verdict).toBe("blocked");
  });

  it("is blocked when the request budget is used up", async () => {
    const h = harness([cand("a", { recipe: recipe() }), cand("b", { recipe: recipe() })], { targets: targetsFile("    requestBudget: 3\n") });
    const report = await runVerifyLive([], options(), h.deps);
    expect(report.items.map(i => i.verdict).sort()).toEqual(["blocked", "confirmed"]);
    expect(report.items.find(i => i.verdict === "blocked")!.reason).toContain("request budget exhausted");
    expect(hits).toHaveLength(2);
  });

  it("does not follow a redirect off the origin and records blocked", async () => {
    const h = harness([cand("a", { recipe: recipe({ path: "/off" }) })]);
    const report = await runVerifyLive([], options(), h.deps);
    expect(report.items[0]).toMatchObject({ verdict: "blocked" });
    expect(report.items[0]!.reason).toContain("redirect off");
    expect(hits).toEqual(["GET /off"]);
  });

  it("stops the run on a 429", async () => {
    const h = harness([cand("a", { recipe: recipe({ path: "/limited" }) }), cand("b", { recipe: recipe() })]);
    const report = await runVerifyLive([], options(), h.deps);
    expect(report.items.map(i => i.verdict)).toEqual(["blocked", "blocked"]);
    expect(hits).toEqual(["GET /limited"]);
  });

  it("refuses production unless it is named with the typed host, and an unlisted origin always", async () => {
    const production = harness([cand("a", { recipe: recipe() })], { targets: `targets:\n  - origin: ${origin}\n    kind: production\n` });
    await expect(runVerifyLive([], options(), production.deps)).rejects.toThrow(/tagged production/);
    await expect(runVerifyLive([], options({ allowProduction: "wrong.example" }), production.deps)).rejects.toThrow(/exactly the host/);
    // Production also needs an ownership proof, so without one nothing is sent.
    expect((await runVerifyLive([], options({ allowProduction: new URL(origin).host }), production.deps)).counts.blocked).toBe(1);
    await expect(runVerifyLive([], options({ live: "http://127.0.0.1:1" }), harness([]).deps)).rejects.toThrow(/not listed/);
    await expect(runVerifyLive([], options({ allowProduction: new URL(origin).host }), harness([]).deps)).rejects.toThrow(/only for a target tagged production/);
    expect(hits.length).toBe(0);
  });

  it("attaches a valid recipe with --recipe and rejects an invalid one before any request", async () => {
    const good = JSON.stringify({ path: "/vuln", expect: { type: "status", equals: 200 } });
    const h = harness([cand("a")], { files: { "r.json": good } });
    const report = await runVerifyLive(["a"], options({ recipe: "r.json" }), h.deps);
    expect(h.saved[0]![1]).toHaveProperty("recipe.path", "/vuln");
    expect(report.counts.confirmed).toBe(1);
    await expect(runVerifyLive(["a"], options(), harness([cand("a")]).deps)).rejects.toThrow(/no replay recipe/);
    const before = hits.length;
    for (const bad of [{ path: "http://evil.test/x" }, { path: "//evil.test/x" }, { headers: { "X-A": "v\r\nX-B: 1" } }, { headers: { Host: "evil.test" } }, { path: `/${"a".repeat(3000)}` }, { headers: { "X-A": "a".repeat(2000) } }, { extra: 1 }]) {
      const files = { "r.json": JSON.stringify({ ...JSON.parse(good), ...bad }) };
      await expect(runVerifyLive(["a"], options({ recipe: "r.json" }), harness([cand("a")], { files }).deps)).rejects.toThrow(/Invalid replay recipe|Unrecognized|unknown/i);
    }
    expect(hits.length).toBe(before);
  });

  it("refuses a mutating recipe by default, refuses when the guard fails, and allows it only with --allow-mutating on a preview or local target", async () => {
    const host = new URL(origin).host;
    const post = cand("a", { recipe: recipe({ method: "POST", path: "/vuln", control: { method: "GET", path: "/safe" } }) });
    const before = hits.length;
    await expect(runVerifyLive([], options(), harness([post]).deps)).rejects.toThrow(/mutating method POST|--allow-mutating/);
    await expect(runVerifyLive([], options({ allowMutating: "wrong.example" }), harness([post]).deps)).rejects.toThrow(/exactly the host/);
    const staging = harness([post], { targets: `targets:\n  - origin: ${origin}\n    kind: staging\n` });
    await expect(runVerifyLive([], options({ allowMutating: host }), staging.deps)).rejects.toThrow(/not allowed on a staging/);
    const production = harness([post], { targets: `targets:\n  - origin: ${origin}\n    kind: production\n` });
    await expect(runVerifyLive([], options({ allowProduction: host, allowMutating: host }), production.deps)).rejects.toThrow(/not allowed on a production/);
    expect(hits.length).toBe(before);

    const allowed = harness([post]);
    const report = await runVerifyLive([], options({ allowMutating: host }), allowed.deps);
    expect(report.counts.confirmed).toBe(1);
    expect(hits.slice(before)).toEqual(["POST /vuln", "GET /safe"]);

    // Safe methods stay unchanged: no --allow-mutating, GET still confirms.
    const safe = harness([cand("b", { recipe: recipe() })]);
    expect((await runVerifyLive([], options(), safe.deps)).counts.confirmed).toBe(1);
    expect(hits.slice(-2)).toEqual(["GET /vuln?x=1", "GET /safe"]);
  });
});

describe("live verification safety", () => {
  const publicTargets = "targets:\n  - origin: https://pr-1.preview.test\n    kind: preview\n";
  const publicResolve = async () => ["93.184.216.34"];

  it("refuses a public host that the targets file lists unless the operator types the host for this run", async () => {
    const none = harness([cand("a", { recipe: recipe() })], { targets: publicTargets, resolve: publicResolve });
    const report = await runVerifyLive([], options({ live: "https://pr-1.preview.test" }), none.deps);
    expect(report.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
    expect(report.items[0]!.reason).toMatch(/public host.*--acknowledge-host pr-1\.preview\.test/);
    const wrong = harness([cand("a", { recipe: recipe() })], { targets: publicTargets, resolve: publicResolve });
    const mistyped = await runVerifyLive([], options({ live: "https://pr-1.preview.test", acknowledgeHost: "other.test" }), wrong.deps);
    expect(mistyped.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
    expect(mistyped.items[0]!.reason).toMatch(/exactly the host/);
  });

  it("needs no typed host for a loopback target that the file lists", async () => {
    expect((await runVerifyLive([], options(), harness([cand("a", { recipe: recipe() })]).deps)).counts.confirmed).toBe(1);
  });

  it("reads only ZERO_LIVE_ variables and those the targets file allows into a header", async () => {
    const env = { ZERO_LIVE_TOKEN: "Bearer live-secret-token", OPENAI_API_KEY: "sk-do-not-leak-1234567890", ALLOWED_ONE: "fine-value" };
    const r = (name: string) => cand("a", { recipe: recipe({ path: "/echo", expect: { type: "status", equals: 200 }, control: undefined, headers: { "X-Other": `$${name}` } }) });
    const blocked = await runVerifyLive([], options(), harness([r("OPENAI_API_KEY")], { env }).deps);
    expect(blocked.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
    expect(blocked.items[0]!.reason).toContain("not allowed");
    expect(hits).toEqual([]);
    expect((await runVerifyLive([], options(), harness([r("ZERO_LIVE_TOKEN")], { env }).deps)).counts.confirmed).toBe(1);
    expect((await runVerifyLive([], options(), harness([r("ALLOWED_ONE")], { env, targets: `allowEnv: [ALLOWED_ONE]\n${targetsFile()}` }).deps)).counts.confirmed).toBe(1);
    const still = await runVerifyLive([], options(), harness([r("OPENAI_API_KEY")], { env, targets: `allowEnv: [ALLOWED_ONE]\n${targetsFile()}` }).deps);
    expect(still.items[0]!.verdict).toBe("blocked");
  });

  it("keeps credentials and cookies out of the stored excerpt, even when the response echoes them", async () => {
    const env = { ZERO_LIVE_TOKEN: "Bearer live-secret-token" };
    const echo = (expectText: string) => cand("a", { recipe: recipe({ path: "/echo", expect: { type: "body-contains", text: expectText }, control: undefined, headers: { Authorization: "$ZERO_LIVE_TOKEN" } }) });
    const body = await runVerifyLive([], options(), harness([echo("marker")], { env }).deps);
    expect(body.items[0]!.verdict).toBe("confirmed");
    expect(JSON.stringify(body)).not.toContain("live-secret-token");
    expect(body.items[0]!.evidence!.matched).toContain("[removed]");
    const cookie = cand("b", { recipe: recipe({ path: "/echo", expect: { type: "header-equals", name: "set-cookie", value: "sid=abcdef123456789; HttpOnly" }, control: undefined }) });
    const out = await runVerifyLive([], options(), harness([cookie], { env }).deps);
    expect(out.items[0]!.verdict).toBe("confirmed");
    expect(JSON.stringify(out)).not.toContain("abcdef123456789");
  });

  it("expands $NAME and ${NAME} inside a larger header value under the same allowlist", async () => {
    const env = { ZERO_LIVE_TOKEN: "live-secret-token", OPENAI_API_KEY: "sk-do-not-leak-1234567890", ALLOWED_ONE: "fine-value" };
    const r = (value: string) => cand("a", { recipe: recipe({ path: "/echo", expect: { type: "body-contains", text: "marker" }, control: undefined, headers: { Authorization: value } }) });
    for (const value of ["Bearer $ZERO_LIVE_TOKEN", "Bearer ${ZERO_LIVE_TOKEN}"]) {
      const out = await runVerifyLive([], options(), harness([r(value)], { env }).deps);
      expect(out.items[0]!.verdict).toBe("confirmed");
      expect(hits).toEqual(["GET /echo"]);
      hits = [];
      // The server echoed `Bearer live-secret-token`: neither the variable's value nor the expanded header survives.
      expect(out.items[0]!.evidence!.matched).toContain("[removed]");
      expect(JSON.stringify(out)).not.toContain("live-secret-token");
    }
    for (const value of ["Bearer $OPENAI_API_KEY", "Bearer $ZERO_LIVE_TOKEN:$OPENAI_API_KEY", "Bearer ${OPENAI_API_KEY}"]) {
      const out = await runVerifyLive([], options(), harness([r(value)], { env }).deps);
      expect(out.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
      expect(out.items[0]!.reason).toContain("OPENAI_API_KEY");
      expect(JSON.stringify(out)).not.toContain("sk-do-not-leak");
    }
    expect(hits).toEqual([]);
    const allowed = await runVerifyLive([], options(), harness([r("Bearer $ALLOWED_ONE")], { env, targets: `allowEnv: [ALLOWED_ONE]\n${targetsFile()}` }).deps);
    expect(allowed.items[0]!.verdict).toBe("confirmed");
    const unset = await runVerifyLive([], options(), harness([r("Bearer $ZERO_LIVE_MISSING")], { env }).deps);
    expect(unset.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
    expect(unset.items[0]!.reason).toContain("not set");
  });

  it("keeps the credential-header rule for the embedded form", () => {
    const check = (value: string) => () => validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 }, headers: { Authorization: value } });
    expect(check("Bearer $ZERO_LIVE_TOKEN")).not.toThrow();
    expect(check("Bearer ${ZERO_LIVE_TOKEN}")).not.toThrow();
    expect(() => validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 }, headers: { Cookie: "sid=$ZERO_LIVE_SID; csrf=$ZERO_LIVE_CSRF" } })).not.toThrow();
    for (const bad of ["Bearer abc", "abc$ZERO_LIVE_TOKEN", "Bearer abc $ZERO_LIVE_TOKEN", "$ZERO_LIVE_TOKEN abc", "Bearer $", "Bearer"]) expect(check(bad), bad).toThrow(/environment reference/);
  });

  it("refuses a literal credential in a recipe header", () => {
    expect(() => validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 }, headers: { Authorization: "Bearer abc" } })).toThrow(/environment reference/);
    expect(() => validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 }, headers: { Authorization: "$ZERO_LIVE_TOKEN", "X-Trace": "1" } })).not.toThrow();
  });

  it("never loads a recipe from anywhere but --recipe: a finding without one is refused", async () => {
    await expect(runVerifyLive(["a"], options(), harness([cand("a")]).deps)).rejects.toThrow(/no replay recipe/);
  });
});

describe("recipe and targets validation", () => {
  it("accepts safe and mutating methods and a relative path, and refuses unknown methods", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]) expect(validateReplayRecipe({ method, path: "/a", expect: { type: "status", equals: 200 } }).method).toBe(method);
    for (const method of ["get", "TRACE", "CONNECT"]) expect(() => validateReplayRecipe({ method, path: "/a", expect: { type: "status", equals: 200 } })).toThrow(/method/);
    expect(() => validateReplayRecipe({ path: "/a b", expect: { type: "status", equals: 200 } })).toThrow(/whitespace/);
    expect(() => validateReplayRecipe({ path: "/a", expect: { type: "script", code: "x" } })).toThrow();
    expect(() => validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 }, baseline: { path: "http://x" } })).toThrow(/baseline/);
  });

  it("authorises mutating methods only with the typed host on a preview or local target", () => {
    const recipe = validateReplayRecipe({ method: "DELETE", path: "/a", expect: { type: "status", equals: 200 } });
    const local: LiveTarget = { origin: "http://127.0.0.1:9", kind: "local", rateLimit: 5, requestBudget: 10 };
    const preview: LiveTarget = { origin: "https://pr-1.preview.test", kind: "preview", rateLimit: 5, requestBudget: 10 };
    const staging: LiveTarget = { origin: "https://stage.example.test", kind: "staging", rateLimit: 5, requestBudget: 10 };
    expect(authorizeMutatingReplay([recipe], local)).toMatchObject({ ok: false });
    expect(authorizeMutatingReplay([recipe], local, "127.0.0.1:9")).toEqual({ ok: true });
    expect(authorizeMutatingReplay([recipe], preview, "pr-1.preview.test")).toEqual({ ok: true });
    expect(authorizeMutatingReplay([recipe], staging, "stage.example.test").ok).toBe(false);
    expect(authorizeMutatingReplay([validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 } })], local)).toEqual({ ok: true });
    expect(authorizeMutatingReplay([validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 } })], local, "127.0.0.1:9").ok).toBe(false);
  });

  it("parses a targets file strictly", () => {
    expect(parseTargets("targets:\n  - origin: https://pr-1.example.dev\n    kind: preview\n    rateLimit: 2\n    requestBudget: 10\n")).toEqual([{ origin: "https://pr-1.example.dev", kind: "preview", rateLimit: 2, requestBudget: 10 }]);
    for (const bad of ["targets: []", "targets:\n  - origin: https://*.example.dev\n    kind: preview", "targets:\n  - origin: https://a.example.dev/path\n    kind: preview", "targets:\n  - origin: https://a.example.dev\n    kind: prod", "targets:\n  - origin: https://a.example.dev\n    kind: preview\n    rateLimit: 50", "targets:\n  - origin: https://u:p@a.example.dev\n    kind: preview", "allowEnv: [\"a b\"]\ntargets:\n  - origin: https://a.example.dev\n    kind: preview"]) expect(() => parseTargets(bad)).toThrow();
  });
});

describe("live verdict display", () => {
  it("reads the stored live verdict for findings list and show, apart from the static verdict", async () => {
    const { livePhrase, rowLive } = await import("../../finding-verification.js");
    const stored = JSON.stringify({ live: { verdict: "not-reproduced", reason: "r", target: "https://pr-1.example.dev", checkedAt: "2026-11-30T10:00:00.000Z", requests: 1 } });
    expect(livePhrase({ liveVerification: stored })).toBe("live: not-reproduced on https://pr-1.example.dev, 2026-11-30 (not a false positive)");
    expect(rowLive({ liveVerification: stored })?.verdict).toBe("not-reproduced");
    expect(livePhrase({ liveVerification: null })).toBeUndefined();
    expect(livePhrase({ liveVerification: JSON.stringify({ recipe: { path: "/a", expect: { type: "status", equals: 200 } } }) })).toBeUndefined();
  });
});

describe("live verification never leaves a finding row except as the redacted view", () => {
  const recipeText = { path: "/internal/admin?token=zzz", headers: { "X-Internal-Key": "$ZERO_LIVE_TOKEN" }, expect: { type: "body-contains", text: "matcher-text-do-not-leak" } };
  const stored = JSON.stringify({
    recipe: recipeText,
    live: { verdict: "confirmed", reason: "header X-Internal-Key reads ZERO_LIVE_TOKEN", target: "https://pr-1.example.dev", checkedAt: "2026-11-30T10:00:00.000Z", requests: 2, evidence: { attackStatus: 200, matched: `${"x".repeat(300)} Authorization: Bearer abcdefghijklmnop` } },
  });
  const leaks = (text: string) => ["/internal/admin", "X-Internal-Key", "matcher-text-do-not-leak", "ZERO_LIVE_TOKEN", "abcdefghijklmnop"].filter(needle => text.includes(needle));

  it("projects verdict, origin, time and trimmed redacted evidence only", async () => {
    const { rowLive } = await import("../../finding-verification.js");
    const view = rowLive({ liveVerification: stored })!;
    expect(view).toMatchObject({ verdict: "confirmed", target: "https://pr-1.example.dev", checkedAt: "2026-11-30T10:00:00.000Z", evidence: { attackStatus: 200 } });
    expect(Object.keys(view).sort()).toEqual(["checkedAt", "evidence", "target", "verdict"]);
    expect(view.evidence!.matched!.length).toBeLessThanOrEqual(200);
    expect(leaks(JSON.stringify(view))).toEqual([]);
    // A recipe with no verdict shows nothing at all.
    expect(rowLive({ liveVerification: JSON.stringify({ recipe: recipeText }) })).toBeUndefined();
  });

  it("is dropped from the web console row and replaced by the view", async () => {
    const { normalizeFinding } = await import("../../web/dashboard-summaries.js");
    const out = normalizeFinding({ id: "f1", scanId: "s1", title: "t", evidenceResponse: "", liveVerification: stored } as never) as unknown as Record<string, unknown>;
    expect(out).not.toHaveProperty("liveVerification");
    expect(out.live).toMatchObject({ verdict: "confirmed", target: "https://pr-1.example.dev" });
    expect(leaks(JSON.stringify(out))).toEqual([]);
    expect((normalizeFinding({ id: "f2", scanId: "s1", title: "t", evidenceResponse: "" } as never) as unknown as Record<string, unknown>).live).toBeNull();
  });

  it("is not carried into the Finding that exports and reports are built from", async () => {
    const { findingFromRow } = await import("../../state/findings-data.js");
    const finding = findingFromRow({ id: "f1", templateId: "t", title: "t", description: "d", severity: "high", category: "c", status: "open", timestamp: 1, evidenceRequest: "", evidenceResponse: "", liveVerification: stored } as never);
    expect(leaks(JSON.stringify(finding))).toEqual([]);
    expect(JSON.stringify(finding)).not.toContain("liveVerification");
  });
});

describe("live verification: mutating methods on a non-local host", () => {
  const host = "pr-1.preview.test";
  const resolve = async () => ["93.184.216.34"];
  const proofTargets = `targets:\n  - origin: https://${host}\n    kind: preview\n    proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_PR1 }\n`;
  const noProofTargets = `targets:\n  - origin: https://${host}\n    kind: preview\n`;
  const env = { ZERO_LIVE_PROOF_PR1: "proof-token-abcdef123456" };
  const post = () => cand("a", { recipe: recipe({ method: "POST", path: "/vuln?apikey=sekrit-query-1234", expect: { type: "status", equals: 201 }, control: undefined }) });
  // A fake transport: nothing leaves the machine. It records what would have been sent.
  const fake = () => {
    const sent: string[] = [];
    const transport: VerifyDeps["liveTransport"] = () => (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      sent.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      if (url.pathname === "/.well-known/0security-live-verify.txt") return new Response(env.ZERO_LIVE_PROOF_PR1);
      return new Response("created", { status: 201 });
    }) as typeof fetch;
    return { sent, transport };
  };
  const opts = (extra: Partial<VerifyOptions> = {}) => options({ live: `https://${host}`, acknowledgeHost: host, allowMutating: host, ...extra });

  it("refuses without a proof entry, even with --skip-ownership-proof, and sends nothing", async () => {
    const t = fake();
    for (const skipOwnershipProof of [false, true]) {
      const h = harness([post()], { targets: noProofTargets, resolve, transport: t.transport, env });
      const report = await runVerifyLive([], opts({ skipOwnershipProof }), h.deps);
      expect(report.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
      expect(report.items[0]!.reason).toMatch(/mutating methods.*need a proof.*does not waive/);
    }
    expect(t.sent).toEqual([]);
  });

  it("refuses when the configured proof is wrong, and still sends no mutating request", async () => {
    const sent: string[] = [];
    const transport: VerifyDeps["liveTransport"] = () => (async (input: string | URL | Request, init?: RequestInit) => { sent.push(`${init?.method} ${new URL(String(input)).pathname}`); return new Response("not the token"); }) as typeof fetch;
    const report = await runVerifyLive([], opts({ skipOwnershipProof: true }), harness([post()], { targets: proofTargets, resolve, transport, env }).deps);
    expect(report.items[0]!.verdict).toBe("blocked");
    expect(sent.every(line => line.startsWith("GET /.well-known"))).toBe(true);
  });

  it("allows it with a valid proof and records an audit entry without body, headers or query", async () => {
    const t = fake();
    const h = harness([post()], { targets: proofTargets, resolve, transport: t.transport, env: { ...env, ZERO_LIVE_TOKEN: "Bearer live-secret-token" } });
    const withAuth = cand("a", { recipe: recipe({ method: "POST", path: "/vuln?apikey=sekrit-query-1234", expect: { type: "status", equals: 201 }, control: undefined, headers: { Authorization: "$ZERO_LIVE_TOKEN" } }) });
    const h2 = harness([withAuth], { targets: proofTargets, resolve, transport: t.transport, env: { ...env, ZERO_LIVE_TOKEN: "Bearer live-secret-token" } });
    expect((await runVerifyLive([], opts(), h.deps)).counts.confirmed).toBe(1);
    expect((await runVerifyLive([], opts(), h2.deps)).counts.confirmed).toBe(1);
    expect(t.sent).toContain("POST /vuln?apikey=sekrit-query-1234");
    const live = h2.saved[0]![1].live!;
    expect(live.mutations).toEqual([{ at: "2026-11-30T00:00:00.000Z", method: "POST", host, path: "/vuln", status: 201 }]);
    const stored = JSON.stringify(h2.saved);
    for (const secret of ["sekrit-query-1234", "live-secret-token", "proof-token-abcdef123456"]) expect(stored).not.toContain(secret);
    // The stored record survives a round trip through the storage parser.
    expect(parseFindingLiveVerification(JSON.stringify(h2.saved[0]![1]))?.live?.mutations).toHaveLength(1);
  });

  it("does not require a proof on a loopback target, and safe methods write no audit entry", async () => {
    const h = harness([cand("a", { recipe: recipe({ method: "POST", path: "/vuln", control: { method: "GET", path: "/safe" } }) })]);
    expect((await runVerifyLive([], options({ allowMutating: new URL(origin).host }), h.deps)).counts.confirmed).toBe(1);
    const safe = harness([cand("b", { recipe: recipe() })]);
    await runVerifyLive([], options(), safe.deps);
    expect(safe.saved[0]![1].live).not.toHaveProperty("mutations");
  });
});
