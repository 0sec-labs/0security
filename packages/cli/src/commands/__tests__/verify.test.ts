import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyRefusal, firstSentence, groupFindings, renderVerifyReport, runVerify, verifyMetric, type VerifyCandidate, type VerifyDeps, type VerifyOptions } from "../verify.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { remotePiVerificationResult, verificationClaimsDigest, verificationPolicyDigest } from "../../remote-pi-verification.js";
import { recoverAttachedVerification, verifyOnAttachedPi } from "../verify-remote-pi.js";
import { verificationJudgment } from "../../finding-verification.js";
import * as engine from "@0/engine";
import type { FindingModelVerification } from "@0/engine/storage";

const cand = (id: string, extra: Partial<VerifyCandidate> = {}): VerifyCandidate => ({
  id, dbPath: "/db", fingerprint: `fp-${id}`, title: `Title ${id}`, severity: "high", category: "injection", tool: null, description: "d",
  scanId: "s1", status: "discovered", triage: "new", timestamp: 1, path: "src/a.ts", startLine: 3, ...extra,
});

it("pins same-named findings to separate saved subdirectories within one run", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verify-scope-")));
  const folders = ["alpha", "beta"].map(name => join(root, name));
  for (const folder of folders) mkdirSync(folder);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    const h = harness(folders.map((sourceFolder, i) => cand(String(i), { sourceFolder })), () => undefined);
    const requests: Array<[string, string]> = [];
    h.deps.piVerify = async input => {
      expect(input.findings).toHaveLength(1);
      const id = input.findings[0]!.id;
      requests.push([id, input.folder]);
      return { reply: block({ finding: id, verdict: "uncertain", reasoning: "Partial context." }), costUsd: 0.01, tokens: 4 };
    };
    const result = await runVerify([], options({ folder: undefined, batch: "2", concurrency: "2" }), h.deps);
    expect(result).toMatchObject({ selected: 2, verified: 2, folder: root, costUsd: 0.02 });
    expect(requests.sort()).toEqual(folders.map((folder, i) => [String(i), folder]));
    expect(result.items.map(item => item.sourceFolder)).toEqual(folders);
  } finally {
    cwd.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires negotiated source inference before creating an attached verification session", async () => {
  const request = vi.fn();
  const result = await verifyOnAttachedPi({
    client: { request, dispose: vi.fn(), supportsCapability: async () => false },
    folder: "/workspace", budget: 0.1, timeoutMs: 5000,
    findings: [{ id: "uncited", title: "Retention", description: "Check the configured value.", category: "privacy" }],
  });
  expect(result).toMatchObject({ costUsd: 0, tokens: 0, error: expect.stringContaining("--source-file") });
  expect(request).not.toHaveBeenCalled();
});

it("accepts a repository prefix only for Git-backed verification evidence", () => {
  const head = "a".repeat(40);
  const lines = [["settings.ts", 3]];
  expect(remotePiVerificationResult.safeParse({ evidence: { head, repositoryPrefix: "service/", lines } }).success).toBe(true);
  expect(remotePiVerificationResult.safeParse({ evidence: { head, repositoryPrefix: "", lines } }).success).toBe(true);
  expect(remotePiVerificationResult.safeParse({ evidence: { head, repositoryPrefix: "../service/", lines } }).success).toBe(false);
  expect(remotePiVerificationResult.safeParse({ evidence: { sourceDigest: "b".repeat(64), repositoryPrefix: "service/", lines } }).success).toBe(false);
});

it("keeps unresolved committed Pi findings on bounded verification", async () => {
  const h = harness([cand("a", { path: undefined, startLine: undefined, piSourceReview: true })], () => undefined);
  h.deps.open = vi.fn();
  const result = await runVerify(["a"], options(), h.deps);
  expect(result).toMatchObject({ failed: 1, costUsd: 0, items: [{ reason: expect.stringContaining("--source-file") }] });
  expect(h.deps.open).not.toHaveBeenCalled();
});

it("requires pinned Pi evidence for uncited findings in the admitted workbench", async () => {
  const admission = vi.spyOn(engine, "isAdmittedSmolvmWorkbench").mockReturnValue(true);
  try {
    const h = harness([cand("a", { path: undefined, startLine: undefined })], () => undefined);
    h.deps.piVerify = vi.fn(async () => undefined);
    h.deps.open = vi.fn();
    const result = await runVerify(["a"], options(), h.deps);
    expect(result).toMatchObject({ failed: 1, costUsd: 0, items: [{ reason: expect.stringContaining("--source-file") }] });
    expect(h.deps.piVerify).toHaveBeenCalledOnce();
    expect(h.deps.open).not.toHaveBeenCalled();
  } finally {
    admission.mockRestore();
  }
});

const receiptClaim = ({ id, title, category, description, path, startLine }: VerifyCandidate) =>
  ({ id, title, category, description, path, startLine });

const block = (o: unknown) => `\`\`\`json\n${JSON.stringify(o)}\n\`\`\``;
const options = (extra: Partial<VerifyOptions> = {}): VerifyOptions => ({ folder: "/work", budget: "2", perFinding: "0.3", concurrency: "1", batch: "1", maxConsecutiveFailures: "3", timeout: "60", ...extra });

function harness(candidates: VerifyCandidate[], answer: (message: string, thread: number) => string | undefined, overrides: Partial<{ missing: string[]; costs: Array<number | undefined>; error: string; setting: string; env: NodeJS.ProcessEnv }> = {}) {
  const saved = new Map<string, FindingModelVerification>();
  const suppressed: Array<[string, string]> = [];
  const messages: string[] = [];
  const errors: string[] = [];
  const caps: number[] = [];
  const models: Array<string | undefined> = [];
  const runtimes: unknown[] = [];
  let threads = 0;
  const sessions = new Map<string, string | undefined>();
  const client = { request: async (method: string, path: string, body?: { text?: string; costCeilingUsd?: number; runtime?: { model?: string } }) => {
    if (method === "POST" && path.endsWith("/sessions")) { threads++; caps.push(body!.costCeilingUsd!); models.push(body?.runtime?.model); runtimes.push(body?.runtime); return { session: { id: `t${threads}` } }; }
    if (method === "POST" && path.endsWith("/messages")) { messages.push(body!.text!); sessions.set(path.split("/")[4]!, answer(body!.text!, threads)); return {}; }
    if (method === "GET") {
      const reply = sessions.get(path.split("/")[4]!);
      return { snapshot: { session: { status: "ready" }, messages: reply ? [{ role: "assistant", content: [{ type: "text", text: reply }] }] : [], lastOutcome: overrides.error ? { error: overrides.error } : {}, usage: { inputTokens: 10, outputTokens: 5, costUsd: overrides.costs ? overrides.costs[threads - 1] : 0.1 } } };
    }
    return {};
  } };
  const deps: VerifyDeps = {
    open: async () => client as never, err: text => { errors.push(text); }, sleep: async () => {}, startConsole: async () => () => {}, out: () => {},
    loadCandidates: () => candidates,
    save: (c, record) => { saved.set(c.id, record); },
    saveAndSuppress: (c, record, note, current) => {
      if (!current()) return "source changed";
      suppressed.push([c.id, note]);
      saved.set(c.id, { ...record, applied: true });
      return undefined;
    },
    exists: (_folder, relative) => !(overrides.missing ?? []).includes(relative),
    now: () => new Date("2026-11-22T00:00:00Z"),
    env: overrides.env ?? {},
    // Never read the developer's own settings file.
    loadTriageSetting: () => overrides.setting,
  };
  return { deps, saved, suppressed, messages, caps, models, runtimes, errors };
}

