import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { buildCodeInsights, planRequests, postCodeInsights, readInsightFindings, readScanState, scanCompletion, type FetchLike, type InsightFinding } from "./code-insights.js";
import { runBitbucketUpload, runUpload, type UploadDeps } from "./commands/findings-upload.js";

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/code-insights/${name}`, import.meta.url), "utf8");
const SHA = "a".repeat(40);
const target = { owner: "acme", repo: "app", commit: SHA, baseUrl: "https://bitbucket.example.com/" };
const finding = (over: Partial<InsightFinding> = {}): InsightFinding => ({ ruleId: "r", severity: "low", title: "t", path: "f.py", line: 1, cwe: "CWE-1", description: "d", ...over });

describe("Code Insights for records that are not findings and findings without a place", () => {
  const document = JSON.stringify({ findings: [
    { category: "injection", severity: "high", title: "SQL injection", description: "d", status: "discovered", location: { path: "a.py", startLine: 3 } },
    { category: "broken-access-control", severity: "medium", title: "No confirmed security issue in scoped chatbot UI units", description: "Review found nothing.", status: "false-positive" },
    { category: "misconfiguration", severity: "low", title: "Debug mode is on in the deployment", description: "d", status: "discovered" },
    { category: "xss", severity: "high", title: "Dismissed with a place", description: "d", status: "false-positive", location: { path: "b.py", startLine: 9 } },
    { category: "ssrf", severity: "high", title: "No vulnerability disclosure policy", description: "d", status: "discovered" },
    { category: "xss", severity: "low", title: "Whole file, no line", description: "d", status: "discovered", location: { path: "c.py" } },
  ] });
  it("never counts or annotates a dismissed record, and keeps a real finding titled like a null result", () => {
    const items = readInsightFindings(document);
    expect(items.filter(item => !item.dismissed).map(item => item.title)).toEqual(["SQL injection", "Debug mode is on in the deployment", "No vulnerability disclosure policy", "Whole file, no line"]);
    expect(buildCodeInsights(items, "bitbucket-dc")).toMatchObject({ total: 4, unlocatedFindings: 3, totals: { total: 4, dismissed: 2, merged: 0, unlocated: 3 } });
    // Also when the record reaches the builder directly.
    const direct = buildCodeInsights([finding({ title: "Nothing here", verdict: "false-positive, confidence 90%" }), finding({ title: "Real", path: "b.py" })], "bitbucket-cloud");
    expect(direct.total).toBe(1);
  });
  it("keeps a finding without a file or without a line in the summary but out of the annotations, on both platforms", () => {
    const items = readInsightFindings(document);
    for (const platform of ["bitbucket-cloud", "bitbucket-dc"] as const) {
      const payload = buildCodeInsights(items, platform);
      expect(payload).toMatchObject({ total: 4, emitted: 1, dropped: 0 });
      const annotations = payload.batches.flatMap(batch => (Array.isArray(batch) ? batch : (batch as { annotations: unknown[] }).annotations)) as Array<Record<string, unknown>>;
      expect(annotations).toHaveLength(1);
      expect(annotations.every(annotation => typeof annotation["path"] === "string" && Number(annotation["line"]) >= 1)).toBe(true);
      const data = (payload.report["data"] as Array<{ title: string; value: number }>);
      expect(data.find(item => item.title === "Findings")!.value).toBe(4);
      expect(data.find(item => item.title === "Without a location")!.value).toBe(3);
      expect(String(payload.report["details"])).toContain("no file and line");
      expect(annotations.some(annotation => annotation["path"] === "c.py")).toBe(false);
    }
  });
});

describe("Code Insights payloads", () => {
  const findings = readInsightFindings(fixture("scan.json"));

  it("matches the recorded Bitbucket Cloud request shape", () => {
    const payload = buildCodeInsights(findings, "bitbucket-cloud");
    expect({ payload, requests: planRequests(payload, target) }).toEqual(JSON.parse(fixture("cloud.json")));
  });

  it("matches the recorded Data Center request shape", () => {
    const payload = buildCodeInsights(findings, "bitbucket-dc");
    expect({ payload, requests: planRequests(payload, target) }).toEqual(JSON.parse(fixture("data-center.json")));
  });

  it("carries rule id, CWE, verdict, rationale and fix guidance, and states the scan's totals without deduplicating again", () => {
    expect(findings).toHaveLength(4);
    const annotations = (buildCodeInsights(findings, "bitbucket-cloud").batches[0] as Array<Record<string, string>>);
    expect(annotations).toHaveLength(3);
    const sql = annotations[0]!;
    expect(sql).toMatchObject({ severity: "CRITICAL", path: "app/db.py", line: 12, annotation_type: "VULNERABILITY" });
    for (const text of ["Rule: injection", "CWE: CWE-89", "Verdict: verified, confidence 92%", "Rationale: Any unauthenticated", "Fix: Suggested replacement"]) expect(sql.details).toContain(text);
  });

  it("reads the fix explanation, puts it first in the fix text and keeps it inside the length caps", () => {
    const document = JSON.stringify({ findings: [{ category: "injection", severity: "high", title: "t", description: "d", location: { path: "a.py", startLine: 3 }, suggestedFix: { replacement: "run(q, [n])", explanation: "Bind n as a parameter so it is never read as SQL." } }] });
    const [item] = readInsightFindings(document);
    expect(item!.fixExplanation).toBe("Bind n as a parameter so it is never read as SQL.");
    const cloud = (buildCodeInsights([item!], "bitbucket-cloud").batches[0] as Array<Record<string, string>>)[0]!;
    expect(cloud.details).toContain("Fix: Bind n as a parameter so it is never read as SQL.\n\nSuggested replacement:\nrun(q, [n])");
    const long = { ...item!, fix: `Suggested replacement:\n${"x".repeat(5000)}` };
    const dc = (buildCodeInsights([long], "bitbucket-dc").batches[0] as { annotations: Array<Record<string, string>> }).annotations[0]!;
    expect(dc.message!.length).toBeLessThanOrEqual(2000);
    expect(dc.message).toContain("Fix: Bind n as a parameter");
  });

  it("has no CRITICAL in Data Center and respects its field limits", () => {
    const payload = buildCodeInsights([finding({ severity: "critical", description: "x".repeat(5000) }), finding({ line: 2, severity: "info" })], "bitbucket-dc");
    const annotations = (payload.batches[0] as { annotations: Array<Record<string, string>> }).annotations;
    expect(annotations.map(a => a.severity)).toEqual(["HIGH", "LOW"]);
    expect(annotations[0]!.message!.length).toBeLessThanOrEqual(2000);
    expect((payload.report.data as unknown[]).length).toBeLessThanOrEqual(6);
  });

  it("sends at most 100 annotations per Cloud request and 1000 per report, keeps the most severe and reports the dropped count", () => {
    const many = Array.from({ length: 1105 }, (_, index) => finding({ line: index + 1 }));
    many.push(finding({ ruleId: "crit", severity: "critical", path: "g.py", cwe: "CWE-2" }));
    const payload = buildCodeInsights(many, "bitbucket-cloud");
    const batches = payload.batches as unknown[][];
    expect(batches).toHaveLength(10);
    expect(batches.every(batch => batch.length <= 100)).toBe(true);
    expect(payload).toMatchObject({ total: 1106, emitted: 1000, dropped: 106 });
    expect(batches[0]![0]).toMatchObject({ severity: "CRITICAL", path: "g.py" });
    expect(payload.report.details).toContain("106 less severe findings");
  });

  it("does not dedupe on its own: two findings on one line and rule are both counted and annotated with their own ids, and nothing is passed when there is nothing", () => {
    const twins = buildCodeInsights([finding({ title: "a" }), finding({ title: "b" })], "bitbucket-cloud");
    expect(twins.total).toBe(2);
    const ids = (twins.batches[0] as Array<Record<string, string>>).map(item => item.external_id);
    expect(new Set(ids).size).toBe(2);
    expect(buildCodeInsights([], "bitbucket-cloud").report.result).toBe("PASSED");
    expect(buildCodeInsights([], "bitbucket-dc").report.result).toBe("PASS");
  });

  it("reads SARIF too", () => {
    const sarif = JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "x", rules: [{ id: "r1", properties: { tags: ["external/cwe/cwe-79"] } }] } }, results: [{ ruleId: "r1", level: "error", message: { text: "bad" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/a.js" }, region: { startLine: 3 } } }] }] }] });
    expect(readInsightFindings(sarif)).toMatchObject([{ ruleId: "r1", severity: "high", path: "src/a.js", line: 3, cwe: "CWE-79" }]);
  });
});

describe("Code Insights for a scan that did not complete", () => {
  // The shape `0 scan --format json` writes when the model call fails (for example a model id the provider does not know).
  const failedScan = JSON.stringify({ schemaVersion: 1, target: "app", status: "failed", failure: { cause: "provider_error", message: "Provider answered 404:\n model `nope` not found" }, error: "Provider answered 404", unlocatedFindings: 0, counts: { total: 0 }, findings: [] });
  const report = (text: string, platform: "bitbucket-cloud" | "bitbucket-dc") => {
    const scan = readScanState(text);
    return buildCodeInsights(readInsightFindings(text), platform, scan ? { scan } : {}).report as { result: string; details: string };
  };

  it("reads the status and the failure message from scan JSON, preferring failure.message over error", () => {
    expect(readScanState(failedScan)).toEqual({ status: "failed", message: "Provider answered 404: model `nope` not found" });
    expect(readScanState(JSON.stringify({ status: "failed", error: "boom", findings: [] }))).toEqual({ status: "failed", message: "boom" });
    expect(readScanState(JSON.stringify({ findings: [] }))).toBeUndefined();
    expect(readScanState(fixture("scan.json"))).toEqual({ status: "complete" });
    expect(readScanState("not json")).toBeUndefined();
  });

  it("publishes FAILED with the reason, never PASSED with 'No findings.', on Cloud and Data Center", () => {
    expect(report(failedScan, "bitbucket-cloud")).toMatchObject({ result: "FAILED", details: "Scan failed: Provider answered 404: model `nope` not found. The scan did not complete, so this report cannot show that the change is safe. Before it stopped: No findings." });
    expect(report(failedScan, "bitbucket-dc")).toMatchObject({ result: "FAIL" });
    expect(report(failedScan, "bitbucket-dc").details).toMatch(/^Scan failed: Provider answered 404/);
    const interrupted = JSON.stringify({ status: "interrupted", findings: [] });
    expect(report(interrupted, "bitbucket-cloud")).toMatchObject({ result: "FAILED", details: expect.stringMatching(/^Scan interrupted\. The scan did not complete/) });
  });

  it("fails a scan that stopped early, whatever the reason, and keeps the findings it did report", () => {
    for (const status of ["partial", "budget_exhausted", "timed_out", "ceiling_stop", "some_future_stop"]) {
      const text = JSON.stringify({ status, findings: [] });
      expect(scanCompletion(readScanState(text))).toBe("incomplete");
      expect(report(text, "bitbucket-cloud")).toMatchObject({ result: "FAILED", details: expect.stringContaining(`Scan incomplete (${status}). Not everything was reviewed`) });
      expect(report(text, "bitbucket-dc").result).toBe("FAIL");
    }
    const withFinding = JSON.stringify({ status: "budget_exhausted", findings: [{ category: "xss", severity: "low", title: "t", description: "d", status: "discovered", location: { path: "a.py", startLine: 1 } }] });
    const payload = buildCodeInsights(readInsightFindings(withFinding), "bitbucket-cloud", { scan: readScanState(withFinding)! });
    expect(payload).toMatchObject({ total: 1, emitted: 1, scan: { status: "budget_exhausted", completion: "incomplete" } });
    expect(String(payload.report["details"])).toContain("Before it stopped: 1 finding");
  });

  it("passes a completed or pre-pass-only scan with no findings, and a tier skip says nothing was scanned", () => {
    for (const status of ["complete", "prepass_only"]) expect(report(JSON.stringify({ status, findings: [] }), "bitbucket-cloud")).toEqual(expect.objectContaining({ result: "PASSED", details: "No findings." }));
    expect(report(JSON.stringify({ status: "skipped", failure: { message: "docs only" }, findings: [] }), "bitbucket-dc")).toMatchObject({ result: "PASS", details: "Scan skipped: docs only: nothing was scanned. No findings." });
  });

  it("reads 0's SARIF too: the run status, the failure, and an invocation that did not succeed", () => {
    const sarif = (run: Record<string, unknown>) => JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "0" } }, results: [], ...run }] });
    const failed = sarif({ invocations: [{ executionSuccessful: false }], properties: { status: "failed", failure: { cause: "provider_error", message: "model 404" } } });
    expect(readScanState(failed)).toEqual({ status: "failed", message: "model 404" });
    expect(report(failed, "bitbucket-cloud").result).toBe("FAILED");
    expect(readScanState(sarif({ invocations: [{ executionSuccessful: false, toolExecutionNotifications: [{ message: { text: "crashed" } }] }] }))).toEqual({ status: "failed", message: "crashed" });
    expect(readScanState(sarif({ invocations: [{ executionSuccessful: false }], properties: { status: "complete" } }))).toEqual({ status: "failed" });
    // SARIF from another tool that ran fine says nothing, and passes as before.
    expect(readScanState(sarif({ invocations: [{ executionSuccessful: true }] }))).toBeUndefined();
  });

  it("findings upload --to bitbucket-* publishes the failed report and says why on stderr", async () => {
    const bodies: string[] = [];
    const err = vi.fn();
    const value: UploadDeps = { out: vi.fn(), err, sleep: async () => {}, readText: () => failedScan, gh: async () => "", git: async () => `${SHA}\n`, env: { BITBUCKET_TOKEN: "tok", BITBUCKET_WORKSPACE: "acme", BITBUCKET_REPO_SLUG: "app", BITBUCKET_COMMIT: SHA }, fetch: async (_url, init) => { if (init.body) bodies.push(init.body); return { ok: true, status: 200, text: async () => "" }; } };
    await expect(runBitbucketUpload("scan.json", { wait: false, to: "bitbucket-cloud" }, value)).resolves.toMatchObject({ published: true, total: 0, scanStatus: "failed" });
    expect(JSON.parse(bodies[0]!)).toMatchObject({ result: "FAILED", details: expect.stringMatching(/^Scan failed: /) });
    expect(err.mock.calls.flat().join("\n")).toContain("did not complete (status failed");
  });

  it("findings upload --to github refuses the SARIF of a failed scan instead of closing alerts", async () => {
    const gh = vi.fn(async () => "");
    const sarif = JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "0" } }, results: [], invocations: [{ executionSuccessful: false }], properties: { status: "failed", failure: { message: "model 404" } } }] });
    const value: UploadDeps = { out: vi.fn(), err: vi.fn(), sleep: async () => {}, readText: () => sarif, gh, git: async () => `${SHA}\n` };
    await expect(runUpload("scan.sarif", { wait: false, repo: "acme/app", commit: SHA, ref: "refs/heads/main" }, value)).rejects.toThrow("did not complete (status failed: model 404), so it was not uploaded");
    expect(gh).not.toHaveBeenCalled();
  });
});

describe("posting", () => {
  const ok = { ok: true, status: 200, text: async () => "" };
  it("DELETEs the earlier report, PUTs the report, then POSTs each batch, with the token only in the header", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const fetcher: FetchLike = async (url, init) => { calls.push({ url, method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) }); return ok; };
    const many = Array.from({ length: 150 }, (_, index) => finding({ line: index + 1 }));
    await postCodeInsights(buildCodeInsights(many, "bitbucket-cloud"), target, "s3cret", fetcher);
    expect(calls.map(call => call.method)).toEqual(["DELETE", "PUT", "POST", "POST"]);
    expect(calls[0]!.url).toBe(`https://api.bitbucket.org/2.0/repositories/acme/app/commit/${SHA}/reports/0-security`);
    expect(calls[1]!.url).toBe(calls[0]!.url);
    expect(calls[2]!.url).toBe(`${calls[0]!.url}/annotations`);
    expect(calls[0]!.body).toBeUndefined();
    expect(calls[0]!.headers["Content-Type"]).toBeUndefined();
    expect(calls[1]!.headers["Content-Type"]).toBe("application/json");
    expect(calls[0]!.headers.Authorization).toBe("Bearer s3cret");
    expect(calls.some(call => call.url.includes("s3cret"))).toBe(false);
  });

  it("plans the DELETE first, without a body, and still PUTs a report when there are no annotations", () => {
    const requests = planRequests(buildCodeInsights([], "bitbucket-dc"), target);
    expect(requests.map(request => request.method)).toEqual(["DELETE", "PUT"]);
    expect(requests[0]).toEqual({ method: "DELETE", url: requests[1]!.url });
    expect(requests[1]!.body).toMatchObject({ result: "PASS" });
  });

  it("skips the DELETE for a report id that cannot exist yet", () => {
    expect(planRequests(buildCodeInsights([finding()], "bitbucket-cloud"), target, { fresh: true }).map(request => request.method)).toEqual(["PUT", "POST"]);
  });

  it("treats a 404 to the DELETE as no earlier report and goes on", async () => {
    const methods: string[] = [];
    const fetcher: FetchLike = async (_url, init) => { methods.push(init.method); return init.method === "DELETE" ? { ok: false, status: 404, text: async () => "" } : ok; };
    await expect(postCodeInsights(buildCodeInsights([finding()], "bitbucket-cloud"), target, "t", fetcher)).resolves.toEqual({ requests: 3 });
    expect(methods).toEqual(["DELETE", "PUT", "POST"]);
  });

  it("stops when the DELETE fails otherwise, before replacing anything", async () => {
    const methods: string[] = [];
    const fetcher: FetchLike = async (_url, init) => { methods.push(init.method); return { ok: false, status: 500, text: async () => "boom" }; };
    await expect(postCodeInsights(buildCodeInsights([finding()], "bitbucket-cloud"), target, "t", fetcher)).rejects.toThrow("500 to DELETE");
    expect(methods).toEqual(["DELETE"]);
  });

  it("says the earlier report is gone when the PUT fails after the DELETE", async () => {
    const fetcher: FetchLike = async (_url, init) => (init.method === "DELETE" ? { ok: true, status: 204, text: async () => "" } : { ok: false, status: 400, text: async () => "bad" });
    const error = await postCodeInsights(buildCodeInsights([finding()], "bitbucket-cloud"), target, "t", fetcher).catch((caught: Error) => caught);
    expect((error as Error).message).toContain("400 to PUT");
    expect((error as Error).message).toContain("earlier report was already deleted");
  });

  it("hints at the token type and shows only a fingerprint of the token on 401 and 403", async () => {
    const token = `ATCTT3x${"k".repeat(40)}`;
    for (const status of [401, 403]) {
      const failing: FetchLike = async () => ({ ok: false, status, text: async () => `nope ${token}` });
      const cloud = (await postCodeInsights(buildCodeInsights([finding()], "bitbucket-cloud"), target, token, failing).catch((caught: Error) => caught) as Error).message;
      expect(cloud).toContain("Repositories and Pull requests write");
      expect(cloud).toContain(`${token.length} characters, starting ATCTT`);
      expect(cloud).not.toContain(token);
      expect(cloud).not.toContain(token.slice(0, 6));
    }
    const dc = (await postCodeInsights(buildCodeInsights([finding()], "bitbucket-dc"), target, "short", async () => ({ ok: false, status: 401, text: async () => "" })).catch((caught: Error) => caught) as Error).message;
    expect(dc).toContain("HTTP access token");
    expect(dc).toContain("5 characters;");
    expect(dc).not.toContain("short");
  });

  it("hints at spelling, visibility and a pushed commit on 404", async () => {
    const fetcher: FetchLike = async () => ({ ok: false, status: 404, text: async () => "" });
    const error = await postCodeInsights(buildCodeInsights([finding()], "bitbucket-cloud"), target, "t", fetcher).catch((caught: Error) => caught);
    expect((error as Error).message).toContain("404 to PUT");
    expect((error as Error).message).toContain("that the commit is pushed");
  });

  it("uses the Data Center insights path under the server's base URL", async () => {
    const urls: string[] = [];
    await postCodeInsights(buildCodeInsights([finding()], "bitbucket-dc"), target, "t", async url => { urls.push(url); return ok; });
    expect(urls[0]).toBe(`https://bitbucket.example.com/rest/insights/latest/projects/acme/repos/app/commits/${SHA}/reports/0-security`);
    expect(urls[1]).toBe(urls[0]);
    expect(urls[2]).toBe(`${urls[0]}/annotations`);
  });

  it("reports a refusal without leaking the token", async () => {
    const failing: FetchLike = async () => ({ ok: false, status: 403, text: async () => "denied for s3cret" });
    const error = await postCodeInsights(buildCodeInsights([finding()], "bitbucket-cloud"), target, "s3cret", failing).catch((caught: Error) => caught);
    expect((error as Error).message).toContain("403");
    expect((error as Error).message).not.toContain("s3cret");
  });
});

