import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createScopedFetch } from "@0/engine";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { validateReplayRecipe, type FindingLiveVerification } from "@0/engine/storage";
import { parseTargets } from "../../live-verify.js";
import { proofRequired } from "../../live-proof.js";
import { runVerifyLive, type VerifyCandidate, type VerifyDeps, type VerifyOptions } from "../verify.js";

const TOKEN = "proof-token-9f3a7c21d4b8e605";
const WELL_KNOWN = "/.well-known/0security-live-verify.txt";
let server: Server;
let origin = "";
let hits: string[] = [];
let proofReply: (res: import("node:http").ServerResponse) => void = res => { res.writeHead(200); res.end(`${TOKEN}\n`); };

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url === WELL_KNOWN) { proofReply(res); return; }
    if (req.url === "/vuln") { res.writeHead(200); res.end("debug: secret-token-123 visible"); return; }
    if (req.url === "/safe") { res.writeHead(403); res.end("denied"); return; }
    res.writeHead(200); res.end("ok");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
afterEach(() => { hits = []; proofReply = res => { res.writeHead(200); res.end(`${TOKEN}\n`); }; });

const proofLine = "    proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_APP }\n";
const targetsFile = (kind: string, proof = true) => `targets:\n  - origin: ${origin}\n    kind: ${kind}\n${proof ? proofLine : ""}`;
const options = (extra: Partial<VerifyOptions> = {}): VerifyOptions => ({ live: origin, targets: "targets.yaml", budget: "2", perFinding: "0.3", concurrency: "1", batch: "1", maxConsecutiveFailures: "3", timeout: "60", ...extra });
const cand = (id: string): VerifyCandidate => ({
  id, dbPath: "/db", fingerprint: `fp-${id}`, title: `Title ${id}`, severity: "high", category: "info-leak", tool: null, description: "d",
  scanId: "s1", status: "discovered", triage: "new", timestamp: 1,
  live: { recipe: validateReplayRecipe({ method: "GET", path: "/vuln", expect: { type: "body-contains", text: "secret-token-123" }, control: { path: "/safe" } }) },
});
const env = { ZERO_LIVE_PROOF_APP: TOKEN } as NodeJS.ProcessEnv;

/** A public-looking host whose traffic is routed to the loopback server, so nothing leaves the machine. */
const publicHost = "pr-1.preview.test";
const viaLoopback = (scoped: Parameters<typeof createScopedFetch>[0]): typeof fetch => {
  const real = createScopedFetch({ ...scoped, target: origin, addresses: ["127.0.0.1"], network: "loopback" });
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); const to = new URL(origin);
    url.protocol = to.protocol; url.host = to.host; // the real fetch then sees a same-origin loopback request
    return real(url, init);
  }) as typeof fetch;
};

function harness(candidates: VerifyCandidate[], extra: { targets: string; env?: NodeJS.ProcessEnv; publicHost?: boolean }) {
  const saved: Array<[string, FindingLiveVerification]> = [];
  const printed: string[] = [];
  const deps = {
    open: async () => { throw new Error("no console"); }, err: (t: string) => printed.push(t), sleep: async () => {}, startConsole: async () => () => {}, out: (t: string) => printed.push(t),
    loadCandidates: () => candidates, save: () => { throw new Error("static verdict must not be written"); },
    saveLive: (c: VerifyCandidate, patch: FindingLiveVerification) => { saved.push([c.id, patch]); },
    readText: (path: string) => { if (path !== "targets.yaml") throw new Error("ENOENT"); return extra.targets; },
    now: () => new Date("2026-11-30T00:00:00Z"), env: extra.env ?? env,
    ...(extra.publicHost ? { liveResolve: async () => ["93.184.216.34"], liveTransport: viaLoopback } : {}),
  } as unknown as VerifyDeps;
  return { deps, saved, printed };
}
const everything = (h: ReturnType<typeof harness>, report: unknown) => JSON.stringify([h.saved, h.printed, report]);