const idIn = (message: string) => /"id": "([^"]+)"/.exec(message)![1]!;

it("does not dispatch a wide-context check after its session setup consumes the deadline", async () => {
  const h = harness([cand("a")], () => undefined);
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const request = vi.fn(async (_method: string, path: string) => {
    if (path === "/api/console/sessions") return { session: { id: "fixture" } };
    if (path.endsWith("/configuration")) now += 1000;
    return {};
  });
  try {
    const result = await runVerify(["a"], options({ timeout: "1" }), h.deps, { client: { request, dispose() {} } });
    expect(result).toMatchObject({ failed: 1, costUsd: 0, items: [{ reason: expect.stringContaining("timed out") }] });
    expect(request.mock.calls.map(([, path]) => path)).toEqual([
      "/api/console/sessions", "/api/console/sessions/fixture/configuration", "/api/console/sessions/fixture/delete",
    ]);
  } finally { clock.mockRestore(); }
});

it("does not record a verdict or spend from a cancelling console snapshot", async () => {
  const h = harness([cand("a")], () => undefined);
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const request = vi.fn(async (method: string, path: string) => {
    if (path === "/api/console/sessions") return { session: { id: "fixture" } };
    if (path.endsWith("/messages")) now += 1000;
    if (method === "GET") return { snapshot: { session: { status: "cancelling" },
      usage: { costUsd: 0.01, inputTokens: 10, outputTokens: 5 },
      messages: [{ role: "assistant", content: [{ type: "text", text: block({ finding: "a", verdict: "true-positive", reasoning: "Partial reply." }) }] }],
    } };
    return {};
  });
  try {
    const result = await runVerify(["a"], options({ timeout: "1" }), h.deps, { client: { request, dispose() {} } });
    expect(result).toMatchObject({ failed: 1, costUsd: null, items: [{ reason: expect.stringContaining("usage settled") }] });
    expect(h.saved.size).toBe(0);
  } finally { clock.mockRestore(); }
});

