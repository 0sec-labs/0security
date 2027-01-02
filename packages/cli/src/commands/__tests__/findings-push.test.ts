import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import { INGEST_LIMITS } from "../../findings-server-bridge.js";
import { count, describePush, pushDefaults, registerFindingsPushCommand, runPush, type PushDeps } from "../findings-push.js";
import { parseInput, planBatches } from "../findings-push-core.js";
import { backoffMs, safeText } from "../findings-push-client.js";

// A key-shaped string built at runtime; it is not a real key.
const KEY = ["0", "find", "k".repeat(43)].join("_");
const SECRET_MARK = "k".repeat(43);

interface Fake {
  url: string; server: Server;
  requests: Array<{ query: URLSearchParams; auth: string; body: string }>;
  mode: "ok" | "down" | "unauthorized" | "malformed" | "slow-once";
  known: Set<string>; digests: Set<string>;
  limits: { maxBytes: number; maxFindings: number };
}

/** A fake ingest endpoint that follows the open stub's contract: limits, digest idempotence, per-finding known/created, a JSON reply. */
async function fakeServer(limits = { ...INGEST_LIMITS } as { maxBytes: number; maxFindings: number }): Promise<Fake> {
  const fake: Fake = { url: "", server: undefined as never, requests: [], mode: "ok", known: new Set(), digests: new Set(), limits };
  fake.server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const query = new URL(request.url ?? "/", "http://x").searchParams;
      fake.requests.push({ query, auth: String(request.headers.authorization ?? ""), body });
      const send = (status: number, payload: string): void => { response.writeHead(status, { "content-type": "application/json" }); response.end(payload); };
      if (request.url?.split("?")[0] !== "/api/v1/findings/ingest") return send(404, JSON.stringify({ error: "no such route" }));
      if (fake.mode === "down") return send(503, "<html>maintenance</html>");
      if (fake.mode === "unauthorized" || request.headers.authorization !== `Bearer ${KEY}`) return send(401, JSON.stringify({ error: `bad key ${KEY}` }));
      if (fake.mode === "malformed") return send(200, "<html>proxy</html>");
      if (Buffer.byteLength(body) > fake.limits.maxBytes) return send(413, JSON.stringify({ error: "too big" }));
      const document = JSON.parse(body) as { runs?: Array<{ results?: unknown[] }>; findings?: Array<Record<string, unknown>> };
      const items: string[] = document.runs ? document.runs.flatMap(run => (run.results ?? []).map(result => JSON.stringify(result))) : (document.findings ?? []).map(finding => String(finding.fingerprint ?? finding.title));
      if (items.length > fake.limits.maxFindings) return send(413, JSON.stringify({ error: "too many findings" }));
      const digest = createHash("sha256").update([query.get("repo"), query.get("source"), body].join("\u0000")).digest("hex");
      if (fake.digests.has(digest)) return send(200, JSON.stringify({ repo: query.get("repo"), source: query.get("source"), format: "findings-json", total: items.length, created: 0, known: items.length, alreadyImported: true }));
      fake.digests.add(digest);
      let created = 0;
      for (const item of items) if (!fake.known.has(`${query.get("repo")}|${item}`)) { fake.known.add(`${query.get("repo")}|${item}`); created++; }
      send(201, JSON.stringify({ repo: query.get("repo"), source: query.get("source"), format: "findings-json", total: items.length, created, known: items.length - created, alreadyImported: false }));
    });
  });
  await new Promise<void>(done => fake.server.listen(0, "127.0.0.1", done));
  fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  return fake;
}

const finding = (n: number, extra: Record<string, unknown> = {}) => ({ id: `f${n}`, fingerprint: `hash${String(n).padStart(4, "0")}`, title: `Finding ${n}`, severity: "high", category: "injection", status: "open", description: "d", evidence: {}, location: { path: `src/a${n}.ts`, startLine: n }, ...extra });
const scanJson = (count: number, extra: Record<string, unknown> = {}) => JSON.stringify({ schemaVersion: 1, target: "/home/runner/work/api", status: "complete", startedAt: "2026-01-02T03:04:05.000Z", completedAt: "2026-01-02T03:10:00.000Z", counts: { total: count }, findings: Array.from({ length: count }, (_, n) => finding(n + 1)), ...extra });