describe("live ownership proof", () => {
  it("replays after the served token matches, fetching the well-known path first", async () => {
    const h = harness([cand("a")], { targets: targetsFile("preview") });
    const report = await runVerifyLive([], options(), h.deps);
    expect(report.counts.confirmed).toBe(1);
    expect(hits[0]).toBe(`GET ${WELL_KNOWN}`);
    expect(hits).toEqual([`GET ${WELL_KNOWN}`, "GET /vuln", "GET /safe"]);
  });

  it("blocks every finding and sends nothing else when the token differs", async () => {
    proofReply = res => { res.writeHead(200); res.end("some-other-token"); };
    const h = harness([cand("a"), cand("b")], { targets: targetsFile("preview") });
    const report = await runVerifyLive([], options(), h.deps);
    expect(report.items.map(i => i.verdict)).toEqual(["blocked", "blocked"]);
    expect(report.items[0]!.reason).toMatch(/ownership proof.*does not match/);
    expect(hits).toEqual([`GET ${WELL_KNOWN}`]);
  });

  it("blocks when the file is missing", async () => {
    proofReply = res => { res.writeHead(404); res.end("nope"); };
    const report = await runVerifyLive([], options(), harness([cand("a")], { targets: targetsFile("preview") }).deps);
    expect(report.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
    expect(report.items[0]!.reason).toContain("answered 404");
    expect(hits).toEqual([`GET ${WELL_KNOWN}`]);
  });

  it("blocks when the proof file is larger than 256 bytes", async () => {
    proofReply = res => { res.writeHead(200); res.end(`${TOKEN}${" ".repeat(300)}`); };
    const report = await runVerifyLive([], options(), harness([cand("a")], { targets: targetsFile("preview") }).deps);
    expect(report.items[0]!.reason).toContain("larger than 256 bytes");
    expect(hits).toEqual([`GET ${WELL_KNOWN}`]);
  });

  it("blocks when the proof request redirects off the origin", async () => {
    proofReply = res => { res.writeHead(302, { location: "http://example.invalid/proof.txt" }); res.end(); };
    const report = await runVerifyLive([], options(), harness([cand("a")], { targets: targetsFile("preview") }).deps);
    expect(report.items[0]).toMatchObject({ verdict: "blocked" });
    expect(report.items[0]!.reason).toMatch(/redirect off/);
    expect(hits).toEqual([`GET ${WELL_KNOWN}`]);
  });

  it("blocks when the token variable is not set", async () => {
    const report = await runVerifyLive([], options(), harness([cand("a")], { targets: targetsFile("preview"), env: {} }).deps);
    expect(report.items[0]!.reason).toContain("ZERO_LIVE_PROOF_APP is not set");
    expect(hits).toEqual([]);
  });

  it("refuses a public preview host with no proof, and sends nothing", async () => {
    const targets = `targets:\n  - origin: https://${publicHost}\n    kind: preview\n`;
    const h = harness([cand("a")], { targets, publicHost: true });
    const report = await runVerifyLive([], options({ live: `https://${publicHost}`, acknowledgeHost: publicHost }), h.deps);
    expect(report.items[0]).toMatchObject({ verdict: "blocked", requests: 0 });
    expect(report.items[0]!.reason).toMatch(/ownership proof required.*--skip-ownership-proof/);
    expect(hits).toEqual([]);
  });

  it("lets --skip-ownership-proof run a public preview host without a proof", async () => {
    const targets = `targets:\n  - origin: https://${publicHost}\n    kind: preview\n`;
    const h = harness([cand("a")], { targets, publicHost: true });
    const report = await runVerifyLive([], options({ live: `https://${publicHost}`, acknowledgeHost: publicHost, skipOwnershipProof: true }), h.deps);
    expect(report.counts.confirmed).toBe(1);
    expect(hits).toEqual(["GET /vuln", "GET /safe"]);
  });

  it("verifies a declared proof on a public host, and the skip flag does not hide a failing one", async () => {
    const targets = `targets:\n  - origin: https://${publicHost}\n    kind: staging\n${proofLine}`;
    const ok = await runVerifyLive([], options({ live: `https://${publicHost}`, acknowledgeHost: publicHost }), harness([cand("a")], { targets, publicHost: true }).deps);
    expect(ok.counts.confirmed).toBe(1);
    hits = [];
    proofReply = res => { res.writeHead(200); res.end("wrong"); };
    const bad = await runVerifyLive([], options({ live: `https://${publicHost}`, acknowledgeHost: publicHost, skipOwnershipProof: true }), harness([cand("a")], { targets, publicHost: true }).deps);
    expect(bad.counts.blocked).toBe(1);
    expect(hits).toEqual([`GET ${WELL_KNOWN}`]);
  });

  it("never requires a proof for local, and always for production even with the skip flag", async () => {
    expect((await runVerifyLive([], options(), harness([cand("a")], { targets: targetsFile("local", false) }).deps)).counts.confirmed).toBe(1);
    hits = [];
    const host = new URL(origin).host;
    const prod = await runVerifyLive([], options({ allowProduction: host, skipOwnershipProof: true }), harness([cand("a")], { targets: targetsFile("production", false) }).deps);
    expect(prod.items[0]!.reason).toMatch(/production target needs a proof/);
    expect(hits).toEqual([]);
    const withProof = await runVerifyLive([], options({ allowProduction: host }), harness([cand("a")], { targets: targetsFile("production") }).deps);
    expect(withProof.counts.confirmed).toBe(1);
  });

  it("decides when a proof is required", () => {
    expect(proofRequired("local", "public", false)).toBe(false);
    expect(proofRequired("preview", "public", false)).toBe(true);
    expect(proofRequired("preview", "public", true)).toBe(false);
    expect(proofRequired("staging", "private", false)).toBe(false);
    expect(proofRequired("production", "loopback", true)).toBe(true);
  });

  it("never lets the token reach saved evidence or output, even when a response echoes it", async () => {
    proofReply = res => { res.writeHead(200); res.end("not-the-token"); };
    const failed = harness([cand("a")], { targets: targetsFile("preview") });
    const bad = await runVerifyLive([], options(), failed.deps);
    expect(everything(failed, bad)).not.toContain(TOKEN);
    const okHarness = harness([cand("a")], { targets: targetsFile("preview") });
    const good = await runVerifyLive([], options(), okHarness.deps);
    expect(everything(okHarness, good)).not.toContain(TOKEN);
  });

  it("parses the proof strictly", () => {
    expect(parseTargets(targetsFile("preview"))[0]!.proof).toEqual({ kind: "well-known", tokenEnv: "ZERO_LIVE_PROOF_APP" });
    const bad = (proof: string) => () => parseTargets(`targets:\n  - origin: ${origin}\n    kind: preview\n    proof: ${proof}\n`);
    expect(bad("{ kind: dns, tokenEnv: ZERO_LIVE_X }")).toThrow(/well-known/);
    expect(bad("{ kind: well-known, tokenEnv: AWS_SECRET_ACCESS_KEY }")).toThrow(/not allowed/);
    expect(bad("{ kind: well-known }")).toThrow(/tokenEnv/);
    expect(() => parseTargets(`allowEnv: [PREVIEW_PROOF]\ntargets:\n  - origin: ${origin}\n    kind: preview\n    proof: { kind: well-known, tokenEnv: PREVIEW_PROOF }\n`)).not.toThrow();
  });
});
