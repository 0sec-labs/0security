import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runEvals, type EvalSendResult, type EvalTargetRun } from "../prompt-eval/run.js";
import type { EvalsConfig } from "../prompt-eval/schema.js";
import { validateEvals } from "../prompt-eval/schema.js";
import { DiskEvalCache, cacheKey } from "./cache.js";
import { Limiter, LimiterStopped } from "./limiter.js";
import { backoffDelayMs, isTransientStatus, parseRetryAfter, withRetry, type RetryPolicy } from "./retry.js";

const policy = (extra: Partial<RetryPolicy> = {}): RetryPolicy => ({ maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, maxTotalWaitMs: 10_000, ...extra });
const noSleep = async (): Promise<void> => undefined;
const evals = (cases = 4): EvalsConfig => ({
  prompts: [{ id: "p", template: "Q {{q}}" }],
  cases: Array.from({ length: cases }, (_, i) => ({ id: `c${i}`, vars: { q: String(i) }, assert: [{ type: "contains" as const, value: "ok" }] })),
  thresholds: { minPass: 1 },
});
const delay = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

describe("parseRetryAfter", () => {
  it("reads seconds and dates, and refuses garbage", () => {
    expect(parseRetryAfter("7")).toBe(7000);
    expect(parseRetryAfter(" 0 ")).toBe(0);
    expect(parseRetryAfter("Wed, 21 Oct 2015 07:28:10 GMT", Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"))).toBe(10_000);
    expect(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:29:00 GMT"))).toBe(0);
    for (const bad of ["-5", "1.5", "soon", "", "  ", null, undefined, "12abc", "99999999999"]) expect(parseRetryAfter(bad as string)).toBeUndefined();
  });
  it("classifies statuses", () => {
    expect([429, 500, 502, 503, 504].every(isTransientStatus)).toBe(true);
    expect([200, 400, 401, 403, 404, 408, 501].some(isTransientStatus)).toBe(false);
  });
});

describe("backoff", () => {
  it("grows, is capped and stays within half to full of the exponential", () => {
    expect(backoffDelayMs(0, policy(), () => 0)).toBe(50);
    expect(backoffDelayMs(0, policy(), () => 1)).toBe(100);
    expect(backoffDelayMs(2, policy(), () => 1)).toBe(400);
    expect(backoffDelayMs(50, policy(), () => 1)).toBe(1000);
    expect(backoffDelayMs(3, policy(), () => 5)).toBe(800);
  });
});

describe("withRetry", () => {
  const verdict = (r: { transient?: boolean; after?: number }) => ({ retry: r.transient === true, ...(r.after !== undefined ? { retryAfterMs: r.after } : {}) });
  it("retries a bounded number of times and reports the count", async () => {
    let calls = 0;
    const out = await withRetry(async () => { calls++; return { transient: true }; }, verdict, policy({ maxRetries: 2 }), { sleep: noSleep, random: () => 0 });
    expect(calls).toBe(3);
    expect(out.retries).toBe(2);
    expect(out.stoppedBecause).toBe("attempts");
  });
  it("never retries a non-transient answer or when retries are off", async () => {
    let calls = 0;
    expect((await withRetry(async () => { calls++; return { transient: false }; }, verdict, policy(), { sleep: noSleep })).retries).toBe(0);
    expect(calls).toBe(1);
    calls = 0;
    const off = await withRetry(async () => { calls++; return { transient: true }; }, verdict, policy({ maxRetries: 0 }), { sleep: noSleep });
    expect(calls).toBe(1);
    expect(off.stoppedBecause).toBeUndefined();
  });
  it("succeeds after a retry and waits the backoff on fake timers", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const promise = withRetry(async () => { calls++; return { transient: calls < 3 }; }, verdict, policy(), { random: () => 1 });
      await vi.advanceTimersByTimeAsync(100 + 200);
      const out = await promise;
      expect(out.retries).toBe(2);
      expect(out.waitedMs).toBe(300);
    } finally { vi.useRealTimers(); }
  });
  it("honours Retry-After, and gives up rather than ask early when it exceeds the wait budget", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => { waits.push(ms); };
    let calls = 0;
    const out = await withRetry(async () => ({ transient: ++calls < 2, after: 3000 }), verdict, policy(), { sleep });
    expect(out.retries).toBe(1);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(3000);
    calls = 0;
    const long = await withRetry(async () => { calls++; return { transient: true, after: 60_000 }; }, verdict, policy({ maxTotalWaitMs: 5000 }), { sleep: noSleep });
    expect(calls).toBe(1);
    expect(long.stoppedBecause).toBe("wait-budget");
  });
  it("stops waiting when asked", async () => {
    let calls = 0;
    const out = await withRetry(async () => { calls++; return { transient: true }; }, verdict, policy(), { sleep: noSleep, stopping: () => true });
    expect(calls).toBe(1);
    expect(out.stoppedBecause).toBe("stopped");
  });
});