let dir: string;
let fake: Fake;
let sleeps: number[];
beforeEach(async () => { dir = mkdtempSync(join(tmpdir(), "0-push-")); sleeps = []; fake = await fakeServer(); });
afterEach(async () => { await new Promise<void>(done => fake.server.close(() => done())); rmSync(dir, { recursive: true, force: true }); });

function depsFor(env: Record<string, string | undefined> = {}, overrides: Partial<PushDeps> = {}): PushDeps {
  return {
    ...pushDefaults,
    env: { ZERO_FINDINGS_URL: fake.url, ZERO_FINDINGS_API_KEY: KEY, ZERO_FINDINGS_SPOOL_DIR: join(dir, "spool"), ...env },
    git: async args => { const answers: Record<string, string> = { "remote get-url origin": "git@github.com:acme/api.git\n", "rev-parse HEAD": "abcdef1234567890abcdef1234567890abcdef12\n", "rev-parse --abbrev-ref HEAD": "main\n" }; const answer = answers[args.join(" ")]; if (answer === undefined) throw new Error("no git"); return answer; },
    sleep: async ms => { sleeps.push(ms); },
    random: () => 0.5,
    hostname: () => "dev-laptop",
    policy: { retries: 2, baseMs: 100, capMs: 1000, timeoutMs: 5000 },
    out: () => {}, err: () => {},
    ...overrides,
  };
}
const write = (name: string, text: string): string => { const path = join(dir, name); writeFileSync(path, text); return path; };
const spoolFiles = (): string[] => { try { return readdirSync(join(dir, "spool")).filter(name => /^[0-9a-f]{64}\.json$/.test(name)); } catch { return []; } };

