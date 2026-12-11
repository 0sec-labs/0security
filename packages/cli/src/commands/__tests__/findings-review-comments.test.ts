import { describe, expect, it, vi } from "vitest";
import {
  addedLines, fenced, neutraliseBlock, planReview, readReviewFindings, renderComment, REVIEW_MARKER, runReviewComments,
  type ReviewDeps, type ReviewFinding,
} from "../findings-review-comments.js";

const SHA = "b".repeat(40);

interface ResultSpec { path: string; line: number; endLine?: number; severity?: string; title?: string; message?: string; fix?: string; code?: string; props?: Record<string, unknown>; suppressed?: boolean }
const result = (spec: ResultSpec) => ({
  ruleId: "sql-injection", level: "error", message: { text: spec.message ?? "User input reaches the query." },
  locations: [{ physicalLocation: { artifactLocation: { uri: spec.path, uriBaseId: "%SRCROOT%" }, region: { startLine: spec.line, ...(spec.endLine ? { endLine: spec.endLine } : {}) } } }],
  ...(spec.code ? { fixes: [{ description: { text: spec.fix ?? "" }, artifactChanges: [{ artifactLocation: { uri: spec.path }, replacements: [{ deletedRegion: { startLine: spec.line }, insertedContent: { text: spec.code } }] }] }] } : {}),
  ...(spec.suppressed ? { suppressions: [{ kind: "external", status: "accepted" }] } : {}),
  properties: { title: spec.title ?? "SQL injection", severity: spec.severity ?? "high", ...(spec.fix ? { fixExplanation: spec.fix } : {}), ...spec.props },
});
const sarif = (...specs: ResultSpec[]) => JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "0", rules: [] } }, results: specs.map(result) }] });

const finding = (over: Partial<ReviewFinding> = {}): ReviewFinding => ({ path: "src/a.ts", startLine: 3, endLine: 3, severity: "high", title: "SQL injection", ruleId: "sql-injection", description: "desc", ...over });

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -2,0 +3,2 @@",
  "+const q = `select ${id}`;",
  "+run(q);",
  "@@ -10 +12 @@",
  "-old",
  "+new",
  "diff --git a/gone.ts b/gone.ts",
  "--- a/gone.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-x",
  "",
].join("\n");

