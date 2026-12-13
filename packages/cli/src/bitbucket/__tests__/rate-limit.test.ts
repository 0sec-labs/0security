/**
 * Bitbucket rate limiting against the fake server: 429 storms with and without Retry-After, the shared per-workspace
 * bucket, and Code Insights report replacement on a rerun while the server is throttling. No test really sleeps.
 */
import { afterEach, describe, expect, it } from "vitest";
import { buildCodeInsights, type InsightFinding } from "../../code-insights.js";
import { BitbucketClient } from "../client.js";
import { bucketFor, bucketKey, resetBuckets, retryAfterMs, TokenBucket, withRateLimit, type RateLimitOptions } from "../rate-limit.js";
import { cloudPr, dcPr, startFakeBitbucket, type FakeBitbucket } from "./fake-bitbucket.js";

const fakes: FakeBitbucket[] = [];
afterEach(async () => { resetBuckets(); for (const fake of fakes.splice(0)) await fake.close(); });

/** A clock that only moves when the code under test sleeps. */
function virtualTime() {
  let now = 1_000_000;
  const waits: number[] = [];
  const options: RateLimitOptions = { now: () => now, sleep: async ms => { waits.push(ms); now += ms; }, random: () => 0.5 };
  return { options, waits, elapsed: () => now - 1_000_000 };
}

async function fake(platform: "bitbucket-cloud" | "bitbucket-dc") {
  const server = await startFakeBitbucket(platform);
  fakes.push(server);
  return server;
}
const clientFor = (server: FakeBitbucket, platform: "bitbucket-cloud" | "bitbucket-dc", rateLimit: RateLimitOptions) => platform === "bitbucket-cloud"
  ? new BitbucketClient({ platform, token: server.token, cloudApiUrl: `${server.url}/2.0`, rateLimit })
  : new BitbucketClient({ platform, token: server.token, baseUrl: server.url, rateLimit });

const finding = (index: number): InsightFinding => ({ ruleId: `rule-${index}`, severity: "high", title: "A title", path: "src/a.py", line: index + 1, description: "text", verdict: "confirmed" });

describe("Retry-After", () => {
  it("reads delta seconds and HTTP dates", () => {
    expect(retryAfterMs("3")).toBe(3000);
    expect(retryAfterMs("0.5")).toBe(500);
    expect(retryAfterMs(new Date(1_010_000).toUTCString(), 1_000_000)).toBe(10_000);
    expect(retryAfterMs("soon")).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
  });
});

describe("the token bucket", () => {
  it("lets a burst through, then paces at the refill rate", async () => {
    const time = virtualTime();
    const bucket = new TokenBucket({ capacity: 3, refillPerSecond: 2, ...time.options });
    for (let i = 0; i < 7; i++) await bucket.take();
    // Three from the burst, then four more at two a second.
    expect(time.elapsed()).toBe(2000);
  });
  it("is shared by every client of one Cloud workspace, and separate per workspace and per Data Center server", () => {
    expect(bucketKey("https://api.bitbucket.org/2.0/repositories/Team/a/pullrequests")).toBe(bucketKey("https://api.bitbucket.org/2.0/repositories/team/b/commit/x/reports/y"));
    expect(bucketKey("https://api.bitbucket.org/2.0/repositories/team/a/")).not.toBe(bucketKey("https://api.bitbucket.org/2.0/repositories/other/a/"));
    expect(bucketKey("https://bb.example/rest/api/latest/projects/A/repos/x")).toBe(bucketKey("https://bb.example/rest/insights/latest/projects/B/repos/y"));
    expect(bucketFor("k")).toBe(bucketFor("k"));
  });
  it("paces two clients of the same workspace together", async () => {
    const time = virtualTime();
    const server = await fake("bitbucket-cloud");
    server.pullRequests = [cloudPr(1)];
    const rateLimit = { ...time.options, capacity: 2, refillPerSecond: 1 };
    const one = clientFor(server, "bitbucket-cloud", rateLimit);
    const two = clientFor(server, "bitbucket-cloud", rateLimit);
    for (let i = 0; i < 3; i++) { await one.listOpenPullRequests("ws", "app"); await two.listOpenPullRequests("ws", "app"); }
    // Six requests through one bucket of two with one a second: four waited a second each.
    expect(time.elapsed()).toBe(4000);
  });
});