describe("findings push against a fake ingest server", () => {
  it("sends the findings with labels from git, the key in the header only, and a coverage record", async () => {
    const result = await runPush(write("scan.json", scanJson(3)), { scanScope: "diff" }, depsFor());
    expect(result).toMatchObject({ configured: true, delivered: true, findings: 3, created: 3, known: 0, batches: { planned: 1, delivered: 1, spooled: 0 } });
    const [request] = fake.requests;
    expect(Object.fromEntries(request!.query)).toEqual({ repo: "acme/api", source: "local-dev-laptop", commit: "abcdef1234567890abcdef1234567890abcdef12", ref: "main" });
    expect(request!.auth).toBe(`Bearer ${KEY}`);
    expect(request!.body).not.toContain(SECRET_MARK);
    const sent = JSON.parse(request!.body) as { coverage: Record<string, unknown>; findings: unknown[] };
    expect(sent.findings).toHaveLength(3);
    expect(sent.coverage).toMatchObject({ schema: 1, repo: "acme/api", scannedAt: "2026-01-02T03:10:00.000Z", tool: { name: "0security" }, scope: { kind: "diff", target: "api" }, status: "complete", findings: { total: 3, outOfScope: 0 } });
    expect(JSON.stringify(sent.coverage)).not.toContain("/home/runner");
  });

  it.each(["json", "sarif"])("publishes a filtered PR with partial coverage in %s", async format => {
    const sourceReview = { runner: "pi", partialPr: true };
    const raw = format === "json"
      ? scanJson(0, { sourceReview })
      : JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "0security" } }, properties: { sourceReview }, results: [] }] });
    const result = await runPush(write("scan." + format, raw), { scanScope: "diff" }, depsFor());
    expect(result).toMatchObject({ delivered: true, coverage: { scope: { kind: "partial-pr" } } });
    const body = JSON.parse(fake.requests[0]!.body);
    expect(body.coverage ?? body.properties.zeroCoverage).toMatchObject({ scope: { kind: "partial-pr" } });
  });

  it("takes the labels from a CI environment", async () => {
    await runPush(write("scan.json", scanJson(1)), {}, depsFor({ GITLAB_CI: "true", CI_PROJECT_PATH: "team/svc", CI_COMMIT_SHA: "1234567890abcdef1234567890abcdef12345678", CI_COMMIT_REF_NAME: "feature/x" }));
    expect(Object.fromEntries(fake.requests[0]!.query)).toEqual({ repo: "team/svc", source: "gitlab-ci", commit: "1234567890abcdef1234567890abcdef12345678", ref: "feature/x" });
  });

  it("is idempotent: pushing the same file again sends nothing and creates nothing", async () => {
    const file = write("scan.json", scanJson(4));
    await runPush(file, {}, depsFor());
    const again = await runPush(file, {}, depsFor());
    expect(fake.requests).toHaveLength(1);
    expect(again).toMatchObject({ delivered: true, batches: { delivered: 0, alreadyDelivered: 1 } });
  });

  it("is idempotent on the server even without the local ledger", async () => {
    const file = write("scan.json", scanJson(4));
    await runPush(file, {}, depsFor());
    const second = await runPush(file, {}, depsFor({ ZERO_FINDINGS_SPOOL_DIR: join(dir, "other-spool") }));
    expect(fake.requests).toHaveLength(2);
    expect(second).toMatchObject({ created: 0, known: 4, delivered: true });
  });

  it("collapses duplicates by stable key, keeping the most severe, and skips out-of-scope findings", async () => {
    const text = JSON.stringify({ ...JSON.parse(scanJson(0)), findings: [finding(1), finding(1, { id: "again", severity: "critical", title: "Reworded by the model" }), finding(2, { scope: "out-of-scope" }), finding(3)] });
    const result = await runPush(write("scan.json", text), {}, depsFor());
    expect(result).toMatchObject({ findings: 2, duplicates: 1, outOfScope: 1 });
    const sent = JSON.parse(fake.requests[0]!.body) as { findings: Array<{ severity: string }> };
    expect(sent.findings.map(f => f.severity).sort()).toEqual(["critical", "high"]);
    await runPush(write("scan2.json", text), { includeOutOfScope: true, spoolDir: join(dir, "s2") }, depsFor());
    expect((JSON.parse(fake.requests.at(-1)!.body) as { findings: unknown[] }).findings).toHaveLength(3);
  });

  it.each([
    ["Semgrep without a login", { fingerprints: { "matchBasedId/v1": "requires login" } }],
    ["Gitleaks", { partialFingerprints: { commitSha: "af3a4c1c", email: "dev@example.com", author: "Dev", date: "2026-01-02T03:04:05Z", commitMessage: "add config" } }],
    ["CodeQL, for the same line of code in two files", { partialFingerprints: { primaryLocationLineHash: "39fa2ee980eb94b0:1" } }],
  ])("keeps SARIF results at different places that share a fingerprint: %s", async (_tool, fingerprints) => {
    const at = (uri: string, startLine: number, startColumn: number, level = "warning") => ({ ruleId: "rule", level, message: { text: "m" }, locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine, startColumn } } }], ...fingerprints });
    const results = [at("a.py", 2, 5), at("a.py", 2, 30), at("a.py", 9, 5), at("b.py", 2, 5), at("b.py", 2, 5, "error")];
    const result = await runPush(write("scan.sarif", JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "t" } }, results }] })), {}, depsFor());
    expect(result).toMatchObject({ delivered: true, findings: 4, duplicates: 1 });
    const sent = JSON.parse(fake.requests[0]!.body) as { runs: Array<{ results: typeof results }> };
    expect(sent.runs[0]!.results.map(item => item.level).sort()).toEqual(["error", "warning", "warning", "warning"]);
  });

  it("tells SARIF results without a file apart by message and fingerprint", () => {
    const plain = (message: string, primary: string) => ({ ruleId: "rule", message: { text: message }, partialFingerprints: { primary } });
    const results = [plain("one", "x"), plain("two", "x"), plain("one", "y"), plain("one", "x")];
    expect(parseInput(JSON.stringify({ version: "2.1.0", runs: [{ results }] }))).toMatchObject({ items: { length: 3 }, duplicates: 1 });
  });

  it("finds the same flaw again on a later run when the model worded it differently", async () => {
    await runPush(write("a.json", scanJson(2)), {}, depsFor());
    const later = JSON.stringify({ ...JSON.parse(scanJson(2)), completedAt: "2026-01-09T00:00:00.000Z", findings: [finding(1, { title: "A different wording", description: "other" }), finding(2)] });
    const second = await runPush(write("b.json", later), {}, depsFor());
    expect(second).toMatchObject({ created: 0, known: 2 });
  });

  it("splits an over-limit scan into batches under the count limit", async () => {
    fake.limits = { maxBytes: INGEST_LIMITS.maxBytes, maxFindings: 5 };
    const result = await runPush(write("scan.json", scanJson(12)), {}, depsFor({}, { limits: fake.limits }));
    expect(result).toMatchObject({ delivered: true, findings: 12, created: 12, batches: { planned: 3, delivered: 3 } });
    expect(fake.requests.map(r => (JSON.parse(r.body) as { findings: unknown[] }).findings.length)).toEqual([5, 5, 2]);
  });

  it("keeps every body under the byte limit and halves a batch the server calls too large", async () => {
    const big = JSON.stringify({ ...JSON.parse(scanJson(0)), findings: Array.from({ length: 10 }, (_, n) => finding(n + 1, { description: "x".repeat(1000) })) });
    const limit = 6000;
    const parsed = parseInput(big);
    const plan = planBatches(parsed, { schema: 1, repo: "a/b", source: "s", scannedAt: "2026-01-01T00:00:00.000Z", tool: { name: "0security", version: "0" }, scanners: [], scope: { kind: "x" }, findings: { total: 10, outOfScope: 0 } }, { maxBytes: limit, maxFindings: 5000 });
    expect(plan.batches.length).toBeGreaterThan(1);
    for (const batch of plan.batches) expect(Buffer.byteLength(batch.body)).toBeLessThanOrEqual(limit);
    // The client believes the real limit but the server is stricter: it halves until the server accepts.
    fake.limits = { maxBytes: 4000, maxFindings: 5000 };
    const result = await runPush(write("big.json", big), {}, depsFor());
    expect(result).toMatchObject({ delivered: true, created: 10 });
    expect(fake.requests.length).toBeGreaterThan(2);
    for (const request of fake.requests.filter(r => Buffer.byteLength(r.body) <= 4000)) expect(request.body.length).toBeGreaterThan(0);
  });

  it("leaves out a single finding that cannot fit a request and says so", async () => {
    const text = JSON.stringify({ ...JSON.parse(scanJson(0)), findings: [finding(1), finding(2, { description: "y".repeat(5000) })] });
    const result = await runPush(write("scan.json", text), {}, depsFor({}, { limits: { maxBytes: 3000, maxFindings: 10 } }));
    expect(result).toMatchObject({ oversized: 1, delivered: false });
    expect(result.problems.join(" ")).toMatch(/too large/);
  });

  it("splits SARIF by result and keeps each run's tool on its batches", async () => {
    const results = Array.from({ length: 7 }, (_, n) => ({ ruleId: "R1", level: "warning", message: { text: `m${n}` }, locations: [{ physicalLocation: { artifactLocation: { uri: `f${n}.js` }, region: { startLine: n + 1 } } }] }));
    const sarif = JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "Semgrep", semanticVersion: "1.2.3" } }, results }] });
    fake.limits = { maxBytes: INGEST_LIMITS.maxBytes, maxFindings: 3 };
    const result = await runPush(write("scan.sarif", sarif), {}, depsFor({}, { limits: fake.limits }));
    expect(result).toMatchObject({ format: "sarif", delivered: true, batches: { planned: 3, delivered: 3 } });
    for (const request of fake.requests) {
      const body = JSON.parse(request.body) as { runs: Array<{ tool: { driver: { name: string } }; results: unknown[] }>; properties: { zeroCoverage: { scanners: unknown[] } } };
      expect(body.runs[0]!.tool.driver.name).toBe("Semgrep");
      expect(body.properties.zeroCoverage.scanners).toEqual([{ name: "Semgrep", version: "1.2.3" }]);
    }
  });

  it("still records coverage for a clean scan", async () => {
    const result = await runPush(write("clean.json", scanJson(0)), {}, depsFor());
    expect(result).toMatchObject({ delivered: true, findings: 0, batches: { delivered: 1 } });
    expect(JSON.parse(fake.requests[0]!.body)).toMatchObject({ findings: [], coverage: { repo: "acme/api", findings: { total: 0 } } });
  });

  it("retries with backoff through a short outage and then succeeds", async () => {
    let calls = 0;
    const flaky: PushDeps["fetch"] = async (url, init) => { calls++; if (calls < 3) return { ok: false, status: 503, text: async () => "unavailable" }; return fetch(url, init); };
    const result = await runPush(write("scan.json", scanJson(2)), {}, depsFor({}, { fetch: flaky }));
    expect(result).toMatchObject({ delivered: true, created: 2 });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 200].map(ms => Math.round(ms * 0.75)));
  });

  it("spools through an outage, exits cleanly, and re-sends first on the next run", async () => {
    fake.mode = "down";
    const first = await runPush(write("one.json", scanJson(2)), {}, depsFor());
    expect(first).toMatchObject({ delivered: false, batches: { spooled: 1, delivered: 0 } });
    expect(first.problems.join(" ")).toMatch(/503/);
    expect(spoolFiles()).toHaveLength(1);
    expect(sleeps.length).toBe(2);
    // The spooled file holds the body and labels and never the key.
    const spooled = readFileSync(join(dir, "spool", spoolFiles()[0]!), "utf8");
    expect(spooled).not.toContain(SECRET_MARK);
    if (process.platform !== "win32") expect((statSync(join(dir, "spool", spoolFiles()[0]!)).mode & 0o777).toString(8)).toBe("600");

    fake.mode = "ok";
    fake.requests.length = 0;
    const second = await runPush(write("two.json", JSON.stringify({ ...JSON.parse(scanJson(1)), findings: [finding(9)] })), { spoolDir: join(dir, "spool") }, depsFor());
    expect(second).toMatchObject({ delivered: true, spool: { replayed: 1, remaining: 0 }, batches: { delivered: 1 } });
    expect(JSON.parse(fake.requests[0]!.body).findings).toHaveLength(2);
    expect(spoolFiles()).toHaveLength(0);
  });

  it("stops hitting a server that is down instead of backing off for every batch", async () => {
    fake.mode = "down";
    fake.limits = { maxBytes: INGEST_LIMITS.maxBytes, maxFindings: 2 };
    const result = await runPush(write("scan.json", scanJson(6)), {}, depsFor({}, { limits: fake.limits }));
    expect(result.batches).toMatchObject({ planned: 3, spooled: 3 });
    expect(fake.requests).toHaveLength(3); // One batch, three tries; the rest went straight to the spool.
    expect(spoolFiles()).toHaveLength(3);
  });

  it("a bad key is reported without the key, spooled for later and not retried", async () => {
    const result = await runPush(write("scan.json", scanJson(2)), {}, depsFor({ ZERO_FINDINGS_API_KEY: ["0", "find", "z".repeat(43)].join("_") }));
    expect(result.delivered).toBe(false);
    expect(fake.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(spoolFiles()).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("z".repeat(43));
    const rejectedKey = fake.requests[0]!.auth;
    expect(describePush(result)).not.toContain(rejectedKey.replace("Bearer ", ""));
  });

  it("does not echo the key even when the server does", async () => {
    const result = await runPush(write("scan.json", scanJson(1)), {}, depsFor({ ZERO_FINDINGS_API_KEY: KEY }, { fetch: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: `rejected ${KEY}` }) }) }));
    expect(result.problems.join(" ")).toContain("[key]");
    expect(JSON.stringify(result)).not.toContain(SECRET_MARK);
  });

  it("treats a malformed 2xx reply as unconfirmed: keeps the batch and re-sends it safely", async () => {
    fake.mode = "malformed";
    const first = await runPush(write("scan.json", scanJson(2)), {}, depsFor());
    expect(first).toMatchObject({ delivered: false, batches: { delivered: 0, spooled: 1 } });
    expect(first.problems.join(" ")).toMatch(/not an ingest reply/);
    fake.mode = "ok";
    const second = await runPush(write("scan.json", scanJson(2)), {}, depsFor());
    expect(second).toMatchObject({ delivered: true, spool: { replayed: 1 } });
    expect(spoolFiles()).toHaveLength(0);
  });

  it("sets a refused body aside instead of retrying it forever", async () => {
    const result = await runPush(write("scan.json", scanJson(1)), {}, depsFor({}, { fetch: async () => ({ ok: false, status: 422, text: async () => JSON.stringify({ error: "invalid document" }) }) }));
    expect(result).toMatchObject({ delivered: false, batches: { rejected: 1 } });
    expect(spoolFiles()).toHaveLength(0);
  });

  // POSIX-only by design: the test plants a group-writable spool folder, and Windows has no group or world permission bits.

  it.skipIf(process.platform === "win32")("never follows a link planted in the spool folder, and refuses a spool folder others can write to", async () => {
    fake.mode = "down";
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep me");
    mkdirSync(join(dir, "spool"), { mode: 0o700 });
    // The old predictable temporary name, planted as a link to a file the user can write.
    symlinkSync(victim, join(dir, "spool", `x.${process.pid}.tmp`));
    const result = await runPush(write("scan.json", scanJson(1)), {}, depsFor());
    expect(result.batches.spooled).toBe(1);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    // A link where an entry should be is skipped, not read.
    symlinkSync(victim, join(dir, "spool", `${"a".repeat(64)}.json`));
    await expect(runPush(write("again.json", scanJson(2)), {}, depsFor())).resolves.toMatchObject({ batches: { spooled: 1 } });
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    chmodSync(join(dir, "spool"), 0o777);
    await expect(runPush(write("third.json", scanJson(3)), {}, depsFor())).rejects.toThrow(/spool folder must be/);
    chmodSync(join(dir, "spool"), 0o700);
  });

  it("pluralises batch as batches", () => {
    expect(count(1, "batch")).toBe("1 batch");
    expect(count(2, "batch")).toBe("2 batches");
    expect(count(0, "batch")).toBe("0 batches");
    expect(count(2, "finding")).toBe("2 findings");
    expect(count(2, "duplicate")).toBe("2 duplicates");
    const text = describePush({ configured: true, findings: 1, duplicates: 0, outOfScope: 0, oversized: 0, created: 1, known: 0, problems: [], delivered: true, repo: "example/repo", source: "local-x", batches: { planned: 1, delivered: 1, alreadyDelivered: 0, spooled: 0, rejected: 0 }, spool: { replayed: 2, remaining: 2, rejected: 0 } });
    expect(text).toContain("Re-sent 2 batches kept from earlier runs.");
    expect(text).toContain("2 batches waiting in the spool");
    expect(text).not.toContain("batchs");
  });

  it("does nothing when the server or key is not configured", async () => {
    const result = await runPush(write("scan.json", scanJson(1)), {}, depsFor({ ZERO_FINDINGS_URL: undefined }));
    expect(result.configured).toBe(false);
    expect(fake.requests).toHaveLength(0);
    expect(describePush(result)).toMatch(/nothing was sent/);
  });

  it("refuses plain http to a remote host and a key that is not a key", async () => {
    await expect(runPush(write("scan.json", scanJson(1)), {}, depsFor({ ZERO_FINDINGS_URL: "http://findings.example.com" }))).rejects.toThrow(/plaintext/);
    await expect(runPush(write("scan.json", scanJson(1)), {}, depsFor({ ZERO_FINDINGS_API_KEY: "nope" }))).rejects.toThrow(/not a findings API key/);
  });

  it("treats the findings text as data: hostile titles and malformed files are only parsed", async () => {
    const hostile = JSON.stringify({ ...JSON.parse(scanJson(0)), findings: [finding(1, { title: "'; rm -rf / #\u001b[2J", description: "$(touch /tmp/pwned)", category: "../../etc" })] });
    const result = await runPush(write("hostile.json", hostile), {}, depsFor());
    expect(result.delivered).toBe(true);
    expect(describePush(result)).not.toContain("rm -rf");
    await expect(runPush(write("bad.json", "not json"), {}, depsFor())).rejects.toThrow(/not JSON/);
    await expect(runPush(write("odd.json", "{\"a\":1}"), {}, depsFor())).rejects.toThrow(/neither SARIF/);
  });
});

