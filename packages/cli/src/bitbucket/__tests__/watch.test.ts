import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BitbucketClient, type PullRequest } from "../client.js";
import { parseDiff } from "../diff.js";
import { reviewPullRequest, type ReviewRunner } from "../review.js";
import { fileState } from "../runner.js";
import { MAX_WEBHOOK_BODY, MAX_WEBHOOK_CONNECTIONS, createWebhookServer, pollOnce, ReviewPausedError, ReviewQueue } from "../watch.js";
import { cloudPr, startFakeBitbucket, type FakeBitbucket } from "./fake-bitbucket.js";

const pr = (id: number, over: Partial<PullRequest> = {}): PullRequest => ({ platform: "bitbucket-cloud", owner: "workspace", repo: "repo", id, title: "t", draft: false, fork: false, open: true, headSha: "a".repeat(40), headBranch: "b", baseBranch: "main", ...over });
const memory = () => { const data = new Map<string, string>(); return { get: (key: string) => data.get(key), set: (key: string, sha: string) => { data.set(key, sha); }, delete: (key: string) => { data.delete(key); }, keys: () => data.keys() }; };
const sample = (name: string) => readFileSync(new URL(`../../__fixtures__/bitbucket/${name}`, import.meta.url), "utf8");

describe("diff reading", () => {
  it("lists changed files and the lines of the new file, skipping deletions and odd paths", () => {
    const diff = [
      "diff --git a/a.py b/a.py", "--- a/a.py", "+++ b/a.py", "@@ -1,3 +1,4 @@", " one", "-two", "+TWO", "+three", " four", "\\ No newline at end of file",
      "@@ -10,1 +11,2 @@", " ten", "+eleven",
      "diff --git a/gone.py b/gone.py", "--- a/gone.py", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
      "diff --git a/../evil b/../evil", "--- a/../evil", "+++ b/../evil", "@@ -1 +1 @@", "+x",
      "diff --git a/dir/n.js b/dir/n.js", "--- /dev/null", "+++ b/dir/n.js", "@@ -0,0 +1,2 @@", "++++ not a header", "+b", "",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files.map(file => file.path)).toEqual(["a.py", "dir/n.js"]);
    expect([...files[0]!.lines]).toEqual([[1, "CONTEXT"], [2, "ADDED"], [3, "ADDED"], [4, "CONTEXT"], [11, "CONTEXT"], [12, "ADDED"]]);
    expect([...files[1]!.lines]).toEqual([[1, "ADDED"], [2, "ADDED"]]);
  });
});

describe("review queue", () => {
  it("runs one review at a time and queues a pull request once", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    const queue = new ReviewQueue({
      review: async item => { order.push(`start ${item.id}`); if (item.id === 1) await gate; order.push(`end ${item.id}`); return { status: "skipped", reason: "unchanged" }; },
      state: memory(),
      log: () => undefined,
    });
    queue.add(pr(1));
    queue.add(pr(2));
    queue.add(pr(2, { headSha: "b".repeat(40) }));
    await new Promise(done => setTimeout(done, 20));
    expect(order).toEqual(["start 1"]);
    release();
    await queue.idle();
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    expect(queue.pending).toBe(0);
  });

  it("logs a failed review and carries on", async () => {
    const lines: string[] = [];
    const queue = new ReviewQueue({ review: async item => { if (item.id === 1) throw new Error("boom\nsecond line"); return { status: "skipped", reason: "draft" }; }, state: memory(), log: line => lines.push(line) });
    queue.add(pr(1));
    queue.add(pr(2));
    await queue.idle();
    expect(lines).toEqual([
      "bitbucket-cloud:workspace/repo#1: review failed before the scan: boom; tried again on the next poll",
      "bitbucket-cloud:workspace/repo#2: skipped (draft)",
    ]);
  });
});

