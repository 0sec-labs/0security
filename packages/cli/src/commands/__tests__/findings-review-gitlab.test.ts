import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { readReviewFindings, REVIEW_MARKER, type ReviewDeps } from "../findings-review-comments.js";
import { registerFindingsReviewCommentsCommand } from "../findings-review-comments.js";
import { defuseGitLab, runGitLabReviewComments, type GitLabDeps } from "../findings-review-gitlab.js";

const BASE = "a".repeat(40), START = "c".repeat(40), HEAD = "b".repeat(40);
const API = "https://gitlab.example.com/api/v4";
const MR = `${API}/projects/5/merge_requests/11`;
const CI = { CI_API_V4_URL: API, CI_PROJECT_ID: "5", CI_MERGE_REQUEST_PROJECT_ID: "5", CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "5", CI_MERGE_REQUEST_IID: "11", CI_COMMIT_SHA: HEAD, ZERO_GITLAB_TOKEN: "glpat-secret" };

interface Spec { path: string; line: number; severity?: string; title?: string; message?: string }
const sarif = (...specs: Spec[]) => JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "0", rules: [] } }, results: specs.map(spec => ({
  ruleId: "sql-injection", level: "error", message: { text: spec.message ?? "User input reaches the query." },
  locations: [{ physicalLocation: { artifactLocation: { uri: spec.path }, region: { startLine: spec.line } } }],
  properties: { title: spec.title ?? "SQL injection", severity: spec.severity ?? "high" },
})) }] });

interface FakeNote { id: number; body: string; author: { username: string } }
interface FakeDiscussion { id: string; notes: FakeNote[]; resolved: boolean; position?: Record<string, unknown> }

/** A merge request on a fake GitLab: discussions live in memory; `reject` lists lines whose position GitLab refuses. */
function gitlab(over: { env?: Record<string, string | undefined>; sourceProject?: number; reject?: number[]; head?: string; noDiffs?: boolean } = {}) {
  const discussions: FakeDiscussion[] = [];
  const calls: string[] = [];
  const tokens = new Set<string>();
  let next = 1;
  const diff = "@@ -2,0 +3,2 @@\n+const q = `select ${id}`;\n+run(q);\n@@ -10 +12 @@\n-old\n+new";
  const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value) });
  const request: GitLabDeps["request"] = async (method, url, token, body) => {
    tokens.add(token);
    const path = url.replace(/[?&]per_page=100&page=\d+$/, "");
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
    calls.push(`${method} ${path.slice(API.length)}`);
    if (method === "GET" && path === `${API}/user`) return json(200, { username: "project_5_bot" });
    if (method === "GET" && path === MR) return json(200, { source_project_id: over.sourceProject ?? 5, target_project_id: 5, diff_refs: { base_sha: BASE, start_sha: START, head_sha: over.head ?? HEAD } });
    if (method === "GET" && path === `${MR}/diffs`) return over.noDiffs ? json(404, { message: "404 Not found" }) : json(200, page > 1 ? [] : [{ old_path: "src/old-a.ts", new_path: "src/a.ts", diff }]);
    if (method === "GET" && path === `${MR}/changes`) return json(200, { changes: [{ old_path: "src/a.ts", new_path: "src/a.ts", diff }] });
    if (method === "GET" && path === `${MR}/discussions`) return json(200, page > 1 ? [] : discussions);
    if (method === "POST" && path === `${MR}/discussions`) {
      const payload = body as { body: string; position?: { new_line: number } };
      if (payload.position && over.reject?.includes(payload.position.new_line)) return json(400, { message: { line_code: ["can't be blank"] } });
      const discussion: FakeDiscussion = { id: (next++).toString(16).padStart(8, "0"), notes: [{ id: next++, body: payload.body, author: { username: "project_5_bot" } }], resolved: false, ...(payload.position ? { position: payload.position } : {}) };
      discussions.push(discussion);
      return json(201, discussion);
    }
    const note = new RegExp(`^${MR}/notes/(\\d+)$`).exec(path);
    if (method === "PUT" && note) { for (const d of discussions) for (const n of d.notes) if (n.id === Number(note[1])) n.body = (body as { body: string }).body; return json(200, {}); }
    const resolve = new RegExp(`^${MR}/discussions/([0-9a-f]+)\\?resolved=true$`).exec(path);
    if (method === "PUT" && resolve) { discussions.find(d => d.id === resolve[1])!.resolved = true; return json(200, {}); }
    return json(500, { message: `unexpected ${method} ${path}` });
  };
  const err = vi.fn();
  const deps: GitLabDeps = { out: vi.fn(), err, readText: () => "", git: async () => "", env: { ...CI, ...over.env }, request };
  return { deps, discussions, calls, tokens, err };
}

const live = (discussions: FakeDiscussion[]) => discussions.filter(d => !d.resolved);

