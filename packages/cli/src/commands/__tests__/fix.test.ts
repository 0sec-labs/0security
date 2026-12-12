import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { finishWithError } from "../output.js";
import { applyTestLicense } from "../../web/__fixtures__/test-license.js";
import {
  BRANCH_PREFIX,
  failedCheckReports,
  fixBranchName,
  parseFixPolicy,
  fixMetric,
  javaAdvisoryNote,
  pullRequestBody,
  runFix,
  type FixDeps,
  type FixOptions,
  type FindingToFix,
} from "../fix.js";
import type { FixPolicy } from "@0/engine/shared";
import type { LoadedFixPolicy } from "../fix-policy.js";
import type { StoredVariant, VariantStore } from "../variants.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const finding: FindingToFix = { id: "f-1234567890ab", fingerprint: "sarif-x:abc", title: "SQL injection in search", severity: "high", category: "sql-injection", tool: "foxguard", description: "d", path: "src/db.ts", startLine: 10 };

function harness(overrides: Partial<{ status: string; checks: Record<string, number>; pulls: string; remote: string; policy: FixPolicy; fromRepo: boolean; loadPolicyArgs: unknown[]; answer: (message: string) => string; variants: VariantStore; costs: Array<number | undefined>; tokens: boolean; error: string }> = {}) {
  const calls: string[] = [];
  const requests: Array<[string, string, unknown]> = [];
  const bodies: string[] = [];
  let threadIndex = -1;
  let lastReply = "Parameterized the query.";
  const client = { request: async (method: string, path: string, body?: unknown) => {
    requests.push([method, path, body]);
    if (method === "POST" && path.endsWith("/sessions")) { threadIndex++; return { session: { id: "t1" } }; }
    if (method === "POST" && path.endsWith("/messages") && overrides.answer) lastReply = overrides.answer((body as { text: string }).text);
    if (method === "GET") return { snapshot: { session: { status: "ready" }, ...(overrides.error ? { lastOutcome: { error: overrides.error } } : {}), messages: [{ role: "assistant", content: [{ type: "text", text: lastReply }] }], usage: { ...(overrides.tokens === false ? {} : { inputTokens: 10, outputTokens: 5 }), costUsd: overrides.costs ? overrides.costs[threadIndex] : 0.12 } } };
    return {};
  } };
  const deps: FixDeps = {
    open: async () => client as never, err: () => {}, sleep: async () => {}, startConsole: async () => () => {}, out: () => {},
    git: async (_cwd, args) => {
      calls.push(`git ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return "/repo\n";
      if (args[0] === "remote" && args[1] === "get-url") return "https://github.com/o/r.git\n";
      if (args[0] === "symbolic-ref") return "origin/main\n";
      if (args[0] === "status") return overrides.status ?? " M src/db.ts\n";
      return "";
    },
    gh: async (_cwd, args) => { calls.push(`gh ${args.join(" ")}`); return args[1] === "list" ? overrides.pulls ?? "[]" : args[1] === "create" ? "https://github.com/o/r/pull/7\n" : ""; },
    check: async (_cwd, command) => ({ command, code: overrides.checks?.[command] ?? 0, output: "out" }),
    loadFinding: () => finding,
    loadPolicy: (root, opts) => { overrides.loadPolicyArgs?.push(root, opts); return overrides.policy ? { policy: overrides.policy, source: "/ops/policy.json", fromRepo: overrides.fromRepo ?? false } as LoadedFixPolicy : undefined; },
    ...(overrides.variants ? { variants: overrides.variants } : {}),
    makeTemp: () => "/tmp/x", removeTemp: () => {}, writeFile: (_p, text) => { bodies.push(text); },
  };
  return { deps, calls, requests, bodies };
}
const options = (extra: Partial<FixOptions> = {}): FixOptions => ({ budget: "3", timeout: "60", pr: true, ...extra });

describe("0 findings fix", () => {
  it("ends an unused console fix when workspace setup consumes the deadline", async () => {
    const { deps, requests, calls } = harness();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const open = deps.open;
    deps.open = async transport => {
      const client = await open(transport);
      const request = client.request.bind(client);
      client.request = async (method, path, body, signal) => {
        if (path.endsWith("/configuration")) now += 1000;
        return request(method, path, body, signal);
      };
      return client;
    };
    try {
      const result = await runFix(finding.id, options({ timeout: "1", pr: false }), deps);
      expect(result).toMatchObject({ committed: false, timedOut: true, costUsd: 0, tokens: 0 });
      expect(requests.map(([, path]) => path)).toEqual([
        "/api/console/sessions", "/api/console/sessions/t1/configuration", "/api/console/sessions/t1/delete",
      ]);
      expect(calls.some(call => call.startsWith("git commit"))).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it("records the commit for a completed console fix", async () => {
    const { deps } = harness();
    const git = deps.git;
    const head = "b".repeat(40);
    deps.git = async (cwd, args) => args.join(" ") === "rev-parse --verify HEAD" ? head : git(cwd, args);
    const record = vi.fn();
    deps.record = record;
    const outcome = await runFix(finding.id, options({ pr: false }), deps);
    expect(outcome).toMatchObject({ committed: true, commit: head, tokens: 15, costUsd: 0.12 });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: expect.objectContaining({ commit: head }) }));
  });
  it("requires explicit source selection for an uncited Pi finding with no unique file", async () => {
    const { deps, calls, requests } = harness();
    deps.loadFinding = () => ({ ...finding, path: undefined, startLine: undefined, piSourceReview: true });
    await expect(runFix(finding.id, options({ pr: false }), deps)).rejects.toThrow(/--source-file/);
    expect(requests).toEqual([]);
    expect(calls).toContainEqual(expect.stringMatching(/^git worktree remove /));
  });
  it("discards a partial model edit when remediation fails and retains its usage", async () => {
    const { deps, calls } = harness({ error: "Provider unavailable after editing." });
    const outcome = await runFix(finding.id, options(), deps);
    expect(outcome).toMatchObject({ committed: false, verified: false, checks: [], tokens: 15, costUsd: 0.12 });
    expect(calls).not.toContainEqual(expect.stringMatching(/^git (commit|push) /));
    expect(calls).not.toContainEqual(expect.stringMatching(/^gh pr create/));
    expect(calls).toContainEqual(expect.stringMatching(/^git worktree remove /));
  });
  it.each(["retry", "workbench retry", "other destination", "moved branch", "moved base"] as const)("pins the persisted exact Pi commit for publication (%s)", async mode => {
    const h = harness();
    const base = "a".repeat(40), commit = "b".repeat(40), other = "c".repeat(40);
    const branch = fixBranchName(finding.fingerprint);
    let saved: import("../burndown.js").FindingRecord | undefined;
    let retrying = false;
    const workbench = mode === "workbench retry" ? realpathSync(mkdtempSync(join(tmpdir(), "0-fix-publish-"))) : undefined;
    const proposal = vi.fn();
    const fixProfile = workbench
      ? vi.spyOn(await import("../../workbench-fix-protocol.js"), "selectedWorkbenchFix")
        .mockReturnValue({ kind: "proposal", workspace: workbench, requestProposal: proposal, check: vi.fn() })
      : undefined;
    if (workbench) onTestFinished(() => { fixProfile?.mockRestore(); rmSync(workbench, { recursive: true, force: true }); });
    const gh = h.deps.gh;
    h.deps.gh = async (cwd, args, input) => {
      if (!retrying && args[1] === "create") throw new Error("PR API unavailable");
      return gh(cwd, args, input);
    };
    const git = h.deps.git;
    h.deps.git = async (cwd, args) => {
      if (workbench && args[0] === "rev-parse" && args[1] === "--show-toplevel") return workbench;
      if (args[0] === "remote" && retrying && mode === "other destination") return "https://github.com/o/other.git";
      if (args[0] === "rev-parse" && args.includes("--end-of-options")) return mode === "moved base" ? other : base;
      if (args[0] === "rev-parse" && args[1] === "HEAD") return base;
      if (args[0] === "rev-parse" && args[2] === `refs/heads/${branch}`) return retrying && mode === "moved branch" ? other : commit;
      if (args[0] === "symbolic-ref" && args.includes("HEAD")) return `refs/heads/${branch}`;
      if (args[0] === "rev-list") return `${commit} ${base}`;
      if (args[0] === "status" && args.includes("-z")) return " M src/db.ts\0";
      if (args[0] === "diff") return "the exact approved patch";
      return git(cwd, args);
    };
    h.deps.proposePiFix = vi.fn(async () => ({ failed: false, timedOut: false, budgetExhausted: false, costUsd: 0.05, tokens: 74 }));
    h.deps.record = async ({ outcome }) => {
      saved = { finding: outcome.finding, result: outcome.pullRequest ? "pr-opened" : "committed", runId: "fix",
        updatedAt: "", branch: outcome.branch, commit: outcome.commit, publicationReceipt: outcome.publicationReceipt,
        costUsd: outcome.costUsd, tokens: outcome.tokens };
    };
    h.deps.loadFixRecord = async () => saved;
    await expect(runFix("f-1", options(), h.deps)).rejects.toThrow("PR API unavailable");
    expect(saved?.publicationReceipt).toMatchObject({ expectedRemoteHead: commit, parent: base, base: "main" });
    expect(saved).toMatchObject({ costUsd: 0.05, tokens: 74 });
    expect(h.calls.some(call => call.includes(` https://github.com/o/r.git ${commit}:refs/heads/${branch}`))).toBe(true);
    h.calls.length = 0;
    retrying = true;
    if (workbench) {
      expect(h.deps.proposePiFix).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestProposal: proposal }));
      fixProfile?.mockReturnValue({ kind: "publication-retry", workspace: workbench });
    }
    const retry = runFix("f-1", options({ retryPublication: true }), h.deps);
    if (mode === "retry" || mode === "workbench retry") {
      await expect(retry).resolves.toMatchObject({ commit, pullRequest: { draft: true }, costUsd: 0, tokens: 0 });
      expect(h.calls.some(call => call.includes(`--force-with-lease=refs/heads/${branch}:${commit}`)
        && call.includes(`https://github.com/o/r.git ${commit}:refs/heads/${branch}`))).toBe(true);
      expect(saved).toMatchObject({ costUsd: 0.05, tokens: 74 });
      expect(saved?.publicationReceipt).toBeUndefined();
    } else {
      await expect(retry).rejects.toThrow(/publication destination|saved commit or its base changed/);
      expect(h.calls.some(call => call.includes(" push ") || call.startsWith("gh pr"))).toBe(false);
    }
    expect(h.deps.proposePiFix).toHaveBeenCalledOnce();
    expect(h.calls.some(call => call.startsWith("git worktree add"))).toBe(false);
  });

  it("preserves a previous bounded fix branch after a failed rerun", async () => {
    const repo = mkdtempSync(join(tmpdir(), "0-fix-restore-"));
    const scratch = mkdtempSync(join(tmpdir(), "0-fix-run-"));
    try {
      const git = (directory: string, args: string[]) => execFileSync("git", ["-C", directory, "-c", "core.hooksPath=/dev/null",
        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      git(repo, ["init", "--quiet", "--template=", "-b", "main"]);
      git(repo, ["commit", "--quiet", "--allow-empty", "-m", "base"]);
      const base = git(repo, ["rev-parse", "HEAD"]).trim();
      const branch = fixBranchName(finding.fingerprint);
      git(repo, ["switch", "--quiet", "-c", branch]);
      git(repo, ["commit", "--quiet", "--allow-empty", "-m", "previous fix"]);
      const previous = git(repo, ["rev-parse", "HEAD"]).trim();
      git(repo, ["switch", "--quiet", "main"]);
      const h = harness();
      h.deps.makeTemp = () => scratch;
      h.deps.git = async (cwd, args) => git(cwd, args);
      h.deps.proposePiFix = async () => ({ failed: true, timedOut: false, budgetExhausted: false, error: "No edit" });
      expect(await runFix(finding.id, options({ repo, pr: false }), h.deps)).toMatchObject({ committed: false });
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(previous);
      expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(base);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("names the branch from the finding, the same every time, and never as the base", () => {
    expect(fixBranchName("a")).toBe(fixBranchName("a"));
    expect(fixBranchName("a")).not.toBe(fixBranchName("b"));
    expect(fixBranchName("a").startsWith(BRANCH_PREFIX)).toBe(true);
  });

  it("works in a separate work tree, pushes only its own branch and opens a ready pull request when checks pass", async () => {
    const h = harness();
    const outcome = await runFix("f-1", options({ test: ["pnpm test"] }), h.deps);
    expect(outcome).toMatchObject({ changed: true, committed: true, verified: true, pullRequest: { created: true, draft: false, url: "https://github.com/o/r/pull/7" } });
    const worktree = h.calls.find(call => call.startsWith("git worktree add"))!;
    expect(worktree).toContain(`-B ${fixBranchName(finding.fingerprint)}`);
    const push = h.calls.find(call => call.startsWith("git push"))!;
    expect(push).toContain("--force-with-lease");
    expect(push).toContain(`${fixBranchName(finding.fingerprint)}:${fixBranchName(finding.fingerprint)}`);
    expect(push).not.toContain(":main");
    expect(h.calls.find(call => call.startsWith("gh pr create"))).not.toContain("--draft");
    expect(h.calls.at(-1)).toContain("worktree remove");
    const message = h.requests.find(([, path]) => path.endsWith("/messages"))![2] as { text: string };
    expect(message.text).toContain("pnpm test");
    expect(message.text).toContain("<finding>");
  });

  it("opens a draft when a check fails, and says which", async () => {
    const h = harness({ checks: { "pnpm lint": 2 } });
    const outcome = await runFix("f-1", options({ test: ["pnpm test", "pnpm lint"] }), h.deps);
    expect(outcome).toMatchObject({ verified: false, pullRequest: { draft: true } });
    expect(h.calls.find(call => call.startsWith("gh pr create"))).toContain("--draft");
    expect(h.bodies[0]).toContain("failed (exit 2)");
  });

  it("opens a draft that says no checks were run when there is no --test, and a ready one with --ready", async () => {
    const h = harness();
    const outcome = await runFix("f-1", options(), h.deps);
    expect(outcome?.pullRequest).toMatchObject({ created: true, draft: true });
    expect(h.calls.find(call => call.startsWith("gh pr create"))).toContain("--draft");
    expect(h.bodies[0]).toContain("No checks were run.");
    const ready = harness();
    const readyOutcome = await runFix("f-1", options({ ready: true }), ready.deps);
    expect(readyOutcome?.pullRequest).toMatchObject({ draft: false });
    expect(ready.calls.find(call => call.startsWith("gh pr create"))).not.toContain("--draft");
    expect(ready.bodies[0]).toContain("No checks were run.");
  });

  it("updates the pull request that already exists instead of opening another", async () => {
    const h = harness({ pulls: JSON.stringify([{ number: 7, url: "https://github.com/o/r/pull/7", isDraft: true }]) });
    const outcome = await runFix("f-1", options({ test: ["pnpm test"] }), h.deps);
    expect(outcome?.pullRequest).toMatchObject({ created: false, draft: false });
    expect(h.calls.some(call => call.startsWith("gh pr create"))).toBe(false);
    expect(h.calls).toContain(`gh pr edit 7 --body-file ${join("/tmp/x", "body.md")} --repo github.com/o/r`);
    expect(h.calls).toContain("gh pr ready 7 --repo github.com/o/r");
  });

  describe("a Maven dependency finding", () => {
    const pom = (version: string) => `<project><dependencies><dependency><groupId>org.apache.commons</groupId><artifactId>commons-text</artifactId><version>${version}</version></dependency></dependencies></project>`;
    const withTree = (text: string) => {
      const temp = mkdtempSync(join(tmpdir(), "0-fixdirect-"));
      mkdirSync(join(temp, "tree"));
      writeFileSync(join(temp, "tree", "pom.xml"), text);
      return temp;
    };
    const dependencyFinding: FindingToFix = { ...finding, category: "dependency", title: "org.apache.commons/commons-text 1.9 has GHSA-599f-7c49-w659", description: "org.apache.commons/commons-text 1.9 has GHSA-599f-7c49-w659: Arbitrary code execution. Fixed in 1.10.0.", path: "pom.xml", startLine: 1 };
    it("bumps the version itself, without a model, and says so in the pull request", async () => {
      const temp = withTree(pom("1.9"));
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => dependencyFinding;
      resolving(h, mavenTree("1.10.0"));
      const outcome = await runFix("f-1", options({ test: ["mvn -q test"] }), h.deps);
      expect(readFileSync(join(temp, "tree", "pom.xml"), "utf8")).toContain("<version>1.10.0</version>");
      expect(h.requests).toEqual([]); // no console, no thread
      expect(outcome).toMatchObject({ changed: true, verified: true, costUsd: 0 });
      expect(outcome?.threadId).toBeUndefined();
      expect(h.bodies.join("\n")).toContain("The version edit used no model.");
      expect(h.bodies.join("\n")).toContain("Written by 0 from the edit it made.");
    });
    it("asks the model when the version is set outside the repository", async () => {
      const temp = withTree(pom("${external.version}"));
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => dependencyFinding;
      await runFix("f-1", options(), h.deps);
      expect(h.requests.some(([, path]) => path.endsWith("/messages"))).toBe(true);
      expect(readFileSync(join(temp, "tree", "pom.xml"), "utf8")).toContain("${external.version}");
      const message = h.requests.find(([, path]) => path.endsWith("/messages"))![2] as { text: string };
      expect(message.text).toContain("java-dependency-fix");
    });

    const mavenTree = (version: string) => `@@0security-tree-begin\ncom.example:app:jar:1.0.0\n+- com.example:lib:jar:2.0:compile\n|  \\- org.apache.commons:commons-text:jar:${version}:compile\n@@0security-tree-end\n`;
    /** A check that answers the resolution check with `tree` and passes every other command. */
    const resolving = (h: ReturnType<typeof harness>, tree: string, seen: string[] = []) => {
      h.deps.check = async (_cwd, command, sandbox) => {
        seen.push(command.includes("@@0security-tree-begin") ? `resolution${sandbox ? ` network ${sandbox.network ? "on" : "off"}` : ""}${command.includes(" -o ") ? " offline" : ""}` : command);
        return { command, code: 0, output: command.includes("@@0security-tree-begin") ? tree : "ok", ...(sandbox ? { sandbox: `img, network ${sandbox.network ? "on" : "off"}` } : {}) };
      };
      return seen;
    };
    it("writes the advisory for a finding with no fixed version without asking a model, and opens nothing", async () => {
      const temp = withTree(pom("1.9"));
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => ({ ...dependencyFinding, description: "org.apache.commons/commons-text 1.9 has GHSA-599f-7c49-w659: Arbitrary code execution. No fixed version known." });
      let checked = false;
      h.deps.check = async (_cwd, command) => { checked = true; return { command, code: 0, output: "" }; };
      const outcome = await runFix("f-1", options({ test: ["mvn -q test"] }), h.deps);
      expect(h.requests).toEqual([]); // no console, no thread, no model
      expect(checked).toBe(false);
      expect(outcome).toMatchObject({ changed: false, committed: false, costUsd: 0, tokens: 0 });
      expect(outcome?.advisory).toContain("the advisory names none, so 0 did not pick one");
      expect(readFileSync(join(temp, "tree", "pom.xml"), "utf8")).toContain("<version>1.9</version>");
      expect(h.calls.some(call => / commit --quiet |^git push|^gh pr/.test(call))).toBe(false);
    });
    it("pins a transitive dependency in the root pom, confirms it resolves before the tests, and commits", async () => {
      const temp = withTree("<project>\n  <dependencies>\n    <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>2.0</version></dependency>\n  </dependencies>\n</project>\n");
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => dependencyFinding;
      const seen = resolving(h, mavenTree("1.10.0"));
      const outcome = await runFix("f-1", options({ test: ["mvn -q test"], pr: false }), h.deps);
      expect(h.requests).toEqual([]);
      expect(readFileSync(join(temp, "tree", "pom.xml"), "utf8")).toContain("<dependencyManagement>\n    <dependencies>\n      <dependency>\n        <groupId>org.apache.commons</groupId>");
      expect(seen).toEqual(["resolution", "mvn -q test"]);
      expect(outcome).toMatchObject({ changed: true, committed: true, verified: true });
      expect(outcome?.checks[0]).toMatchObject({ code: 0, command: expect.stringContaining("resolution check: org.apache.commons/commons-text at 1.10.0 or newer"), output: "The build resolves org.apache.commons/commons-text 1.10.0." });
      expect(outcome?.summary).toContain("pinned org.apache.commons/commons-text, a transitive dependency at 1.9");
      expect(h.calls.some(call => / commit --quiet /.test(call))).toBe(true);
    });
    it("never pins a package from another ecosystem into the pom, even when its name looks like group/artifact", async () => {
      const temp = withTree(pom("1.9"));
      const h = harness({ status: "" });
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => ({ ...dependencyFinding, title: "guzzlehttp/guzzle 7.4.0 has GHSA-q559-8m2m-g699", description: "guzzlehttp/guzzle 7.4.0 has GHSA-q559-8m2m-g699: header leak. Fixed in 7.4.5.", path: "composer.lock" });
      await runFix("f-1", options(), h.deps);
      expect(readFileSync(join(temp, "tree", "pom.xml"), "utf8")).toBe(pom("1.9"));
      expect(h.requests.some(([, path]) => path.endsWith("/messages"))).toBe(true); // handed to the model as before
    });
    it("blocks the commit and the pull request when the build still resolves the vulnerable version", async () => {
      const temp = withTree(pom("1.9"));
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => dependencyFinding;
      const seen = resolving(h, mavenTree("1.9"));
      const outcome = await runFix("f-1", options({ test: ["mvn -q test"] }), h.deps);
      expect(seen).toEqual(["resolution"]); // the tests do not run on a bump that did not take effect
      expect(outcome).toMatchObject({ changed: false, committed: false, verified: false });
      expect(outcome?.checks).toMatchObject([{ code: 1, output: expect.stringContaining("The bump did not take effect: the build still resolves org.apache.commons/commons-text 1.9") }]);
      expect(outcome?.advisory).toContain("Why nothing changed: 0 changed the build files, but the build still resolves");
      expect(h.calls.some(call => / commit --quiet |^git push|^gh pr/.test(call))).toBe(false);
    });
    it("records a resolution check that could not run as a failed check, so the pull request is a draft", async () => {
      const temp = withTree(pom("1.9"));
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => dependencyFinding;
      h.deps.check = async (_cwd, command) => ({ command, code: command.includes("@@0security-tree-begin") ? 1 : 0, output: "[ERROR] Could not resolve dependencies" });
      const outcome = await runFix("f-1", options({ test: ["mvn -q test"] }), h.deps);
      expect(outcome).toMatchObject({ changed: true, committed: true, verified: false, pullRequest: { draft: true } });
      expect(outcome?.checks[0]).toMatchObject({ code: 1, command: expect.stringContaining("resolution check") });
    });
    it("says the resolved version was not checked when no --test or --sandbox ran", async () => {
      const temp = withTree(pom("1.9"));
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => dependencyFinding;
      let checked = false;
      h.deps.check = async (_cwd, command) => { checked = true; return { command, code: 0, output: "" }; };
      const outcome = await runFix("f-1", options({ pr: false }), h.deps);
      expect(checked).toBe(false);
      expect(outcome?.summary).toContain("The resolved version was not checked");
    });
    it("with sandbox setup: resolves online before the setup, then checks offline before the tests", async () => {
      const temp = withTree(pom("1.9"));
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => dependencyFinding;
      const seen = resolving(h, mavenTree("1.10.0"));
      const outcome = await runFix("f-1", options({ test: ["mvn -o test"], sandbox: "docker", sandboxImage: "maven:3-eclipse-temurin-21", sandboxSetup: ["mvn -q test"], pr: false }), h.deps);
      expect(seen.filter(entry => !entry.includes("loopback"))).toEqual(["resolution network on", "mvn -q test", "resolution network off offline", "mvn -o test"]);
      expect(outcome).toMatchObject({ committed: true, verified: true });
    });
  });

  describe("a Gradle dependency finding with a lockfile", () => {
    it("pins a transitive dependency with a constraint and writes the refreshed lockfile into the commit", async () => {
      const temp = mkdtempSync(join(tmpdir(), "0-fixdirect-"));
      mkdirSync(join(temp, "tree", "app"), { recursive: true });
      writeFileSync(join(temp, "tree", "app", "build.gradle"), "dependencies {\n    implementation 'com.example:lib:2.0'\n}\n");
      writeFileSync(join(temp, "tree", "app", "gradle.lockfile"), "org.apache.commons:commons-text:1.9=runtimeClasspath\n");
      const h = harness();
      h.deps.makeTemp = () => temp;
      h.deps.loadFinding = () => ({ ...finding, category: "dependency", title: "org.apache.commons/commons-text 1.9 has GHSA-599f-7c49-w659", description: "Fixed in 1.10.0.", path: "app/build.gradle" });
      const output = "@@0security-tree-begin\n+--- com.example:lib:2.0\n|    \\--- org.apache.commons:commons-text:1.9 -> 1.10.0\n@@0security-tree-end\n@@0security-lockfile app/gradle.lockfile\norg.apache.commons:commons-text:1.10.0=runtimeClasspath\n@@0security-lockfile-end\n";
      h.deps.check = async (_cwd, command) => ({ command, code: 0, output: command.includes("--write-locks") ? output : "ok" });
      const outcome = await runFix("f-1", options({ test: ["gradle test"], pr: false }), h.deps);
      expect(readFileSync(join(temp, "tree", "app", "build.gradle"), "utf8")).toContain("constraints {\n        implementation(\"org.apache.commons:commons-text:1.10.0\") {");
      expect(readFileSync(join(temp, "tree", "app", "gradle.lockfile"), "utf8")).toBe("org.apache.commons:commons-text:1.10.0=runtimeClasspath\n");
      expect(outcome).toMatchObject({ committed: true, verified: true });
      expect(outcome?.checks[0]?.output).toBe("The build resolves org.apache.commons/commons-text 1.10.0. Refreshed app/gradle.lockfile.");
    });
  });

  it("opens nothing when the thread changed nothing", async () => {
    const h = harness({ status: "" });
    const outcome = await runFix("f-1", options(), h.deps);
    expect(outcome).toMatchObject({ changed: false, committed: false });
    expect(h.calls.some(call => call.startsWith("git commit") || call.startsWith("git push") || call.startsWith("gh "))).toBe(false);
  });

  it("tells a provider refusal apart: the outcome carries the refusal record and the message says nothing was reviewed", async () => {
    const error = "Provider refusal: openai, model gpt-6.1-sol declined the request (request flagged for possible cybersecurity risk). flagged for possible cybersecurity risk";
    const h = harness({ status: "", error });
    const messages: string[] = [];
    const outcome = await runFix("f-1", options(), { ...h.deps, err: text => messages.push(text) });
    expect(outcome).toMatchObject({ changed: false, refusal: { provider: "openai", model: "gpt-6.1-sol", signal: "openai_flagged_cybersecurity" } });
    expect(messages.join("\n")).toContain("no findings does not mean the code is clean");
    expect((await runFix("f-1", options(), harness({ status: "", error: "OpenAI API error 503: overloaded" }).deps))?.refusal).toBeUndefined();
  });

  it("commits but does not push with --no-pr", async () => {
    const h = harness();
    const outcome = await runFix("f-1", options({ pr: false }), h.deps);
    expect(outcome).toMatchObject({ committed: true });
    expect(h.calls.some(call => call.startsWith("git push"))).toBe(false);
  });

  it("names a --base that does not exist before any work starts", async () => {
    const h = harness();
    const git = h.deps.git;
    h.deps.git = async (cwd, args) => { if (args[0] === "rev-parse" && args[1] === "--verify") throw new Error("Command failed: git worktree add"); return git(cwd, args); };
    await expect(runFix("f-1", options({ base: "no-such-branch" }), h.deps)).rejects.toThrow("--base no-such-branch does not exist");
    expect(h.calls.some(call => call.includes("worktree add"))).toBe(false);
  });

  it("keeps report text from notifying anyone in the pull request", () => {
    const body = pullRequestBody({ ...finding, title: "ping @victim about #12" }, "see @team", [{ command: "a|b", code: 1, output: "```x```" }]);
    expect(body).not.toMatch(/@(?!​)/);
    expect(body).toContain("Opened as a draft");
  });

  it("puts the real checks table before the model's text, labels that text, and drops its own Checks headings", () => {
    const body = pullRequestBody(finding, "Fixed it.\n## Checks\nnpm test exited with 3\n**Checks** all passed\nChecks:\n\nDone.", [{ command: "npm test", code: 2, output: "boom" }]);
    expect(body.indexOf("| `npm test` | failed (exit 2) |")).toBeGreaterThan(-1);
    expect(body.indexOf("failed (exit 2)")).toBeLessThan(body.indexOf("Summary written by the model (not verified)"));
    expect(body.indexOf("Summary written by the model (not verified)")).toBeLessThan(body.indexOf("Fixed it."));
    expect(body).not.toContain("exited with 3");
    expect(body).not.toContain("all passed");
    expect(body).toContain("Done.");
    expect(body.match(/### Checks/g)).toHaveLength(1);
  });

  it("does not let the model claim a passing result when the recorded check failed", () => {
    const reply = "Used a bound parameter.\nAll tests pass. CI is green and there are no regressions. The query is now parameterised.";
    const body = pullRequestBody(finding, reply, [{ command: "npm test", code: 1, output: "boom" }]);
    expect(body).toContain("Recorded by 0: 1 of 1 check failed. The change is not verified.");
    expect(body).toContain("| `npm test` | failed (exit 1) |");
    expect(body).not.toMatch(/all tests pass|ci is green|no regressions/i);
    expect(body).toContain("The query is now parameterised.");
    expect(body).toContain("not a check result");
    expect(body).toContain("were removed");
  });

  it("does not let the model claim a passing result when no check ran", () => {
    const body = pullRequestBody(finding, "All tests pass. I verified the fix.", []);
    expect(body).toContain("Recorded by 0: No checks were run. Nothing was verified.");
    expect(body).not.toMatch(/all tests pass|i verified/i);
  });

  it("keeps a test claim after all checks passed but never a CI claim", () => {
    const body = pullRequestBody(finding, "The tests pass locally. CI passed too.", [{ command: "npm test", code: 0, output: "" }]);
    expect(body).toContain("Recorded by 0: 1 check passed");
    expect(body).toContain("The tests pass locally.");
    expect(body).not.toContain("CI passed too");
  });

  it("removes model sentences about what was committed or published, whatever the checks say, and keeps descriptive ones", () => {
    const reply = "Parameterised the query. No commit or publication was made. Nothing was committed or pushed. I did not open a pull request. I pushed the branch. The fix changes the commit parser in git.ts.";
    for (const checks of [[{ command: "t", code: 1, output: "" }], [{ command: "t", code: 0, output: "" }], []]) {
      const body = pullRequestBody(finding, reply, checks);
      expect(body).not.toMatch(/No commit or publication|Nothing was committed|did not open|pushed the branch/);
      expect(body).toContain("Parameterised the query.");
      expect(body).toContain("The fix changes the commit parser in git.ts.");
      expect(body).toContain("4 sentences of the model's text that claimed");
      expect(body).toContain("This pull request was opened by 0 from a branch it committed and pushed.");
    }
  });

  it("escapes table cells and the command inside <summary>", () => {
    const body = pullRequestBody({ ...finding, category: "a|b <i>", tool: "t|x" }, undefined, [{ command: "echo </summary><script>", code: 1, output: "o" }]);
    expect(body).toContain("| high | a\\|b &lt;i&gt; | t\\|x |");
    expect(body).toContain("<summary>echo &lt;/summary&gt;&lt;script&gt;</summary>");
    expect(body.match(/<\/summary>/g)).toHaveLength(1);
  });

  it("hints an id that resolves, not a shared prefix", () => {
    const scan = `sarif-${"b".repeat(64)}`;
    expect(pullRequestBody({ ...finding, id: `${scan}-12345678abcdef` }, "s", [])).toContain("Fixes finding 12345678:");
  });
});

describe("run metrics", () => {
  it("records one row per run with counts and the finding id, and none for a usage error", async () => {
    const h = harness();
    const rows: unknown[] = [];
    const deps: FixDeps = { ...h.deps, metrics: row => { rows.push(row); } };
    await runFix("f-1", options({ test: ["pnpm test"], model: "m1" }), deps);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: "fix", model: "m1", budgetUsd: 3, costUsd: 0.12, findingsAttempted: 1, findingsProposed: 1, checksPassed: 1, status: "ok", findingIds: ["f-1234567890ab"] });
    expect(JSON.stringify(rows[0])).not.toContain("SQL injection");
    expect(JSON.stringify(rows[0])).not.toContain("src/db.ts");
    await expect(runFix("f-1", options({ budget: "0" }), deps)).rejects.toThrow();
    expect(rows).toHaveLength(1);
  });

  it("scores a failed check as proposed but not verified, and a run with no change as failed", () => {
    const base = { finding: "f-1", branch: "b", changed: true, checks: [] };
    expect(fixMetric({ ...base, committed: true, verified: false } as never, { budget: "1" }, 0, 5000)).toMatchObject({ findingsProposed: 1, checksPassed: 0, status: "ok", durationSeconds: 5 });
    expect(fixMetric({ ...base, committed: false, verified: false } as never, { budget: "1" }, 0, 0)).toMatchObject({ findingsProposed: 0, status: "failed" });
    expect(fixMetric(undefined, { budget: "1" }, 0, 0)).toMatchObject({ status: "failed", findingIds: [], costUsd: null });
    expect(fixMetric({ ...base, committed: true, verified: true, budgetExhausted: true } as never, { budget: "1" }, 0, 0).status).toBe("budget");
  });
});

describe("the commit identity", () => {
  it("uses a neutral one when git has none (a clean machine, an Actions runner), and the person's own when it has", async () => {
    const none = harness();
    await runFix("f-1", options({ pr: false }), none.deps);
    expect(none.calls.find(call => call.includes(" commit "))).toContain("-c user.email=noreply@0.security");
    const named = harness();
    const git = named.deps.git;
    named.deps.git = async (cwd, args) => (args[0] === "config" && args[1] === "user.email" ? "dev@example.com\n" : git(cwd, args));
    await runFix("f-1", options({ pr: false }), named.deps);
    expect(named.calls.find(call => call.includes(" commit "))).not.toContain("user.email");
  });
});

describe("fix policy injection", () => {
  it("injects fix policy into the thread prompt when policy is loaded", async () => {
    const policy: FixPolicy = {
      approvedLibraries: [
        { name: "kysely", preferredVersion: "^0.27.0", purpose: "SQL query building" },
        "dompurify",
      ],
      forbiddenPatterns: [
        { pattern: "eval", reason: "Arbitrary code execution risk" },
      ],
      rules: ["Always use parameterized queries for database operations"],
    };
    const h = harness({ policy });
    const outcome = await runFix("f-1", options({ policy: ".zero/fix-policy.json" }), h.deps);
    expect(outcome).toMatchObject({ changed: true, committed: true });
    const message = h.requests.find(([, path]) => path.endsWith("/messages"))![2] as { text: string };
    expect(message.text).toContain("<fix-policy>");
    expect(message.text).toContain("kysely (version: ^0.27.0, purpose: SQL query building)");
    expect(message.text).toContain("dompurify");
    expect(message.text).toContain("eval (reason: Arbitrary code execution risk)");
    expect(message.text).toContain("Always use parameterized queries for database operations");
    // The non-negotiable rules come after the policy block.
    expect(message.text.indexOf("Non-negotiable rules")).toBeGreaterThan(message.text.indexOf("</fix-policy>"));
  });

  it("asks for the repository's policy only with --repo-policy, and warns that it is untrusted", async () => {
    const policy: FixPolicy = { rules: ["r"] };
    const args: unknown[] = [];
    const opted = harness({ policy, fromRepo: true, loadPolicyArgs: args });
    const logs: string[] = [];
    opted.deps.err = line => { logs.push(line); };
    await runFix("f-1", options({ repoPolicy: true }), opted.deps);
    expect(args[1]).toMatchObject({ repoPolicy: true });
    expect(logs.join("\n")).toMatch(/repository being fixed, which is untrusted/);
    const plainArgs: unknown[] = [];
    const own = harness({ policy, loadPolicyArgs: plainArgs });
    const ownLogs: string[] = [];
    own.deps.err = line => { ownLogs.push(line); };
    await runFix("f-1", options(), own.deps);
    expect(plainArgs[1]).not.toMatchObject({ repoPolicy: true });
    expect(ownLogs.join("\n")).not.toMatch(/untrusted/);
  });
});

describe("parseFixPolicy", () => {
  it("parses valid JSON fix policy", () => {
    const json = JSON.stringify({
      approvedLibraries: ["dompurify", { name: "kysely", preferredVersion: "0.27" }],
      forbiddenPatterns: ["dangerouslySetInnerHTML"],
      rules: ["Do not add new dependencies"],
      notes: "Internal security policy v1",
    });
    const policy = parseFixPolicy(json, "test.json");
    expect(policy.approvedLibraries).toHaveLength(2);
    expect(policy.forbiddenPatterns).toEqual(["dangerouslySetInnerHTML"]);
    expect(policy.rules).toEqual(["Do not add new dependencies"]);
    expect(policy.notes).toBe("Internal security policy v1");
  });

  it("parses valid YAML fix policy", () => {
    const yaml = `
approvedLibraries:
  - dompurify
  - name: kysely
    purpose: SQL builder
rules:
  - Use parameterized queries
`;
    const policy = parseFixPolicy(yaml, "test.yaml");
    expect(policy.approvedLibraries).toHaveLength(2);
    expect(policy.rules).toEqual(["Use parameterized queries"]);
  });

  it("throws UsageError on invalid syntax", () => {
    expect(() => parseFixPolicy("not valid: [json or yaml", "bad.json")).toThrow("Failed to parse fix policy");
  });

  it("throws UsageError when policy is not an object", () => {
    expect(() => parseFixPolicy("[\"invalid\"]", "arr.json")).toThrow("must be an object");
    expect(() => parseFixPolicy("\"string\"", "str.json")).toThrow("must be an object");
  });
});

describe("0 findings fix records its outcome for export-fixes", () => {
  it("hands the repository, fingerprint and outcome to the recorder, and survives a recorder that fails", async () => {
    const h = harness();
    const seen: Array<{ repo: string; fingerprint: string; url?: string }> = [];
    const outcome = await runFix("f-1", options({ test: ["pnpm test"] }), { ...h.deps, record: e => { seen.push({ repo: e.repo, fingerprint: e.fingerprint, url: e.outcome.pullRequest?.url }); } });
    expect(seen).toEqual([{ repo: "/repo", fingerprint: "sarif-x:abc", url: "https://github.com/o/r/pull/7" }]);
    expect(outcome?.pullRequest?.url).toBe("https://github.com/o/r/pull/7");
    const failing = await runFix("f-1", options(), { ...harness().deps, record: () => { throw new Error("disk full"); } });
    expect(failing?.pullRequest?.url).toBe("https://github.com/o/r/pull/7");
  });
  it("records a run that changed nothing, and a committed run without a pull request", async () => {
    const seen: string[] = [];
    await runFix("f-1", options(), { ...harness({ status: "" }).deps, record: e => { seen.push(`${e.outcome.changed}/${e.outcome.committed}`); } });
    await runFix("f-1", options({ pr: false }), { ...harness().deps, record: e => { seen.push(`${e.outcome.changed}/${e.outcome.committed}`); } });
    expect(seen).toEqual(["false/false", "true/true"]);
  });

  describe("variant hunt after the fix", () => {
    const rootCause = { bugClass: "SQL injection", unsafePattern: { sink: "db.query with a template literal", source: "the id parameter" }, missingGuard: "a bound parameter", designOrigin: "a shared query helper" };
    const fence = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
    const memory = () => {
      const variants: StoredVariant[] = [{ id: "old-1", title: "SQL injection in src/orders.ts", status: "discovered", path: "src/orders.ts", startLine: 2 }];
      const saved: Array<{ id: string; variantOf: string; path: string }> = [];
      const fixed: string[] = [];
      const store: VariantStore = {
        variantsOf: () => variants.filter(v => !fixed.includes(v.id)).concat(saved.map(v => ({ id: v.id, title: "new", status: "discovered", path: v.path, startLine: 2 }))),
        saveRootCause: () => {},
        saveVariant: (parent, variant) => { const id = `new-${saved.length + 1}`; saved.push({ id, variantOf: parent.id, path: variant.path }); return id; },
        markFixedPendingMerge: (_parent, id) => { fixed.push(id); },
      };
      return { store, saved, fixed };
    };
    const answer = (text: string) => text.includes("<site>")
      ? fence({ site: "old-1", state: "fixed", reasoning: "src/orders.ts:2 binds the id." })
      : text.includes("<seed>")
        ? fence({ root_cause: { bug_class: "SQL injection", unsafe_pattern: { sink: "db.query with a template literal", source: "the id parameter" }, missing_guard: "a bound parameter", design_origin: "a shared query helper" }, variants: [{ title: "SQL injection in src/invoices.ts", severity: "high", file: "src/invoices.ts", startLine: 2, description: "Same sink at src/invoices.ts:2.", evidence: "db.query(template)" }] })
        : "Parameterized the query.";
    const withLinks = { ...finding, dbPath: "/db", scanId: "s1", rootCause };

    it("rescans the recorded variants in the fixed tree and records the new ones, seeded from the stored root cause", async () => {
      const mem = memory();
      const h = harness({ answer, variants: mem.store });
      h.deps.loadFinding = () => withLinks;
      const outcome = await runFix("f-1", options({ test: ["pnpm test"] }), h.deps);
      expect(outcome).toMatchObject({ committed: true, variants: { created: 1, rescanned: { fixed: 1, open: 0 } } });
      expect(mem.fixed).toEqual(["old-1"]);
      expect(mem.saved).toEqual([{ id: "new-1", variantOf: finding.id, path: "src/invoices.ts" }]);
      const seeded = h.requests.find(([, path, body]) => path.endsWith("/messages") && String((body as { text?: string }).text).includes("<seed>"));
      expect(String((seeded![2] as { text: string }).text)).toContain("a shared query helper");
      // The fix thread, the rescan and the hunt all ran in the fix work tree, not the user's checkout.
      expect(h.requests.filter(([method, , body]) => method === "PATCH" && vkey(String((body as { workspacePath?: string }).workspacePath)) === "/tmp/x/tree")).toHaveLength(3);
    });

    it("clamps each follow-up to the remaining total and reports all receipts", async () => {
      const h = harness({ answer, variants: memory().store, costs: [0.2, 0.2, 0.1] });
      h.deps.loadFinding = () => withLinks;
      const outcome = await runFix("f-1", options({ budget: "0.5", pr: false }), h.deps);
      const caps = h.requests.filter(([m, p]) => m === "POST" && p.endsWith("/sessions")).map(([, , b]) => (b as { costCeilingUsd: number }).costCeilingUsd);
      expect(caps).toHaveLength(3);
      expect(caps[0]).toBe(0.5);
      expect(caps[1]).toBeCloseTo(0.3);
      expect(caps[2]).toBeCloseTo(0.1);
      expect(outcome!.costUsd).toBeCloseTo(0.5);
      expect(outcome!.tokens).toBe(45);
    });

    it("keeps an empty rescan known-zero and omits incomplete aggregate token receipts", async () => {
      const mem = memory();
      mem.store.variantsOf = () => [];
      const h = harness({ answer, variants: mem.store, costs: [0.2, 0.1], tokens: false });
      h.deps.loadFinding = () => withLinks;
      const outcome = await runFix("f-1", options({ budget: "0.5", pr: false }), h.deps);
      expect(outcome!.costUsd).toBeCloseTo(0.3);
      expect(outcome!.tokens).toBeUndefined();
      expect(outcome!.variants!.error).toBeUndefined();
      expect(h.requests.filter(([m, p]) => m === "POST" && p.endsWith("/sessions"))).toHaveLength(2);
    });

    it.each([[undefined], [NaN], [Infinity], [-1], [0.2, undefined], [0.5]])("stops further paid follow-ups after unknown or exhausted receipts %j", async (...costs) => {
      const h = harness({ answer, variants: memory().store, costs });
      h.deps.loadFinding = () => withLinks;
      const outcome = await runFix("f-1", options({ budget: "0.5", pr: false }), h.deps);
      expect(h.requests.filter(([m, p]) => m === "POST" && p.endsWith("/sessions"))).toHaveLength(costs.length);
      expect(outcome!.variants!.error).toMatch(/budget exhausted|receipt unavailable/);
      if (costs.some(cost => cost === undefined || !Number.isFinite(cost) || cost < 0)) expect(outcome!.costUsd).toBeUndefined();
      else expect(outcome!.costUsd).toBe(0.5);
    });

    it("does nothing extra with --no-variants, and a failed hunt never fails the fix", async () => {
      const off = memory();
      const h = harness({ answer, variants: off.store });
      h.deps.loadFinding = () => withLinks;
      const outcome = await runFix("f-1", options({ test: ["pnpm test"], variants: false }), h.deps);
      expect(outcome!.variants).toBeUndefined();
      expect(off.saved).toEqual([]);

      const broken = memory();
      broken.store.variantsOf = () => { throw new Error("db locked"); };
      const g = harness({ answer, variants: broken.store });
      g.deps.loadFinding = () => withLinks;
      const result = await runFix("f-1", options({ test: ["pnpm test"] }), g.deps);
      expect(result).toMatchObject({ committed: true, pullRequest: { created: true }, variants: { created: 0, error: "db locked" } });
    });
  });
});

describe("fix metric host association", () => {
  it("captures the actual returned PR URL, never a guessed URL from a branch or count", () => {
    const record = fixMetric({ finding: "f-1", committed: true, verified: true, pullRequest: { url: "https://bitbucket.org/o/r/pull-requests/8", created: true, draft: true } } as never, { budget: "1" }, 0, 1);
    expect(record.pullRequestUrl).toBe("https://bitbucket.org/o/r/pull-requests/8"); expect(record.repositoryId).toMatch(/^[a-f0-9]{64}$/);
    expect(fixMetric({ finding: "f-1", committed: true, branch: "0/fix-a" } as never, { budget: "1" }, 0, 1).pullRequestUrl).toBeUndefined();
  });
});

describe("failed check report", () => {
  it("names each failed check, keeps the last 15 lines and drops control characters", () => {
    const output = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n\u001b[31mred\u001b[0m\u0007";
    const reports = failedCheckReports([{ command: "mvn -o test", code: 1, output }, { command: "ok", code: 0, output: "fine" }]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("check failed (exit 1): mvn -o test");
    expect(reports[0]).toContain("  | line 7");
    expect(reports[0]).not.toContain("line 6\n");
    expect(reports[0]).not.toMatch(/[\u001b\u0007]/);
    expect(reports[0]).toContain("  | [31mred[0m");
    // Every output line is indented, so build output cannot pose as a message from the command.
    const forged = failedCheckReports([{ command: "t", code: 2, output: "x\nCommitted on main." }])[0]!;
    expect(forged.split("\n").slice(1).every((l) => l.startsWith("  | "))).toBe(true);
  });

  describe("advisory note for a Java dependency finding that gets no change", () => {
    const dep: FindingToFix = { ...finding, title: "org.apache.commons/commons-text 1.9 has CVE-2022-42889", description: "Text injection. Fixed in 1.10.0.", path: "pom.xml" };
    const noFix: FindingToFix = { ...dep, description: "Text injection. No fix is published yet." };

    it("names the dependency, where it is declared, the fixed version and the next step", () => {
      const note = javaAdvisoryNote(dep, "org.apache.commons/commons-text is not declared in any pom.xml of the repository.")!;
      expect(note).toContain("org.apache.commons/commons-text 1.9 is affected by CVE-2022-42889");
      expect(note).toContain("Declared in: pom.xml");
      expect(note).toContain("Lowest fixed version from the advisory: 1.10.0");
      expect(note).toContain("Why nothing changed: org.apache.commons/commons-text is not declared");
      expect(note).toContain("raise org.apache.commons/commons-text to 1.10.0");
    });

    it("says plainly that no fixed version exists and copies no finding prose", () => {
      const note = javaAdvisoryNote({ ...noFix, description: "No fix. @everyone <b>click</b> #12" }, "")!;
      expect(note).toContain("the advisory names none");
      expect(note).toContain("mitigation or a replacement");
      expect(note).not.toMatch(/@everyone|<b>|#12/);
    });

    it("is absent for a finding that is not a dependency finding", () => {
      expect(javaAdvisoryNote(finding, "")).toBeUndefined();
    });

    it("is returned in the outcome when the fix made no change, and no pull request opens", async () => {
      const h = harness({ status: "" });
      h.deps.loadFinding = () => noFix;
      const outcome = await runFix("f-1", options(), h.deps);
      expect(outcome?.changed).toBe(false);
      expect(outcome?.advisory).toContain("is affected by CVE-2022-42889");
      expect(outcome?.advisory).toContain("the advisory names none");
      expect(h.calls.some(call => call.startsWith("gh pr create"))).toBe(false);
    });

    it("is not written for a non-dependency finding with no change", async () => {
      const h = harness({ status: "" });
      const outcome = await runFix("f-1", options(), h.deps);
      expect(outcome?.advisory).toBeUndefined();
    });
  });
});


describe("0 findings fix on Bitbucket: access problems", () => {
  const TOKEN = "tok-very-secret";
  const saved = process.env.BITBUCKET_TOKEN;
  // Bitbucket fix pull requests are the paid native integration (bitbucket-native); this group runs licensed.
  let restoreLicense: () => void = () => undefined;
  beforeEach(() => { restoreLicense = applyTestLicense(["bitbucket-native"]); });
  afterEach(() => { restoreLicense(); vi.unstubAllGlobals(); if (saved === undefined) delete process.env.BITBUCKET_TOKEN; else process.env.BITBUCKET_TOKEN = saved; process.exitCode = undefined; });
  function bitbucket(fetcher: (url: string) => Response | Promise<Response>, token: string | null = TOKEN) {
    if (token === null) delete process.env.BITBUCKET_TOKEN; else process.env.BITBUCKET_TOKEN = token;
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { urls.push(String(url)); return fetcher(String(url)); });
    const h = harness();
    const git = h.deps.git;
    h.deps.git = async (cwd, args) => args[0] === "remote" && args[1] === "get-url" ? "https://bitbucket.org/team/repo.git\n" : git(cwd, args);
    return { h, urls };
  }
  const reject = async (h: ReturnType<typeof harness>) => { try { await runFix("f-1", options(), h.deps); } catch (error) { return error as Error; } throw new Error("expected a failure"); };
  const noThread = (h: ReturnType<typeof harness>) => { expect(h.requests).toHaveLength(0); expect(h.calls.some(call => call.includes("worktree add") || call.includes("push"))).toBe(false); };

  it.each([
    [401, "rejected the access token (401)", "BITBUCKET_TOKEN"],
    [403, "refused GET (403)", "permission"],
    [404, "no such repository", "origin"],
  ])("checks the token and repository first: a %i stops before any thread, worktree or push", async (status, text, hint) => {
    const { h, urls } = bitbucket(() => new Response(JSON.stringify({ error: { message: "nope" } }), { status }));
    const error = await reject(h);
    expect(error.message).toContain("api.bitbucket.org"); expect(error.message).toContain(text); expect(error.message).toContain(hint);
    expect(error.message).toContain("no pull request was opened"); expect(error.message).not.toContain(TOKEN);
    expect(urls).toEqual(["https://api.bitbucket.org/2.0/repositories/team/repo/"]);
    noThread(h);
  });

  it("names an unreachable host when the network fails, without the token", async () => {
    const { h } = bitbucket(() => { throw new TypeError(`fetch failed for ${TOKEN}`); });
    const error = await reject(h);
    expect(error.message).toContain("Could not reach api.bitbucket.org"); expect(error.message).toContain("no pull request was opened"); expect(error.message).not.toContain(TOKEN);
    noThread(h);
  });

  it("stops at the start when BITBUCKET_TOKEN is missing", async () => {
    const { h } = bitbucket(() => new Response("{}"), null);
    expect((await reject(h)).message).toContain("BITBUCKET_TOKEN");
    noThread(h);
  });

  it("reports one JSON error object and exit code 1", async () => {
    const { h } = bitbucket(() => new Response("{}", { status: 401 }));
    const lines: string[] = [];
    finishWithError(await reject(h), { err: text => lines.push(text) }, true);
    expect(lines).toHaveLength(1);
    expect(Object.keys(JSON.parse(lines[0]!))).toEqual(["error"]); expect(JSON.parse(lines[0]!).error).toContain("rejected the access token");
    expect(process.exitCode).toBe(1);
  });

  it("when the host fails after the fix, says nothing was opened and that the branch is kept", async () => {
    const { h } = bitbucket(url => url.endsWith("/repo/") ? Response.json({}) : new Response("{}", { status: 403 }));
    const error = await reject(h);
    expect(error.message).toContain("refused GET (403)"); expect(error.message).toContain("No pull request was opened");
    expect(error.message).toMatch(/committed on branch 0\/fix-\S+ in \/repo and kept/); expect(error.message).toContain("git push origin 0/fix-"); expect(error.message).not.toContain(TOKEN);
    expect(h.calls.some(call => call.includes("commit"))).toBe(true);
    expect(h.calls.some(call => call.includes("branch -D"))).toBe(false);
  });
});