describe("polling", () => {
  let fake: FakeBitbucket | undefined;
  afterEach(async () => { await fake?.close(); });

  it("queues open pull requests whose head commit is new, skipping drafts, forks and ones already reviewed", async () => {
    fake = await startFakeBitbucket("bitbucket-cloud");
    fake.pullRequests.push(cloudPr(1), cloudPr(2, { draft: true }), cloudPr(3, { source: { branch: { name: "f" }, commit: { hash: "cccccccccccc" }, repository: { full_name: "other/fork" } } }), cloudPr(4), cloudPr(5), cloudPr(6));
    const client = new BitbucketClient({ platform: "bitbucket-cloud", token: fake.token, cloudApiUrl: `${fake.url}/2.0` });
    const queued: number[] = [];
    const queue = new ReviewQueue({ review: async item => { queued.push(item.id); return { status: "skipped", reason: "unchanged" }; }, state: memory(), log: () => undefined });
    const reviewed = new Map([["bitbucket-cloud:ws/app#4", "aaaaaaaaaaa4zzzz"]]);
    const count = await pollOnce(client, { owner: "ws", repo: "app" }, queue, { get: key => reviewed.get(key), delete: () => undefined, keys: () => [] }, 2);
    await queue.idle();
    expect(count).toBe(2);
    expect(queued).toEqual([1, 5]);
  });
});