describe("GitLab merge request threads", () => {
  const two = sarif({ path: "src/a.ts", line: 3 }, { path: "src/a.ts", line: 40 });

  it("posts one thread per finding on an added line, positioned with the diff refs and the old path", async () => {
    const fake = gitlab();
    fake.deps.readText = () => sarif({ path: "src/a.ts", line: 12, severity: "low", title: "Low" }, { path: "src/a.ts", line: 3, severity: "critical" }, { path: "src/a.ts", line: 40 });
    const outcome = await runGitLabReviewComments("scan.json", {}, fake.deps);
    expect(outcome).toMatchObject({ action: "posted", comments: 2, outsideDiff: 1, rejected: 0, superseded: 0 });
    expect(fake.discussions.map(d => d.position)).toEqual([
      { position_type: "text", base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "src/old-a.ts", new_path: "src/a.ts", new_line: 3 },
      { position_type: "text", base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "src/old-a.ts", new_path: "src/a.ts", new_line: 12 },
    ]);
    expect(fake.discussions[0]!.notes[0]!.body).toMatch(new RegExp(`^${REVIEW_MARKER} key=scan digest=[0-9a-f]{32} -->\\n\\*\\*Critical\\*\\*`));
    expect([...fake.tokens]).toEqual(["glpat-secret"]);
    expect(fake.calls.every(call => !call.includes("glpat"))).toBe(true);
  });

  it("defuses mentions, references, links and quick actions in model text", async () => {
    const fake = gitlab();
    fake.deps.readText = () => sarif({ path: "src/a.ts", line: 3, title: "Ping @root !12 ~bug", message: "see #4 and &7 and %v1\n/merge\n  /approve\n[x](https://evil.example) <img src=x>" });
    await runGitLabReviewComments("scan.json", {}, fake.deps);
    const body = fake.discussions[0]!.notes[0]!.body;
    expect(body).not.toMatch(/@[A-Za-z]/);
    expect(body).not.toMatch(/(^|[^​])[#!~%$]\d/);
    expect(body).not.toMatch(/[!~](?=[a-z\d])/);
    expect(body).not.toMatch(/&amp;\d/);
    expect(body).not.toMatch(/^\s*\/[a-z]/m);
    expect(body).not.toMatch(/https?:\/\//);
    expect(body).not.toMatch(/<img/);
    expect(defuseGitLab("```\n/merge\n!12\n```\n/close")).toBe("```\n​/merge\n!12\n```\n​/close");
  });

  it("caps the threads, most severe first, and says how many were left out in one summary", async () => {
    const fake = gitlab();
    fake.deps.readText = () => sarif({ path: "src/a.ts", line: 3, severity: "low", title: "Low" }, { path: "src/a.ts", line: 4, severity: "critical", title: "Crit" }, { path: "src/a.ts", line: 12, severity: "high", title: "High" });
    expect(await runGitLabReviewComments("scan.json", { max: "2" }, fake.deps)).toMatchObject({ action: "posted", comments: 2, overCap: 1 });
    expect(fake.discussions.filter(d => d.position).map(d => d.position!.new_line)).toEqual([4, 12]);
    const summary = fake.discussions.find(d => !d.position)!;
    expect(summary.notes[0]!.body).toContain("1 more not shown (limit 2)");
    await expect(runGitLabReviewComments("scan.json", { max: "51" }, fake.deps)).rejects.toThrow(/--max/);
  });

  it("is idempotent: the same findings post nothing, new findings replace and resolve the earlier threads", async () => {
    const fake = gitlab();
    fake.deps.readText = () => two;
    await runGitLabReviewComments("scan.json", {}, fake.deps);
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "unchanged" });
    expect(fake.discussions).toHaveLength(1);

    fake.deps.readText = () => sarif({ path: "src/a.ts", line: 4, title: "Prompt injection" });
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "posted", superseded: 1 });
    expect(fake.discussions).toHaveLength(2);
    expect(fake.discussions[0]).toMatchObject({ resolved: true });
    expect(fake.discussions[0]!.notes[0]!.body).toMatch(/superseded -->\nSuperseded by a newer 0security review/);
    expect(fake.discussions[0]!.notes[0]!.body).not.toContain("SQL injection");
    expect(live(fake.discussions)).toHaveLength(1);

    fake.deps.readText = () => sarif();
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "cleared", superseded: 1 });
    expect(live(fake.discussions)).toHaveLength(0);
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "none" });
  });

  it("leaves threads by people and other keys alone", async () => {
    const fake = gitlab();
    fake.discussions.push({ id: "abc", notes: [{ id: 900, body: `${REVIEW_MARKER} key=scan digest=x -->\nmine`, author: { username: "alice" } }], resolved: false });
    fake.deps.readText = () => two;
    await runGitLabReviewComments("scan.json", { key: "mcp" }, fake.deps);
    fake.deps.readText = () => sarif({ path: "src/a.ts", line: 4 });
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "posted", superseded: 0 });
    expect(fake.discussions[0]).toMatchObject({ resolved: false, notes: [{ body: expect.stringContaining("mine") }] });
    expect(live(fake.discussions)).toHaveLength(3);
  });

  it("lists lines GitLab refuses in one summary thread", async () => {
    const fake = gitlab({ reject: [3] });
    fake.deps.readText = () => sarif({ path: "src/a.ts", line: 3 }, { path: "src/a.ts", line: 12, title: "Other" });
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "posted", comments: 1, rejected: 1 });
    const summary = fake.discussions.find(d => !d.position)!;
    expect(summary.notes[0]!.body).toContain("`src/a.ts:3` **High**: SQL injection");
    expect(summary.notes[0]!.body).toContain("1 GitLab could not place on a line");
    expect(fake.err).toHaveBeenCalledWith(expect.stringMatching(/refused 1 inline position/));
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "unchanged" });
  });

  it("refuses merge requests from forks and posts nothing", async () => {
    for (const env of [{ CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "9" }, { CI_MERGE_REQUEST_PROJECT_ID: "9" }]) {
      const fake = gitlab({ env });
      fake.deps.readText = () => two;
      await expect(runGitLabReviewComments("scan.json", {}, fake.deps)).rejects.toThrow(/fork/);
      expect(fake.calls).toHaveLength(0);
    }
    const api = gitlab({ sourceProject: 9 });
    api.deps.readText = () => two;
    await expect(runGitLabReviewComments("scan.json", {}, api.deps)).rejects.toThrow(/fork/);
    expect(api.calls.some(call => !call.startsWith("GET"))).toBe(false);
  });

  it("passes with a hint and no request when there is no token", async () => {
    const fake = gitlab({ env: { ZERO_GITLAB_TOKEN: undefined } });
    fake.deps.readText = () => two;
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "skipped", reason: "no-token" });
    expect(fake.err).toHaveBeenCalledWith(expect.stringMatching(/ZERO_GITLAB_TOKEN.*api scope.*CI_JOB_TOKEN/));
    expect(fake.calls).toHaveLength(0);
  });

  it("skips a scan of a commit the merge request has moved past, and checks the CI variables", async () => {
    const moved = gitlab({ head: "d".repeat(40) });
    moved.deps.readText = () => two;
    expect(await runGitLabReviewComments("scan.json", {}, moved.deps)).toMatchObject({ action: "skipped", reason: "outdated" });
    expect(moved.calls.some(call => call.startsWith("POST"))).toBe(false);
    await expect(runGitLabReviewComments("scan.json", {}, gitlab({ env: { CI_MERGE_REQUEST_IID: undefined } }).deps)).rejects.toThrow(/merge request pipeline/);
    const plain = gitlab({ env: { CI_API_V4_URL: "http://gitlab.example.com/api/v4" } });
    plain.deps.readText = () => two;
    await expect(runGitLabReviewComments("scan.json", {}, plain.deps)).rejects.toThrow(/https/);
  });

  it("falls back to /changes on a GitLab without /diffs", async () => {
    const fake = gitlab({ noDiffs: true });
    fake.deps.readText = () => two;
    expect(await runGitLabReviewComments("scan.json", {}, fake.deps)).toMatchObject({ action: "posted", comments: 1 });
    expect(fake.discussions[0]!.position).toMatchObject({ old_path: "src/a.ts", new_line: 3 });
  });

  it("reads the JSON report of `0security scan --format json`", () => {
    const report = JSON.stringify({ schemaVersion: 1, findings: [
      { title: "SSRF", severity: "critical", category: "ssrf", status: "confirmed", description: "Fetches a user URL (CWE-918).", location: { path: "src/a.ts", startLine: 3 }, suggestedFix: { replacement: "allow(url)", explanation: "Allow-list hosts." } },
      { title: "Dismissed", severity: "high", category: "x", dismissed: true, description: "", location: { path: "src/a.ts", startLine: 4 } },
      { title: "Known", severity: "high", category: "x", knownStatus: "already-known", description: "", location: { path: "src/a.ts", startLine: 4 } },
      { title: "Out", severity: "high", category: "x", scope: "out-of-scope", description: "", location: { path: "src/a.ts", startLine: 4 } },
      { title: "Nowhere", severity: "high", category: "x", description: "" },
    ] });
    expect(readReviewFindings(report)).toEqual([{ path: "src/a.ts", startLine: 3, endLine: 3, severity: "critical", title: "SSRF", ruleId: "ssrf", cwe: "CWE-918", description: "Fetches a user URL (CWE-918).", fixExplanation: "Allow-list hosts.", fixCode: "allow(url)" }]);
  });

  it("runs from the command line with --gitlab and refuses --pr with it", async () => {
    const fake = gitlab();
    const out: string[] = [];
    const errors: string[] = [];
    const deps: ReviewDeps = { out: text => { out.push(text); }, err: text => { errors.push(text); }, readText: () => two, git: async () => "", gh: async () => { throw new Error("no gh"); }, env: fake.deps.env, gitlab: fake.deps.request };
    const program = new Command().exitOverride();
    registerFindingsReviewCommentsCommand(program, deps);
    await program.parseAsync(["node", "0", "review-comments", "scan.json", "--gitlab"]);
    expect(out.join("\n")).toMatch(/Posted 1 thread\(s\)/);
    expect(fake.discussions).toHaveLength(1);
    await program.parseAsync(["node", "0", "review-comments", "scan.json", "--gitlab", "--pr", "3"]);
    expect(errors.join("\n")).toMatch(/drop --repo and --pr/);
    process.exitCode = 0;
  });
});