describe("bounded Pi verification", () => {
  it("does not dispatch verification when engine setup consumes the deadline", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/console/sessions") return { session: { id: "fixture" } };
      if (path.endsWith("/configuration")) now += 5000;
      return {};
    });
    try {
      const outcome = await verifyOnAttachedPi({
        client: { request, dispose() {} }, folder: "/engine/source", findings: [receiptClaim(cand("a"))],
        budget: 0.1, timeoutMs: 5000,
      });
      expect(outcome).toMatchObject({ timedOut: true, tokens: 0, costUsd: 0 });
      expect(request.mock.calls.some(([, path]) => path.endsWith("/source-review/verify"))).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it("releases the local model relay when deleting an attached verification session fails", async () => {
    const releaseLocalModel = vi.fn(async () => {});
    const dispose = vi.fn();
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/console/sessions") return { session: { id: "fixture" } };
      if (path.endsWith("/source-review/verify")) return { verification: { costUsd: 0.01, tokens: 4 } };
      if (path.endsWith("/delete")) throw new Error("Engine connection lost");
      return {};
    });
    const result = await verifyOnAttachedPi({
      client: { request, dispose, releaseLocalModel }, folder: "/engine/source", findings: [receiptClaim(cand("a"))],
      budget: 0.1, timeoutMs: 5000,
    });
    expect(result).toMatchObject({ costUsd: 0.01, tokens: 4, id: "fixture" });
    expect(releaseLocalModel).toHaveBeenCalledExactlyOnceWith("fixture");
    expect(dispose).not.toHaveBeenCalled();
  });

  it.each([false, true])("records an advisory verdict from engine-only source (directory=%s)", async directory => {
    const h = harness([cand("a")], () => undefined);
    h.deps.exists = () => false;
    h.deps.piVerify = vi.fn();
    const identity = directory ? { sourceDigest: "d".repeat(64) } : { head: "a".repeat(40) };
    const requests: string[] = [];
    const dispose = vi.fn();
    h.deps.open = async () => ({
      dispose,
      supportsCapability: async id => id === "source-review-verify-advisory-v1" || (directory && id === "source-review-verify-directory-v1"),
      async request(method, path, body) {
        requests.push(`${method} ${path}`);
        if (path === "/api/console/sessions") return { session: { id: "fixture" } };
        if (path.endsWith("/configuration")) expect(body).toEqual({ workspacePath: "/engine/source" });
        if (path.endsWith("/verify")) {
          expect((body as { allowDirectorySnapshot?: boolean }).allowDirectorySnapshot).toBe(directory || undefined);
          return { verification: {
            model: "gpt-6-luna", tokens: 15, costUsd: 0.001, evidence: { ...identity, lines: [["src/a.ts", 3]] },
            reply: block({ finding: "a", verdict: "false-positive", claim_matches_code: true, confidence: "high",
              control: "src/a.ts:2", reasoning: "Authorization is checked at src/a.ts:2." }),
          } };
        }
        return {};
      },
    });
    const config = options({ folder: "/engine/source", engineUrl: "http://engine.example", model: "gpt-6-luna", variants: true });
    const report = await runVerify([], config, h.deps);
    expect(report).toMatchObject({ verified: 1, applied: 0, costUsd: 0.001 });
    expect(h.saved.get("a")).toMatchObject({ ...(directory ? { sourceDigest: identity.sourceDigest } : { sourceHead: identity.head }), sourceScope: "finding-files", verdict: "false-positive" });
    expect(requests).toEqual(["POST /api/console/sessions", "PATCH /api/console/sessions/fixture/configuration",
      "POST /api/console/sessions/fixture/source-review/verify", "POST /api/console/sessions/fixture/delete"]);
    expect(h.deps.piVerify).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
    await expect(runVerify([], { ...config, apply: true }, h.deps)).rejects.toThrow(/advisory/);
  });

  it.each(["matched", "matched central policy", "wrong workspace", "wrong claim", "unbound", "unresolved"] as const)("reads the saved engine receipt after a lost response without replay (%s)", async mode => {
    const finding = cand("a");
    const h = harness([finding], () => undefined);
    const centralPolicyDigest = mode === "matched central policy" ? "e".repeat(64) : undefined;
    const attachedPolicyEnvelope = centralPolicyDigest ? "fixture-signed-envelope" : undefined;
    const post = vi.fn(async (_body: unknown) => { throw new Error("response lost"); });
    const get = vi.fn(async () => mode !== "unresolved" ? { state: "complete",
      ...(mode === "unbound" ? {} : {
        workspace: mode === "wrong workspace" ? "/engine/other" : "/engine/source",
        claimsDigest: verificationClaimsDigest([{ ...receiptClaim(finding), description: mode === "wrong claim" ? "Different claim" : finding.description }]),
      }),
      centralPolicyDigest,
      verification: {
      costUsd: 0.002, tokens: 15, model: "gpt-6-luna", evidence: { head: "a".repeat(40), lines: [["src/a.ts", 3]] },
      reply: block({ finding: "a", verdict: "uncertain", reasoning: "The file alone is incomplete." }),
    } } : { state: "unresolved" });
    h.deps.open = async () => ({
      dispose() {},
      supportsCapability: async () => true,
      async request(method, path, body) {
        if (path === "/api/console/sessions") return { session: { id: "fixture" } };
        if (path.endsWith("/verify")) return post(body);
        if (method === "GET" && path === "/api/console/saved/fixture/source-review/verify-status") return get();
        return {};
      },
    });
    const report = await runVerify([], options({ folder: "/engine/source", engineUrl: "http://engine.example", model: "gpt-6-luna", centralPolicyDigest, attachedPolicyEnvelope }), h.deps);
    expect(post).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledOnce();
    if (centralPolicyDigest) expect(post).toHaveBeenCalledWith(expect.objectContaining({ centralPolicyDigest, attachedPolicyEnvelope }));
    if (mode === "matched" || mode === "matched central policy") {
      expect(report).toMatchObject({ verified: 1, costUsd: 0.002 });
      expect(h.saved.get("a")).toMatchObject({ sourceHead: "a".repeat(40), sourceScope: "finding-files", verdict: "uncertain" });
    } else {
      expect(report).toMatchObject({ verified: 0, failed: 1, items: [{ reason: expect.stringContaining("receipt unavailable") }] });
      expect(h.saved.size).toBe(0);
    }
  });

  it.each([true, false])("recovers only accounting after cancelling an attached verification (settled: %s)", async settled => {
    const finding = cand("a");
    const h = harness([finding], () => undefined);
    const controller = new AbortController();
    const request = vi.fn(async (method: string, path: string) => {
      if (path === "/api/console/sessions") return { session: { id: "fixture" } };
      if (path.endsWith("/source-review/verify")) {
        controller.abort();
        throw new Error("Request aborted");
      }
      if (method === "GET" && path.endsWith("/verify-status")) return settled ? {
        state: "complete", workspace: "/engine/source", claimsDigest: verificationClaimsDigest([receiptClaim(finding)]),
        verification: { costUsd: 0.002, tokens: 15, model: "gpt-6-luna",
          evidence: { head: "a".repeat(40), lines: [["src/a.ts", 3]] },
          reply: block({ finding: "a", verdict: "uncertain", reasoning: "The file alone is incomplete." }) },
      } : { state: "unresolved" };
      return {};
    });
    h.deps.open = async () => ({ request, supportsCapability: async () => true, dispose() {} });
    const report = await runVerify([], options({ folder: "/engine/source", engineUrl: "http://engine.example",
      model: "gpt-6-luna", signal: controller.signal }), h.deps);
    expect(report).toMatchObject({ verified: 0, failed: 1,
      items: [{ reason: "Verification cancelled.", threadId: "fixture" }],
      ...(settled ? { costUsd: 0.002, tokens: 15 } : {}) });
    if (!settled) expect(report.costUsd).toBeNull();
    expect(h.saved.size).toBe(0);
    expect(request.mock.calls.filter(([, path]) => path.endsWith("/verify"))).toHaveLength(1);
    expect(request.mock.calls.filter(([method, path]) => method === "GET" && path.endsWith("/verify-status"))).toHaveLength(1);
  });

  it.each([true, false])("recovers only a receipt bound to the original findings (matches: %s)", async matches => {
    const finding = cand("a");
    const h = harness([finding], () => undefined, { setting: "small-model" });
    const head = "a".repeat(40);
    const client = {
      dispose: vi.fn(),
      supportsCapability: async () => true,
      request: vi.fn(async (method: string, path: string) => {
        expect(method).toBe("GET");
        expect(path).toBe("/api/console/saved/fixture/source-review/verify-status");
        return { state: "complete", workspace: "/engine/source",
          claimsDigest: verificationClaimsDigest([{ id: finding.id, title: finding.title, category: finding.category,
            description: matches ? finding.description : "a different claim", path: finding.path, startLine: finding.startLine }]),
          verification: { costUsd: 0.002, tokens: 15, model: "gpt-6-luna", evidence: { head, lines: [["src/a.ts", 3]] },
            reply: JSON.stringify({ finding: "a", verdict: "true-positive", reasoning: "The source confirms the claim at src/a.ts:3." }) + "\n```" },
        };
      }),
    };
    h.deps.open = async () => client;
    const report = await runVerify(["a"], options({
      folder: "/engine/source", engineUrl: "http://engine.example", engineReceipt: "fixture",
    }), h.deps);
    expect(client.request).toHaveBeenCalledOnce();
    expect(client.dispose).toHaveBeenCalledOnce();
    if (matches) {
      expect(report).toMatchObject({ verified: 1, costUsd: 0.002 });
      expect(h.saved.get("a")).toMatchObject({ verdict: "true-positive", sourceHead: head, sourceScope: "finding-files", threadId: "fixture" });
    } else {
      expect(report).toMatchObject({ verified: 0, failed: 1, items: [{ reason: expect.stringContaining("does not match") }] });
      expect(h.saved.size).toBe(0);
    }
  });

  it.each(["matched", "changed", "omitted"] as const)("recovers a policy-bound engine receipt only for the same rule (%s)", async mode => {
    const findings = [{ id: "a", title: "Retention rule", category: "policy-violation", description: "Retention exceeds the limit.",
      path: "src/a.ts", startLine: 3 }];
    const original = [{ finding: "a", id: "retention", rule: "Retain at most 14 days.", appliesTo: [] }];
    const request = vi.fn(async () => ({
      state: "complete", workspace: "/engine/source", claimsDigest: verificationClaimsDigest(findings),
      policyDigest: verificationPolicyDigest(original), verification: { costUsd: 0.002, tokens: 15 },
    }));
    const policies = mode === "omitted" ? undefined : mode === "matched" ? original
      : [{ ...original[0]!, rule: "Retain at most 31 days." }];
    const result = await recoverAttachedVerification({ client: { request } as never, sessionId: "fixture",
      folder: "/engine/source", findings, policies });
    expect(request).toHaveBeenCalledExactlyOnceWith("GET", "/api/console/saved/fixture/source-review/verify-status", undefined, undefined);
    if (mode === "matched") expect(result).toMatchObject({ costUsd: 0.002, tokens: 15 });
    else expect(result).toMatchObject({ costUsd: 0, tokens: 0, error: expect.stringContaining("does not match") });
  });

  it.each(["matched", "changed", "omitted"] as const)("binds a retained verdict to the attached central policy (%s)", async mode => {
    const findings = [{ id: "a", title: "Retention", category: "privacy", description: "Check the setting.", path: "src/a.ts" }];
    const digest = "e".repeat(64);
    const request = vi.fn(async () => ({
      state: "complete", workspace: "/engine/source", claimsDigest: verificationClaimsDigest(findings),
      centralPolicyDigest: digest, verification: { costUsd: 0.002, tokens: 15 },
    }));
    const result = await recoverAttachedVerification({ client: { request } as never, sessionId: "fixture",
      folder: "/engine/source", findings, centralPolicyDigest: mode === "matched" ? digest : mode === "changed" ? "f".repeat(64) : undefined });
    expect(request).toHaveBeenCalledOnce();
    if (mode === "matched") expect(result).toMatchObject({ costUsd: 0.002, tokens: 15 });
    else expect(result).toMatchObject({ costUsd: 0, tokens: 0, error: expect.stringContaining("does not match") });
  });

  it("keeps the source receipt and escalates a verdict whose citation is outside the snapshot", async () => {
    const h = harness([cand("a")], () => undefined);
    const sourceHead = "a".repeat(40);
    const called: Array<string | undefined> = [];
    h.deps.piVerify = async input => {
      called.push(input.model);
      return { tokens: 15, costUsd: 0.03, evidence: { head: sourceHead, lines: new Map([["src/a.ts", 3]]) },
        reply: block({ finding: "a", verdict: "false-positive", confidence: "high", claim_matches_code: true,
          control: "src/a.ts:2", reasoning: input.model === "small-model" ? "Control at src/a.ts:4." : "Control at src/a.ts:2." }) };
    };
    const report = await runVerify([], options({ model: "full-model", triageModel: "small-model" }), h.deps);
    expect(called).toEqual(["small-model", "full-model"]);
    expect(h.messages).toEqual([]);
    expect(h.saved.get("a")).toMatchObject({ verdict: "false-positive", sourceHead, sourceScope: "finding-files", model: "full-model" });
    expect(report).toMatchObject({ costUsd: 0.06, items: [{ sourceHead, sourceScope: "finding-files" }] });
  });

  it.each(["Dockerfile", "déploy config/Dockerfile"])("validates the pinned citation for %s and keeps suppression advisory", async path => {
    const h = harness([{ ...cand("a"), path }], () => undefined);
    const citation = "`" + path + ":2`";
    h.deps.piVerify = async () => ({
      tokens: 15, costUsd: 0.03, evidence: { head: "a".repeat(40), lines: new Map([[path, 2]]) },
      reply: block({ finding: "a", verdict: "false-positive", confidence: "high", claim_matches_code: true,
        control: citation, reasoning: citation + " sets a non-root image user." }),
    });
    const report = await runVerify([], options({ apply: true }), h.deps);
    expect(h.saved.get("a")).toMatchObject({ verdict: "false-positive", sourceScope: "finding-files" });
    expect(h.suppressed).toHaveLength(0);
    expect(report.applied).toBe(0);
  });

  it.each([52, 81])("validates line %s against what the excerpt actually supplied", async line => {
    const h = harness([cand("a")], () => undefined);
    h.deps.piVerify = async () => ({
      tokens: 15, costUsd: 0.03, evidence: { head: "a".repeat(40), lines: new Map([["src/a.ts", 100]]),
        excerpts: new Map([["src/a.ts", [[49, 73]]]]) },
      reply: block({ finding: "a", verdict: "false-positive", confidence: "high", claim_matches_code: true,
        control: `src/a.ts:${line}`, reasoning: `Control at src/a.ts:${line}.` }),
    });
    await runVerify([], options(), h.deps);
    expect(h.saved.get("a")).toMatchObject({ verdict: line === 52 ? "false-positive" : "uncertain", sourceScope: "finding-excerpts" });
  });

  it("uses the pinned provider default and records the model resolved by Pi", async () => {
    const h = harness([cand("a")], () => undefined, { env: { ZERO_SELECTED_PROVIDER: "anthropic" } });
    h.deps.piVerify = async ({ model }) => {
      expect(model).toBeUndefined();
      return { model: "claude-fixture", costUsd: 0.02, tokens: 20,
        reply: block({ finding: "a", verdict: "uncertain", reasoning: "The caller is outside the cited file." }) };
    };
    await runVerify([], options(), h.deps);
    expect(h.messages).toEqual([]);
    expect(h.saved.get("a")).toMatchObject({ model: "claude-fixture" });
  });

  it("keeps explicit local provider and reasoning settings in bounded verification", async () => {
    const h = harness([cand("a")], () => undefined);
    h.deps.piVerify = async input => {
      expect(input).toMatchObject({ model: "gpt-6-luna", provider: "openai", reasoning: "low" });
      return { model: "gpt-6-luna", costUsd: 0.02, tokens: 20, reply: block({ finding: "a", verdict: "uncertain", reasoning: "More context is needed." }) };
    };
    await runVerify([], options({ model: "gpt-6-luna", provider: "openai", reasoning: "low" }), h.deps);
    expect(h.messages).toEqual([]);
    expect(h.saved.get("a")).toMatchObject({ verdict: "uncertain" });
  });

  it("keeps explicit reasoning on Pi when the bounded source route is unavailable", async () => {
    const h = harness([cand("a")], () => undefined);
    h.deps.piVerify = async () => undefined;
    const report = await runVerify([], options({ provider: "openai", reasoning: "low" }), h.deps);
    expect(report).toMatchObject({ costUsd: 0, items: [{ result: "failed", reason: expect.stringContaining("requires bounded Pi verification") }] });
    expect(h.messages).toEqual([]);
    expect(h.saved.size).toBe(0);
  });

  it("keeps the verification settings when a console client owns execution", async () => {
    const h = harness([cand("a")], () => block({ finding: "a", verdict: "uncertain", reasoning: "More context is needed." }));
    h.deps.piVerify = async () => { throw new Error("Local inference must not replace the preset console client"); };
    const client = await h.deps.open({});
    await runVerify([], options({ model: "gpt-6-luna", provider: "openai", reasoning: "low" }), h.deps, { client });
    expect(h.runtimes).toEqual([{ model: "gpt-6-luna", providerId: "openai", reasoningEffort: "low" }]);
    expect(h.saved.get("a")).toMatchObject({ verdict: "uncertain" });
  });

  it("stops queued Pi verification and preserves unknown spend after cancellation", async () => {
    const h = harness([cand("a"), cand("b")], () => undefined);
    const controller = new AbortController();
    let calls = 0;
    h.deps.piVerify = async ({ signal }) => {
      calls++;
      expect(signal).toBe(controller.signal);
      controller.abort();
      return { costUnknown: true, error: "no usage receipt" };
    };
    const report = await runVerify([], options({ signal: controller.signal, batch: "1", concurrency: "1" }), h.deps);
    expect(report).toMatchObject({ costUsd: null, stoppedReason: "verification interrupted",
      items: [{ result: "failed", reason: "Verification cancelled." }, { result: "skipped" }] });
    expect(calls).toBe(1);
    expect(h.messages).toEqual([]);
    expect(h.saved.size).toBe(0);
  });

  it("does not replay or launch subsequent paid verification after unknown Pi spend", async () => {
    const h = harness([cand("a"), cand("b")], () => undefined);
    let calls = 0;
    h.deps.piVerify = async () => { calls++; return { costUnknown: true, error: "no usage receipt" }; };
    const report = await runVerify([], options({ model: "full-model" }), h.deps);
    expect(calls).toBe(1);
    expect(h.messages).toEqual([]);
    expect(h.saved.size).toBe(0);
    expect(report).toMatchObject({ costUsd: null, failed: 1, skipped: 1 });
  });
});