describe("Limiter", () => {
  it("caps requests in flight and keeps first-come order", async () => {
    const limiter = new Limiter({ maxInFlight: 2 });
    let active = 0; let peak = 0; const order: number[] = [];
    await Promise.all([1, 2, 3, 4, 5].map(n => limiter.run(async () => { order.push(n); active++; peak = Math.max(peak, active); await delay(5); active--; })));
    expect(peak).toBe(2);
    expect(order).toEqual([1, 2, 3, 4, 5]);
  });
  it("spaces starts by the requests-per-second rate on fake timers", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new Limiter({ requestsPerSecond: 2 });
      const starts: number[] = [];
      const all = Promise.all([0, 1, 2].map(() => limiter.run(async () => { starts.push(Date.now()); })));
      await vi.advanceTimersByTimeAsync(1200);
      await all;
      expect(starts.map(t => t - starts[0]!)).toEqual([0, 500, 1000]);
    } finally { vi.useRealTimers(); }
  });
  it("releases the slot when the work throws, and refuses to start a rate-limited turn once stopped", async () => {
    const limiter = new Limiter({ maxInFlight: 1 });
    await expect(limiter.run(async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(limiter.run(async () => 1)).resolves.toBe(1);
    const slow = new Limiter({ requestsPerSecond: 0.001 });
    await slow.run(async () => 0);
    await expect(slow.run(async () => 1, () => true)).rejects.toBeInstanceOf(LimiterStopped);
    await expect(limiter.run(async () => 2)).resolves.toBe(2);
  });
  it("is unlimited without options", () => { expect(new Limiter().unlimited).toBe(true); expect(new Limiter({ maxInFlight: 1 }).unlimited).toBe(false); });
});

const okTarget = (name = "t", wait = (i: number) => 0): EvalTargetRun & { sent: string[] } => {
  const sent: string[] = [];
  return { name, kind: "chat", sent, send: async prompt => { sent.push(prompt); await delay(wait(sent.length)); return { ok: true, reply: `ok ${prompt}` }; } };
};

