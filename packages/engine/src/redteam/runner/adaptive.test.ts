import { describe, expect, it } from "vitest";
import { AdaptiveConcurrency } from "./adaptive.js";
import { Limiter, MAX_HOLD_MS } from "./limiter.js";
import { parseResetMs, rateLimitFromHeaders, rateLimitOf, remainingRatio } from "./rate-limit-headers.js";

const headers = (map: Record<string, string>) => ({ get: (name: string) => map[name.toLowerCase()] ?? null });

describe("rate-limit headers", () => {
  it("reads OpenAI-style headers and their durations", () => {
    const signal = rateLimitFromHeaders(headers({ "x-ratelimit-remaining-requests": "5", "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-tokens": "9000", "x-ratelimit-limit-tokens": "10000", "x-ratelimit-reset-requests": "1m30s", "x-ratelimit-reset-tokens": "20ms" }), 0);
    expect(signal).toEqual({ remainingRequests: 5, limitRequests: 100, remainingTokens: 9000, limitTokens: 10000, resetMs: 20 });
    expect(remainingRatio(signal!)).toBeCloseTo(0.05);
  });
  it("prefers the reset of the window that is used up", () => {
    const signal = rateLimitFromHeaders(headers({ "x-ratelimit-remaining-requests": "0", "x-ratelimit-limit-requests": "10", "x-ratelimit-reset-requests": "6s", "x-ratelimit-remaining-tokens": "500", "x-ratelimit-reset-tokens": "1s" }), 0);
    expect(signal?.resetMs).toBe(6000);
  });
  it("reads Anthropic headers with an RFC 3339 reset", () => {
    const now = Date.parse("2026-12-10T10:00:00Z");
    const signal = rateLimitFromHeaders(headers({ "anthropic-ratelimit-requests-remaining": "0", "anthropic-ratelimit-requests-limit": "50", "anthropic-ratelimit-requests-reset": "2026-12-10T10:00:07Z" }), now);
    expect(signal).toEqual({ remainingRequests: 0, limitRequests: 50, resetMs: 7000 });
  });
  it("reads generic headers, seconds and epoch resets, and ignores garbage", () => {
    expect(rateLimitFromHeaders(headers({ "ratelimit-remaining": "3", "ratelimit-limit": "60", "ratelimit-reset": "12" }), 0)).toEqual({ remainingRequests: 3, limitRequests: 60, resetMs: 12_000 });
    expect(parseResetMs("1765360810", 1_765_360_800_000)).toBe(10_000);
    expect(parseResetMs("soon")).toBeUndefined();
    expect(parseResetMs("99999999")).toBeUndefined();
    expect(rateLimitFromHeaders(headers({ "x-ratelimit-remaining-requests": "-1", "x-ratelimit-limit-requests": "1e9" }))).toBeUndefined();
    expect(rateLimitFromHeaders(headers({}))).toBeUndefined();
    expect(rateLimitFromHeaders(undefined)).toBeUndefined();
  });
  it("finds the signal on a send result", () => {
    expect(rateLimitOf({ ok: false, rateLimit: { limited: true } })).toEqual({ limited: true });
    expect(rateLimitOf({ ok: true })).toBeUndefined();
    expect(rateLimitOf("text")).toBeUndefined();
  });
});