describe("runVerify triage-model escalate", () => {
  it("keeps a clear small-model verdict without calling the full model", async () => {
    const h = harness([cand("a")], m => block({
      finding: idIn(m), verdict: "true-positive", confidence: "high", claim_matches_code: true,
      reasoning: "src/a.ts:3 reads the request body into a sink.",
    }));
    await runVerify([], options({ model: "full-model", triageModel: "small-model" }), h.deps);
    expect(h.models).toEqual(["small-model"]);
    expect(h.saved.get("a")).toMatchObject({ verdict: "true-positive", confidence: "high", model: "small-model" });
  });

  it("escalates an unclear small-model verdict to the full model", async () => {
    const h = harness([cand("a")], (_m, thread) => {
      if (thread === 1) return block({ finding: "a", verdict: "uncertain", reasoning: "not sure about src/a.ts:3.", confidence: "low" });
      return block({
        finding: "a", verdict: "false-positive", confidence: "high", claim_matches_code: true,
        control: "src/guard.ts:9", reasoning: "Blocked by the guard at src/guard.ts:9.",
      });
    });
    await runVerify([], options({ model: "full-model", triageModel: "small-model", budget: "2", perFinding: "0.3" }), h.deps);
    expect(h.models).toEqual(["small-model", "full-model"]);
    expect(h.saved.get("a")).toMatchObject({ verdict: "false-positive", confidence: "high", model: "full-model" });
  });

  it("does not enable a small-model pass when no triage model is configured", async () => {
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }));
    await runVerify([], options({ model: "full-model" }), h.deps);
    expect(h.models).toEqual(["full-model"]);
  });

  it("uses the triageModel setting when no flag is given", async () => {
    const h = harness([cand("a")], m => block({
      finding: idIn(m), verdict: "true-positive", confidence: "high", claim_matches_code: true, reasoning: "src/a.ts:3 reaches a sink.",
    }), { setting: "setting-model" });
    await runVerify([], options({ model: "full-model" }), h.deps);
    expect(h.models).toEqual(["setting-model"]);
    expect(h.saved.get("a")).toMatchObject({ model: "setting-model" });
  });

  it("lets the flag win over the setting", async () => {
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "true-positive", confidence: "high", claim_matches_code: true, reasoning: "src/a.ts:3." }), { setting: "setting-model" });
    await runVerify([], options({ model: "full-model", triageModel: "flag-model" }), h.deps);
    expect(h.models).toEqual(["flag-model"]);
  });

  it("keeps the unclear small-model answer, never escalating or marking it verified, when the budget left is too small", async () => {
    const h = harness([cand("a")], () => block({ finding: "a", verdict: "uncertain", confidence: "low", reasoning: "cannot tell from src/a.ts:3." }), { costs: [0.295] });
    const report = await runVerify([], options({ model: "full-model", triageModel: "small-model", budget: "0.3", perFinding: "0.3" }), h.deps);
    expect(h.models).toEqual(["small-model"]);
    expect(h.saved.get("a")).toMatchObject({ verdict: "uncertain", model: "small-model" });
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({ verdict: "uncertain" });
  });

  it("does not turn a low-confidence small-model verdict into a confident one when escalation is out of budget", async () => {
    const h = harness([cand("a")], () => block({ finding: "a", verdict: "false-positive", confidence: "low", reasoning: "maybe guarded at src/a.ts:3." }), { costs: [0.295] });
    await runVerify([], options({ model: "full-model", triageModel: "small-model", budget: "0.3", perFinding: "0.3" }), h.deps);
    expect(h.models).toEqual(["small-model"]);
    expect(h.saved.get("a")).toMatchObject({ verdict: "false-positive", confidence: "low", model: "small-model" });
    expect(h.suppressed).toEqual([]);
  });

  it("prints one line naming the provider when the cheap model belongs to another provider", async () => {
    const env = { Z_AI_API_KEY: "x", OPENAI_API_KEY: "x" };
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "true-positive", confidence: "high", claim_matches_code: true, reasoning: "src/a.ts:3." }), { env });
    await runVerify([], options({ model: "gpt-5.5", triageModel: "glm-5.2" }), h.deps);
    const lines = h.errors.filter(line => line.startsWith("cheap pass:"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("z-ai");
    expect(lines[0]).toContain("glm-5.2");
  });

  it("prints no provider line when both passes use the same provider", async () => {
    const env = { OPENAI_API_KEY: "x" };
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "true-positive", confidence: "high", claim_matches_code: true, reasoning: "src/a.ts:3." }), { env });
    await runVerify([], options({ model: "gpt-5.5", triageModel: "gpt-5.4-mini" }), h.deps);
    expect(h.errors.filter(line => line.startsWith("cheap pass:"))).toEqual([]);
  });
});

