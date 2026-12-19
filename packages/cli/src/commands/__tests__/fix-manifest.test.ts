import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { FindingRecord } from "../burndown.js";
import { compareManifestCheck } from "../fix-manifest.js";
import { loadFixPolicyFile, parseFixPolicyDocument } from "../fix-policy.js";
import { fixBranchName, runFix, type FindingToFix, type FixDeps, type FixOptions, type FixOutcome } from "../fix.js";

const finding: FindingToFix = {
  id: "f-1234567890ab", fingerprint: "demo:pod-host-network", path: "pod.yaml", startLine: 8,
  title: "Host network enabled", description: "The fixture uses the host network.", severity: "high", category: "configuration",
};
const rule = {
  fingerprint: finding.fingerprint, path: "pod.yaml", apiVersion: "v1", kind: "Pod", name: "review-fixture",
  target: { id: "host-network", field: ["hostNetwork"], expected: false },
  controls: [
    { id: "host-pid", field: ["hostPID"], expected: false },
    { id: "host-ipc", field: ["hostIPC"], expected: false },
  ],
};
const policy = { manifestChecks: [rule] };
const pod = `apiVersion: v1
kind: Pod
metadata:
  name: review-fixture
  labels:
    app: before
spec:
  hostNetwork: true
  hostPID: false
  hostIPC: false
  containers:
    - name: fixture
      image: example.invalid/fixture
`;
const fixed = pod.replace("hostNetwork: true", "hostNetwork: false");
const scope = "(manifest fields only).";
const noCommands = "Recorded by 0: No commands ran. Only the stated manifest fields were compared. CI state was not recorded.";

function fixture(before = pod, after = fixed, path = rule.path) {
  const root = mkdtempSync(join(tmpdir(), "0-fix-manifest-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (cwd: string, args: string[]) => execFileSync("git", [
    "-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(repo, ["init", "--quiet", "--template=", "-b", "main"]);
  git(repo, ["remote", "add", "origin", "https://github.com/example/fixture.git"]);
  const commit = (content: string) => {
    writeFileSync(join(repo, path), content);
    git(repo, ["add", "--", path]);
    git(repo, ["commit", "--quiet", "--allow-empty", "-m", "Fixture"]);
    return git(repo, ["rev-parse", "HEAD"]).trim();
  };
  if (path !== rule.path) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, rule.path), pod);
    git(repo, ["add", "--", rule.path]);
  }
  const baseCommit = commit(before);
  const branch = fixBranchName(finding.fingerprint);
  const operatorPolicy = join(root, "operator.json");
  writeFileSync(operatorPolicy, JSON.stringify(policy));
  const bodies: string[] = [];
  const pushes: string[][] = [];
  const errors: string[] = [];
  const records: FixOutcome[] = [];
  let saved: FindingRecord | undefined;
  const proposePiFix = vi.fn<NonNullable<FixDeps["proposePiFix"]>>(async input => {
    writeFileSync(join(input.folder, path), after);
    return { failed: false, timedOut: false, budgetExhausted: false, sourceHead: baseCommit, costUsd: 0.1, tokens: 10 };
  });
  const deps: FixDeps = {
    open: async () => { throw new Error("Unexpected console connection"); },
    startConsole: async () => { throw new Error("Unexpected console start"); },
    out: () => {}, err: line => errors.push(line), sleep: async () => {},
    git: async (cwd, args) => {
      if (args.includes("push")) { pushes.push(args); return ""; }
      return git(cwd, args);
    },
    gh: async (_cwd, args) => {
      if (args[1] === "list") return "[]";
      if (args[1] === "create") return "https://github.com/example/fixture/pull/1";
      throw new Error("Unexpected host call");
    },
    check: async (_cwd, command) => ({ command, code: command === "failing lint" ? 1 : 0, output: "fixture check" }),
    loadFinding: () => finding,
    loadPolicy: (folder, options) => loadFixPolicyFile(folder, options, join(root, "home")),
    makeTemp: () => mkdtempSync(join(root, "run-")),
    removeTemp: path => rmSync(path, { force: true, recursive: true }),
    writeFile: (_path, content) => bodies.push(content),
    proposePiFix,
    record: ({ outcome }) => {
      records.push(outcome);
      saved = {
        finding: outcome.finding, result: outcome.pullRequest ? "pr-opened" : "committed", runId: "fix", updatedAt: "",
        branch: outcome.branch, commit: outcome.commit, publicationReceipt: outcome.publicationReceipt,
      };
    },
    loadFixRecord: async () => saved,
  };
  const run = (options?: Partial<FixOptions>) => runFix(finding.id, {
    budget: "1", timeout: "60", pr: true, pi: true, repo, base: "main", policy: operatorPolicy, ...options,
  }, deps);
  return { repo, deps, run, baseCommit, branch, bodies, pushes, errors, records, proposePiFix, operatorPolicy, commit };
}