describe("a review that fails", () => {
  let fake: FakeBitbucket | undefined;
  afterEach(async () => { await fake?.close(); fake = undefined; });
  const DIFF = ["diff --git a/app/db.py b/app/db.py", "--- a/app/db.py", "+++ b/app/db.py", "@@ -1,1 +1,2 @@", " import os", "+run(query)", ""].join("\n");
  const repo = { owner: "ws", repo: "app" };
  const at = (hash: string) => cloudPr(7, { source: { branch: { name: "feature-7" }, commit: { hash }, repository: { full_name: "ws/app" } } });
  // The pieces of one `watch` process, wired as the command wires them: the runner tells the queue when the paid scan starts.
  const setup = async () => {
    fake = await startFakeBitbucket("bitbucket-cloud");
    fake.diff = DIFF;
    const client = new BitbucketClient({ platform: "bitbucket-cloud", token: fake.token, cloudApiUrl: `${fake.url}/2.0` });
    const counter = { scans: 0 };
    const runner: ReviewRunner = { async scan(item) { counter.scans++; return { sha: item.headSha.padEnd(40, "0"), json: JSON.stringify({ findings: [] }), exitCode: 0 }; } };
    const files = new Map<string, string>();
    const io = { read: (path: string) => files.get(path), write: (path: string, text: string) => { files.set(path, text); } };
    const start = () => {
      const state = fileState("state.json", io);
      const logs: string[] = [];
      const queue = new ReviewQueue({ review: (item, scanStarted) => reviewPullRequest(item, { client, runner: { scan: next => { scanStarted(); return runner.scan(next); } }, state }), state, log: line => logs.push(line) });
      return { state, logs, queue };
    };
    return { fake, client, runner, counter, start };
  };

  it("is not reviewed again for the same head commit, by poll, webhook or the next --once run, until the pull request changes", async () => {
    const { fake, client, runner, counter, start } = await setup();
    fake.pullRequests.push(cloudPr(7));
    // The token can read pull requests but not comment, so every review throws after the paid scan.
    const addComment = client.addComment.bind(client);
    client.addComment = async () => { throw Object.assign(new Error("Bitbucket 403: token lacks pull request write"), { status: 403 }); };

    const watch = start();
    for (let poll = 0; poll < 3; poll++) { await pollOnce(client, repo, watch.queue, watch.state); await watch.queue.idle(); }
    expect(counter.scans).toBe(1);
    expect(watch.logs).toEqual([expect.stringMatching(/^bitbucket-cloud:ws\/app#7: review failed after the scan: Bitbucket 403: token lacks pull request write; not retried until the pull request changes/)]);

    // A webhook for the same commit (Cloud sends pullrequest:updated for a title edit) does not run it again either.
    watch.queue.add((await client.getPullRequest("ws", "app", 7))!);
    await watch.queue.idle();
    expect(counter.scans).toBe(1);

    // A scheduled `watch --once` is a new process reading the same state file: nothing to queue.
    const next = start();
    expect(await pollOnce(client, repo, next.queue, next.state)).toBe(0);

    // A new commit on the pull request is reviewed.
    fake.pullRequests[0] = cloudPr(7, { source: { branch: { name: "feature-7" }, commit: { hash: "cccccccccccc" }, repository: { full_name: "ws/app" } } });
    expect(await pollOnce(client, repo, next.queue, next.state)).toBe(1);
    await next.queue.idle();
    expect(counter.scans).toBe(2);

    // With the token fixed, `review --pr 7` reviews the failed commit by hand, and polls then leave it alone.
    client.addComment = addComment;
    const pr = (await client.getPullRequest("ws", "app", 7))!;
    expect(await reviewPullRequest(pr, { client, runner, state: next.state })).toMatchObject({ status: "reviewed" });
    expect(counter.scans).toBe(3);
    expect(await pollOnce(client, repo, next.queue, next.state)).toBe(0);
  });

  it("a failure before the paid scan costs nothing and is tried again on the next poll", async () => {
    const { fake, client, counter, start } = await setup();
    fake.pullRequests.push(at("aaaaaaaaaaa1"));
    // One flaky Bitbucket call while reading the diff, before any scan.
    const diff = client.diff.bind(client);
    let flaky = true;
    client.diff = async item => { if (flaky) { flaky = false; throw new Error("Bitbucket answered 502 to GET .../diff"); } return diff(item); };
    const watch = start();
    await pollOnce(client, repo, watch.queue, watch.state); await watch.queue.idle();
    expect(counter.scans).toBe(0);
    expect(watch.logs).toEqual([expect.stringMatching(/^bitbucket-cloud:ws\/app#7: review failed before the scan: Bitbucket answered 502 .*; tried again on the next poll$/)]);
    expect([...watch.state.keys()].filter(key => key.startsWith("failed:"))).toEqual([]);
    await pollOnce(client, repo, watch.queue, watch.state); await watch.queue.idle();
    expect(counter.scans).toBe(1);
    expect(watch.logs.at(-1)).toMatch(/: reviewed aaaaaaa/);
  });

  it("a later finished review removes the failure record, so going back to a failed commit reviews it; so does the pull request closing", async () => {
    const { fake, client, counter, start } = await setup();
    const addComment = client.addComment.bind(client);
    const updateComment = client.updateComment.bind(client);
    // A token that cannot write comments: both adding and editing are refused.
    const refuse = () => {
      const denied = async () => { throw Object.assign(new Error("Bitbucket 403: token lacks pull request write"), { status: 403 }); };
      client.addComment = denied; client.updateComment = denied;
    };
    const allow = () => { client.addComment = addComment; client.updateComment = updateComment; };
    const watch = start();
    const failures = () => [...watch.state.keys()].filter(key => key.startsWith("failed:"));
    const poll = async () => { await pollOnce(client, repo, watch.queue, watch.state); await watch.queue.idle(); };

    // Commit A fails after its scan.
    refuse();
    fake.pullRequests.push(at("aaaaaaaaaaa1"));
    await poll();
    expect(counter.scans).toBe(1);
    expect(failures()).toEqual(["failed:bitbucket-cloud:ws/app#7"]);
    // The token is fixed and commit B is reviewed: the record of A goes.
    allow();
    fake.pullRequests[0] = at("bbbbbbbbbbb2");
    await poll();
    expect(counter.scans).toBe(2);
    expect(failures()).toEqual([]);
    // The branch goes back to A: it is reviewed, not skipped.
    fake.pullRequests[0] = at("aaaaaaaaaaa1");
    await poll();
    expect(counter.scans).toBe(3);

    // Commit C fails after its scan, then the pull request closes: the next poll removes the record.
    refuse();
    fake.pullRequests[0] = at("ccccccccccc3");
    await poll();
    expect(failures()).toEqual(["failed:bitbucket-cloud:ws/app#7"]);
    fake.pullRequests.length = 0;
    await poll();
    expect(failures()).toEqual([]);
    expect(counter.scans).toBe(4);
  });
});

describe("webhook server", () => {
  const secret = "a-webhook-secret-of-some-length";
  const sign = (body: string, key = secret) => `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
  let server: ReturnType<typeof createWebhookServer> | undefined;
  afterEach(async () => { server?.closeAllConnections(); await new Promise<void>(done => (server ? server.close(() => done()) : done())); server = undefined; });

  async function start(platform: "bitbucket-cloud" | "bitbucket-dc", repo: { owner: string; repo: string }) {
    const queued: PullRequest[] = [];
    const logs: string[] = [];
    const queue = new ReviewQueue({ review: async item => { queued.push(item); return { status: "skipped", reason: "unchanged" }; }, state: memory(), log: () => undefined });
    server = createWebhookServer({ platform, secret, repo, queue, log: line => logs.push(line) });
    await new Promise<void>(done => server!.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const post = (body: string, headers: Record<string, string>) => fetch(url, { method: "POST", body, headers });
    return { queued, queue, logs, post, url };
  }

  it("queues a signed Cloud delivery for the named repository", async () => {
    const { queued, queue, post } = await start("bitbucket-cloud", { owner: "workspace", repo: "repo" });
    const body = sample("cloud-pullrequest-created.json");
    const response = await post(body, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(body) });
    expect(response.status).toBe(202);
    await queue.idle();
    expect(queued.map(item => item.id)).toEqual([1]);
  });

  it("queues a signed Data Center delivery from the documentation sample", async () => {
    const { queued, queue, post } = await start("bitbucket-dc", { owner: "git", repo: "DVCS" });
    const body = sample("dc-pr-from-ref-updated.json");
    expect((await post(body, { "X-Event-Key": "pr:from_ref_updated", "X-Hub-Signature": sign(body) })).status).toBe(202);
    await queue.idle();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ owner: "GIT", repo: "dvcs", headSha: "aab847db240ccae221f8036605b00f777eba95d2" });
  });

  it("refuses a bad or missing signature, a wrong method and a large body, and ignores other events and repositories", async () => {
    const { queued, queue, post, url, logs } = await start("bitbucket-cloud", { owner: "workspace", repo: "repo" });
    const body = sample("cloud-pullrequest-created.json");
    expect((await post(body, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(body, "wrong secret value here") })).status).toBe(401);
    expect((await post(body, { "X-Event-Key": "pullrequest:created" })).status).toBe(401);
    expect((await fetch(url, { method: "GET" })).status).toBe(405);
    const big = "x".repeat(MAX_WEBHOOK_BODY + 10);
    expect((await post(big, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(big) }).catch(() => ({ status: 413 }))).status).toBe(413);
    expect((await post(body, { "X-Event-Key": "repo:push", "X-Hub-Signature": sign(body) })).status).toBe(202);
    const other = body.replaceAll('"full_name": "workspace/repo"', '"full_name": "workspace/else"');
    expect((await post(other, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(other) })).status).toBe(202);
    const notJson = "not json";
    expect((await post(notJson, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(notJson) })).status).toBe(400);
    await queue.idle();
    expect(queued).toEqual([]);
    expect(logs.join("\n")).toContain("signature did not match");
  });

  it("caps open connections and sets short timeouts, then still takes a signed delivery", async () => {
    const { queued, queue, post } = await start("bitbucket-cloud", { owner: "workspace", repo: "repo" });
    expect(server!.headersTimeout).toBeLessThanOrEqual(10_000);
    expect(server!.requestTimeout).toBeGreaterThan(0);
    expect(server!.requestTimeout).toBeLessThanOrEqual(15_000);
    expect(MAX_WEBHOOK_CONNECTIONS * MAX_WEBHOOK_BODY).toBeLessThanOrEqual(64 * 1024 * 1024);
    const port = (server!.address() as AddressInfo).port;
    const open = () => new Promise<Socket>(done => { const socket = connect(port, "127.0.0.1", () => done(socket)); socket.on("error", () => undefined); });
    const held: Socket[] = [];
    for (let i = 0; i < MAX_WEBHOOK_CONNECTIONS; i++) held.push(await open());
    const extra = await open();
    const outcome = await Promise.race([new Promise(done => extra.once("close", () => done("closed"))), new Promise(done => setTimeout(() => done("still open"), 2_000))]);
    expect(outcome).toBe("closed");
    expect(held.some(socket => socket.destroyed)).toBe(false);
    for (const socket of held) socket.destroy();
    extra.destroy();
    await new Promise(done => setTimeout(done, 100));
    const body = sample("cloud-pullrequest-created.json");
    expect((await post(body, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(body) })).status).toBe(202);
    await queue.idle();
    expect(queued.map(item => item.id)).toEqual([1]);
  });

  it("cuts off an unsigned body that does not arrive within 10 seconds", async () => {
    await start("bitbucket-cloud", { owner: "workspace", repo: "repo" });
    const port = (server!.address() as AddressInfo).port;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answer: string;
    try {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => undefined);
      const received = new Promise<string>(done => { let text = ""; socket.on("data", chunk => { text += chunk.toString(); }); socket.once("close", () => done(text)); });
      const handled = new Promise<void>(done => server!.once("request", () => done()));
      socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${MAX_WEBHOOK_BODY}\r\n\r\n${"a".repeat(1024)}`);
      await handled;
      await vi.advanceTimersByTimeAsync(10_001);
      vi.useRealTimers();
      answer = await Promise.race([received, new Promise<string>(done => setTimeout(() => { socket.destroy(); done("still open"); }, 2_000))]);
    } finally { vi.useRealTimers(); }
    expect(answer).toMatch(/^HTTP\/1\.1 408 /);
  });

  it("answers 429 to an address that keeps sending, before reading the body", async () => {
    const { post } = await start("bitbucket-cloud", { owner: "workspace", repo: "repo" });
    const body = sample("cloud-pullrequest-created.json");
    for (let i = 0; i < 30; i++) expect((await post(body, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(body, "wrong secret value here") })).status).toBe(401);
    const limited = await post(body, { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": sign(body) });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
  });
});

describe("a review queue that can be paused while it runs", () => {
  const skipped = { status: "skipped", reason: "unchanged" } as const;

  it("stops reviewing when the pause starts, logs one line, drops what waits, and goes on after it ends", async () => {
    let reason: string | null = null;
    const reviewed: number[] = [];
    const lines: string[] = [];
    const queue = new ReviewQueue({ review: async item => { reviewed.push(item.id); if (item.id === 1) reason = "license expired on 2027-12-01"; return skipped; }, state: memory(), log: line => lines.push(line), pausedReason: () => reason });
    queue.add(pr(1)); queue.add(pr(2)); queue.add(pr(3));
    await queue.idle();
    expect(reviewed).toEqual([1]);
    expect(queue.add(pr(4))).toBe(false);
    expect(queue.add(pr(5))).toBe(false);
    await queue.idle();
    expect(reviewed).toEqual([1]);
    expect(lines.filter(line => line.startsWith("reviews paused"))).toEqual(["reviews paused: license expired on 2027-12-01"]);
    reason = null;
    expect(queue.add(pr(4))).toBe(true);
    await queue.idle();
    expect(reviewed).toEqual([1, 4]);
    expect(lines).toContain("reviews resumed");
  });

  it("a poll while paused reads nothing and queues nothing, and the same pull request is picked up after the pause", async () => {
    const fake = await startFakeBitbucket("bitbucket-cloud");
    try {
      fake.pullRequests.push(cloudPr(1));
      const client = new BitbucketClient({ platform: "bitbucket-cloud", token: fake.token, cloudApiUrl: `${fake.url}/2.0` });
      let reason: string | null = "license expired on 2027-12-01";
      const state = memory();
      const reviewed: number[] = [];
      const queue = new ReviewQueue({ review: async item => { reviewed.push(item.id); return skipped; }, state, log: () => undefined, pausedReason: () => reason });
      const before = fake.requests.length;
      expect(await pollOnce(client, { owner: "ws", repo: "app" }, queue, state)).toBe(0);
      expect(fake.requests.length).toBe(before);
      reason = null;
      expect(await pollOnce(client, { owner: "ws", repo: "app" }, queue, state)).toBe(1);
      await queue.idle();
      expect(reviewed).toEqual([1]);
    } finally { await fake.close(); }
  });

  it("a review stopped by the pause is not marked failed, so it runs again after the pause", async () => {
    let reason: string | null = null;
    let runs = 0;
    const state = memory();
    const lines: string[] = [];
    const queue = new ReviewQueue({ review: async (_item, scanStarted) => { scanStarted(); runs++; if (runs === 1) { reason = "license expired on 2027-12-01"; throw new ReviewPausedError(reason); } return skipped; }, state, log: line => lines.push(line), pausedReason: () => reason });
    queue.add(pr(1));
    await queue.idle();
    expect(state.get("failed:bitbucket-cloud:workspace/repo#1")).toBeUndefined();
    expect(lines.some(line => line.includes("stopped before anything was posted"))).toBe(true);
    reason = null;
    queue.add(pr(1));
    await queue.idle();
    expect(runs).toBe(2);
  });

  it("a webhook delivery while paused answers 202 Paused and queues nothing", async () => {
    const reviewed: number[] = [];
    const queue = new ReviewQueue({ review: async item => { reviewed.push(item.id); return skipped; }, state: memory(), log: () => undefined, pausedReason: () => "license expired on 2027-12-01" });
    const secret = "s".repeat(20);
    const server = createWebhookServer({ platform: "bitbucket-cloud", secret, repo: { owner: "workspace", repo: "repo" }, queue, log: () => undefined });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const body = sample("cloud-pullrequest-created.json");
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST", body, headers: { "X-Event-Key": "pullrequest:created", "X-Hub-Signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` } });
      expect(response.status).toBe(202);
      expect(await response.text()).toBe("Paused.");
      expect(reviewed).toEqual([]);
    } finally { await new Promise<void>(done => server.close(() => done())); }
  });
});