describe("runVerify confidence and claim match", () => {
  it("saves confidence and claimMatchesCode from the reply, and leaves them off when the reply has none", async () => {
    const h = harness([cand("a"), cand("b")], m => {
      const id = idIn(m);
      return id === "a"
        ? block({ finding: id, verdict: "true-positive", reasoning: "src/a.ts:3 reads a request parameter, not a header.", confidence: "medium", claim_matches_code: false })
        : block({ finding: id, verdict: "uncertain", reasoning: "r" });
    });
    await runVerify([], options(), h.deps);
    expect(h.saved.get("a")).toMatchObject({ confidence: "medium", claimMatchesCode: false });
    expect(h.saved.get("b")).not.toHaveProperty("confidence");
    expect(h.saved.get("b")).not.toHaveProperty("claimMatchesCode");
  });

  it("shows the signal in findings show and nothing for an old verdict", () => {
    expect(verificationJudgment({ confidence: "low", claimMatchesCode: false })).toBe(", low confidence, the finding's claim does not match the code");
    expect(verificationJudgment({ confidence: "high", claimMatchesCode: true })).toBe(", high confidence");
    expect(verificationJudgment({})).toBe("");
  });
});

describe("runVerify", () => {
  it("keeps going when a receipt is missing, counting that thread at its ceiling", async () => {
    const h = harness([cand("a"), cand("b"), cand("c")], m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }), { costs: [undefined, 0.1, 0.1] });
    const report = await runVerify([], options({ budget: "1", perFinding: "0.3" }), h.deps);
    expect(h.caps).toHaveLength(3);
    expect(report.stoppedReason).toBeUndefined();
    expect(report.unpricedThreads).toBe(1);
    expect(report.costUsd).toBeCloseTo(0.5);
    expect(renderVerifyReport(report)).toMatch(/upper bound: 1 thread returned no cost receipt/);
  });

  it("still enforces the budget when every receipt is missing", async () => {
    const h = harness([cand("a"), cand("b"), cand("c"), cand("d")], m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }), { costs: [undefined, undefined, undefined, undefined] });
    const report = await runVerify([], options({ budget: "0.6", perFinding: "0.3" }), h.deps);
    expect(h.caps).toHaveLength(2);
    expect(report.costUsd).toBeCloseTo(0.6);
    expect(report.stoppedReason).toBeDefined();
  });

  it.each([false, true])("bounds variant hunts by the global remaining receipt budget (unknown=%s)", async unknown => {
    const h = harness([cand("a"), cand("b")], m => m.includes("<seed>") ? block({ variants: [] }) : block({ finding: idIn(m), verdict: "true-positive", reasoning: "Unsafe sink src/a.ts:3.", root_cause: { bug_class: "x", unsafe_pattern: { sink: "db.query", source: "id" }, missing_guard: "binding", design_origin: "helper" } }), { costs: [0.1, 0.1, unknown ? undefined : 0.3] });
    h.deps.variants = { variantsOf: () => [], saveRootCause: () => {}, saveVariant: () => "new", markFixedPendingMerge: () => {} };
    const client = await h.deps.open({});
    const report = await runVerify([], options({ budget: "0.5", model: "gpt-6-luna", provider: "openai", reasoning: "low" }), h.deps, { client });
    expect(h.runtimes).toEqual(Array(3).fill({ model: "gpt-6-luna", providerId: "openai", reasoningEffort: "low" }));
    expect(h.caps).toHaveLength(3);
    expect(h.caps[2]).toBeCloseTo(0.3);
    expect(report.costUsd).toBeCloseTo(0.5);
    expect(report.tokens).toBe(45);
    expect(report.items[1]!.variants!.error).toMatch(/budget exhausted/);
  });

  it("finds findings by the scan id the report prints, not only by the thread id", async () => {
    const h = harness([cand("a", { scanId: "thread-1", ledgerScan: "scan-ac0ea6f6" }), cand("b", { scanId: "thread-2", ledgerScan: "scan-ffffffff" })], m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }));
    const byLedger = await runVerify([], options({ scan: "scan-ac0e", dryRun: true }), h.deps);
    expect(byLedger.items.map(i => i.finding)).toEqual(["a"]);
    const byThread = await runVerify([], options({ scan: "thread-2", dryRun: true }), h.deps);
    expect(byThread.items.map(i => i.finding)).toEqual(["b"]);
  });

  it("stores a verdict per finding by id and leaves severity and status alone", async () => {
    const h = harness([cand("a"), cand("b", { path: "src/b.ts" })], m => block({ finding: idIn(m), verdict: "true-positive", severity: "low", reasoning: "Attack built through a.ts:3." }));
    const report = await runVerify([], options(), h.deps);
    expect(report.counts["true-positive"]).toBe(2);
    expect(h.saved.get("a")).toMatchObject({ verdict: "true-positive", advisorySeverity: "low", threadId: "t1" });
    expect(h.suppressed).toEqual([]);
    expect(report.items[0]!.severity).toBe("high");
  });

  it("does not put earlier reasoning or severity in the prompt", async () => {
    const h = harness([cand("a", { description: "claim text" })], m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }));
    await runVerify([], options(), h.deps);
    expect(h.messages[0]).toContain("claim text");
    expect(h.messages[0]).not.toMatch(/"severity"/);
  });

  it("records uncertain with a reason when no verdict comes back, and never matches by title", async () => {
    const h = harness([cand("a")], () => `Title a is fine.\n${block({ finding: "other", verdict: "false-positive", reasoning: "r" })}`);
    const report = await runVerify([], options(), h.deps);
    expect(h.saved.get("a")).toMatchObject({ verdict: "uncertain", reasoning: "no verdict returned" });
    expect(report.items[0]!.verdict).toBe("uncertain");
  });

  it.each(["console", "Pi timeout", "Pi budget"] as const)("discards valid-looking partial verdicts after %s failure", async mode => {
    const reply = block({ finding: "a", verdict: "false-positive", reasoning: "The cited control blocks the claim.", control: "app.ts:1", confidence: "high", claimMatchesCode: true });
    const h = harness([cand("a")], () => reply, { error: "Provider interrupted the response." });
    if (mode !== "console") h.deps.piVerify = async () => ({
      reply, tokens: 15, costUsd: 0.1, timedOut: mode === "Pi timeout", budgetExhausted: mode === "Pi budget",
    });
    const report = await runVerify([], options({ apply: true }), h.deps);
    expect(report).toMatchObject({ failed: 1, applied: 0, costUsd: 0.1, tokens: 15 });
    expect(h.saved.size).toBe(0);
    expect(h.suppressed).toEqual([]);
  });

  it("stores nothing when the thread gives no answer, so a rerun tries again", async () => {
    const h = harness([cand("a")], () => undefined);
    const report = await runVerify([], options(), h.deps);
    expect(h.saved.size).toBe(0);
    expect(report.failed).toBe(1);
  });

  it("reports a provider refusal as a refusal record on the item, with the not-clean message", async () => {
    const error = "Provider refusal: chatgpt-codex, model gpt-6.1-sol declined the request (error code cyber_policy on a failed response). cyber_policy: request refused";
    const h = harness([cand("a")], () => undefined, { error });
    const report = await runVerify([], options(), h.deps);
    expect(h.saved.size).toBe(0);
    expect(report.items[0]).toMatchObject({ result: "failed", refusal: { provider: "chatgpt-codex", model: "gpt-6.1-sol", signal: "openai_cyber_policy" } });
    expect(report.items[0]!.reason).toContain("no findings does not mean the code is clean");
    const other = await runVerify([], options(), harness([cand("a")], () => undefined, { error: "OpenAI API error 503: overloaded" }).deps);
    expect(other.items[0]!.refusal).toBeUndefined();
  });

  it("skips verified, suppressed, fixed and false-positive findings unless forced", async () => {
    const verified: FindingModelVerification = { verdict: "fixed", reasoning: "r", verifiedAt: "x" };
    const rows = [cand("a", { verification: verified }), cand("b", { triage: "suppressed" }), cand("c", { status: "fixed" }), cand("d", { status: "false-positive" }), cand("e")];
    const h = harness(rows, m => block({ finding: idIn(m), verdict: "true-positive", reasoning: "r" }));
    const report = await runVerify([], options(), h.deps);
    expect(h.saved.size).toBe(1);
    expect(report.items.find(i => i.finding === "a")).toMatchObject({ result: "skipped" });
    const forced = harness(rows, m => block({ finding: idIn(m), verdict: "true-positive", reasoning: "r" }));
    await runVerify(["a"], options({ force: true }), forced.deps);
    expect(forced.saved.has("a")).toBe(true);
  });

  it("selects by id prefix and by filters", async () => {
    const rows = [cand("abc123", { severity: "low" }), cand("abd456", { severity: "high" })];
    const h = harness(rows, m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }));
    await runVerify([], options({ severity: "high" }), h.deps);
    expect([...h.saved.keys()]).toEqual(["abd456"]);
    await expect(runVerify(["ab"], options(), h.deps)).rejects.toThrow(/ambiguous/);
    await expect(runVerify(["zzz"], options(), h.deps)).rejects.toThrow(/not found/);
  });

  it("skips findings whose file is not in the folder", async () => {
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }), { missing: ["src/a.ts"] });
    const report = await runVerify([], options(), h.deps);
    expect(h.saved.size).toBe(0);
    expect(report.items[0]!.reason).toMatch(/--folder/);
  });

  it("does not change status without --apply", async () => {
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "false-positive", control: "src/guard.ts:9", reasoning: "Blocked by the guard at src/guard.ts:9." }));
    const report = await runVerify([], options(), h.deps);
    expect(h.suppressed).toEqual([]);
    expect(report.applied).toBe(0);
  });

  it("with --apply suppresses only a false-positive that cites a control", async () => {
    const h = harness([cand("a", { severity: "medium" }), cand("b", { path: "src/b.ts", severity: "medium" }), cand("c", { path: "src/c.ts", severity: "medium" })], m => {
      const id = idIn(m);
      if (id === "a") return block({ finding: id, verdict: "false-positive", confidence: "high", claim_matches_code: true, control: "src/guard.ts:9", reasoning: "Blocked by the guard at src/guard.ts:9. More text." });
      if (id === "b") return block({ finding: id, verdict: "false-positive", confidence: "high", claim_matches_code: true, reasoning: "Looks safe." });
      return block({ finding: id, verdict: "true-positive", reasoning: "Real at c.ts:1." });
    });
    h.deps.piVerify = async ({ findings, apply }) => {
      if (!apply || findings[0]?.id !== "a") return undefined;
      return { tokens: 10, costUsd: 0.01, evidence: { head: "b".repeat(40), lines: new Map([["src/guard.ts", 9]]), applyCurrent: () => true },
        reply: block({ finding: "a", verdict: "false-positive", confidence: "high", claim_matches_code: true,
          control: "src/guard.ts:9", reasoning: "Blocked by the guard at src/guard.ts:9. More text." }) };
    };
    const report = await runVerify([], options({ apply: true }), h.deps);
    expect(h.suppressed).toEqual([["a", "False positive (model-verified): Blocked by the guard at src/guard.ts:9."]]);
    expect(h.saved.get("a")!.applied).toBe(true);
    expect(report.items.find(i => i.finding === "b")!.applyRefused).toMatch(/no control/);
    expect(report.applied).toBe(1);
    expect(renderVerifyReport(report)).toContain("1 finding rejected by verification (see `0security findings list --rejected`)");
  });

  it("saves unsupported source advice without suppressing from an unpinned verdict", async () => {
    const h = harness([cand("a", { severity: "medium" })], m => block({ finding: idIn(m), verdict: "false-positive", confidence: "high",
      claim_matches_code: true, control: "src/guard.ts:9", reasoning: "Control at src/guard.ts:9." }));
    h.deps.piVerify = async () => undefined;
    const report = await runVerify([], options({ apply: true }), h.deps);
    expect(h.saved.get("a")).toMatchObject({ verdict: "false-positive" });
    expect(report.items[0]?.applyRefused).toMatch(/no complete pinned source/);
    expect(h.suppressed).toEqual([]);
  });

  it("states no rejection line when --apply rejected nothing", async () => {
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "true-positive", reasoning: "Real at a.ts:1." }));
    expect(renderVerifyReport(await runVerify([], options({ apply: true }), h.deps))).not.toContain("rejected by verification");
  });

  it("with --apply never suppresses on a confidence below high, a missing confidence or a claim that does not match the code", async () => {
    const answers: Record<string, object> = {
      low: { confidence: "low", claim_matches_code: true },
      medium: { confidence: "medium", claim_matches_code: true },
      none: { claim_matches_code: true },
      mismatch: { confidence: "high", claim_matches_code: false },
      unsaid: { confidence: "high" },
      junk: { confidence: "certain", claim_matches_code: "maybe" },
    };
    const h = harness(Object.keys(answers).map(id => cand(id, { severity: "medium" })), m => block({ finding: idIn(m), verdict: "false-positive", control: "src/guard.ts:9", reasoning: "Blocked by the guard at src/guard.ts:9.", ...answers[idIn(m)] }));
    const report = await runVerify([], options({ apply: true }), h.deps);
    expect(h.suppressed).toEqual([]);
    expect(report.applied).toBe(0);
    const refusal = (id: string) => report.items.find(i => i.finding === id)!.applyRefused;
    expect(refusal("low")).toMatch(/confidence is low/);
    expect(refusal("medium")).toMatch(/confidence is medium/);
    expect(refusal("none")).toMatch(/not given/);
    expect(refusal("mismatch")).toMatch(/does not match the code/);
    expect(refusal("unsaid")).toMatch(/did not say/);
    expect(refusal("junk")).toMatch(/not given/);
    expect(h.saved.get("mismatch")).toMatchObject({ confidence: "high", claimMatchesCode: false });
    expect(h.saved.get("junk")).not.toHaveProperty("confidence");
    expect(h.saved.get("junk")).not.toHaveProperty("claimMatchesCode");
    expect(report.items.find(i => i.finding === "mismatch")).toMatchObject({ confidence: "high", claimMatchesCode: false });
  });

  it("records confidence and the claim flag on a true-positive and shows them in the text report", async () => {
    const h = harness([cand("a")], m => block({ finding: idIn(m), verdict: "true-positive", confidence: "medium", claim_matches_code: false, reasoning: "The code requests SHA-1 at src/a.ts:3, not MD5." }));
    const report = await runVerify([], options(), h.deps);
    expect(h.saved.get("a")).toMatchObject({ verdict: "true-positive", confidence: "medium", claimMatchesCode: false });
    expect(renderVerifyReport(report)).toMatch(/medium confidence; claim does not match the code/);
  });

  it("with --apply never suppresses a critical or high finding, whatever the verdict says", async () => {
    const h = harness([cand("a", { severity: "high" }), cand("b", { path: "src/b.ts", severity: "critical" })], m => block({ finding: idIn(m), confidence: "high", claim_matches_code: true, verdict: "false-positive", control: "src/guard.ts:9", reasoning: "Blocked by the guard at src/guard.ts:9." }));
    const report = await runVerify([], options({ apply: true }), h.deps);
    expect(h.suppressed).toEqual([]);
    expect(report.applied).toBe(0);
    expect(report.items.every(i => /a person decides/.test(i.applyRefused ?? ""))).toBe(true);
  });

  it("stops after consecutive threads without a verdict", async () => {
    const rows = ["a", "b", "c", "d", "e"].map(id => cand(id, { path: `src/${id}.ts` }));
    const h = harness(rows, () => "no block here");
    const report = await runVerify([], options({ maxConsecutiveFailures: "2" }), h.deps);
    expect(report.stoppedReason).toMatch(/2 checks in a row/);
    expect(report.items.filter(i => i.result === "skipped")).toHaveLength(3);
  });

  it("stops when the total budget is spent", async () => {
    const rows = ["a", "b", "c"].map(id => cand(id, { path: `src/${id}.ts` }));
    const h = harness(rows, m => block({ finding: idIn(m), verdict: "uncertain", reasoning: "r" }));
    const report = await runVerify([], options({ budget: "0.15", perFinding: "0.1" }), h.deps);
    expect(report.stoppedReason).toMatch(/budget/);
    expect(report.verified).toBeLessThan(3);
  });

  it("batches findings of one file and resolves duplicate-of inside the batch", async () => {
    const h = harness([cand("a"), cand("b")], m => {
      return [block({ finding: "a", verdict: "true-positive", reasoning: "r a.ts:3" }), block({ finding: "b", verdict: "duplicate-of a", reasoning: "same" })].join("\n");
    });
    const report = await runVerify([], options({ batch: "2" }), h.deps);
    expect(h.messages).toHaveLength(1);
    expect(h.saved.get("b")).toMatchObject({ verdict: "duplicate", duplicateOf: "a" });
    expect(report.counts.duplicate).toBe(1);
  });

  it("changes nothing on a dry run", async () => {
    const h = harness([cand("a")], () => undefined);
    const report = await runVerify([], options({ dryRun: true }), h.deps);
    expect(report.items[0]!.result).toBe("planned");
    expect(h.messages).toHaveLength(0);
  });

  it("rejects bad numbers", async () => {
    const h = harness([], () => undefined);
    await expect(runVerify([], options({ concurrency: "4" }), h.deps)).rejects.toThrow(/--concurrency/);
    await expect(runVerify([], options({ budget: "0" }), h.deps)).rejects.toThrow(/--budget/);
  });
});