it("reports the pinned fix and excludes the evidence from the model and all stored outcomes", async () => {
  const f = fixture();
  const outcome = await f.run({ test: ["passing lint"] });
  const digest = createHash("sha256").update(JSON.stringify([
    finding.fingerprint, "pod.yaml", "v1", "Pod", "review-fixture", null, ["host-network", ["hostNetwork"], false],
    [["host-pid", ["hostPID"], false], ["host-ipc", ["hostIPC"], false]],
  ])).digest("hex");
  expect(outcome).toMatchObject({
    verified: true, pullRequest: { draft: false },
    manifestCheck: { verdict: "PASS", reasons: ["CASES_PASSED"], failingIds: [], targetId: "host-network", controlCount: 2,
      baseCommit: f.baseCommit, candidateCommit: outcome?.commit, suiteDigest: digest },
  });
  expect(f.bodies[0]).toContain(`Manifest target \`host-network\` failed on base \`${f.baseCommit}\` and passed on candidate \`${outcome?.commit}\`, with 2 required controls passing on both commits ${scope}`);
  expect(f.bodies[0]).toContain("| `passing lint` | passed |");
  expect(f.pushes).toEqual([expect.arrayContaining([
    `--force-with-lease=refs/heads/${f.branch}:`, `${outcome?.commit}:refs/heads/${f.branch}`,
  ])]);
  expect(f.proposePiFix.mock.calls[0]![0].policy).toEqual({});
  expect(f.records.some(item => item.publicationReceipt?.parent === f.baseCommit)).toBe(true);
  for (const recorded of f.records) expect(recorded).not.toHaveProperty("manifestCheck");
});

it.each([
  { edit: pod.replace("app: before", "app: decoy"), reasons: ["UNRESOLVED"], ids: ["host-network"] },
  { edit: fixed.replace("hostPID: false", "hostPID: true"), reasons: ["REGRESSION"], ids: ["host-pid"] },
  { edit: pod.replace("hostPID: false", "hostPID: true").replace("hostIPC: false", "hostIPC: true"),
    reasons: ["UNRESOLVED", "REGRESSION"], ids: ["host-network", "host-pid", "host-ipc"] },
])("reports $reasons independently of a passing decoy command", async ({ edit, reasons, ids }) => {
  const f = fixture(pod, edit);
  expect(await f.run({ test: ["passing decoy"] })).toMatchObject({
    verified: true, pullRequest: { draft: false }, manifestCheck: { verdict: "FAIL", reasons, failingIds: ids },
  });
  expect(f.errors).toContain(`manifest check FAIL ${reasons.join(", ")} (${ids.join(", ")})`);
  expect(f.bodies[0]).toContain("| `passing decoy` | passed |");
  expect(f.bodies[0]).not.toContain(scope);
});

it("preserves a failed command and draft even when the fields pass", async () => {
  const f = fixture();
  expect(await f.run({ test: ["failing lint"] })).toMatchObject({
    verified: false, pullRequest: { draft: true }, manifestCheck: { verdict: "PASS" },
  });
  expect(f.bodies[0]).toContain("| `failing lint` | failed (exit 1) |");
  expect(f.bodies[0]).toContain("Opened as a draft because a check failed.");
  expect(f.bodies[0]).toContain(scope);
});