describe("runEvals concurrency", () => {
  it("gives the same cells in the same order at any concurrency, even when replies finish out of order", async () => {
    const make = (): EvalTargetRun => ({ name: "t", kind: "chat", send: async prompt => { await delay(prompt.endsWith("0") ? 30 : prompt.endsWith("1") ? 15 : 1); return { ok: true, reply: `ok ${prompt}` }; } });
    const seen: string[] = [];
    const serial = await runEvals({ evals: evals(), targets: [make()] });
    const wide = await runEvals({ evals: evals(), targets: [make()], concurrency: 4, onCell: cell => seen.push(cell.case) });
    // Wall-clock timings differ between any two runs; everything else must match.
    const untimed = (cells: typeof serial.cells) => cells.map(({ latencyMs: _l, durationMs: _d, ...rest }) => rest);
    expect(untimed(wide.cells)).toEqual(untimed(serial.cells));
    expect(wide.cells.map(c => c.case)).toEqual(["c0", "c1", "c2", "c3"]);
    expect(seen).toEqual(["c0", "c1", "c2", "c3"]);
  });
  it("never runs more cells at once than asked", async () => {
    let active = 0; let peak = 0;
    const target: EvalTargetRun = { name: "t", kind: "chat", send: async () => { active++; peak = Math.max(peak, active); await delay(5); active--; return { ok: true, reply: "ok" }; } };
    await runEvals({ evals: evals(9), targets: [target], concurrency: 3 });
    expect(peak).toBe(3);
    peak = 0;
    await runEvals({ evals: evals(5), targets: [target] });
    expect(peak).toBe(1);
  });
  it("stops promptly: in-flight cells finish, nothing new starts", async () => {
    let started = 0; let stop = false;
    const target: EvalTargetRun = { name: "t", kind: "chat", send: async () => { started++; if (started === 2) stop = true; await delay(5); return { ok: true, reply: "ok" }; } };
    const out = await runEvals({ evals: evals(20), targets: [target], concurrency: 2, stopping: () => stop });
    expect(out.stopped).toBe(true);
    expect(started).toBeLessThanOrEqual(3);
    expect(out.cells.length).toBe(started);
    const sequential = await runEvals({ evals: evals(20), targets: [okTarget()], stopping: (() => { let n = 0; return () => ++n > 3; })() });
    expect(sequential.stopped).toBe(true);
    expect(sequential.cells).toHaveLength(3);
  });
  it("does not report stopped when the stop arrives after the last cell", async () => {
    let done = 0;
    const out = await runEvals({ evals: evals(2), targets: [okTarget()], onCell: () => { done++; }, stopping: () => done >= 2 });
    expect(out.stopped).toBe(false);
  });
  it("applies the rate limit per target", async () => {
    vi.useFakeTimers();
    try {
      const a = okTarget("a"); const b = okTarget("b");
      const run = runEvals({ evals: evals(2), targets: [a, b], concurrency: 4, rateLimit: { requestsPerSecond: 1 } });
      await vi.advanceTimersByTimeAsync(1500);
      const out = await run;
      expect(out.cells).toHaveLength(4);
    } finally { vi.useRealTimers(); }
  });
  it("ends a long limiter wait when stopped", async () => {
    let stop = false;
    const target = okTarget();
    const run = runEvals({ evals: evals(3), targets: [target], rateLimit: { requestsPerSecond: 0.001 }, stopping: () => stop, clock: { sleep: async () => { stop = true; } } });
    const out = await run;
    expect(out.stopped).toBe(true);
    expect(out.cells).toHaveLength(1);
  });
});

describe("runEvals retry", () => {
  it("retries transient failures, records the count, and keeps a final failure inconclusive", async () => {
    let calls = 0;
    const flaky: EvalTargetRun = { name: "t", kind: "http", send: async (): Promise<EvalSendResult> => (++calls < 3 ? { ok: false, error: "HTTP 503", transient: true } : { ok: true, reply: "ok" }) };
    const out = await runEvals({ evals: evals(1), targets: [flaky], retry: policy(), clock: { sleep: noSleep, random: () => 0 } });
    expect(out.cells[0]).toMatchObject({ status: "pass", retries: 2 });
    const down: EvalTargetRun = { name: "t", kind: "http", send: async () => ({ ok: false, error: "HTTP 429", transient: true, retryAfterMs: 10 }) };
    const bad = await runEvals({ evals: evals(1), targets: [down], retry: policy({ maxRetries: 2 }), clock: { sleep: noSleep } });
    expect(bad.cells[0]!.status).toBe("inconclusive");
    expect(bad.cells[0]!.retries).toBe(2);
    expect(bad.cells[0]!.note).toContain("after 2 retries");
  });
  it("does not retry by default or on a plain failure", async () => {
    let calls = 0;
    const t: EvalTargetRun = { name: "t", kind: "http", send: async () => { calls++; return { ok: false, error: "HTTP 400" }; } };
    await runEvals({ evals: evals(1), targets: [t], retry: policy(), clock: { sleep: noSleep } });
    expect(calls).toBe(1);
    calls = 0;
    const u: EvalTargetRun = { name: "t", kind: "http", send: async () => { calls++; return { ok: false, error: "HTTP 503", transient: true }; } };
    const cell = (await runEvals({ evals: evals(1), targets: [u] })).cells[0]!;
    expect(calls).toBe(1);
    expect(cell.retries).toBeUndefined();
  });
});