describe("finding verification display", () => {
  it("reads the stored column and words the verdict", async () => {
    const { rowVerification, verificationPhrase } = await import("../../finding-verification.js");
    const stored = JSON.stringify({ verdict: "false-positive", reasoning: "r", verifiedAt: "x" });
    expect(verificationPhrase(rowVerification({ modelVerification: stored }))).toBe("verified: likely false positive");
    expect(rowVerification({ modelVerification: "garbage" })).toBeUndefined();
    expect(rowVerification({ modelVerification: null })).toBeUndefined();
    expect(verificationPhrase(undefined)).toBeUndefined();
  });

  it("reads verified policy provenance from either representation of a finding row", async () => {
    const { rowVerification } = await import("../../finding-verification.js");
    const modelVerification = { verdict: "true-positive", reasoning: "r", verifiedAt: "x",
      sourceHead: "a".repeat(40), sourceScope: "finding-files", policyDigest: "b".repeat(64) };
    expect(rowVerification({ modelVerification })).toEqual(modelVerification);
    expect(rowVerification({ modelVerification: JSON.stringify(modelVerification) })).toEqual(modelVerification);
    expect(rowVerification({ modelVerification: { ...modelVerification, policyDigest: "invalid" } })).not.toHaveProperty("policyDigest");
  });

  it("says when a false-positive verdict is shaky, and reads old and new records alike", async () => {
    const { rowVerification, verificationPhrase } = await import("../../finding-verification.js");
    const read = (extra: object) => verificationPhrase(rowVerification({ modelVerification: JSON.stringify({ verdict: "false-positive", reasoning: "r", verifiedAt: "x", ...extra }) }));
    expect(read({ confidence: "high", claimMatchesCode: true })).toBe("verified: likely false positive");
    expect(read({ confidence: "low" })).toBe("verified: likely false positive (low confidence)");
    expect(read({ confidence: "high", claimMatchesCode: false })).toMatch(/claim does not match the code/);
  });
});