it.each([
  { template: undefined, show: true },
  { template: "{summary}\n\n## Operator layout\n\n{checks}", show: true },
  { template: "{summary}", show: false },
])("handles empty commands in the $template layout", async ({ template, show }) => {
  const f = fixture();
  if (template) writeFileSync(f.operatorPolicy, JSON.stringify({ ...policy, pullRequest: { bodyTemplate: template } }));
  expect(await f.run()).toMatchObject({ verified: true, checks: [], pullRequest: { draft: true }, manifestCheck: { verdict: "PASS" } });
  if (show) {
    expect(f.bodies[0]).toContain("| none were run | |");
    expect(f.bodies[0]).toContain(scope);
    expect(f.bodies[0]).toContain(noCommands);
    expect(f.bodies[0]).toContain("Opened as a draft because no command ran.");
    expect(f.bodies[0]).not.toContain("Nothing was verified");
  } else {
    expect(f.bodies[0]).not.toContain(scope);
    expect(f.bodies[0]).toContain("Nothing was verified");
    expect(f.bodies[0]).toContain("Opened as a draft because no check ran.");
  }
});

it("returns the evidence locally without opening a PR", async () => {
  const f = fixture();
  expect(await f.run({ pr: false })).toMatchObject({ manifestCheck: { verdict: "PASS" } });
  expect(f.errors).toContain("manifest check PASS CASES_PASSED");
  expect(f.records).toHaveLength(1);
  expect(f.records[0]).not.toHaveProperty("manifestCheck");
  expect(f.bodies).toEqual([]);
  expect(f.pushes).toEqual([]);
});

it.each(["pod.yaml", "./pod.yaml"])("resolves %s in the scanned subfolder despite a same-named root file", async citation => {
  const path = "deploy/pod.yaml";
  const f = fixture(pod, fixed, path);
  f.deps.loadFinding = () => ({ ...finding, path: citation, scanTarget: join(f.repo, "deploy"), scanRelativePath: true });
  writeFileSync(f.operatorPolicy, JSON.stringify({ manifestChecks: [rule, { ...rule, path }] }));
  expect(await f.run()).toMatchObject({ manifestCheck: { verdict: "PASS" } });
  expect(f.proposePiFix.mock.calls[0]![0].finding.path).toBe(path);
});

it.each(["no rule", "other fingerprint", "other path", "repo default", "explicit repo policy"])("keeps the legacy body for %s", async mode => {
  const f = fixture();
  const path = join(f.repo, "fix-policy.json");
  const malformed = { manifestChecks: "ignored", rules: ["operator test policy"] };
  const opts: Partial<FixOptions> = {};
  if (mode === "repo default" || mode === "explicit repo policy") {
    writeFileSync(path, JSON.stringify(malformed));
    opts.policy = mode === "explicit repo policy" ? path : undefined;
    opts.repoPolicy = mode === "repo default";
  } else {
    writeFileSync(f.operatorPolicy, JSON.stringify(mode === "no rule" ? {} : { manifestChecks: [{
      ...rule, ...(mode === "other fingerprint" ? { fingerprint: "other" } : { path: "other.yaml" }),
    }] }));
  }
  const outcome = await f.run(opts);
  expect(outcome).not.toHaveProperty("manifestCheck");
  expect(f.bodies[0]).not.toContain(scope);
  expect(f.bodies[0]).toContain("Nothing was verified");
  const ignored = opts.repoPolicy || opts.policy === path;
  expect(f.errors.filter(line => line.includes("manifestChecks"))).toEqual(ignored
    ? ["ignoring manifestChecks: the policy file is inside the repository"] : []);
  if (ignored) expect(f.proposePiFix.mock.calls[0]![0].policy).toEqual({ rules: malformed.rules });
});