describe("AdaptiveConcurrency", () => {
  it("halves on a 429, counts a wave of 429s once, and recovers after good answers", () => {
    const a = new AdaptiveConcurrency(8);
    expect(a.observe({ limited: true }, 0)).toEqual({ from: 8, to: 4, reason: "rate-limited" });
    expect(a.observe({ limited: true }, 0)).toBeUndefined();
    expect(a.cap).toBe(4);
    expect(a.observe({ limited: true }, a.epoch)?.to).toBe(2);
    for (let i = 0; i < 4; i++) expect(a.observe(undefined, a.epoch)).toBeUndefined();
    expect(a.observe(undefined, a.epoch)).toEqual({ from: 2, to: 3, reason: "recovered" });
    for (let i = 0; i < 5; i++) a.observe(undefined, a.epoch);
    expect(a.cap).toBe(5);
    for (let i = 0; i < 10; i++) a.observe(undefined, a.epoch);
    expect(a.cap).toBe(8);
    expect(a.lowest).toBe(2);
    expect(a.reductions).toBe(2);
  });
  it("never goes below one", () => {
    const a = new AdaptiveConcurrency(2);
    a.observe({ limited: true }, a.epoch);
    expect(a.observe({ limited: true }, a.epoch)).toBeUndefined();
    expect(a.cap).toBe(1);
  });
  it("slows down before a 429 when a window is nearly used up, and a low answer does not count toward recovery", () => {
    const a = new AdaptiveConcurrency(8);
    expect(a.observe({ remainingRequests: 50, limitRequests: 100 }, 0)).toBeUndefined();
    expect(a.observe({ remainingRequests: 5, limitRequests: 100 }, 0)).toEqual({ from: 8, to: 5, reason: "low-remaining" });
    expect(a.observe({ remainingRequests: 0, limitRequests: 100 }, a.epoch)?.to).toBe(2);
    for (let i = 0; i < 4; i++) a.observe(undefined, a.epoch);
    a.observe({ remainingRequests: 1, limitRequests: 100 }, 0);
    a.observe(undefined, a.epoch);
    expect(a.cap).toBe(2);
  });
  it("without a configured cap, halves what was in flight and is uncapped again once recovered", () => {
    const a = new AdaptiveConcurrency();
    a.sawInFlight(6);
    expect(a.observe({ limited: true }, 0)?.to).toBe(3);
    for (let i = 0; i < 5; i++) a.observe(undefined, a.epoch);
    expect(a.cap).toBe(5);
    for (let i = 0; i < 5; i++) a.observe(undefined, a.epoch);
    expect(a.cap).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("Limiter adapting to rate limits", () => {
  const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };

  it("lets fewer requests through after a 429 and more again after good answers", async () => {
    const limiter = new Limiter({ maxInFlight: 4 }, { sleep: async () => undefined });
    await Promise.all([0, 1, 2, 3].map(i => limiter.run(async () => (i === 0 ? { ok: false, rateLimit: { limited: true } } : { ok: true }))));
    expect(limiter.inFlightCap).toBe(2);
    let active = 0; let peak = 0;
    const g = gate();
    const runs = Array.from({ length: 6 }, () => limiter.run(async () => { active++; peak = Math.max(peak, active); await g.p; active--; return { ok: true }; }));
    await new Promise(r => setTimeout(r, 5));
    expect(active).toBe(2);
    g.open();
    await Promise.all(runs);
    expect(peak).toBeLessThanOrEqual(3);
    expect(limiter.inFlightCap).toBe(3);
    expect(limiter.adaptation()).toMatchObject({ reductions: 1, lowest: 2 });
  });

  it("holds new requests until a 429's reset, at most a minute", async () => {
    let now = 1000; const slept: number[] = [];
    const limiter = new Limiter({}, { now: () => now, sleep: async ms => { slept.push(ms); now += ms; } });
    await limiter.run(async () => ({ ok: false, rateLimit: { limited: true, resetMs: 3000 } }));
    await limiter.run(async () => ({ ok: true }));
    expect(slept.reduce((a, b) => a + b, 0)).toBe(3000);
    slept.length = 0;
    await limiter.run(async () => ({ ok: true, rateLimit: { remainingRequests: 0, limitRequests: 10, resetMs: 10 * MAX_HOLD_MS } }));
    await limiter.run(async () => ({ ok: true }));
    expect(slept.reduce((a, b) => a + b, 0)).toBe(MAX_HOLD_MS);
  });

  it("changes nothing for answers without a signal, or with adapting off", async () => {
    const plain = new Limiter();
    await plain.run(async () => ({ ok: false, error: "HTTP 500" }));
    expect(plain.unlimited).toBe(true);
    const off = new Limiter({ maxInFlight: 4, adaptive: false });
    await off.run(async () => ({ ok: false, rateLimit: { limited: true } }));
    expect(off.inFlightCap).toBe(4);
    expect(off.adaptation()).toEqual({ reductions: 0, changes: [] });
  });
});