describe("helpers", () => {
  it("groups by file only when asked", () => {
    expect(groupFindings([cand("a"), cand("b"), cand("c")], 1)).toHaveLength(3);
    expect(groupFindings([cand("a"), cand("b"), cand("c")], 2).map(g => g.length)).toEqual([2, 1]);
  });
  it("takes the first sentence", () => {
    expect(firstSentence("One thing. Two things.")).toBe("One thing.");
    expect(firstSentence("no stop")).toBe("no stop");
  });
  it("refuses to apply on a missing control file", () => {
    const record = { verdict: "false-positive" as const, reasoning: "see x.ts:1", control: "x.ts:1", confidence: "high" as const, claimMatchesCode: true };
    expect(applyRefusal({ severity: "low" }, record, "/w", () => false)).toMatch(/not in the folder/);
    expect(applyRefusal({ severity: "low" }, record, "/w", () => true)).toBeUndefined();
    expect(applyRefusal({ severity: "medium", variantOf: "parent" }, record, "/w", () => true)).toMatch(/variant found by a hunt/);
  });
});

describe("verify run metrics", () => {
  it("records counts and finding ids once per run, and nothing for a dry run", async () => {
    const h = harness([cand("a"), cand("b", { path: "src/b.ts" })], m => block({ finding: idIn(m), verdict: "true-positive", reasoning: "Attack built through a.ts:3." }));
    const rows: unknown[] = [];
    const deps = { ...h.deps, gitRemote: async (folder: string) => vkey(folder) === "/work" ? "https://github.com/owner/example.git" : undefined, metrics: (row: unknown) => { rows.push(row); } };
    await runVerify([], options({ model: "m1" }), deps);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: "verify", model: "m1", budgetUsd: 2, findingsAttempted: 2, findingsProposed: 2, findingsConfirmed: 2, checksPassed: null, status: "ok", findingIds: ["a", "b"] });
    expect(rows[0]).toHaveProperty("repositoryId", expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(JSON.stringify(rows[0])).not.toContain("owner/example");
    expect(JSON.stringify(rows[0])).not.toContain("Title a");
    await runVerify([], options({ dryRun: true, force: true }), deps);
    expect(rows).toHaveLength(1);
  });

  it("counts only true-positive verdicts as confirmed", async () => {
    const h = harness([cand("a"), cand("b", { path: "src/b.ts" })], m => block({ finding: idIn(m), verdict: idIn(m) === "a" ? "true-positive" : "false-positive", reasoning: "Checked a.ts:3." }));
    const rows: unknown[] = [];
    await runVerify([], options({ model: "m1" }), {
      ...h.deps, gitRemote: async () => { throw new Error("missing origin"); }, metrics: (row: unknown) => { rows.push(row); },
    });
    expect(rows[0]).not.toHaveProperty("repositoryId");
    expect(rows[0]).toMatchObject({ findingsProposed: 2, findingsConfirmed: 1 });
  });

  it("is absent when no thread ran", () => {
    const report = { folder: "/w", dryRun: false, selected: 0, verified: 0, failed: 0, skipped: 0, counts: {}, applied: 0, costUsd: 0, items: [] } as never;
    expect(verifyMetric(report, { budget: "2" }, 0, 0)).toBeUndefined();
  });
});