it("ignores changed invalid manifest rules on a retry of the same stored commit", async () => {
  const f = fixture();
  const gh = f.deps.gh;
  f.deps.gh = async (cwd, args) => {
    if (args[1] === "create") throw new Error("Fixture host unavailable");
    return gh(cwd, args);
  };
  await expect(f.run()).rejects.toThrow("Fixture host unavailable");
  const saved = f.records.at(-1)!;
  expect(f.bodies[0]).toContain(scope);
  f.deps.gh = gh;
  writeFileSync(f.operatorPolicy, JSON.stringify({ rules: ["changed policy"], manifestChecks: { bad: "must be ignored" } }));
  const retried = await f.run({ retryPublication: true });
  expect(f.errors.filter(line => line.includes("manifestChecks"))).toEqual(["ignoring manifestChecks: publication retry"]);
  expect(retried).toMatchObject({ commit: saved.commit, pullRequest: { draft: true } });
  expect(retried).not.toHaveProperty("manifestCheck");
  expect(f.bodies[1]).toContain("Republishes the saved fix commit");
  expect(f.bodies[1]).not.toContain(scope);
  expect(f.pushes[1]).toEqual(expect.arrayContaining([
    `--force-with-lease=refs/heads/${f.branch}:${saved.commit}`, `${saved.commit}:refs/heads/${f.branch}`,
  ]));
  expect(f.proposePiFix).toHaveBeenCalledOnce();
});

it("reports an unsuitable baseline after both documents parse", async () => {
  const f = fixture(fixed, fixed.replace("app: before", "app: after"));
  expect(await f.run()).toMatchObject({
    manifestCheck: { verdict: "INVALID", reasons: ["BASELINE_UNSUITABLE"], failingIds: ["host-network"] },
  });
  expect(f.bodies[0]).not.toContain(scope);
});

it("rejects a control that was already incorrect before the fix", async () => {
  const f = fixture(pod.replace("hostPID: false", "hostPID: true"));
  expect(await compareManifestCheck(f.repo, rule, f.baseCommit, f.commit(fixed))).toMatchObject({
    verdict: "INVALID", reasons: ["BASELINE_UNSUITABLE"], failingIds: ["host-pid"],
  });
});

it("compares the named namespace at both commits even if the working file changes", async () => {
  const namespaced = (content: string) => content.replace("name: review-fixture", "name: review-fixture\n  namespace: demo");
  const f = fixture(namespaced(pod));
  const candidate = f.commit(namespaced(fixed));
  writeFileSync(join(f.repo, rule.path), pod);
  expect(await compareManifestCheck(f.repo, { ...rule, namespace: "demo" }, f.baseCommit, candidate))
    .toMatchObject({ verdict: "PASS", baseCommit: f.baseCommit, candidateCommit: candidate });
  expect(await compareManifestCheck(f.repo, { ...rule, namespace: "other" }, f.baseCommit, candidate))
    .toMatchObject({ verdict: "INVALID", reasons: ["INCOMPLETE"] });
});

it.each([
  ["duplicate keys", fixed.replace("hostPID: false", "hostPID: false\n  hostPID: false")],
  ["duplicate matching documents", `${fixed}---\n${fixed}`],
  ["mixed document", `${fixed}AWSTemplateFormatVersion: '2010-09-09'\nResources: {}\n`],
  ["tagged boolean", fixed.replace("hostPID: false", "hostPID: !!bool false")],
  ["alias", fixed.replace("hostPID: false", "hostPID: &off false").replace("hostIPC: false", "hostIPC: *off")],
  ["merge", fixed.replace("hostPID: false", "hostPID: false\n  <<: { ignored: true }")],
  ["string field", fixed.replace("hostPID: false", 'hostPID: "false"')],
  ["missing field", fixed.replace("  hostPID: false\n", "")],
  ["wrong object", fixed.replace("name: review-fixture", "name: different")],
  ["extra namespace", fixed.replace("name: review-fixture", "name: review-fixture\n  namespace: default")],
  ["null namespace", fixed.replace("name: review-fixture", "name: review-fixture\n  namespace: null")],
  ["non-string key", fixed.replace("app: before", "123: before")],
  ["oversize", `${fixed}# ${"a".repeat(64 * 1024)}\n`],
])("does not interpret %s as completed evidence", async (_label, edited) => {
  const f = fixture();
  expect(await compareManifestCheck(f.repo, rule, f.baseCommit, f.commit(edited))).toMatchObject({
    verdict: "INVALID", reasons: ["INCOMPLETE"], failingIds: [],
  });
});