describe("neutralising model text", () => {
  it("defuses mentions, issue references, links, images and HTML", () => {
    const text = neutraliseBlock("Ping @octocat and @org/team, see #12 and GH-3.\n[click](https://evil.example) ![img](http://x/y.png) www.evil.example\n<img src=x onerror=alert(1)><!-- 0security-review -->", 2000);
    expect(text).not.toMatch(/@[A-Za-z]/);
    expect(text).not.toMatch(/#\d/);
    expect(text).not.toMatch(/GH-\d/);
    expect(text).not.toMatch(/\]\(/);
    expect(text).not.toMatch(/!\[/);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/www\./);
    expect(text).not.toMatch(/<[a-z!]/i);
    expect(text).toContain("&lt;img");
    expect(text.split("\n")).toHaveLength(3);
  });

  it("caps very long text, in characters and in lines", () => {
    const long = neutraliseBlock("a".repeat(50_000), 600);
    expect(long.length).toBeLessThanOrEqual(600);
    expect(long.endsWith("…")).toBe(true);
    const many = neutraliseBlock(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"), 5000, 6);
    expect(many.split("\n")).toHaveLength(7);
    const title = renderComment(finding({ title: "t".repeat(10_000), description: "d".repeat(10_000), fixExplanation: "f".repeat(10_000), fixCode: "c\n".repeat(10_000) }));
    expect(title.length).toBeLessThan(4000);
  });

  it("keeps replacement code in a fence that nothing inside can close", () => {
    const block = fenced("const a = 1;\n````\n@everyone <script>‮");
    const fence = block.split("\n")[0]!;
    expect(fence).toBe("`````");
    expect(block.endsWith(`\n${fence}`)).toBe(true);
    expect(block).not.toContain("‮");
  });

  it("renders severity, title, rule and fix", () => {
    const body = renderComment(finding({ severity: "critical", title: "Prompt injection via @admin", cwe: "CWE-77", fixExplanation: "Keep tool output out of the system prompt.", fixCode: "const safe = wrap(x);" }));
    expect(body).toMatch(/^\*\*Critical\*\*: Prompt injection via @​admin/);
    expect(body).toContain("`sql-injection` CWE-77");
    expect(body).toContain("**Fix:** Keep tool output out of the system prompt.");
    expect(body).toContain("```\nconst safe = wrap(x);\n```");
  });
});

describe("reading SARIF", () => {
  it("keeps located findings and drops suppressed, out-of-scope, already-known and synthetic ones", () => {
    const text = sarif(
      { path: "src/a.ts", line: 3, fix: "Bind parameters.", code: "db.query(sql, [id])" },
      { path: "src/b.ts", line: 1, suppressed: true },
      { path: "src/c.ts", line: 1, props: { scope: "out-of-scope" } },
      { path: "src/d.ts", line: 1, props: { knownStatus: "already-known" } },
      { path: "README.md", line: 1, props: { syntheticLocation: true } },
      { path: "../outside.ts", line: 1 },
    );
    const found = readReviewFindings(text);
    expect(found.map(f => f.path)).toEqual(["src/a.ts"]);
    expect(found[0]).toMatchObject({ severity: "high", title: "SQL injection", fixExplanation: "Bind parameters.", fixCode: "db.query(sql, [id])" });
    expect(readReviewFindings(text, "services/api")[0]!.path).toBe("services/api/src/a.ts");
    expect(() => readReviewFindings("{}")).toThrow(/SARIF/);
  });
});

describe("mapping findings to the diff", () => {
  it("reads only added lines, per file", () => {
    const lines = addedLines(DIFF);
    expect([...lines.get("src/a.ts")!]).toEqual([3, 4, 12]);
    expect(lines.has("gone.ts")).toBe(false);
    const patch = addedLines("@@ -1,3 +1,4 @@\n ctx\n+added\n ctx\n-removed\n+also", "lib/x.py");
    expect([...patch.get("lib/x.py")!]).toEqual([2, 4]);
  });

  it("comments only on changed lines, uses the first changed line of a range, most severe first", () => {
    const changed = addedLines(DIFF);
    const plan = planReview([
      finding({ startLine: 1, endLine: 1 }),
      finding({ path: "src/other.ts", startLine: 3, endLine: 3 }),
      finding({ startLine: 10, endLine: 13, severity: "low", title: "Low one" }),
      finding({ startLine: 4, endLine: 4, severity: "critical", title: "Critical one" }),
    ], changed);
    expect(plan.comments.map(c => [c.path, c.line])).toEqual([["src/a.ts", 4], ["src/a.ts", 12]]);
    expect(plan.comments[0]!.body).toMatch(/^\*\*Critical\*\*/);
    expect(plan.outsideDiff).toBe(2);
    expect(plan.body.startsWith(`${REVIEW_MARKER} key=scan digest=${plan.digest} -->`)).toBe(true);
  });

  it("never plans more than the cap and says how many were left out", () => {
    const changed = new Map([["src/a.ts", new Set(Array.from({ length: 100 }, (_, i) => i + 1))]]);
    const plan = planReview(Array.from({ length: 60 }, (_, i) => finding({ startLine: i + 1, endLine: i + 1 })), changed, 20);
    expect(plan.comments).toHaveLength(20);
    expect(plan.overCap).toBe(40);
    expect(plan.body).toContain("40 more not shown (limit 20)");
  });

  it("gives the same digest for the same comments", () => {
    const changed = addedLines(DIFF);
    expect(planReview([finding()], changed).digest).toBe(planReview([finding()], changed).digest);
    expect(planReview([finding()], changed).digest).not.toBe(planReview([finding({ title: "Other" })], changed).digest);
  });
});

/** A pull request on a fake GitHub: reviews and their comments live in memory. */
function github(over: { fork?: boolean; reject422?: boolean; env?: Record<string, string> } = {}) {
  const reviews: Array<{ id: number; body: string; user: { login: string; type: string }; comments: Array<{ id: number }> }> = [];
  const calls: string[] = [];
  let next = 100;
  const patch = "@@ -2,0 +3,2 @@\n+const q = `select ${id}`;\n+run(q);";
  const out: string[] = [];
  const deps: ReviewDeps = {
    out: text => { out.push(text); }, err: vi.fn(), readText: () => "",
    git: async () => DIFF,
    env: { GITHUB_EVENT_NAME: "pull_request", ...over.env },
    gh: async (args, input) => {
      const method = args[1] === "--method" ? args[2]! : "GET";
      const path = (method === "GET" ? args[1]! : args[3]!).replace(/[?&]per_page=100&page=\d+$/, "");
      calls.push(`${method} ${path}`);
      const page = Number(/&page=(\d+)/.exec(args[1] ?? "")?.[1] ?? 1);
      if (method === "GET" && path === "repos/o/r/pulls/7") return JSON.stringify({ head: { sha: SHA, repo: { full_name: over.fork ? "evil/r" : "o/r" } }, base: { repo: { full_name: "o/r" } } });
      if (method === "GET" && path === "repos/o/r/pulls/7/files") return JSON.stringify(page > 1 ? [] : [{ filename: "src/a.ts", patch }]);
      if (method === "GET" && path === "repos/o/r/pulls/7/reviews") return JSON.stringify(page > 1 ? [] : reviews.map(({ comments: _c, ...r }) => r));
      const commentsOf = /^repos\/o\/r\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(path);
      if (method === "GET" && commentsOf) return JSON.stringify(page > 1 ? [] : reviews.find(r => r.id === Number(commentsOf[1]))?.comments ?? []);
      if (method === "POST" && path === "repos/o/r/pulls/7/reviews") {
        const body = JSON.parse(input!) as { body: string; comments: unknown[]; commit_id: string; event: string };
        if (over.reject422 && body.comments.length) throw new Error("gh: Validation Failed (HTTP 422)");
        const review = { id: next++, body: body.body, user: { login: "github-actions[bot]", type: "Bot" }, comments: body.comments.map(() => ({ id: next++ })) };
        reviews.push(review);
        return JSON.stringify(review);
      }
      const deleted = /^repos\/o\/r\/pulls\/comments\/(\d+)$/.exec(path);
      if (method === "DELETE" && deleted) { for (const r of reviews) r.comments = r.comments.filter(c => c.id !== Number(deleted[1])); return ""; }
      const put = /^repos\/o\/r\/pulls\/7\/reviews\/(\d+)$/.exec(path);
      if (method === "PUT" && put) { reviews.find(r => r.id === Number(put[1]))!.body = (JSON.parse(input!) as { body: string }).body; return "{}"; }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  return { deps, reviews, calls, out };
}

describe("posting the review", () => {
  const two = sarif({ path: "src/a.ts", line: 3, fix: "Bind parameters." }, { path: "src/a.ts", line: 40 });

  it("posts one review with a comment per finding on a changed line, against the head commit", async () => {
    const gh = github();
    gh.deps.readText = () => two;
    const outcome = await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps);
    expect(outcome).toMatchObject({ action: "posted", comments: 1, outsideDiff: 1, superseded: 0, inline: true });
    expect(gh.reviews).toHaveLength(1);
    expect(gh.reviews[0]!.comments).toHaveLength(1);
  });

  it("is idempotent: the same findings post nothing, new findings replace the earlier review", async () => {
    const gh = github();
    gh.deps.readText = () => two;
    await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps);
    expect(await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps)).toMatchObject({ action: "unchanged" });
    expect(gh.reviews).toHaveLength(1);

    gh.deps.readText = () => sarif({ path: "src/a.ts", line: 4, title: "Prompt injection" });
    expect(await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps)).toMatchObject({ action: "posted", superseded: 1 });
    expect(gh.reviews).toHaveLength(2);
    expect(gh.reviews[0]!.comments).toHaveLength(0);
    expect(gh.reviews[0]!.body).toMatch(/superseded/);
    expect(gh.reviews[1]!.comments).toHaveLength(1);

    gh.deps.readText = () => sarif();
    expect(await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps)).toMatchObject({ action: "cleared", superseded: 1 });
    expect(gh.reviews.every(r => r.comments.length === 0)).toBe(true);
    expect(await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps)).toMatchObject({ action: "none" });
  });

  it("keeps one review per key: a second scan does not replace the first", async () => {
    const gh = github();
    gh.deps.readText = () => two;
    await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps);
    gh.deps.readText = () => sarif({ path: "src/a.ts", line: 4, title: "Tool poisoning" });
    expect(await runReviewComments("x", { repo: "o/r", pr: "7", key: "mcp-server-review" }, gh.deps)).toMatchObject({ action: "posted", superseded: 0 });
    expect(gh.reviews.map(r => r.comments.length)).toEqual([1, 1]);
    await expect(runReviewComments("x", { repo: "o/r", pr: "7", key: "bad key" }, gh.deps)).rejects.toThrow(/--key/);
  });

  it("leaves reviews by people alone, even with the marker in them", async () => {
    const gh = github();
    gh.reviews.push({ id: 1, body: `${REVIEW_MARKER} key=scan digest=x -->`, user: { login: "alice", type: "User" }, comments: [{ id: 2 }] });
    gh.deps.readText = () => two;
    await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps);
    expect(gh.reviews[0]!.comments).toHaveLength(1);
    expect(gh.calls.some(c => c.startsWith("PUT repos/o/r/pulls/7/reviews/1"))).toBe(false);
  });

  it("refuses forks and pull_request_target, and posts nothing", async () => {
    const fork = github({ fork: true });
    fork.deps.readText = () => two;
    await expect(runReviewComments("x", { repo: "o/r", pr: "7" }, fork.deps)).rejects.toThrow(/fork/);
    const target = github({ env: { GITHUB_EVENT_NAME: "pull_request_target" } });
    target.deps.readText = () => two;
    await expect(runReviewComments("x", { repo: "o/r", pr: "7" }, target.deps)).rejects.toThrow(/pull_request_target/);
    expect([...fork.calls, ...target.calls].some(c => !c.startsWith("GET"))).toBe(false);
  });

  it("falls back to a listed body when GitHub refuses an inline position", async () => {
    const gh = github({ reject422: true });
    gh.deps.readText = () => two;
    expect(await runReviewComments("x", { repo: "o/r", pr: "7" }, gh.deps)).toMatchObject({ action: "posted", inline: false });
    expect(gh.reviews[0]!.body).toContain("`src/a.ts:3`");
  });

  it("validates the cap and prints the plan without a pull request", async () => {
    const gh = github();
    gh.deps.readText = () => two;
    await expect(runReviewComments("x", { repo: "o/r", pr: "7", max: "0" }, gh.deps)).rejects.toThrow(/--max/);
    await expect(runReviewComments("x", { diffBase: "origin/main..x" }, gh.deps)).rejects.toThrow(/--diff-base/);
    expect(await runReviewComments("x", { diffBase: "origin/main" }, gh.deps)).toMatchObject({ action: "printed", comments: 1 });
    expect(JSON.parse(gh.out[0]!).comments[0]).toMatchObject({ path: "src/a.ts", line: 3, side: "RIGHT" });
    expect(gh.calls).toHaveLength(0);
  });
});