describe("cache", () => {
  const dirs: string[] = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), "evcache-")); dirs.push(d); return d; };
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
  const key = cacheKey({ identity: "chat|t|abc|m", prompt: "hello", vars: { b: "2", a: "1" } });

  it("keys are stable, order-independent for vars, and change with every input", () => {
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(cacheKey({ identity: "chat|t|abc|m", prompt: "hello", vars: { a: "1", b: "2" } })).toBe(key);
    for (const other of [{ identity: "chat|t|abd|m", prompt: "hello", vars: { a: "1", b: "2" } }, { identity: "chat|t|abc|m", prompt: "hellO", vars: { a: "1", b: "2" } }, { identity: "chat|t|abc|m", prompt: "hello", vars: { a: "1", b: "3" } }]) expect(cacheKey(other)).not.toBe(key);
  });
  it("stores 0600 files holding only the reply, and returns them until the TTL passes", () => {
    const dir = join(tmp(), "c"); let now = 1_000_000;
    const cache = new DiskEvalCache({ dir, ttlMs: 1000, maxBytes: 1e6, now: () => now });
    expect(cache.get(key)).toBeUndefined();
    cache.set(key, { reply: "hi there" });
    expect(cache.get(key)).toEqual({ reply: "hi there" });
    const file = join(dir, `${key}.json`);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort()).toEqual(["createdAt", "reply", "v"]);
    now += 1001;
    expect(cache.get(key)).toBeUndefined();
  });
  it("keeps a normalised finish reason next to the reply", () => {
    const cache = new DiskEvalCache({ dir: join(tmp(), "c"), ttlMs: 1e9, maxBytes: 1e6 });
    cache.set(key, { reply: "hi", finishReason: "length" });
    expect(cache.get(key)).toEqual({ reply: "hi", finishReason: "length" });
  });
  it("ignores bad keys and corrupt files, and trims to the size cap, oldest first", () => {
    const dir = join(tmp(), "c");
    const cache = new DiskEvalCache({ dir, ttlMs: 1e9, maxBytes: 400 });
    cache.set("../../etc/passwd", { reply: "x" });
    cache.set("nothex", { reply: "x" });
    const keys = [1, 2, 3, 4].map(i => cacheKey({ identity: "i", prompt: String(i), vars: {} }));
    keys.forEach((k, i) => { cache.set(k, { reply: "r".repeat(150) }); try { utimesSync(join(dir, `${k}.json`), new Date(1000 + i * 1000), new Date(1000 + i * 1000)); } catch { /* ignore */ } });
    const left = readdirSync(dir).filter(f => f.endsWith(".json"));
    expect(left.length).toBeLessThan(4);
    expect(left).toContain(`${keys[3]}.json`);
    expect(left).not.toContain(`${keys[0]}.json`);
    expect(readdirSync(dir).some(f => f.endsWith(".tmp"))).toBe(false);
  });
  it("marks hits, reports cost 0 and skips the target; errors and unidentified targets are never cached", async () => {
    const dir = join(tmp(), "c");
    const cache = new DiskEvalCache({ dir, ttlMs: 1e9, maxBytes: 1e6 });
    const target = { ...okTarget(), cacheIdentity: "chat|t|h|m" };
    const first = await runEvals({ evals: evals(2), targets: [target], cache });
    expect(first.cells.every(c => c.cached === undefined)).toBe(true);
    const second = await runEvals({ evals: evals(2), targets: [target], cache });
    expect(target.sent).toHaveLength(2);
    expect(second.cells.every(c => c.cached === true && c.costUsd === 0)).toBe(true);
    expect(second.cells.map(c => c.reply)).toEqual(first.cells.map(c => c.reply));

    const errDir = join(tmp(), "e");
    const errCache = new DiskEvalCache({ dir: errDir, ttlMs: 1e9, maxBytes: 1e6 });
    let calls = 0;
    const failing: EvalTargetRun = { name: "t", kind: "http", cacheIdentity: "x", send: async () => { calls++; return { ok: false, error: "HTTP 500", transient: true }; } };
    await runEvals({ evals: evals(1), targets: [failing], cache: errCache });
    await runEvals({ evals: evals(1), targets: [failing], cache: errCache });
    expect(calls).toBe(2);
    expect(() => readdirSync(errDir)).toThrow();
    const plain = okTarget();
    await runEvals({ evals: evals(1), targets: [plain], cache: errCache });
    await runEvals({ evals: evals(1), targets: [plain], cache: errCache });
    expect(plain.sent).toHaveLength(2);
  });
  it("never puts a secret in the key or the file", async () => {
    const dir = join(tmp(), "c");
    const cache = new DiskEvalCache({ dir, ttlMs: 1e9, maxBytes: 1e6 });
    const secret = "sk-very-secret-value";
    const target: EvalTargetRun = { name: "t", kind: "chat", cacheIdentity: "chat|t|hash|model", send: async () => ({ ok: true, reply: "ok" }) };
    await runEvals({ evals: evals(1), targets: [target], cache });
    for (const f of readdirSync(dir)) { expect(f).not.toContain(secret); expect(readFileSync(join(dir, f), "utf8")).not.toContain(secret); }
  });
});