it("selects one Deployment and named container across document and container reordering", async () => {
  const service = "apiVersion: v1\nkind: Service\nmetadata: { name: api, namespace: prod }\n";
  const sidecar = "        - { name: proxy, securityContext: { privileged: false } }\n";
  const api = "        - { name: api, securityContext: { privileged: true } }\n";
  const deployment = `apiVersion: apps/v1
kind: Deployment
metadata: { name: api, namespace: prod }
spec:
  template:
    spec:
      containers:
`;
  const other = deployment.replace("prod", "test") + api;
  const f = fixture([service, other, deployment + api + sidecar].join("---\n"));
  const field = ["template", "spec", "containers", { name: "api" }, "securityContext"];
  const check = { ...rule, apiVersion: "apps/v1", kind: "Deployment", name: "api", namespace: "prod",
    target: { id: "privileged", field: [...field, "privileged"], expected: false, default: false },
    controls: [{ id: "proxy", field: ["template", "spec", "containers", { name: "proxy" }, "securityContext", "privileged"], expected: false }] };
  const parsed = parseFixPolicyDocument(JSON.stringify({ manifestChecks: [check] })).manifestChecks![0]!;
  const compare = (items: string, extra = service) => compareManifestCheck(f.repo, parsed, f.baseCommit,
    f.commit([deployment + items, other, extra].join("---\n")));
  const safe = api.replace("true", "false");
  expect(await compare(sidecar + safe)).toMatchObject({ verdict: "PASS" });
  expect(await compare(sidecar + api)).toMatchObject({ verdict: "FAIL", reasons: ["UNRESOLVED"] });
  expect(await compare(sidecar.replace("false", "true") + safe)).toMatchObject({ verdict: "FAIL", reasons: ["REGRESSION"] });
  expect(await compare(sidecar)).toMatchObject({ verdict: "INVALID" });
  expect(await compare(sidecar + safe + api)).toMatchObject({ verdict: "INVALID" });
  expect(await compare(sidecar + safe, service + "spec: [")).toMatchObject({ verdict: "INVALID" });
  expect(await compare(sidecar + safe.replace("securityContext", "missing"))).toMatchObject({ verdict: "INVALID" });
});

it("applies explicit defaults only to absent leaf keys and binds them to the suite digest", async () => {
  const before = pod.replace("  hostPID: false\n", "");
  const f = fixture(before);
  const target = { ...rule.target, default: false };
  const checks = { ...rule, target, controls: [{ ...rule.controls[0]!, default: false }] };
  const candidate = f.commit(before.replace("  hostNetwork: true\n", ""));
  const pass = await compareManifestCheck(f.repo, checks, f.baseCommit, candidate);
  expect(pass.verdict).toBe("PASS");
  const alternate = await compareManifestCheck(f.repo, { ...checks, target: { ...target, default: true } }, f.baseCommit, candidate);
  expect(alternate).toMatchObject({ verdict: "FAIL", reasons: ["UNRESOLVED"] });
  expect(alternate.suiteDigest).not.toBe(pass.suiteDigest);
  for (const value of ["null", '"false"', "[]", "{}"]) {
    const invalid = f.commit(before.replace("hostNetwork: true", "hostNetwork: " + value));
    expect(await compareManifestCheck(f.repo, checks, f.baseCommit, invalid)).toMatchObject({ verdict: "INVALID" });
  }
});

it("treats a numeric field component as a literal map key", async () => {
  const base = pod.replace("hostNetwork: true", 'nested: { "0": true }');
  const f = fixture(base);
  const nested = { ...rule, target: { ...rule.target, field: ["nested", "0"] } };
  const candidate = f.commit(base.replace('"0": true', '"0": false'));
  expect(await compareManifestCheck(f.repo, nested, f.baseCommit, candidate)).toMatchObject({ verdict: "PASS" });
  const sequence = f.commit(base.replace('{ "0": true }', "[false]"));
  expect(await compareManifestCheck(f.repo, nested, f.baseCommit, sequence)).toMatchObject({
    verdict: "INVALID", reasons: ["INCOMPLETE"],
  });
});

