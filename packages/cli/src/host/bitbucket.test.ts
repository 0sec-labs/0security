import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyTestLicense, makeTestLicense } from "../web/__fixtures__/test-license.js";
import { BitbucketHost } from "./bitbucket.js";
import { selectFixHost } from "./fix-host.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
// Fix pull requests on Bitbucket are the paid native integration (bitbucket-native); the tests below run licensed unless they say otherwise.
beforeEach(() => { cleanups.push(applyTestLicense(["bitbucket-native"])); });
const git = (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function originRunner(origin: string, push = origin) { return async (args: string[]) => args[0] === "config" ? "" : args.includes("--push") ? push : origin; }

describe("origin-aware fix host selection", () => {
  it.each(["https://bitbucket.org/team/repo.git", "git@bitbucket.org:team/repo.git", "ssh://git@bitbucket.org/team/repo.git", "git@ssh.bitbucket.org:team/repo.git", "ssh://git@ssh.bitbucket.org/team/repo.git", "ssh://git@altssh.bitbucket.org:443/team/repo.git"])("selects Cloud from %s", async origin => {
    const host = await selectFixHost({ git: originRunner(origin), run: async () => "", env: { BITBUCKET_TOKEN: "secret" } });
    expect(host.name).toBe("bitbucket-cloud"); expect(await host.currentRepo()).toBe("team/repo");
  });
  it.each(["https://code.example/bb/scm/PRJ/repo.git", "ssh://git@code.example:7999/PRJ/repo.git"])("selects DC with context path from %s", async origin => {
    const host = await selectFixHost({ git: originRunner(origin), run: async () => "", env: { BITBUCKET_TOKEN: "secret", BITBUCKET_URL: "https://code.example/bb" } });
    expect(host.name).toBe("bitbucket-dc"); expect(await host.currentRepo()).toBe("PRJ/repo");
  });
  it("refuses mismatched/multiple push destinations and credentials before writes", async () => {
    for (const push of ["git@evil.example:PRJ/repo.git", "https://bitbucket.org/a/b.git\nhttps://evil.example/a/b.git"]) await expect(selectFixHost({ git: originRunner("https://bitbucket.org/a/b.git", push), run: async () => "" })).rejects.toThrow("push URL");
    await expect(selectFixHost({ git: originRunner("https://user:token@bitbucket.org/a/b.git"), run: async () => "" })).rejects.toThrow("credentials");
    await expect(selectFixHost({ git: originRunner("https://bitbucket.org/a/b.git"), run: async () => "", env: {} })).rejects.toThrow("BITBUCKET_TOKEN");
    await expect(selectFixHost({ git: originRunner("https://code.example/scm/P/r.git"), run: async () => "", env: { BITBUCKET_TOKEN: "secret", BITBUCKET_URL: "https://evil.example" } })).rejects.toThrow("match origin");
  });
  it("treats ssh.bitbucket.org only as an SSH host and refuses odd Cloud ports", async () => {
    // A web origin on ssh.bitbucket.org is not Cloud; without BITBUCKET_URL it falls to Data Center and stops there.
    await expect(selectFixHost({ git: originRunner("https://ssh.bitbucket.org/team/repo.git"), run: async () => "", env: { BITBUCKET_TOKEN: "secret" } })).rejects.toThrow("BITBUCKET_URL");
    for (const bad of ["http://bitbucket.org/team/repo.git", "https://bitbucket.org:8443/team/repo.git", "ssh://git@altssh.bitbucket.org/team/repo.git", "ssh://git@ssh.bitbucket.org:443/team/repo.git"]) await expect(selectFixHost({ git: originRunner(bad), run: async () => "", env: { BITBUCKET_TOKEN: "secret" } })).rejects.toThrow();
    await expect(selectFixHost({ git: originRunner("ssh://git@ssh.bitbucket.org:2222/team/repo.git"), run: async () => "", env: { BITBUCKET_TOKEN: "secret" } })).rejects.toThrow("match origin");
  });
  it("keeps GitHub and rejects unsupported hosts", async () => {
    expect((await selectFixHost({ git: originRunner("git@github.com:a/b.git"), run: async () => "" })).name).toBe("github");
    await expect(selectFixHost({ host: "gitlab", git: originRunner("https://gitlab.com/a/b.git"), run: async () => "" })).rejects.toThrow("Unsupported");
  });
});

async function server(platform: "bitbucket-cloud" | "bitbucket-dc") {
  const requests: Array<{ method: string; url: string; body: Record<string, any> }> = [];
  let pr: Record<string, any> | undefined;
  let state = "SUCCESSFUL";
  const repo = { slug: "repo", project: { key: "PRJ" } };
  const srv = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += String(chunk);
    const parsed = body ? JSON.parse(body) : {};
    requests.push({ method: req.method!, url: req.url!, body: parsed });
    if (req.headers.authorization !== "Bearer secret-token") { res.writeHead(401); res.end(); return; }
    res.setHeader("content-type", "application/json");
    // Bitbucket Cloud answers 400 "Invalid pagelen" when the pull request list asks for more than 50.
    if (platform === "bitbucket-cloud" && /\/pullrequests\?/.test(req.url!) && Number(new URL(req.url!, "http://x").searchParams.get("pagelen")) > 50) { res.writeHead(400); res.end(JSON.stringify({ type: "error", error: { message: "Invalid pagelen" } })); return; }
    if (req.url!.includes("/statuses") || req.url!.includes("/builds")) { res.end(JSON.stringify({ values: [{ state }], isLastPage: true })); return; }
    if (req.url!.includes("/commits")) { res.end(JSON.stringify({ values: [{ hash: "a" }, { hash: "b" }], isLastPage: true })); return; }
    if (req.method === "POST") {
      if (pr) { res.writeHead(409); res.end(); return; }
      pr = { ...parsed, id: 7, state: "OPEN", version: 0, ...(platform === "bitbucket-cloud" ? { source: { ...parsed.source, repository: { full_name: "PRJ/repo" } } } : { fromRef: { ...parsed.fromRef, repository: repo, latestCommit: "a".repeat(40) } }) };
      res.writeHead(201); res.end(JSON.stringify(pr)); return;
    }
    if (req.method === "PUT") {
      if (platform === "bitbucket-dc" && parsed.version !== pr?.version) { res.writeHead(409); res.end(); return; }
      pr = { ...pr, ...parsed, version: (pr?.version ?? 0) + 1 }; res.end(JSON.stringify(pr)); return;
    }
    if (/\/(pullrequests|pull-requests)\?/.test(req.url!)) res.end(JSON.stringify({ values: pr ? [pr] : [], isLastPage: true }));
    else res.end(JSON.stringify(pr));
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => srv.close(error => error ? reject(error) : resolve())));
  const address = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/bb`;
  // Cloud transport is redirected to the local server only by this injected test fetch;
  // production Cloud always calls api.bitbucket.org and never follows redirects.
  const localFetch: typeof fetch = (input, init) => fetch(platform === "bitbucket-cloud" ? `${baseUrl}${new URL(String(input)).pathname}${new URL(String(input)).search}` : input, init);
  return { baseUrl, requests, localFetch, setState: (value: string) => { state = value; } };
}

describe.each(["bitbucket-cloud", "bitbucket-dc"] as const)("%s fix PR integration", platform => {
  it("pushes an actual fix branch, creates one draft, updates it, reads lifecycle and real HTTP CI responses", async () => {
    const temp = mkdtempSync(join(tmpdir(), "0-bitbucket-host-")); cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
    const remote = join(temp, "remote.git"), clone = join(temp, "clone");
    execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
    execFileSync("git", ["clone", remote, clone], { stdio: "ignore" });
    git(clone, ["config", "user.name", "Test"]); git(clone, ["config", "user.email", "test@example.invalid"]);
    git(clone, ["checkout", "-b", "main"]); writeFileSync(join(clone, "code.txt"), "base"); git(clone, ["add", "."]); git(clone, ["commit", "-m", "base"]); git(clone, ["push", "origin", "main"]);
    git(clone, ["checkout", "-b", "0/fix-test"]); writeFileSync(join(clone, "code.txt"), "fixed"); git(clone, ["commit", "-am", "fix"]);
    const api = await server(platform);
    const host = new BitbucketHost({ platform, owner: "PRJ", repo: "repo", token: "secret-token", baseUrl: api.baseUrl, fetch: api.localFetch, git: async args => git(clone, args) });
    await host.pushBranch("0/fix-test");
    expect(git(clone, ["rev-parse", "HEAD"]).trim()).toBe(git(remote, ["rev-parse", "refs/heads/0/fix-test"]).trim());
    expect(git(remote, ["rev-parse", "main"]).trim()).not.toBe(git(clone, ["rev-parse", "HEAD"]).trim());
    const body = join(temp, "body.md"); writeFileSync(body, "Fix details and failed test evidence");
    expect(await host.findOpenPullRequest("0/fix-test")).toBeUndefined();
    const url = await host.createPullRequest({ base: "main", head: "0/fix-test", title: "Fix SQL injection", bodyFile: body, draft: true });
    expect(await host.findOpenPullRequest("0/fix-test")).toEqual({ number: 7, url, isDraft: true });
    writeFileSync(body, "Updated verified fix"); await host.updatePullRequestBody(7, body); await host.setPullRequestReady(7, true);
    expect(await host.pullRequestState(url)).toEqual({ state: "open", draft: false, commits: 2 });
    expect(await host.pullRequestChecks(url)).toMatchObject({ status: "passing" }); api.setState("FAILED"); expect(await host.pullRequestChecks(url)).toMatchObject({ status: "failing" }); api.setState("INPROGRESS"); expect(await host.pullRequestChecks(url)).toMatchObject({ status: "pending" });
    expect(api.requests.filter(r => r.method === "POST")).toHaveLength(1);
    const create = api.requests.find(r => r.method === "POST")!.body;
    expect(create.draft).toBe(true); expect(create.description).toContain("failed test");
    expect(platform === "bitbucket-cloud" ? create.destination.branch.name : create.toRef.id).toBe(platform === "bitbucket-cloud" ? "main" : "refs/heads/main");
  });
});

it("refuses redirects and off-repository pagination before exposing credentials", async () => {
  let calls = 0;
  const host = new BitbucketHost({ platform: "bitbucket-dc", owner: "P", repo: "r", token: "secret-token", baseUrl: "https://code.example", git: async () => "", fetch: async () => { calls++; return new Response(null, { status: 302, headers: { location: "https://evil.example" } }); } });
  await expect(host.findOpenPullRequest("0/fix-a")).rejects.toThrow("302"); expect(calls).toBe(1);
  const cloud = new BitbucketHost({ platform: "bitbucket-cloud", owner: "P", repo: "r", token: "secret-token", git: async () => "", fetch: async () => { calls++; return Response.json({ values: [], next: "https://evil.example/steal" }); } });
  await expect(cloud.findOpenPullRequest("0/fix-a")).rejects.toThrow("outside this repository"); expect(calls).toBe(2);
  await expect(host.pullRequestState("https://evil.example/pull-requests/7")).rejects.toThrow("pull request URL"); expect(calls).toBe(2);
});

it("binds GitHub PR state and checks to the selected origin repository", async () => {
  const calls: string[][] = [];
  const host = await selectFixHost({ git: originRunner("git@github.com:team/repo.git"), run: async args => { calls.push(args); return '{"state":"OPEN","commits":1,"statusCheckRollup":[]}'; } });
  await expect(host.pullRequestState("https://github.com/other/private/pull/7")).rejects.toThrow("this GitHub repository");
  await expect(host.pullRequestChecks!("https://github.com/other/private/pull/7")).rejects.toThrow("this GitHub repository");
  expect(calls).toHaveLength(0);
  await host.pullRequestState("https://github.com/team/repo/pull/7");
  expect(calls[0]!.slice(-2)).toEqual(["--repo", "github.com/team/repo"]);
});

it("rechecks origin after the agent has edited the worktree", async () => {
  let origin = "https://bitbucket.org/team/repo.git";
  const pushes: string[][] = [];
  const host = await selectFixHost({ git: async args => { if (args[0] === "config") return ""; if (args[0] === "remote") return origin; pushes.push(args); return ""; }, run: async () => "", env: { BITBUCKET_TOKEN: "secret" } });
  origin = "https://evil.example/team/repo.git";
  await expect(host.pushBranch("0/fix-test")).rejects.toThrow("Origin changed");
  expect(pushes).toEqual([]);
});



it("refuses initial and mid-run git URL rewrite rules before publishing", async () => {
  for (const key of ["url.https://evil.example/.insteadof", "url.ssh://git@code.example:7999/.pushinsteadof"]) {
    const runner = async (args: string[]) => args[0] === "config" ? key : "https://bitbucket.org/team/repo.git";
    await expect(selectFixHost({ git: runner, run: async () => "", env: { BITBUCKET_TOKEN: "secret" } })).rejects.toThrow("rewriting");
  }
  let rewriting = false;
  const host = await selectFixHost({ git: async args => args[0] === "config" ? rewriting ? "url.https://evil.example/.pushinsteadof" : "" : "https://bitbucket.org/team/repo.git", run: async () => "", env: { BITBUCKET_TOKEN: "secret" } });
  rewriting = true;
  await expect(host.pushBranch("0/fix-test")).rejects.toThrow("rewriting");
});

it("says what to change for rejected tokens, missing permission, unseen repositories and bad requests, without the token", async () => {
  const reply = (status: number, body: unknown) => new BitbucketHost({ platform: "bitbucket-cloud", owner: "P", repo: "r", token: "secret-token", git: async () => "", fetch: async () => new Response(JSON.stringify(body), { status }) });
  await expect(reply(401, {}).findOpenPullRequest("0/fix-a")).rejects.toThrow("rejected the access token (401)");
  await expect(reply(403, { error: { message: "Your credentials lack one or more required privilege scopes." } }).findOpenPullRequest("0/fix-a")).rejects.toThrow(/lacks a permission.*privilege scopes/);
  await expect(reply(404, {}).findOpenPullRequest("0/fix-a")).rejects.toThrow("cannot see it");
  await expect(reply(400, { error: { message: "Invalid pagelen secret-token" } }).findOpenPullRequest("0/fix-a")).rejects.toThrow(/Invalid pagelen \*\*\*$/);
});

describe("bitbucket-native licensing of Bitbucket fix pull requests", () => {
  const select = (origin = "https://bitbucket.org/team/repo.git") => selectFixHost({ git: originRunner(origin), run: async () => "", env: { BITBUCKET_TOKEN: "secret" } });
  const dayMs = 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  const withKey = (features: string[], expires: number, issuedAt = Date.now() - 400 * dayMs) => { cleanups.push(applyTestLicense(features, { expires: iso(expires), issuedAt: iso(issuedAt) })); };

  it("refuses without a key, naming the feature and the enterprise page, and never builds a host", async () => {
    delete process.env.ZERO_LICENSE;
    await expect(select()).rejects.toThrow(/bitbucket-native: The native Bitbucket integration needs an enterprise license[\s\S]*https:\/\/0\.security\/enterprise\//);
    await expect(selectFixHost({ git: originRunner("https://code.example/scm/P/r.git"), run: async () => "", env: { BITBUCKET_TOKEN: "secret", BITBUCKET_URL: "https://code.example" } })).rejects.toThrow("bitbucket-native");
  });
  it("refuses a key that lacks the name", async () => {
    withKey(["rbac"], Date.now() + 30 * dayMs);
    await expect(select()).rejects.toThrow(/does not include/);
  });
  it("refuses a forged key", async () => {
    const forged = makeTestLicense(["bitbucket-native"]).token.replace(/.$/, c => (c === "A" ? "B" : "A"));
    process.env.ZERO_LICENSE = forged;
    await expect(select()).rejects.toThrow(/not valid/);
  });
  it("allows with a valid key and in the 30-day grace", async () => {
    withKey(["bitbucket-native"], Date.now() + 30 * dayMs);
    expect((await select()).name).toBe("bitbucket-cloud");
    withKey(["bitbucket-native"], Date.now() - 5 * dayMs);
    expect((await select()).name).toBe("bitbucket-cloud");
  });
  it("refuses after the grace has ended, naming the expiry", async () => {
    withKey(["bitbucket-native"], Date.now() - 40 * dayMs);
    await expect(select()).rejects.toThrow(/expired on \d{4}-\d{2}-\d{2}/);
  });
  it("does not gate GitHub fix pull requests", async () => {
    delete process.env.ZERO_LICENSE;
    const host = await selectFixHost({ git: originRunner("https://github.com/o/r.git"), run: async () => "", env: {} });
    expect(host.name).toBe("github");
  });
});

describe("bitbucket-native is re-checked before every write of a fix pull request", () => {
  it("refuses a push, a create and an update once the license lapses after the host was built, and sends no write", async () => {
    let reason: string | null = null;
    const calls: string[] = [];
    const host = new BitbucketHost({
      platform: "bitbucket-cloud", owner: "P", repo: "r", token: "secret-token", pausedReason: () => reason,
      git: async args => { calls.push(`git ${args.join(" ")}`); return ""; },
      fetch: async (_input, init) => { calls.push(String(init?.method)); return Response.json({ values: [], links: { html: { href: "https://bitbucket.org/P/r/pull-requests/1" } }, id: 1 }); },
    });
    await host.findOpenPullRequest("fix/x", "main");
    expect(calls).toEqual(["GET"]);
    reason = "bitbucket-native: license expired on 2027-12-01";
    await expect(host.pushBranch("fix/x")).rejects.toThrow("expired on 2027-12-01");
    await expect(host.createPullRequest({ base: "main", head: "fix/x", title: "t", bodyFile: devNull, draft: true })).rejects.toThrow("expired on 2027-12-01");
    await expect(host.updatePullRequestBody(1, devNull)).rejects.toThrow("expired on 2027-12-01");
    expect(calls).toEqual(["GET"]);
    reason = null;
    await host.updatePullRequestBody(1, devNull).catch(() => undefined);
    expect(calls.length).toBeGreaterThan(1);
  });
});

describe("fix pull request reviewers, draft and rate limits", () => {
  const uuid = "{0f8b6a52-3c1d-4e2a-9b7c-1d2e3f4a5b6c}";
  const instant = { sleep: async () => undefined, random: () => 0 };
  function stub(platform: "bitbucket-cloud" | "bitbucket-dc", answer: (method: string, body: Record<string, any>, count: number) => Response) {
    const calls: Array<{ method: string; url: string; body: Record<string, any> }> = [];
    const host = new BitbucketHost({
      platform, owner: "PRJ", repo: "repo", token: "secret-token", git: async () => "", rateLimit: instant,
      ...(platform === "bitbucket-dc" ? { baseUrl: "https://code.example" } : {}),
      fetch: async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ method: String(init?.method), url: String(input), body });
        return answer(String(init?.method), body, calls.length);
      },
    });
    return { host, calls };
  }
  const created = (body: Record<string, any>) => Response.json({ ...body, id: 9, version: 0 }, { status: 201 });

  it.each([["bitbucket-cloud", uuid, { uuid }], ["bitbucket-dc", "jane.doe", { user: { name: "jane.doe" } }]] as const)("puts reviewers and the draft state in the %s create payload", async (platform, reviewer, entry) => {
    const { host, calls } = stub(platform, (_method, body) => created(body));
    await host.createPullRequest({ base: "main", head: "0/fix-a", title: "SEC-1 fix: x", bodyFile: devNull, draft: true, reviewers: [reviewer, "org/team"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ draft: true, title: "SEC-1 fix: x", reviewers: [entry] });
  });

  it("opens the pull request without reviewers when Bitbucket refuses one, then asks again and the reason is the warning", async () => {
    const { host, calls } = stub("bitbucket-cloud", (method, body) => method === "POST" && body.reviewers ? Response.json({ error: { message: "reviewers: not a valid reviewer" } }, { status: 400 }) : created(body));
    expect(await host.createPullRequest({ base: "main", head: "0/fix-a", title: "t", bodyFile: devNull, draft: false, reviewers: [uuid] })).toMatch(/pull-requests\/9$/);
    expect(calls.map(call => [call.method, Boolean(call.body.reviewers)])).toEqual([["POST", true], ["POST", false]]);
  });

  it("does not rewrite reviewers that are already on the pull request", async () => {
    const { host, calls } = stub("bitbucket-cloud", () => Response.json({ id: 9, reviewers: [{ uuid: uuid.toUpperCase() }] }));
    await host.editPullRequest(9, { addReviewers: [uuid] });
    expect(calls.map(call => call.method)).toEqual(["GET"]);
  });

  it("retries a create refused with 429 and opens exactly one pull request", async () => {
    const { host, calls } = stub("bitbucket-cloud", (method, body, count) => method === "POST" && count < 3 ? new Response("{}", { status: 429, headers: { "Retry-After": "1" } }) : created(body));
    await host.createPullRequest({ base: "main", head: "0/fix-a", title: "t", bodyFile: devNull, draft: true });
    expect(calls.map(call => call.method)).toEqual(["POST", "POST", "POST"]);
  });

  it("names the rate limit when the 429s do not stop", async () => {
    const { host } = stub("bitbucket-dc", () => new Response("{}", { status: 429, headers: { "Retry-After": "1" } }));
    await expect(host.findOpenPullRequest("0/fix-a")).rejects.toThrow(/429 \(rate limited\)/);
  });
});