describe.each(["bitbucket-cloud", "bitbucket-dc"] as const)("a 429 storm on %s", platform => {
  const owner = platform === "bitbucket-cloud" ? "ws" : "PRJ";
  const pr = platform === "bitbucket-cloud" ? cloudPr(5) : dcPr(5);

  it("waits as long as Retry-After asks and then succeeds", async () => {
    const time = virtualTime();
    const server = await fake(platform);
    server.pullRequests = [pr];
    server.throttle = 3; server.retryAfter = "2";
    const found = await clientFor(server, platform, time.options).listOpenPullRequests(owner, "app");
    expect(found.map(item => item.id)).toEqual([5]);
    expect(server.requests).toHaveLength(4);
    // Each wait is the asked two seconds plus a little jitter, never less.
    expect(time.waits.filter(ms => ms >= 2000)).toHaveLength(3);
    for (const ms of time.waits.filter(ms => ms >= 2000)) expect(ms).toBeLessThan(3000);
  });

  it("backs off exponentially with jitter when there is no Retry-After", async () => {
    const time = virtualTime();
    const server = await fake(platform);
    server.pullRequests = [pr];
    server.throttle = 4;
    await clientFor(server, platform, { ...time.options, baseDelayMs: 1000 }).listOpenPullRequests(owner, "app");
    // random() = 0.5 of 1 s, 2 s, 4 s and 8 s windows.
    expect(time.waits.filter(ms => ms > 300)).toEqual([501, 1001, 2001, 4001]);
  });

  it("gives up after the retries with the server's 429 and no token in the message", async () => {
    const time = virtualTime();
    const server = await fake(platform);
    server.throttle = 100; server.retryAfter = "1";
    const error = await clientFor(server, platform, { ...time.options, maxRetries: 3 }).listOpenPullRequests(owner, "app").then((): Error & { status?: number } => new Error("no error"), (e: unknown) => e as Error & { status?: number });
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(429);
    expect(error.message).toContain("429");
    expect(error.message).not.toContain(server.token);
    expect(server.requests).toHaveLength(4);
  });

  it("gives up at once when Retry-After asks for longer than the cap", async () => {
    const time = virtualTime();
    const server = await fake(platform);
    server.throttle = 1; server.retryAfter = "3600";
    await expect(clientFor(server, platform, { ...time.options, maxWaitMs: 60_000 }).listOpenPullRequests(owner, "app")).rejects.toThrow("429");
    expect(server.requests).toHaveLength(1);
  });

  it("replaces the Code Insights report on a rerun even while throttled, without duplicate annotations", async () => {
    const time = virtualTime();
    const server = await fake(platform);
    const client = clientFor(server, platform, time.options);
    const target = { owner, repo: "app", commit: "a".repeat(40) };
    await client.publishInsights(buildCodeInsights([0, 1, 2].map(finding), platform), target);
    expect(server.report!.annotations).toHaveLength(3);
    // The rerun is refused twice in the middle (on the DELETE of the old report and then the PUT of the new one).
    server.throttle = 2; server.retryAfter = "1";
    await client.publishInsights(buildCodeInsights([finding(7)], platform), target);
    expect(server.report!.annotations).toHaveLength(1);
    const methods = server.requests.map(request => request.method);
    expect(methods.filter(method => method === "DELETE").length).toBeGreaterThanOrEqual(2);
    expect(time.waits.filter(ms => ms >= 1000)).toHaveLength(2);
  });
});

describe("withRateLimit", () => {
  it("retries a 503 only when the server names a Retry-After, and never other errors", async () => {
    const time = virtualTime();
    const bucket = new TokenBucket({ capacity: 100, ...time.options });
    const answers = [503, 200];
    const headers = (value: string | null) => ({ get: (name: string) => (name.toLowerCase() === "retry-after" ? value : null) });
    let calls = 0;
    const ok = await withRateLimit("https://x.example/", async () => ({ status: answers[calls++]!, headers: headers("1") }), { ...time.options, bucket });
    expect(ok.status).toBe(200);
    calls = 0;
    const plain = await withRateLimit("https://x.example/", async () => ({ status: [503, 200][calls++]!, headers: headers(null) }), { ...time.options, bucket });
    expect(plain.status).toBe(503);
    calls = 0;
    const bad = await withRateLimit("https://x.example/", async () => ({ status: [500, 200][calls++]!, headers: headers("1") }), { ...time.options, bucket });
    expect(bad.status).toBe(500);
  });
});