describe("pieces", () => {
  it("backs off exponentially with jitter, capped, and honours Retry-After up to the cap", () => {
    const policy = { retries: 5, baseMs: 100, capMs: 1000, timeoutMs: 1 };
    expect([0, 1, 2, 3, 4].map(n => backoffMs(n, policy, () => 1))).toEqual([100, 200, 400, 800, 1000]);
    expect(backoffMs(0, policy, () => 0)).toBe(50);
    expect(backoffMs(0, policy, () => 0.5, "3")).toBe(1000);
    expect(backoffMs(0, policy, () => 0.5, "soon")).toBe(75);
  });
  it("strips the key and control characters from text taken from the server", () => {
    expect(safeText(`oops ${KEY}\u001b[31m\n\t done`, KEY)).toBe("oops [key] [31m done");
  });
});

describe("the findings push command", () => {
  async function run(argv: string[], deps: PushDeps): Promise<number | undefined> {
    const program = new Command().exitOverride();
    registerFindingsPushCommand(program, deps);
    const before = process.exitCode;
    process.exitCode = undefined;
    try { await program.parseAsync(["node", "0", "push", ...argv]); return process.exitCode as number | undefined; } finally { process.exitCode = before; }
  }

  it("exits 0 when the server is down and 1 with --strict", async () => {
    fake.mode = "down";
    const file = write("scan.json", scanJson(1));
    const lines: string[] = [];
    const deps = depsFor({}, { out: text => lines.push(text), err: text => lines.push(text) });
    expect(await run([file, "--retries", "0"], deps)).toBeUndefined();
    expect(lines.join("\n")).toMatch(/Pushed with problems/);
    expect(await run([file, "--retries", "0", "--strict"], deps)).toBe(1);
    expect(lines.join("\n")).not.toContain(SECRET_MARK);
  });

  it("exits 0 on success, 0 when unconfigured, 2 when unconfigured under --strict, and 2 for a bad --retries", async () => {
    const file = write("scan.json", scanJson(1));
    expect(await run([file, "--strict"], depsFor())).toBeUndefined();
    const unconfigured = depsFor({ ZERO_FINDINGS_API_KEY: undefined });
    expect(await run([file], unconfigured)).toBeUndefined();
    expect(await run([file, "--strict"], unconfigured)).toBe(2);
    expect(await run([file, "--retries", "lots"], depsFor())).toBe(2);
  });

  it("a configuration or input problem warns and exits 0, or fails under --strict", async () => {
    const lines: string[] = [];
    const deps = depsFor({}, { err: text => lines.push(text) });
    const file = write("bad.json", "not json");
    expect(await run([file], deps)).toBeUndefined();
    expect(lines.join("\n")).toMatch(/findings push: .*not JSON/);
    expect(await run([file, "--strict"], deps)).toBe(2);
  });

  it("prints JSON that holds the coverage record and no key", async () => {
    const lines: string[] = [];
    await run([write("scan.json", scanJson(2)), "--format", "json", "--scan-scope", "full"], depsFor({}, { out: text => lines.push(text) }));
    const printed = JSON.parse(lines[0]!) as { coverage: { scope: { kind: string } }; delivered: boolean };
    expect(printed).toMatchObject({ delivered: true, coverage: { scope: { kind: "full" } } });
    expect(lines[0]).not.toContain(SECRET_MARK);
  });
});