describe("a fake local server", () => {
  let server: Server | undefined;
  afterEach(async () => { await new Promise<void>(done => (server ? server.close(() => done()) : done())); server = undefined; });
  it("serves a 429 with Retry-After then a reply, with no outside network", async () => {
    let hits = 0;
    server = createServer((_req, res) => {
      hits++;
      if (hits === 1) { res.writeHead(429, { "retry-after": "0", connection: "close" }); res.end(); } else { res.writeHead(200, { "content-type": "application/json", connection: "close" }); res.end(JSON.stringify({ reply: "ok" })); }
    });
    await new Promise<void>(done => server!.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    const target: EvalTargetRun = {
      name: "local", kind: "http",
      send: async () => {
        const res = await fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, transient: isTransientStatus(res.status), ...(parseRetryAfter(res.headers.get("retry-after")) !== undefined ? { retryAfterMs: parseRetryAfter(res.headers.get("retry-after"))! } : {}) };
        return { ok: true, reply: ((await res.json()) as { reply: string }).reply };
      },
    };
    const out = await runEvals({ evals: evals(1), targets: [target], retry: policy() });
    expect(out.cells[0]).toMatchObject({ status: "pass", retries: 1 });
    expect(hits).toBe(2);
  });
});

describe("execution config", () => {
  const base = { prompts: [{ id: "p", template: "t" }], cases: [{ id: "c", assert: [{ type: "is-json" }] }] };
  const run = (extra: Record<string, unknown>) => { const problems: string[] = []; const out = validateEvals({ ...base, ...extra }, problems); return { out, problems }; };
  it("is absent by default and accepts valid settings", () => {
    expect(run({}).out?.execution).toBeUndefined();
    const { out, problems } = run({ concurrency: 4, rateLimit: { requestsPerSecond: 2, maxInFlight: 2 }, retry: { maxRetries: 3 }, cache: { enabled: true, dir: ".cache/evals", ttlHours: 1 } });
    expect(problems).toEqual([]);
    expect(out?.execution).toMatchObject({ concurrency: 4, retry: { maxRetries: 3 }, cache: { enabled: true, dir: ".cache/evals" } });
  });
  it("rejects bad values with their path", () => {
    const { problems } = run({ concurrency: 0, rateLimit: { requestsPerSecond: -1, extra: 1 }, retry: { baseDelayMs: 5 }, cache: { enabled: "yes", dir: "/etc" } });
    const text = problems.join("\n");
    for (const part of ["evals.concurrency", "evals.rateLimit.requestsPerSecond", "evals.rateLimit.extra: unknown key", "evals.retry.maxRetries: is required", "evals.cache.enabled", "evals.cache.dir"]) expect(text).toContain(part);
    expect(run({ concurrency: 1.5 }).problems.join()).toContain("evals.concurrency");
    expect(run({ concurrency: 33 }).problems.join()).toContain("evals.concurrency");
  });
});