it("keeps the operator's default YAML checks separate from model instructions and ignores them during retry", () => {
  const root = mkdtempSync(join(tmpdir(), "0-fix-manifest-home-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  const repo = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(repo);
  mkdirSync(join(home, ".0"), { recursive: true });
  const file = join(home, ".0", "fix-policy.yaml");
  writeFileSync(file, `rules: [keep guidance]\nmanifestChecks:\n  - ${JSON.stringify(rule)}\n`);
  expect(loadFixPolicyFile(repo, {}, home)).toEqual({
    policy: { rules: ["keep guidance"] }, manifestChecks: [rule], source: file, fromRepo: false,
  });
  writeFileSync(file, "rules: [keep guidance]\nmanifestChecks: *ignored\n");
  expect(loadFixPolicyFile(repo, { retryPublication: true }, home)).toEqual({
    policy: { rules: ["keep guidance"] }, source: file, fromRepo: false, ignoredManifestChecks: true,
  });
});

it("ignores manifestChecks when an explicit path resolves inside the target checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "0-fix-manifest-policy-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  const repo = join(root, "repo");
  const linked = join(root, "linked");
  mkdirSync(repo);
  symlinkSync(repo, linked, "junction");
  writeFileSync(join(repo, "policy.yaml"), "rules: [keep guidance]\npullRequest: { draft: always }\nmanifestChecks: *ignored\n");
  expect(loadFixPolicyFile(repo, { policy: join(linked, "policy.yaml") })).toMatchObject({
    policy: { rules: ["keep guidance"] }, conventions: { draft: "always" }, ignoredManifestChecks: true,
  });
  expect(loadFixPolicyFile(repo, { policy: join(linked, "policy.yaml") })).not.toHaveProperty("manifestChecks");
});

it.each([
  [{ ...rule, path: "../pod.yaml" }],
  [{ ...rule, path: "/pod.yaml" }],
  [{ ...rule, path: "config/*.yaml" }],
  [{ ...rule, path: "config/[ab].yaml" }],
  [{ ...rule, target: { ...rule.target, field: "hostNetwork" } }],
  [{ ...rule, target: { ...rule.target, field: ["containers", 0, "privileged"] } }],
  [{ ...rule, target: { ...rule.target, field: ["containers", { name: "*" }, "privileged"] } }],
  [{ ...rule, target: { ...rule.target, field: ["containers", { name: "api" }] } }],
  [{ ...rule, target: { ...rule.target, field: ["volumes", { name: "api" }, "optional"] } }],
  [{ ...rule, target: { ...rule.target, id: "bad @id" } }],
  [{ ...rule, target: { ...rule.target, id: rule.controls[0]!.id } }],
  [{ ...rule, controls: [{ ...rule.controls[0], field: rule.target.field }] }],
  [{ ...rule, controls: [] }],
  [rule, rule],
].map(rules => [rules]))("rejects malformed or duplicate trusted declarations", rules => {
  expect(() => parseFixPolicyDocument(JSON.stringify({ manifestChecks: rules }))).toThrow("Invalid manifestChecks");
});

it("pinpoints the offending rule or field without printing policy values", () => {
  const parse = (rules: unknown[]) => parseFixPolicyDocument(JSON.stringify({ manifestChecks: rules }));
  expect(() => parse([rule, rule])).toThrow("manifestChecks[1]");
  expect(() => parse([{ ...rule, controls: [{ ...rule.controls[0], id: rule.target.id }] }])).toThrow("manifestChecks[0].controls[0].id");
  expect(() => parse([{ ...rule, target: { ...rule.target, default: "private" } }])).toThrow("manifestChecks[0].target.default");
  expect(() => parse([{ ...rule, target: { ...rule.target, default: "private" } }])).not.toThrow(/private/);
  expect(() => parse([{ ...rule, target: { ...rule.target, field: ["containers", { name: "" }, "privileged"] } }])).toThrow("manifestChecks[0].target.field[1]");
});

it("rejects an invalid trusted mapping before asking for a proposal", async () => {
  const f = fixture();
  writeFileSync(f.operatorPolicy, JSON.stringify({ manifestChecks: "invalid private text" }));
  await expect(f.run()).rejects.toThrow(/^Invalid manifestChecks in fix policy\./);
  expect(f.proposePiFix).not.toHaveBeenCalled();
  expect(f.pushes).toEqual([]);
});