describe("0 findings upload --to bitbucket-*", () => {
  const deps = (env: Record<string, string>, fetcher?: FetchLike) => {
    const out = vi.fn(); const err = vi.fn();
    const value: UploadDeps = { out, err, sleep: async () => {}, readText: () => fixture("scan.json"), gh: async () => "", git: async () => `${SHA}\n`, env, ...(fetcher ? { fetch: fetcher } : {}) };
    return { value, out, err };
  };

  it("prints the payload when there is no token", async () => {
    const { value, out } = deps({});
    const result = await runBitbucketUpload("scan.json", { wait: false, to: "bitbucket-cloud" }, value);
    expect(result.published).toBe(false);
    const printed = JSON.parse(out.mock.calls[0]![0]);
    expect(printed).toMatchObject({ platform: "bitbucket-cloud", annotationsEmitted: 3 });
    expect(printed.steps[0]).toMatch(/^DELETE reports\/0-security /);
    expect(printed.steps.slice(1)).toEqual(["PUT reports/0-security with report", "POST reports/0-security/annotations with each annotationBatches entry"]);
  });

  it("expands a short or uppercase --commit inside the clone and explains a refusal", async () => {
    const urls: string[] = [];
    const git = vi.fn(async (args: string[]) => (args[3] === "abc1234^{commit}" ? `${SHA}\n` : Promise.reject(new Error("unknown revision"))));
    const { value } = deps({ BITBUCKET_TOKEN: "tok" }, async url => { urls.push(url); return { ok: true, status: 200, text: async () => "" }; });
    const base = { wait: false, to: "bitbucket-cloud", repo: "acme/app" };
    await runBitbucketUpload("scan.json", { ...base, commit: "ABC1234" }, { ...value, git });
    expect(git).toHaveBeenCalledWith(["rev-parse", "--verify", "--quiet", "abc1234^{commit}"]);
    expect(urls[0]).toContain(`/commit/${SHA}/`);
    await runBitbucketUpload("scan.json", { ...base, commit: "B".repeat(40) }, { ...value, git });
    expect(urls.at(-1)).toContain(`/commit/${"b".repeat(40)}/`);
    await expect(runBitbucketUpload("scan.json", { ...base, commit: "def5678" }, { ...value, git })).rejects.toThrow("too short");
    await expect(runBitbucketUpload("scan.json", { ...base, commit: "main" }, { ...value, git })).rejects.toThrow("not a full sha");
  });

  it("posts with a token and the Pipelines environment", async () => {
    const urls: string[] = [];
    const { value } = deps({ BITBUCKET_TOKEN: "tok", BITBUCKET_WORKSPACE: "acme", BITBUCKET_REPO_SLUG: "app", BITBUCKET_COMMIT: SHA }, async url => { urls.push(url); return { ok: true, status: 200, text: async () => "" }; });
    expect(await runBitbucketUpload("scan.json", { wait: false, to: "bitbucket-cloud" }, value)).toMatchObject({ published: true, requests: 3 });
    expect(urls[0]).toContain("/repositories/acme/app/commit/");
  });

  it("asks for what Data Center needs", async () => {
    const { value } = deps({ BITBUCKET_TOKEN: "tok" });
    await expect(runBitbucketUpload("scan.json", { wait: false, to: "bitbucket-dc", repo: "PRJ/app" }, value)).rejects.toThrow("--url");
    await expect(runBitbucketUpload("scan.json", { wait: false, to: "bitbucket-dc", url: "https://b.example.com" }, value)).rejects.toThrow("--repo");
  });

  it("refuses to send the token over plaintext HTTP unless told to, and allows loopback", async () => {
    const calls: string[] = [];
    const ok: FetchLike = async url => { calls.push(url); return { ok: true, status: 200, text: async () => "" }; };
    const { value } = deps({ BITBUCKET_TOKEN: "tok" }, ok);
    const base = { wait: false, to: "bitbucket-dc", repo: "PRJ/app" };
    await expect(runBitbucketUpload("scan.json", { ...base, url: "http://bitbucket.example.com" }, value)).rejects.toThrow("plaintext HTTP");
    expect(calls).toHaveLength(0);
    await expect(runBitbucketUpload("scan.json", { ...base, url: "http://bitbucket.example.com", allowInsecureHttp: true }, value)).resolves.toMatchObject({ published: true });
    await expect(runBitbucketUpload("scan.json", { ...base, url: "http://localhost:7990" }, value)).resolves.toMatchObject({ published: true });
    await expect(runBitbucketUpload("scan.json", { ...base, url: "https://bitbucket.example.com" }, value)).resolves.toMatchObject({ published: true });
  });

  it("refuses a file that is neither scan JSON nor SARIF", async () => {
    const { value } = deps({});
    await expect(runBitbucketUpload("x", { wait: false, to: "bitbucket-cloud" }, { ...value, readText: () => "{}" })).rejects.toThrow("0security scan --format json");
  });
});
