import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import * as workbench from "../../workbench-pinned-source.js";
import { verifyOnPi } from "../verify-pi.js";

vi.mock("../../web/operator-services.js", () => ({ webRuntimeEnv: () => ({}) }));
const modelEnabled = vi.hoisted(() => vi.fn(() => true));
vi.mock("../../web/connection-meta.js", () => ({ isConnectionModelEnabled: modelEnabled }));

it.each([["app.ts", "settings.ts"], ["app.ts", "nginx.conf"]])("does not infer a citation with both %s and %s", async (first, second) => {
  const folder = mkdtempSync(join(tmpdir(), "verify-pi-ambiguous-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", folder, "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    git("init", "-q");
    for (const name of [first, second]) writeFileSync(join(folder, name), "export const retentionDays = 20;\n");
    git("add", ".");
    git("commit", "-qm", "Settings");
    const runtime = vi.fn();
    expect(await verifyOnPi({ folder, inferSource: true, budget: 0.1, timeoutMs: 5000,
      findings: [{ id: "fixture", title: "Retention", description: "Check retention.", category: "privacy" }],
    }, runtime)).toBeUndefined();
    expect(runtime).not.toHaveBeenCalled();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("uses a sole committed deployment configuration as advisory evidence", async () => {
  const folder = mkdtempSync(join(tmpdir(), "verify-pi-deployment-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", folder, "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(join(folder, "nginx.conf"), "server { autoindex off; }\n");
    git("add", ".");
    git("commit", "-qm", "Configuration");
    const executeNative = vi.fn(async (_system: string, messages: unknown) => {
      expect(JSON.stringify(messages)).toContain("1: server { autoindex off; }");
      return { content: [{ type: "text", text: "verdict" }], stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } };
    });
    const runtime = () => ({
      resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini",
      resolvedProvider: () => "openai", connectionIdentity: () => "fixture", outputTokenLimit: 2048,
      isAvailable: async () => true, executeNative,
    });
    const result = await verifyOnPi({ folder, inferSource: true, budget: 0.1, timeoutMs: 5000,
      findings: [{ id: "fixture", title: "Directory listing", description: "Check that directory listing is disabled.", category: "configuration" }],
    }, runtime as never);
    expect(result).toMatchObject({ reply: "verdict", evidence: { head: git("rev-parse", "HEAD") } });
    expect(result?.evidence?.lines.get("nginx.conf")).toBe(1);
    expect(result?.evidence?.applyCurrent).toBeUndefined();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it.each(["success", "disabled model", "provider model alias", "dirty", "unrelated dirty", "apply unrelated dirty", "symlink", "configured filter", "unknown spend", "unknown spend on timeout", "changed during dispatch", "budget", "apply", "assume unchanged", "apply stale citation", "large cited file", "wide apply", "wide apply budget fallback"] as const)(
  "advises from exact committed source and accounts for dispatch (%s)", async mode => {
    const root = mkdtempSync(join(tmpdir(), "verify-pi-"));
    const path = join(root, "settings.ts");
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null",
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
    try {
      git("init", "-q");
      const wide = mode === "wide apply" || mode === "wide apply budget fallback";
      const excerpts = mode === "large cited file" || mode === "wide apply budget fallback";
      writeFileSync(join(root, "untouched.ts"), "// UNRELATED_FIXTURE\n");
      if (mode === "symlink") symlinkSync("untouched.ts", path);
      else writeFileSync(path, "export const retentionDays = 20;\n"
        + (mode === "large cited file" || wide ? "// bounded fixture padding\n".repeat(4000) + "// OMITTED_FIXTURE\n" : ""));
      git("add", "."); git("commit", "-qm", "Settings");
      const head = git("rev-parse", "HEAD");
      if (mode === "assume unchanged") git("update-index", "--assume-unchanged", "settings.ts");
      if (mode.endsWith("unrelated dirty")) writeFileSync(join(root, "untouched.ts"), "// DIRTY_UNRELATED_FIXTURE\n");
      if (mode === "dirty") writeFileSync(path, "// DIRTY_FIXTURE\n");
      if (mode === "configured filter") git("config", "filter.fixture.clean", "false");
      const executeNative = vi.fn(async (_system: string, messages: unknown, tools: unknown[]) => {
        const prompt = JSON.stringify(messages);
        expect(prompt).toContain("1: export const retentionDays = 20;");
        expect(prompt).not.toMatch(/load_skill|DIRTY_FIXTURE/);
        if (mode === "apply stale citation") expect(prompt).not.toContain("settings.ts:42");
        if (mode === "apply" || mode === "wide apply") expect(prompt).toContain("UNRELATED_FIXTURE");
        else expect(prompt).not.toContain("UNRELATED_FIXTURE");
        expect(tools).toEqual([]);
        if (mode === "wide apply") expect(prompt).toContain("OMITTED_FIXTURE");
        if (excerpts) {
          expect(prompt).toContain("13: // bounded fixture padding");
          expect(prompt).not.toContain("14: // bounded fixture padding");
          expect(prompt).not.toContain("OMITTED_FIXTURE");
        }
        if (mode === "changed during dispatch") writeFileSync(path, "// CHANGED_FIXTURE\n");
        return { content: [{ type: "text", text: "verdict" }], stopReason: "end_turn",
          ...(mode.startsWith("unknown spend") ? { timedOut: mode === "unknown spend on timeout" } : { usage: { inputTokens: 100, outputTokens: 10 } }) };
      });
      const alias = mode === "provider model alias";
      const model = mode === "wide apply" ? "gpt-6-luna" : mode === "wide apply budget fallback" ? "gpt-6-sol" : "gpt-4o-mini";
      const createRuntime = vi.fn(() => ({
        resolvedModel: () => alias ? "openai/gpt-4o-mini" : model, resolvedPricingModel: () => model,
        resolvedProvider: () => alias ? "openrouter" : "openai", connectionIdentity: () => "test",
        outputTokenLimit: 2048, isAvailable: async () => true, executeNative,
      }));
      modelEnabled.mockReturnValue(mode !== "disabled model");
      const result = await verifyOnPi({ folder: root, model: alias ? "openrouter/openai/gpt-4o-mini" : model, budget: mode === "budget" ? 0.0001 : mode === "wide apply budget fallback" ? 0.09 : 0.3,
        timeoutMs: 10_000, apply: mode === "apply" || mode === "apply unrelated dirty" || mode === "assume unchanged" || mode === "apply stale citation" || mode === "large cited file" || wide, findings: [{ id: "one", path, title: "Check setting", description: "Data retention", category: "privacy", startLine: mode === "apply stale citation" ? 42 : 1 }],
      }, createRuntime as never);
      if (mode === "dirty" || mode === "symlink" || mode === "assume unchanged") {
        expect(result).toBeUndefined();
        expect(createRuntime).not.toHaveBeenCalled();
      } else if (mode === "disabled model") {
        expect(result).toMatchObject({ costUsd: 0, error: expect.stringContaining("turned off") });
        expect(executeNative).not.toHaveBeenCalled();
      } else if (mode === "budget") {
        expect(result).toMatchObject({ budgetExhausted: true, costUsd: 0 });
        expect(executeNative).not.toHaveBeenCalled();
      } else {
        expect(executeNative).toHaveBeenCalledOnce();
        if (mode === "apply unrelated dirty" || mode === "apply stale citation") {
          expect(result?.evidence?.head).toBe(head);
          expect(result?.evidence?.applyCurrent).toBeUndefined();
        }
        if (excerpts) {
          expect(result?.evidence?.excerpts).toEqual(new Map([["settings.ts", [[1, 13]]]]));
          expect(result?.evidence?.applyCurrent).toBeUndefined();
        }
        if (mode.startsWith("unknown spend")) {
          expect(result).toMatchObject({ costUnknown: true });
          expect(result?.timedOut ?? false).toBe(mode === "unknown spend on timeout");
        }
        else if (mode === "changed during dispatch") {
          expect(result?.costUsd).toBeGreaterThan(0);
          expect(result?.reply).toBeUndefined();
          expect(result?.evidence).toBeUndefined();
        } else if (mode === "apply" || mode === "wide apply") {
          expect(result?.evidence?.applyCurrent?.()).toBe(true);
          writeFileSync(path, "export const retentionDays = 30;\n");
          expect(result?.evidence?.applyCurrent?.()).toBe(false);
        } else expect(result).toMatchObject({ reply: "verdict", tokens: 110, evidence: { head, lines: new Map([["settings.ts", excerpts ? 4002 : 1]]) } });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each([
  { path: "infra/service.yaml", source: "apiVersion: v1\nkind: Service\nmetadata: {name: fixture}\n", admitted: true },
  { path: ".github/workflows/check.yml", source: "on: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n", admitted: true },
  { path: "infra/pod.yaml", source: "apiVersion: v1\nkind: Pod\nmetadata: {name: fixture}\n", admitted: true, incomplete: true },
  { path: "docker/Dockerfile.worker", source: "FROM scratch\nUSER 1000\n", admitted: true },
  { path: "apache/httpd.conf", source: "<Directory /srv/www>\n  Options -Indexes\n</Directory>\n", admitted: true },
  { path: "apache/apache2.conf", source: "ServerTokens Prod\nServerSignature Off\n", admitted: true },
  { path: "apache/unrelated.conf", source: "sample = 14\n", admitted: false },
  { path: "nginx.conf", source: "server { autoindex off; }\n", admitted: true },
  { path: "deploy/app@worker.service", source: "[Service]\nNoNewPrivileges=true\n", admitted: true },
  { path: "deploy/app.socket", source: "[Socket]\nSocketMode=0660\n", admitted: true },
  { path: "deploy/app.timer", source: "[Timer]\nOnCalendar=daily\n", admitted: true },
  { path: "Caddyfile", source: ":8080 { respond ready }\n", admitted: true },
  { path: "modules/pom.xml", source: "<project/>\n", admitted: true },
  { path: "build.gradle", source: "version = 1\n", admitted: true },
  { path: "gradle/libs.versions.toml", source: "[versions]\nfixture = '1'\n", admitted: true },
  { path: "db/retention.sql", source: "SELECT 14 AS retention_days;\n", admitted: true },
  { path: "db/advisory.sql", source: "SELECT 14 AS retention_days;\n", admitted: true, incomplete: true },
  { path: "scripts/retention.sh", source: "retention_days=14\n", admitted: true },
  { path: "scripts/retention.ps1", source: "$RetentionDays = 14\n", admitted: true },
  { path: "ci/Jenkinsfile.release", source: "def retentionDays = 14\n", admitted: true },
  { path: "ci/retention.groovy", source: "def retentionDays = 14\n", admitted: true },
  { path: "ui/Retention.vue", source: "<template>{{ 14 }}</template>\n", admitted: true },
  { path: "ui/Retention.svelte", source: "<p>{14}</p>\n", admitted: true },
  { path: "settings.yaml", source: "retentionDays: 20\n", admitted: false },
])("checks committed configuration and snapshot scope ($path)", async ({ path, source, admitted, incomplete }) => {
  const root = mkdtempSync(join(tmpdir(), "verify-pi-config-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null",
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), source);
    writeFileSync(join(root, "settings.ts"), "export const fixture = true;\n");
    if (path === "docker/Dockerfile.worker") writeFileSync(join(root, "Caddyfile"), ":8080 { respond ready }\n");
    if (incomplete && path.endsWith(".yaml")) writeFileSync(join(root, "settings.yaml"), "retentionDays: 20\n");
    git("add", ".");
    git("commit", "-qm", "Configuration");
    if (path === "db/advisory.sql") writeFileSync(join(root, "settings.ts"), "// unrelated local change\n");
    const executeNative = vi.fn(async (_system: string, messages: Array<{ content: Array<{ text: string }> }>, tools: unknown[]) => {
      const prompt = messages[0]?.content[0]?.text ?? "";
      const snapshot = JSON.parse(prompt.split("Pinned numbered source (JSON data):\n")[1]!);
      expect(snapshot).toContainEqual({ path, source: source.trimEnd().split("\n").map((line, i) => `${i + 1}: ${line}`).join("\n") });
      if (path === "docker/Dockerfile.worker") expect(snapshot).toContainEqual(expect.objectContaining({ path: "Caddyfile" }));
      if (incomplete) expect(snapshot).not.toContainEqual(expect.objectContaining({ path: "settings.ts" }));
      else expect(snapshot).toContainEqual(expect.objectContaining({ path: "settings.ts" }));
      expect(tools).toEqual([]);
      return { content: [{ type: "text", text: "verdict" }], stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } };
    });
    modelEnabled.mockReturnValue(true);
    const createRuntime = vi.fn(() => ({
      resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini",
      resolvedProvider: () => "openai", connectionIdentity: () => "test", outputTokenLimit: 2048,
      isAvailable: async () => true, executeNative,
    }));
    const result = await verifyOnPi({ folder: root, model: "gpt-4o-mini", budget: 0.3, timeoutMs: 10_000, apply: true,
      findings: [{ id: "one", path, title: "Review config", description: "Inspect the committed configuration.", category: "privacy", startLine: 1 }],
    }, createRuntime as never);
    if (admitted) {
      expect(executeNative).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ reply: "verdict", evidence: { head: git("rev-parse", "HEAD") } });
      expect(result?.evidence?.lines.has(path)).toBe(true);
      if (incomplete) expect(result?.evidence?.applyCurrent).toBeUndefined();
      else {
        expect(result?.evidence?.applyCurrent?.()).toBe(true);
        writeFileSync(join(root, "settings.ts"), "// changed after verification\n");
        expect(result?.evidence?.applyCurrent?.()).toBe(false);
      }
    } else {
      expect(result).toBeUndefined();
      expect(createRuntime).not.toHaveBeenCalled();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])("drops a directory verdict when its source changes during inference (excerpt %s)", async excerpt => {
  const folder = mkdtempSync(join(tmpdir(), "verify-directory-"));
  const path = join(folder, "settings.ts");
  try {
    const padding = excerpt ? "// start of source\n" + "// fixture padding outside the retained verification excerpt\n".repeat(3999) : "";
    writeFileSync(path, padding + "export const retentionDays = 20;\n");
    const executeNative = vi.fn(async () => {
      writeFileSync(path, excerpt ? padding.replace("start of source", "unrelated edit") + "export const retentionDays = 20;\n" : "export const retentionDays = 30;\n");
      return { content: [{ type: "text", text: "verdict" }], stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } };
    });
    const runtime = () => ({ resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini", resolvedProvider: () => "openai",
      connectionIdentity: () => "test", outputTokenLimit: 2048, isAvailable: async () => true, executeNative });
    modelEnabled.mockReturnValue(true);
    const result = await verifyOnPi({ folder, allowDirectorySnapshot: true, model: "gpt-4o-mini", budget: 0.1,
      timeoutMs: 10_000, findings: [{ id: "one", path, title: "Retention", description: "Check policy", category: "privacy", startLine: excerpt ? 4001 : 1 }],
    }, runtime as never);
    expect(executeNative).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ error: expect.stringContaining("current pinned source"), tokens: 110 });
    expect(result?.evidence).toBeUndefined();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it.each([false, true])("fits bounded directory evidence beside an oversized line (oversized citation %s)", async oversizedCitation => {
  const folder = mkdtempSync(join(tmpdir(), "verify-tight-excerpt-"));
  const path = join(folder, "retention.ts");
  try {
    writeFileSync(path, "export const retentionDays = 14;\n// OUTSIDE_EXCERPT_" + "x".repeat(80_000) + "\n");
    const executeNative = vi.fn(async () => ({
      content: [{ type: "text", text: "verdict" }], stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 },
    }));
    const runtime = () => ({ resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini", resolvedProvider: () => "openai",
      connectionIdentity: () => "test", outputTokenLimit: 2048, isAvailable: async () => true, executeNative });
    modelEnabled.mockReturnValue(true);
    const result = await verifyOnPi({ folder, allowDirectorySnapshot: true, model: "gpt-4o-mini", budget: 0.1,
      timeoutMs: 10_000, findings: [{ id: "one", path, title: "Retention", description: "Check policy", category: "privacy",
        startLine: 1, endLine: oversizedCitation ? 2 : 1 }],
    }, runtime as never);
    if (oversizedCitation) {
      expect(result).toBeUndefined();
      expect(executeNative).not.toHaveBeenCalled();
    } else {
      expect(result?.evidence).toMatchObject({ excerpts: new Map([["retention.ts", [[1, 1]]]]) });
      const prompt = JSON.stringify(executeNative.mock.calls);
      expect(prompt).toContain("1: export const retentionDays = 14;");
      expect(prompt).not.toContain("OUTSIDE_EXCERPT_");
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it.runIf(Boolean(process.env.ZERO_VERIFY_RELEASE_CLI)).each(["source", "excerpt", "apache", "directory", "directory excerpt", "subdirectory", "historical SARIF", "GitHub code scanning citation", "explicit source file", "sole committed source", "sole deployment configuration"])(
  "persists a source-pinned verdict through the packaged CLI (%s)", async kind => {
  const excerpt = kind === "excerpt" || kind === "directory excerpt";
  const apache = kind === "apache" || kind === "sole deployment configuration";
  const directory = kind === "directory" || kind === "directory excerpt";
  const subdirectory = kind === "subdirectory";
  const historicalSarif = kind === "historical SARIF";
  const githubCitation = kind === "GitHub code scanning citation";
  const importedCitation = historicalSarif || githubCitation;
  const explicitSourceFile = kind === "explicit source file";
  const soleCommittedSource = kind === "sole committed source" || kind === "sole deployment configuration";
  const root = mkdtempSync(join(tmpdir(), "verify-pi-release-"));
  const checkout = join(root, "repo");
  const repo = subdirectory ? join(checkout, "service") : checkout;
  mkdirSync(repo, { recursive: true });
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, "-c", "user.name=Test",
      "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    if (!directory) git("init", "-q");
    const path = excerpt ? "déploy config.ts" : apache ? "httpd.conf" : "settings.ts";
    const line = excerpt ? 4001 : 1;
    const citation = excerpt ? "`" + path + ":" + line + "`" : path + ":1";
    const padding = excerpt ? "// OMITTED_FIXTURE_PADDING\n" + (directory ? "// fixture padding outside the retained verification excerpt\n" : "// fixture padding\n").repeat(3999) : "";
    const setting = apache ? "Options -Indexes" : "export const retentionDays = 20;";
    writeFileSync(join(repo, path), padding + setting + "\n");
    if (!directory) {
      if (subdirectory) {
        writeFileSync(join(checkout, "outside.ts"), "// SIBLING_FIXTURE\n");
        writeFileSync(join(checkout, path), "// ROOT_COLLISION\n");
      }
      git("add", subdirectory ? "." : path);
      git("commit", "-qm", "Settings");
      if (subdirectory) writeFileSync(join(checkout, "outside.ts"), "// DIRTY_SIBLING_FIXTURE\n");
    }
    const sourceIdentity = directory
      ? { sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/) }
      : { sourceHead: git("rev-parse", "HEAD") };
    const dbPath = join(root, "findings.sqlite");
    const { osecDB, parseFindingModelVerification } = await import("@0/engine/storage");
    const db = new osecDB(dbPath);
    try {
      db.createScan({ target: repo, depth: "default", format: "json" }, "fixture-scan");
      db.saveFinding("fixture-scan", {
        id: "fixture-finding", templateId: "review", title: apache ? "Directory listing is enabled" : "Retention is unbounded",
        description: apache ? "Review Apache directory listing settings." : "Review the configured retention.",
        severity: "medium", category: "information-disclosure", status: "confirmed", timestamp: Date.now(),
        ...(importedCitation || explicitSourceFile || soleCommittedSource ? {} : { reviewAnnotation: { path, startLine: line } }),
        evidence: { request: githubCitation ? path : historicalSarif ? citation : "", response: "",
          ...(githubCitation ? { analysis: "Imported from GitHub Code Scanning (fixture)." } : {}) },
      });
      db.completeScan("fixture-scan", { totalAttacks: 0, ...(subdirectory ? {
        source: "pi-committed-review", folder: repo, originalReport: { sourceReview: { runner: "pi", head: git("rev-parse", "HEAD"), worktreeDigest: "a".repeat(64) } },
      } : {}), ...(importedCitation ? { ciImport: { source: githubCitation ? "github-alerts" : "sarif" } } : {}) });
    } finally { db.close(); }

    const model = "gpt-4o-mini";
    const reply = "\x60\x60\x60json\n" + JSON.stringify({
      finding: "fixture-finding", verdict: "false-positive", confidence: "high", claim_matches_code: true,
      control: citation, reasoning: citation + (apache ? " disables directory indexing." : " sets a 20-day limit."),
    }) + "\n\x60\x60\x60";
    const requests: string[] = [];
    let onInference: (() => void) | undefined;
    const server = createServer(async (request, response) => {
      if (request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
        return;
      }
      if (request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
      const body: Buffer[] = [];
      for await (const part of request) body.push(Buffer.from(part));
      requests.push(Buffer.concat(body).toString());
      if (onInference) { onInference(); return; }
      const frame = (data: object) => "data: " + JSON.stringify({
        id: "chatcmpl-verify-fixture", created: 1700000000, model, object: "chat.completion.chunk", ...data,
      }) + "\n\n";
      response.writeHead(200, { "content-type": "text/event-stream" }).end(
        frame({ choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })
        + frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
        + frame({ choices: [], usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 } })
        + "data: [DONE]\n\n",
      );
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const port = (server.address() as { port: number }).port;
      const args = [
        "findings", "verify", "fixture-finding", ...(subdirectory ? [] : ["--folder", repo]), "--db-path", dbPath,
        "--no-variants", "--model", model, "--format", "json", ...(explicitSourceFile ? ["--source-file", path] : []), ...(directory || subdirectory || importedCitation ? ["--apply"] : []),
      ];
      const childOptions = {
        cwd: subdirectory ? checkout : repo, timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, OPENAI_API_KEY: "fixture-api-key", OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OPENAI_WIRE_API: "chat_completions", ZERO_SKIP_UPDATE_CHECK: "1", DO_NOT_TRACK: "1" },
      };
      if (subdirectory) {
        const wrongFolder = [...args, "--folder", checkout];
        const skipped = await promisify(execFile)(process.env.ZERO_VERIFY_RELEASE_CLI!, wrongFolder, childOptions);
        expect(JSON.parse(skipped.stdout)).toMatchObject({ skipped: 1, applied: 0, items: [{ reason: expect.stringContaining("saved Pi scan folder") }] });
        expect(requests).toHaveLength(0);
      }
      const { stdout } = await promisify(execFile)(process.env.ZERO_VERIFY_RELEASE_CLI!, args, childOptions);
      expect(JSON.parse(stdout)).toMatchObject({ items: [{ verdict: "false-positive", ...sourceIdentity, sourceScope: excerpt ? "finding-excerpts" : historicalSarif ? "repository-source" : "finding-files" }] });
      if (directory || subdirectory || importedCitation) expect(JSON.parse(stdout).applied).toBe(0);
    if (directory) {
      expect(JSON.parse(stdout).items[0]).not.toHaveProperty("sourceHead");
    }
    expect(requests).toHaveLength(1);
      expect(requests[0]).toContain(`${line}: ${setting}`);
      expect(requests[0]).not.toContain("OMITTED_FIXTURE_PADDING");
    expect(requests[0]).not.toContain("SIBLING_FIXTURE");
      expect(JSON.parse(requests[0]!).tools ?? []).toEqual([]);
      // Node terminates the Windows child directly when sent SIGINT.
      if (process.platform !== "win32") {
        const cancelled = await new Promise<{ code: unknown; stdout: string }>(done => {
          const child = execFile(process.env.ZERO_VERIFY_RELEASE_CLI!, [...args, "--force"], childOptions,
            (error, stdout) => done({ code: error?.code, stdout }));
          onInference = () => { child.kill("SIGINT"); };
        });
        expect(cancelled.code).toBe(130);
        expect(JSON.parse(cancelled.stdout)).toMatchObject({ costUsd: null, stoppedReason: "verification interrupted",
          items: [{ result: "failed", reason: "Verification cancelled." }] });
        expect(requests).toHaveLength(2);
      }
      // Read the fixture without changing its journal mode (a standalone runtime with ZERO_DB_JOURNAL_MODE=wal leaves WAL).
      const stored = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = stored.prepare("SELECT modelVerification FROM findings WHERE id = ?").get("fixture-finding");
        const verification = typeof row?.modelVerification === "string"
          ? parseFindingModelVerification(row.modelVerification) : undefined;
        expect(verification).toMatchObject({ verdict: "false-positive", sourcePath: path, ...(!directory ? { sourceRepositoryPath: subdirectory ? "service/" + path : path } : {}), ...sourceIdentity, sourceScope: excerpt ? "finding-excerpts" : historicalSarif ? "repository-source" : "finding-files" });
      } finally { stored.close(); }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it.each([false, true])("uses workbench manifest evidence for an advisory verdict (source changed: %s)", async changed => {
  const head = "c".repeat(40);
  const revision = vi.spyOn(workbench, "workbenchSourceRevision").mockReturnValue({ head, base: undefined, paths: ["review.ts"], deletedPaths: [] });
  const read = vi.spyOn(workbench, "readWorkbenchCommittedText").mockReturnValue(new Map([["review.ts", "export const enabled = true;\n"]]));
  const executeNative = vi.fn(async () => {
    if (changed) read.mockImplementation(() => { throw new Error("source no longer matches manifest"); });
    return { content: [{ type: "text", text: "verdict" }], stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } };
  });
  const createRuntime = () => ({
    resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini", resolvedProvider: () => "openai",
    connectionIdentity: () => "test", outputTokenLimit: 2048, isAvailable: async () => true, executeNative,
  });
  try {
    modelEnabled.mockReturnValue(true);
    const result = await verifyOnPi({ folder: "/workspace", model: "gpt-4o-mini", budget: 0.3, timeoutMs: 5000, apply: true,
      findings: [{ id: "one", path: "review.ts", title: "Check setting", description: "Confirm the setting.", category: "privacy", startLine: 1 }],
    }, createRuntime as never);
    expect(executeNative).toHaveBeenCalledOnce();
    if (changed) {
      expect(result).toMatchObject({ tokens: 110, error: expect.stringContaining("current pinned source") });
      expect(result?.evidence).toBeUndefined();
    } else {
      expect(result?.evidence).toMatchObject({ head, lines: new Map([["review.ts", 1]]) });
      expect(result?.evidence?.applyCurrent).toBeUndefined();
    }
  } finally { read.mockRestore(); revision.mockRestore(); }
});
