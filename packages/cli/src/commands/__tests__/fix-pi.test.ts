import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { osecDB } from "@0/engine/storage";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type createNativeApiRuntime } from "@0/engine";
import { proposePiFix, solePiFixSource } from "../fix-pi.js";
import { proposeFixOnAttachedPi } from "../fix-remote-pi.js";

const renameControl = vi.hoisted(() => ({ failTarget: "" }));
vi.mock("node:fs/promises", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, rename: async (from: string, to: string) => {
    if (renameControl.failTarget && to.replace(/\\/g, "/").endsWith(renameControl.failTarget)) throw new Error("fixture rename failure");
    return original.rename(from, to);
  } };
});

const folders: string[] = [];
afterEach(() => { renameControl.failTarget = ""; for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }); });

const original = 'const info = { name: "example", apiToken: process.env.TOKEN };\nconsole.log(info.apiToken);\n';
function fixture(path = "example.js", crlf = false, extra: boolean | string = false, source = original) {
  const root = mkdtempSync(join(tmpdir(), "0-pi-fix-test-"));
  folders.push(root);
  const repo = join(root, "repo");
  const folder = join(root, "worktree");
  mkdirSync(repo);
  const git = async (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return (async () => {
    await git(repo, ["init", "-q"]);
    // Windows runners set core.autocrlf=true globally, which would check the fixtures out with CRLF; the tests
    // compare LF bytes (and opt into CRLF through .gitattributes when they want it).
    await git(repo, ["config", "core.autocrlf", "false"]);
    if (crlf) {
      writeFileSync(join(repo, ".gitattributes"), "*.mjs text eol=crlf\n");
      await git(repo, ["add", ".gitattributes"]);
    }
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), source);
    if (extra) writeFileSync(join(repo, "additional.js"), typeof extra === "string" ? extra : "const debug = true;\n");
    await git(repo, ["add", "--", path, ...(extra ? ["additional.js"] : [])]);
    await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fixture"]);
    await git(repo, ["worktree", "add", "-q", "--detach", folder, "HEAD"]);
    return { repo, folder, git, finding: {
      id: "f1", fingerprint: "fixture", title: "Credential exposure", description: "The token is written to the log.",
      severity: "high", category: "info-disclosure", path, startLine: 2,
    }, model: "gpt-4o-mini", budget: 0.1, timeoutMs: 5000 };
  })();
}
const proposal = { startLine: 2, endLine: 2, replacement: "console.log(info.name);", summary: "Removed credential logging." };
function runtime(output: unknown = proposal, usage: unknown = { inputTokens: 200, outputTokens: 40 }, timedOut = false, outputTokenLimit = 4096) {
  const executeNative = vi.fn(async () => ({ stopReason: "end_turn", content: [{ type: "text", text: JSON.stringify(output) }], usage, timedOut }));
  const factory = vi.fn(() => ({
    connectionIdentity: () => "fixture", resolvedWireApi: () => "responses", outputTokenLimit, resolvedPricingModel: () => "gpt-4o-mini",
    resolvedProvider: () => "openai", resolvedModel: () => "gpt-4o-mini",
    isAvailable: async () => true, executeNative,
  })) as unknown as typeof createNativeApiRuntime;
  return { factory, executeNative };
}

it.each([true, false])("limits a Pi edit to the cited finding range (intersects=%s)", async intersects => {
  const input = await fixture("example.js", false, false, original + "export const enabled = true;\n");
  const finding = { ...input.finding, startLine: 1, endLine: 2,
    fixExplanation: "Log the public name instead of the credential." };
  const line = intersects ? 2 : 3;
  const { factory, executeNative } = runtime({ ...proposal, startLine: line, endLine: line });
  const outcome = await proposePiFix({ ...input, finding }, factory);
  expect(outcome).toMatchObject({ failed: !intersects, tokens: 240 });
  expect(executeNative.mock.calls).toHaveLength(1);
  expect(JSON.stringify(executeNative.mock.calls[0])).toContain(finding.fixExplanation);
  const source = readFileSync(join(input.folder, "example.js"), "utf8");
  expect(source).toBe(intersects ? original.replace("console.log(info.apiToken);", proposal.replacement) + "export const enabled = true;\n"
    : original + "export const enabled = true;\n");
});

it("identifies a sole eligible committed source and rejects ambiguous or moved revisions", async () => {
  const single = await fixture();
  const head = (await single.git(single.folder, ["rev-parse", "HEAD"])).trim();
  expect(await solePiFixSource(single.folder, single.git)).toEqual({ path: "example.js", head });
  const ambiguous = await fixture("app/[literal]/example.js", false, true);
  const ambiguousHead = (await ambiguous.git(ambiguous.folder, ["rev-parse", "HEAD"])).trim();
  expect(await solePiFixSource(ambiguous.folder, ambiguous.git)).toBeUndefined();
  expect(await solePiFixSource(ambiguous.folder, ambiguous.git, "app/[literal]"))
    .toEqual({ path: "app/[literal]/example.js", head: ambiguousHead });
  expect(await solePiFixSource(ambiguous.folder, ambiguous.git, "app/literal")).toBeUndefined();
  const { factory } = runtime();
  expect(await proposePiFix({ ...single, expectedHead: "b".repeat(40) }, factory))
    .toMatchObject({ failed: true, error: "The worktree base changed after selecting the source file." });
  expect(factory).not.toHaveBeenCalled();
});

it("pins explicit reasoning effort before dispatch and refuses unsupported effort without spending", async () => {
  const input = await fixture();
  const { factory: makeRuntime, executeNative } = runtime();
  let effort = "medium";
  const factory: typeof createNativeApiRuntime = config => Object.assign(makeRuntime(config), {
    setReasoningEffort(value: string) {
      if (value !== "low") throw new Error("unsupported");
      effort = value;
    },
    reasoningConfiguration: () => ({ effort, options: ["low", "medium"] }),
  });
  expect(await proposePiFix({ ...input, reasoning: "max" }, factory)).toMatchObject({
    failed: true, costUsd: 0, error: expect.stringContaining("do not support"),
  });
  expect(executeNative).not.toHaveBeenCalled();
  expect(await proposePiFix({ ...input, reasoning: "low" }, factory)).toMatchObject({ failed: false, tokens: 240 });
  expect(effort).toBe("low");
  expect(executeNative).toHaveBeenCalledOnce();
});

it.each(["example.js", "example.mjs", "example.cjs", "example.mts", "example.cts"])("applies only a bounded Pi proposal to the disposable worktree for %s", async path => {
  const input = await fixture(path);
  const { factory, executeNative } = runtime();
  const result = await proposePiFix(input, factory);
  expect(result).toMatchObject({ failed: false, tokens: 240, reply: proposal.summary });
  expect(executeNative).toHaveBeenCalledOnce();
  expect(executeNative).toHaveBeenCalledWith(expect.any(String), expect.any(Array), [], undefined, expect.any(AbortSignal));
  expect(readFileSync(join(input.repo, path), "utf8")).toBe(original);
  expect(readFileSync(join(input.folder, path), "utf8")).toBe(original.replace("console.log(info.apiToken);", proposal.replacement));
});

it.each([
  ["pom.xml", "<project>\n  <version>1.2.0</version>\n</project>\n", "  <version>1.2.1</version>"],
  ["build.gradle", "dependencies {\n    implementation 'example:library:1.2.0'\n}\n", "    implementation 'example:library:1.2.1'"],
  ["build.gradle.kts", 'dependencies {\n    implementation("example:library:1.2.0")\n}\n', '    implementation("example:library:1.2.1")'],
  ["libs.versions.toml", '[versions]\nlibrary = "1.2.0"\n', 'library = "1.2.1"'],
])("applies a bounded dependency edit to %s", async (path, source, replacement) => {
  const input = await fixture(path, false, false, source);
  const { factory, executeNative } = runtime({ ...proposal, replacement, summary: "Updated the pinned version." });
  expect(await proposePiFix(input, factory)).toMatchObject({ failed: false, tokens: 240 });
  expect(executeNative).toHaveBeenCalledWith(expect.any(String), expect.any(Array), [], undefined, expect.any(AbortSignal));
  expect(readFileSync(join(input.folder, path), "utf8")).toBe(source.replace(source.split("\n")[1]!, replacement));
  expect(readFileSync(join(input.repo, path), "utf8")).toBe(source);
});

it.each([
  ["scripts/retention.bash", "#!/usr/bin/env bash", "retention_days=30", "retention_days=14"],
  ["scripts/retention.ps1", "# Retention policy", "$RetentionDays = 30", "$RetentionDays = 14"],
  ["scripts/Retention.PSM1", "# Retention module", "$RetentionDays = 30", "$RetentionDays = 14"],
  ["infra/retention.tf", "# Retention policy", "locals { retention_days = 30 }", "locals { retention_days = 14 }"],
])("applies a bounded retention fix to %s", async (path, header, originalSetting, replacement) => {
  const source = `${header}\n${originalSetting}\n`;
  const input = await fixture(path, false, false, source);
  input.finding = { ...input.finding, title: "Retention exceeds policy", description: "Use the approved 14-day value." };
  const { factory, executeNative } = runtime({ ...proposal, replacement, summary: "Reduced retention to 14 days." });
  expect(await proposePiFix(input, factory)).toMatchObject({ failed: false, tokens: 240 });
  expect(executeNative).toHaveBeenCalledWith(expect.any(String), expect.any(Array), [], undefined, expect.any(AbortSignal));
  expect(readFileSync(join(input.repo, path), "utf8")).toBe(source);
  expect(readFileSync(join(input.folder, path), "utf8")).toBe(`${header}\n${replacement}\n`);
});

it.each(["Containerfile", "Containerfile.release", "Dockerfile.production"])("proposes a bounded fix to %s", async path => {
  const source = "FROM alpine:3.20\nUSER root\n";
  const input = await fixture(path, false, false, source);
  input.finding = { ...input.finding, title: "Container runs as root", description: "Use a non-root runtime user." };
  const edit = { ...proposal, replacement: "USER 10001", summary: "Set a non-root runtime user." };
  expect(await proposePiFix(input, runtime(edit).factory)).toMatchObject({ failed: false, tokens: 240 });
  expect(readFileSync(join(input.repo, path), "utf8")).toBe(source);
  expect(readFileSync(join(input.folder, path), "utf8")).toBe("FROM alpine:3.20\nUSER 10001\n");
});

it.each([true, false])("cancels a Pi proposal before editing while preserving known spend (%s receipt)", async measured => {
  const input = await fixture();
  const controller = new AbortController();
  const { factory, executeNative } = runtime(proposal, measured ? { inputTokens: 200, outputTokens: 40 } : undefined);
  const respond = executeNative.getMockImplementation()!;
  executeNative.mockImplementationOnce(async () => {
    controller.abort();
    const reply = await respond();
    return measured ? reply : { ...reply, usage: undefined };
  });
  const outcome = await proposePiFix({ ...input, signal: controller.signal }, factory);
  expect(outcome).toMatchObject({ failed: true, timedOut: false, error: "The Pi proposal was cancelled.",
    ...(measured ? { tokens: 240, costUsd: expect.any(Number) } : { costUnknown: true }) });
  expect(executeNative).toHaveBeenCalledOnce();
  expect(await input.git(input.folder, ["status", "--porcelain"])).toBe("");
});

it("remediates a pinned Kubernetes manifest in the disposable worktree", async () => {
  const source = "apiVersion: v1\nkind: Pod\nmetadata:\n  name: review-fixture\nspec:\n  hostNetwork: true\n";
  const input = await fixture("pod.yaml", false, false, source);
  input.finding = { ...input.finding, title: "Host networking enabled", description: "The workload uses the host network.", startLine: 6 };
  const edit = { startLine: 6, endLine: 6, replacement: "  hostNetwork: false", summary: "Disabled host networking." };
  const { factory, executeNative } = runtime(edit);
  expect(await proposePiFix(input, factory)).toMatchObject({ failed: false, reply: edit.summary, tokens: 240 });
  expect(executeNative).toHaveBeenCalledOnce();
  expect(readFileSync(join(input.repo, "pod.yaml"), "utf8")).toBe(source);
  expect(readFileSync(join(input.folder, "pod.yaml"), "utf8")).toBe(source.replace("hostNetwork: true", "hostNetwork: false"));
});

it("keeps a CloudFormation bucket remediation within the committed manifest", async () => {
  const source = "AWSTemplateFormatVersion: '2010-09-09'\nResources:\n  Bucket:\n    Type: AWS::S3::Bucket\n    Properties:\n      PublicAccessBlockConfiguration:\n        BlockPublicAcls: false\n";
  const input = await fixture("bucket.yml", false, false, source);
  input.finding = { ...input.finding, title: "Public ACLs allowed", description: "Block public ACLs.", startLine: 7 };
  const edit = { startLine: 7, endLine: 7, replacement: "        BlockPublicAcls: true", summary: "Blocked public ACLs." };
  expect(await proposePiFix(input, runtime(edit).factory)).toMatchObject({ failed: false, reply: edit.summary });
  expect(readFileSync(join(input.folder, "bucket.yml"), "utf8")).toBe(source.replace("BlockPublicAcls: false", "BlockPublicAcls: true"));
});

it("rejects a malformed workflow edit before changing the pinned source", async () => {
  const path = ".github/workflows/ci.yml";
  const source = "on: push\npermissions: write-all\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo check\n";
  const input = await fixture(path, false, false, source);
  expect(await solePiFixSource(input.folder, input.git)).toBeUndefined();
  const edit = { startLine: 2, endLine: 2, replacement: "permissions: [", summary: "Invalid YAML." };
  expect(await proposePiFix(input, runtime(edit).factory)).toMatchObject({
    failed: true, error: "The Pi edit would leave the approved GitHub Actions workflow format.", tokens: 240,
  });
  expect(readFileSync(join(input.folder, path), "utf8")).toBe(source);
});

it.each(["Secret", "ConfigMap"])("excludes unsupported Kubernetes %s before dispatch and rejects a proposal that creates it", async kind => {
  const source = "apiVersion: v1\nkind: Pod\nmetadata:\n  name: review-fixture\n";
  const unsupportedSource = source.replace("kind: Pod", `kind: ${kind}`);
  const unsupportedInput = await fixture("manifest.yml", false, false, unsupportedSource);
  const proposed = runtime({ startLine: 2, endLine: 2, replacement: `kind: ${kind}`, summary: "Changed kind." });
  expect(await proposePiFix(unsupportedInput, proposed.factory)).toMatchObject({ error: expect.stringContaining("unchanged committed text files"), tokens: 0, costUsd: 0 });
  expect(proposed.factory).not.toHaveBeenCalled();

  const input = await fixture("manifest.yml", false, false, source);
  expect(await proposePiFix(input, proposed.factory)).toMatchObject({
    failed: true, error: "The Pi edit would leave the approved infrastructure manifest format.", tokens: 240,
  });
  expect(readFileSync(join(input.folder, "manifest.yml"), "utf8")).toBe(source);
});

it.each([true, false])("distinguishes a confirmed authentication refusal from unknown spend (confirmed %s)", async confirmed => {
  const input = await fixture();
  const { factory, executeNative } = runtime();
  executeNative.mockResolvedValueOnce({
    stopReason: "error", content: [], error: "401 authentication failed",
    ...(confirmed ? { authenticationRejected: true } : {}),
    usage: undefined, timedOut: false,
  } as never);
  const result = await proposePiFix(input, factory);
  expect(result).toMatchObject(confirmed
    ? { failed: true, costUsd: 0, tokens: 0, error: expect.stringContaining("authentication failed") }
    : { failed: true, costUnknown: true });
  expect(executeNative).toHaveBeenCalledOnce();
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});

it.each(["complete", "second cap", "unknown usage", "authentication refusal"] as const)(
  "settles both known proposal receipts and applies only complete JSON after a capped reply (%s)", async mode => {
    const input = await fixture();
    const { factory, executeNative } = runtime(proposal, { inputTokens: 200, outputTokens: 40 }, false, 256);
    const checkpoint = {
      stopReason: "max_tokens", content: [{ type: "text", text: "discarded partial proposal" }],
      checkpoint: { reason: "max_output_tokens", discardedToolCalls: 0 },
      usage: { inputTokens: 150, outputTokens: 256 }, timedOut: false,
    };
    executeNative.mockResolvedValueOnce(checkpoint);
    if (mode === "second cap") executeNative.mockResolvedValueOnce(checkpoint);
    if (mode === "unknown usage") executeNative.mockRejectedValueOnce(new Error("receipt lost"));
    if (mode === "authentication refusal") executeNative.mockResolvedValueOnce({
      stopReason: "error", content: [], authenticationRejected: true, error: "401 authentication failed",
    } as never);
    const result = await proposePiFix(input, factory);
    expect(executeNative).toHaveBeenCalledTimes(2);
    expect(executeNative).toHaveBeenLastCalledWith(expect.stringContaining("earlier response was capped"),
      expect.not.arrayContaining([expect.objectContaining({ role: "assistant" })]), [], undefined, expect.any(AbortSignal));
    expect(result).toMatchObject({ failed: mode !== "complete", costUsd: expect.any(Number),
      tokens: mode === "complete" ? 646 : mode === "second cap" ? 812 : 406 });
    expect(result.costUnknown).toBe(mode === "unknown usage" ? true : undefined);
    expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(mode === "complete"
      ? original.replace("console.log(info.apiToken);", proposal.replacement) : original);
  },
);

it("uses the selected provider and its lower enforced cap for an eligible fix", async () => {
  const input = await fixture();
  const admitted = runtime(proposal, { inputTokens: 200, outputTokens: 40 }, false, 256);
  const denied = runtime();
  await expect(proposePiFix({ ...input, provider: "azure" }, denied.factory)).resolves.toMatchObject({
    failed: true, error: expect.stringContaining("the selected provider with known pricing"),
  });
  expect(denied.executeNative).not.toHaveBeenCalled();
  const result = await proposePiFix({ ...input, provider: "openai" }, admitted.factory);
  expect(result).toMatchObject({ failed: false, costUsd: expect.any(Number) });
  expect(admitted.factory).toHaveBeenCalledWith(expect.objectContaining({ provider: "openai" }));
  expect(admitted.executeNative).toHaveBeenCalledOnce();
});

it("accepts a pinned Azure Responses route for bounded remediation", async () => {
  const input = await fixture();
  const { executeNative } = runtime();
  const factory = vi.fn(() => ({
    connectionIdentity: () => "azure-fixture", resolvedWireApi: () => "responses",
    resolvedProvider: () => "azure", resolvedModel: () => "gpt-4o-mini",
    resolvedPricingModel: () => "gpt-4o-mini", outputTokenLimit: 4096, isAvailable: async () => true, executeNative,
  })) as unknown as typeof createNativeApiRuntime;
  const result = await proposePiFix({ ...input, provider: "azure" }, factory);
  expect(result).toMatchObject({ failed: false, tokens: 240 });
  expect(factory).toHaveBeenCalledWith(expect.objectContaining({ provider: "azure" }));
  expect(executeNative).toHaveBeenCalledWith(expect.any(String), expect.any(Array), [], undefined, expect.any(AbortSignal));
});

it("refuses a proposal if the connection changes despite matching provider and model", async () => {
  const input = await fixture();
  const mock = runtime();
  const connection = vi.fn().mockReturnValueOnce("original").mockReturnValueOnce("original").mockReturnValue("changed");
  const factory = (() => ({ ...mock.factory({ type: "api", timeout: 1000 }), connectionIdentity: connection })) as unknown as typeof createNativeApiRuntime;
  await expect(proposePiFix(input, factory)).resolves.toMatchObject({ failed: true, costUnknown: true });
  expect(mock.executeNative).toHaveBeenCalledOnce();
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});

it.each(["before dispatch", "after dispatch"] as const)("rejects a changed remediation wire (%s)", async phase => {
  const input = await fixture();
  const mock = runtime();
  let wire = "responses";
  const execute = mock.executeNative.getMockImplementation()!;
  mock.executeNative.mockImplementation(async () => {
    wire = "chat_completions";
    return execute();
  });
  const factory = (() => ({
    ...mock.factory({ type: "api", timeout: 1000 }),
    resolvedWireApi: () => wire,
    isAvailable: async () => {
      if (phase === "before dispatch") wire = "chat_completions";
      return true;
    },
  })) as unknown as typeof createNativeApiRuntime;
  const result = await proposePiFix(input, factory);
  expect(result).toMatchObject(phase === "before dispatch"
    ? { failed: true, error: "The Pi proposal connection changed before dispatch." }
    : { failed: true, costUnknown: true });
  expect(mock.executeNative).toHaveBeenCalledTimes(phase === "before dispatch" ? 0 : 1);
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});

it("does not apply a proposal when measured usage exceeds a lower provider cap", async () => {
  const input = await fixture();
  const metered = runtime(proposal, { inputTokens: 200, outputTokens: 257 }, false, 256);
  await expect(proposePiFix(input, metered.factory)).resolves.toMatchObject({ failed: true, costUnknown: true });
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});

it("refuses to apply a metered proposal after the worktree base moves without changing the source bytes", async () => {
  const input = await fixture();
  const { factory, executeNative } = runtime();
  const originalExecute = executeNative.getMockImplementation()!;
  executeNative.mockImplementationOnce(async () => {
    await input.git(input.folder, ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "commit", "--allow-empty", "-qm", "Move the disposable base"]);
    return originalExecute();
  });
  const result = await proposePiFix(input, factory);
  expect(result).toMatchObject({ failed: true, error: "The worktree Git base changed while Pi was reviewing it.",
    costUsd: expect.any(Number), tokens: 240 });
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});

it.each([
  { ...proposal, path: "other.js" },
  { ...proposal, startLine: 1, endLine: 1 },
  { ...proposal, replacement: "\0" },
])("refuses a malformed or unscoped Pi proposal", async edit => {
  const input = await fixture();
  expect(await proposePiFix(input, runtime(edit).factory)).toMatchObject({ failed: true });
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});

it("does not send an over-budget request or apply an unmetered result", async () => {
  const input = await fixture();
  const { factory, executeNative } = runtime();
  expect(await proposePiFix({ ...input, budget: 0.000001 }, factory)).toMatchObject({ failed: true, budgetExhausted: true });
  expect(executeNative).not.toHaveBeenCalled();
  expect(await proposePiFix(input, runtime(proposal, null).factory)).toMatchObject({ failed: true, costUnknown: true });
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});


it("applies a literal single-file fix to an inventory source extension and preserves Git checkout line endings", async () => {
  const sourcePath = "example's settings, local.mjs";
  const input = await fixture(sourcePath, true);
  expect(readFileSync(join(input.folder, sourcePath), "utf8")).toBe(original.replace(/\n/g, "\r\n"));
  const { factory, executeNative } = runtime();
  const result = await proposePiFix(input, factory);
  expect(result).toMatchObject({ failed: false, tokens: 240 });
  expect(executeNative).toHaveBeenCalledOnce();
  expect(await input.git(input.folder, ["status", "--porcelain=v1"])).toContain(sourcePath);
  expect(readFileSync(join(input.folder, sourcePath), "utf8"))
    .toBe(original.replace("console.log(info.apiToken);", proposal.replacement).replace(/\n/g, "\r\n"));
  expect(readFileSync(join(input.repo, sourcePath), "utf8")).toBe(original);
});

it("sends only the numbered finding window for a large single-file fix", async () => {
  const prefix = "// outside-window marker\n" + "// filler line in the source\n".repeat(1499);
  const input = await fixture("large.js", false, false, prefix + original);
  input.finding.startLine = 1502;
  const { factory, executeNative } = runtime({ ...proposal, startLine: 1502, endLine: 1502 });
  await expect(proposePiFix(input, factory)).resolves.toMatchObject({ failed: false, tokens: 240 });
  expect(executeNative).toHaveBeenCalledOnce();
  const messages = (executeNative.mock.calls[0] as unknown[])[1];
  const request = JSON.stringify(messages);
  expect(request).toContain("1502: console.log(info.apiToken);");
  expect(request).not.toContain("outside-window marker");
  expect(readFileSync(join(input.folder, "large.js"), "utf8"))
    .toBe(prefix + original.replace("console.log(info.apiToken);", proposal.replacement));
  expect(readFileSync(join(input.repo, "large.js"), "utf8")).toBe(prefix + original);
});

it("windows a dense primary source when numbering pushes it over the context limit", async () => {
  const prefix = "// outside-window marker\n" + "\n".repeat(4500);
  const input = await fixture("dense.js", false, false, prefix + original);
  const line = 4503;
  input.finding.startLine = line;
  const { factory, executeNative } = runtime({ ...proposal, startLine: line, endLine: line });
  expect(await proposePiFix(input, factory)).toMatchObject({ failed: false, tokens: 240 });
  const request = JSON.stringify((executeNative.mock.calls[0] as unknown[])[1]);
  expect(request).toContain(`${line}: console.log(info.apiToken);`);
  expect(request).not.toContain("outside-window marker");
});

it("counts numbered extra files against the shared source limit before dispatch", async () => {
  const input = await fixture("example.js", false, "\n".repeat(12000));
  const { factory } = runtime();
  expect(await proposePiFix({ ...input, includeFile: ["additional.js"] }, factory)).toMatchObject({
    failed: true, error: expect.stringContaining("remaining Pi context limit"),
  });
  expect(factory).not.toHaveBeenCalled();
});

it.each([false, true])("bounds a fix beside an oversized neighboring line (edit reaches omitted line %s)", async reachesOmittedLine => {
  const tail = "// OUTSIDE_FIX_CONTEXT_" + "x".repeat(25 * 1024) + "\n";
  const input = await fixture("large.js", false, false, original + tail);
  const { factory, executeNative } = runtime({ ...proposal, endLine: reachesOmittedLine ? 3 : 2 });
  await expect(proposePiFix(input, factory)).resolves.toMatchObject({ failed: reachesOmittedLine, tokens: 240 });
  const request = JSON.stringify((executeNative.mock.calls[0] as unknown[])[1]);
  expect(request).toContain("2: console.log(info.apiToken);");
  expect(request).not.toContain("OUTSIDE_FIX_CONTEXT_");
  const file = readFileSync(join(input.folder, "large.js"), "utf8");
  expect(file).toBe((reachesOmittedLine ? original : original.replace("console.log(info.apiToken);", proposal.replacement)) + tail);
});

it("declines an oversized citation before model dispatch", async () => {
  const source = original.replace("console.log(info.apiToken);", "console.log(info.apiToken); //" + "x".repeat(25 * 1024));
  const input = await fixture("large.js", false, false, source);
  const { factory } = runtime();
  await expect(proposePiFix(input, factory)).resolves.toMatchObject({ failed: true, error: expect.stringContaining("source window around the finding") });
  expect(factory).not.toHaveBeenCalled();
});

it("rejects an edit spanning more than twelve lines when the finding has no line", async () => {
  const source = original + "// retained fixture line\n".repeat(16);
  const input = await fixture("unlocated.js", false, false, source);
  const { factory } = runtime({ ...proposal, startLine: 1, endLine: 13 });
  await expect(proposePiFix({ ...input, finding: { ...input.finding, startLine: undefined } }, factory))
    .resolves.toMatchObject({ failed: true, tokens: 240 });
  expect(readFileSync(join(input.folder, "unlocated.js"), "utf8")).toBe(source);
});

it("refuses a checkout with changes beyond Git line-ending conversion", async () => {
  const sourcePath = "src-guard.mjs";
  const input = await fixture(sourcePath, true);
  const changedSource = original.replace("example", "modified").replace(/\n/g, "\r\n");
  writeFileSync(join(input.folder, sourcePath), changedSource);
  const { factory, executeNative } = runtime();
  expect(await proposePiFix(input, factory)).toMatchObject({ failed: true, error: expect.stringContaining("unchanged committed text files") });
  expect(executeNative).not.toHaveBeenCalled();
  expect(readFileSync(join(input.folder, sourcePath), "utf8")).toBe(changedSource);
});


const multiProposal = { summary: proposal.summary, edits: [
  { path: "example.js", startLine: 2, endLine: 2, replacement: proposal.replacement },
  { path: "additional.js", startLine: 1, endLine: 1, replacement: "const debug = false;" },
] };

it("applies edits to the finding and one explicitly approved file in the disposable worktree", async () => {
  const input = await fixture("example.js", false, true);
  const { factory, executeNative } = runtime(multiProposal);
  expect(await proposePiFix({ ...input, includeFile: ["additional.js"] }, factory)).toMatchObject({ failed: false });
  expect(executeNative).toHaveBeenCalledOnce();
  expect(await input.git(input.folder, ["status", "--porcelain=v1"])).toBe(" M additional.js\n M example.js\n");
  expect(await input.git(input.repo, ["status", "--porcelain=v1"])).toBe("");
});

it("uses expanded committed context for both approved files", async () => {
  const extra = "const debug = true;\n" + "// supplemental configuration context\n".repeat(900);
  const input = await fixture("example.js", false, extra);
  const { factory, executeNative } = runtime(multiProposal);
  expect(await proposePiFix({ ...input, includeFile: ["additional.js"] }, factory)).toMatchObject({ failed: false });
  expect(executeNative).toHaveBeenCalledOnce();
  expect(JSON.stringify(executeNative.mock.calls[0])).toContain("901: // supplemental configuration context");
  expect(await input.git(input.folder, ["status", "--porcelain=v1"])).toBe(" M additional.js\n M example.js\n");
  expect(await input.git(input.repo, ["status", "--porcelain=v1"])).toBe("");
});

it("refuses expanded remediation context when the connection has no verified window", async () => {
  const input = await fixture("example.js", false, "// supplemental context\n".repeat(1300));
  const { factory, executeNative } = runtime(multiProposal);
  const unlisted = (() => ({
    ...factory({ type: "api", timeout: 5000 }),
    resolvedModel: () => "fixture-no-verified-context",
  })) as unknown as typeof createNativeApiRuntime;
  expect(await proposePiFix({ ...input, includeFile: ["additional.js"] }, unlisted)).toMatchObject({
    failed: true, error: expect.stringContaining("verified context window"),
  });
  expect(executeNative).not.toHaveBeenCalled();
  expect(await input.git(input.folder, ["status", "--porcelain=v1"])).toBe("");
});

it.each(["unapproved.js", "../outside.js", "example.js"])("rejects unauthorized or duplicate proposal path %s before applying any edit", async path => {
  const input = await fixture("example.js", false, true);
  const edited = { ...multiProposal, edits: [multiProposal.edits[0], { ...multiProposal.edits[1], path }] };
  expect(await proposePiFix({ ...input, includeFile: ["additional.js"] }, runtime(edited).factory)).toMatchObject({ failed: true });
  expect(await input.git(input.folder, ["status", "--porcelain=v1"])).toBe("");
});

it("rolls back a staged multi-file proposal if the second rename fails", async () => {
  const input = await fixture("example.js", false, true);
  renameControl.failTarget = "/additional.js";
  expect(await proposePiFix({ ...input, includeFile: ["additional.js"] }, runtime(multiProposal).factory)).toMatchObject({
    failed: true, costUsd: expect.any(Number), tokens: 240, error: "The Pi edit could not be applied safely.",
  });
  expect(await input.git(input.folder, ["status", "--porcelain=v1"])).toBe("");
});


it("retains measured provider usage on timeout without applying valid-looking output", async () => {
  const input = await fixture();
  const valid = await proposePiFix(input, runtime(proposal, { inputTokens: 200, outputTokens: 40 }, true).factory);
  expect(valid).toMatchObject({ failed: true, timedOut: true, costUsd: expect.any(Number), tokens: 240 });
  expect(valid.costUnknown).toBeUndefined();
  const missing = await proposePiFix(input, runtime(proposal, null, true).factory);
  expect(missing).toMatchObject({ failed: true, timedOut: true, costUnknown: true });
  expect(await input.git(input.folder, ["status", "--porcelain=v1"])).toBe("");
});

const dockerImage = process.env.ZERO_FIX_REHEARSAL_DOCKER_IMAGE;
const verificationProfiles = ["portable patch", "bulk Pi patch", "attached bulk Pi patch", "ES module", "host", "interrupted proposal", "terminated host check", "capped Responses", "multi-file host", "unlocated finding", "historical SARIF citation", "GitHub code scanning citation", "verified source reuse", "sole source", "sole source under explicit repo", "directory scan target", "directory-relative finding path", "Pi subdirectory snapshot collision", "directory absent from checkout", "file scan target", "absolute finding path", "Kubernetes YAML", "GitHub Actions workflow", "SQL migration", "Maven manifest", "uncited Maven dependency", "NGINX configuration", "Apache configuration", "Caddy configuration", "systemd service", "systemd socket", "Containerfile", ...(dockerImage ? ["docker setup", "network-enabled Docker"] : [])];
it.runIf(Boolean(process.env.ZERO_FIX_REHEARSAL_CLI)).each(verificationProfiles)("commits the metered Pi remediation through the release CLI with %s verification", async profile => {
  const root = mkdtempSync(join(tmpdir(), "0-pi-fix-release-"));
  folders.push(root);
  const home = join(root, "home"), repo = join(root, "source"), dbPath = join(root, "findings.sqlite");
  mkdirSync(home);
  mkdirSync(repo);
  const emptyConfig = join(root, "empty.gitconfig");
  writeFileSync(emptyConfig, "");
  const gitEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_SYSTEM: emptyConfig, GIT_CONFIG_GLOBAL: emptyConfig };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8",
    env: gitEnv,
  }).trim();
  git("init", "-q", "--template=", "-b", "main");
  const manifest = profile === "Kubernetes YAML";
  const attachedBulk = profile === "attached bulk Pi patch";
  const bulk = profile === "bulk Pi patch" || attachedBulk;
  const portable = profile === "portable patch" || bulk;
  const workflow = portable || profile === "GitHub Actions workflow";
  const sql = profile === "SQL migration";
  const uncitedMaven = profile === "uncited Maven dependency";
  const maven = profile === "Maven manifest" || uncitedMaven;
  const nginx = profile === "NGINX configuration";
  const apache = profile === "Apache configuration";
  const caddy = profile === "Caddy configuration";
  const socket = profile === "systemd socket";
  const systemd = profile === "systemd service" || socket;
  const snapshotCollision = profile === "Pi subdirectory snapshot collision";
  const patchOnly = portable || systemd || snapshotCollision;
  const container = profile === "Containerfile";
  const moduleExtension = profile === "ES module" ? ".mjs" : ".js";
  const sourcePath = workflow ? ".github/workflows/ci.yml" : container ? "deploy/Containerfile.release" : maven ? "app/pom.xml" : snapshotCollision ? "app/service/settings.js" : systemd ? (socket ? "deploy/app.socket" : "deploy/app.service") : caddy ? "deploy/Caddyfile" : nginx ? "deploy/nginx.conf" : apache ? "deploy/httpd.conf" : manifest ? "app/pod.yaml" : sql ? "supabase/migrations/001_policy.sql" : `app/(fixture)/[setting]/owner's settings, 本地 & policy;${moduleExtension}`;
  const source = workflow ? "on: push\npermissions: write-all\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo check\n" : container ? "FROM alpine:3.20\nUSER root\n" : maven
    ? "<project><dependencyManagement><dependencies>\n  <!-- Local transitive dependency pins -->\n</dependencies></dependencyManagement></project>\n"
    : systemd ? (socket ? "[Socket]\nSocketMode=0666\n" : "[Service]\nNoNewPrivileges=false\n")
    : caddy ? "localhost {\n  header X-Content-Type-Options off\n}\n"
    : nginx ? "http {\n  server_tokens on;\n}\n"
    : apache ? "<Directory /srv/www>\n  Options +Indexes\n</Directory>\n" : manifest ? "apiVersion: v1\nkind: Pod\nmetadata:\n  name: review-fixture\nspec:\n  hostNetwork: true\n"
    : sql ? "alter table tenant_notes disable row level security;\n" : original;
  const edit = workflow ? { startLine: 2, endLine: 2, replacement: "permissions: { contents: read }", summary: "Reduced workflow token permissions." } : container ? { ...proposal, replacement: "USER 10001", summary: "Set a non-root runtime user." } : maven ? { startLine: 2, endLine: 2, replacement: "  <dependency><groupId>org.apache.commons</groupId><artifactId>commons-text</artifactId><version>1.10.0</version></dependency>", summary: "Pinned the fixed transitive dependency version." }
    : socket ? { ...proposal, replacement: "SocketMode=0660", summary: "Restricted access to the socket." }
    : systemd ? { ...proposal, replacement: "NoNewPrivileges=true", summary: "Prevented privilege elevation." }
    : caddy ? { startLine: 2, endLine: 2, replacement: "  header X-Content-Type-Options nosniff", summary: "Enabled the nosniff header." }
    : nginx ? { startLine: 2, endLine: 2, replacement: "  server_tokens off;", summary: "Disabled version disclosure." }
    : apache ? { startLine: 2, endLine: 2, replacement: "  Options -Indexes", summary: "Disabled directory listing." }
    : manifest ? { startLine: 6, endLine: 6, replacement: "  hostNetwork: false", summary: "Disabled host networking." }
    : sql ? { startLine: 1, endLine: 1, replacement: "alter table tenant_notes enable row level security;",
      summary: "Enabled row-level security." } : proposal;
  const siblingPath = "app/(fixture)/s/owner's settings, 本地 & policy;.js";
  const secondWorkflow = ".github/workflows/second.yml";
  const configPath = "app/config.js";
  const multi = profile === "multi-file host";
  const explicitRepoSource = profile === "sole source under explicit repo";
  const soleSource = profile === "sole source" || explicitRepoSource;
  const fileScanTarget = profile === "file scan target";
  const absentFromCheckout = profile === "directory absent from checkout";
  const relativeFindingPath = profile === "directory-relative finding path" || snapshotCollision;
  const relativePath = sourcePath.split("/").at(-1)!;
  const directoryScanTarget = profile === "directory scan target" || absentFromCheckout;
  const historicalSarif = profile === "historical SARIF citation";
  const githubCitation = profile === "GitHub code scanning citation";
  const importedCitation = historicalSarif || githubCitation;
  const verifiedSourceReuse = profile === "verified source reuse";
  const unlocated = verifiedSourceReuse || importedCitation || uncitedMaven || profile === "unlocated finding" || soleSource || fileScanTarget || directoryScanTarget;
  const capped = profile === "capped Responses";
  const prefix = multi ? "// outside primary source window\n" + "// filler line in the source\n".repeat(1499) : "";
  const findingLine = multi ? 1502 : edit.startLine;
  mkdirSync(dirname(join(repo, sourcePath)), { recursive: true });
  if (!soleSource) {
    mkdirSync(dirname(join(repo, siblingPath)), { recursive: true });
    writeFileSync(join(repo, siblingPath), original);
    writeFileSync(join(repo, configPath), "const debug = true;\n");
  } else {
    writeFileSync(join(repo, "README.md"), "Synthetic remediation fixture.\n");
  }
  writeFileSync(join(repo, sourcePath), prefix + source);
  if (snapshotCollision) writeFileSync(join(repo, relativePath), original);
  if (attachedBulk) writeFileSync(join(repo, secondWorkflow), source);
  if (explicitRepoSource) writeFileSync(join(repo, configPath), "const debug = true;\n");
  git("--literal-pathspecs", "add", "--", sourcePath, ...(snapshotCollision ? [relativePath] : []), ...(attachedBulk ? [secondWorkflow] : []), ...(explicitRepoSource ? [configPath] : []), ...(soleSource ? ["README.md"] : [siblingPath, configPath]));
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Add synthetic source");
  const sourceHead = git("rev-parse", "HEAD");
  if (absentFromCheckout) {
    git("switch", "-qc", "other");
    git("--literal-pathspecs", "rm", "--", sourcePath);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Remove the scan directory");
  }
  const checkoutHead = git("rev-parse", "HEAD");
  const otherRepo = join(root, "unrelated");
  mkdirSync(otherRepo);
  execFileSync("git", ["-C", otherRepo, "init", "-q", "--template="], {
    env: gitEnv,
  });
  const db = new osecDB(dbPath);
  try {
    db.createScan({ target: explicitRepoSource ? "" : fileScanTarget ? join(repo, sourcePath) : (directoryScanTarget || relativeFindingPath && !snapshotCollision) ? join(repo, dirname(sourcePath)) : snapshotCollision ? "service" : repo, depth: "default", format: "json" }, "fixture-scan");
    db.saveFinding("fixture-scan", {
      id: "fixture-finding", templateId: "review", title: socket ? "Socket is writable by all users" : systemd ? "Service can gain privileges" : workflow ? "Workflow token has broad write permissions" : container ? "Container runs as root" : maven ? "org.apache.commons/commons-text 1.9 has GHSA-599f-7c49-w659" : manifest ? "Host networking enabled" : sql ? "Row-level security disabled" : apache ? "Apache directory listing enabled" : "Credential appears in logs",
      description: socket ? "Restrict the socket to its owner and group." : systemd ? "Enable NoNewPrivileges for the service." : workflow ? "The workflow only reads repository content." : container ? "Use a non-root runtime user." : maven ? "org.apache.commons/commons-text 1.9 has GHSA-599f-7c49-w659. Fixed in 1.10.0." : manifest ? "The workload uses the host network." : sql ? "The migration disables row-level security." : apache ? "Disable directory listing for /srv/www." : "Use the public name in the log.",
      severity: "medium", category: "information-disclosure", status: "confirmed", timestamp: Date.now(),
      ...(unlocated ? {} : { reviewAnnotation: {
        path: profile === "absolute finding path" ? join(git("rev-parse", "--show-toplevel"), sourcePath)
          : relativeFindingPath ? relativePath : sourcePath,
        startLine: findingLine,
      } }),
      evidence: { request: importedCitation ? sourcePath + (historicalSarif ? ":" + findingLine : "") : "synthetic fixture",
        response: "The logger receives a token field.",
        ...(githubCitation ? { analysis: "Imported from GitHub Code Scanning (fixture)." } : {}) },
    });
    if (attachedBulk) db.saveFinding("fixture-scan", {
      id: "fixture-second", templateId: "review", title: "Second workflow has broad permissions", description: "The workflow only reads repository content.",
      severity: "medium", category: "information-disclosure", status: "confirmed", timestamp: Date.now(),
      reviewAnnotation: { path: secondWorkflow, startLine: 2 }, evidence: { request: "second workflow", response: "Broad permissions." },
    });
    if (verifiedSourceReuse) db.setFindingModelVerification("fixture-finding", {
      verdict: "uncertain", reasoning: "The selected source is pinned.", verifiedAt: new Date().toISOString(),
      sourceHead, sourcePath: relativePath, sourceRepositoryPath: sourcePath, sourceScope: "finding-files",
    });
    db.completeScan("fixture-scan", snapshotCollision || uncitedMaven ? {
      source: "pi-committed-review", folder: snapshotCollision ? join(repo, dirname(sourcePath)) : repo,
      originalReport: { sourceReview: { runner: "pi", head: sourceHead, ...(snapshotCollision ? { worktreeDigest: "a".repeat(64) } : {}) } },
    } : { totalAttacks: 0, ...(importedCitation ? { ciImport: { source: githubCitation ? "github-alerts" : "sarif" } } : {}) });
  } finally { db.close(); }
  const model = "gpt-4o-mini";
  const interrupted = profile === "interrupted proposal";
  let cancelCli: (() => void) | undefined;
  let streamClosed = false;
  let handshakes = 0;
  const received: { header?: string; body: string }[] = [];
  const server = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    if (attachedBulk && request.url?.startsWith("/api/")) {
      const send = (body: unknown) => response.writeHead(200, { "content-type": "application/json", "x-0-engine-id": "fixture-engine" }).end(JSON.stringify(body));
      expect(request.headers.authorization).toBe("Bearer synthetic-loopback-fixture-engine-token");
      if (request.url === "/api/backend/handshake") {
        handshakes++;
        send({ protocolVersion: 1, engineId: "fixture-engine", capabilities: ["sessions", "source-review-fix-proposal-v1"], platform: { os: "linux", pathStyle: "posix" } });
      } else if (request.url === "/api/console/sessions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const session = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (session.runtime.reasoningEffort !== "low") { response.writeHead(400).end(); return; }
        send({ session: { id: "fixture-session" } });
      } else if (request.url.endsWith("/configuration")) {
        send({});
      } else if (request.url.endsWith("/fix-proposal")) {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(part as Buffer);
        const body = Buffer.concat(parts).toString("utf8");
        received.push({ header: request.headers.authorization, body });
        const payload = JSON.parse(body);
        send({ proposal: { failed: false, timedOut: false, budgetExhausted: false, tokens: 240, costUsd: 0.001,
          sourceHead, proposal: { payloadDigest: payload.payloadDigest, output: JSON.stringify(edit) } } });
      } else response.writeHead(404).end();
      return;
    }
    if (request.url !== (capped ? "/v1/responses" : "/v1/chat/completions")) { response.writeHead(404).end(); return; }
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = Buffer.concat(parts).toString("utf8");
    received.push({ header: request.headers.authorization, body });
    if (interrupted) {
      response.on("close", () => { streamClosed = true; });
      response.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      cancelCli?.();
      return;
    }
    if (capped) {
      const first = received.length === 1;
      const output = [{ type: "message", id: "msg_fixture", role: "assistant", status: first ? "incomplete" : "completed",
        content: [{ type: "output_text", text: first ? "fixture-partial-json" : JSON.stringify(proposal), annotations: [] }] }];
      response.writeHead(200, { "content-type": "text/event-stream" });
      const terminal = {
        type: first ? "response.incomplete" : "response.completed",
        response: { id: first ? "resp_capped" : "resp_complete", status: first ? "incomplete" : "completed",
          ...(first ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
          output, usage: { input_tokens: 200, output_tokens: first ? 4096 : 40 } },
      };
      const events = first ? [terminal] : [
        { type: "response.output_item.added", output_index: 0, item: { ...output[0], status: "in_progress", content: [] } },
        { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: JSON.stringify(proposal) },
        { type: "response.output_item.done", output_index: 0, item: output[0] },
        terminal,
      ];
      response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
      return;
    }
    const common = { id: "chatcmpl-fix-fixture", created: 1700000000, model };
    const scopedProposal = {
      ...multiProposal,
      edits: [{ ...multiProposal.edits[0], path: sourcePath, startLine: findingLine, endLine: findingLine }, { ...multiProposal.edits[1], path: configPath }],
    };
    const message = { role: "assistant", content: JSON.stringify(multi ? scopedProposal : edit) };
    const usage = { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 };
    if (JSON.parse(body).stream) {
      const sse = (frame: unknown) => "data: " + JSON.stringify(frame) + "\n\n";
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] })
        + sse({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
        + sse({ ...common, object: "chat.completion.chunk", choices: [], usage }) + "data: [DONE]\n\n");
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...common, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
    }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const port = (server.address() as { port: number }).port;
    const cli = process.env.ZERO_FIX_REHEARSAL_CLI!;
    const nodeEntry = cli.endsWith(".js");
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const checkPatch = `grep -Fq ${quote(edit.replacement)} ${quote(sourcePath)}`;
    const checkConfig = multi ? ` && grep -Fq 'const debug = false;' '${configPath}'` : "";
    const setup = profile === "docker setup";
    const online = profile === "network-enabled Docker";
    const checkStarted = join(root, "check-started");
    const checkTerminated = profile === "terminated host check";
    const verificationArgs = checkTerminated ? [
      "--test", `printf started > ${quote(checkStarted)}; sleep 60`,
      "--test", `printf unexpected > ${quote(join(root, "second-check"))}`,
    ] : patchOnly ? [] : setup ? [
      "--sandbox", "docker", "--sandbox-image", dockerImage!,
      "--sandbox-setup", `grep -Fq 'console.log(info.apiToken);' ${quote(sourcePath)} && printf ready > /cache/fixture-ready`,
      "--test", `test "$(cat /cache/fixture-ready)" = ready && ${checkPatch}`,
    ] : online ? [
      "--sandbox", "docker", "--sandbox-image", dockerImage!, "--sandbox-network",
      "--test", `ls /sys/class/net | grep -qv '^lo$' && ${checkPatch}`,
    ] : ["--test", `test "$(git rev-parse --show-toplevel)" = "$(pwd -P)" && ${checkPatch}${checkConfig}`];
    const execution = promisify(execFile)(nodeEntry ? process.execPath : cli, [...(nodeEntry ? [cli] : []), "findings", ...(bulk ? ["burndown", "--limit", attachedBulk ? "2" : "1"] : ["fix", "fixture-finding"]),
      "--repo", explicitRepoSource ? join(repo, dirname(sourcePath)) : repo, "--db-path", dbPath, ...(profile === "host" || absentFromCheckout || systemd || snapshotCollision || explicitRepoSource || uncitedMaven || bulk || importedCitation || verifiedSourceReuse ? [] : ["--provider", "openai"]), "--model", model, "--budget", "0.05", "--timeout", "15",
      ...(attachedBulk ? ["--engine-url", "http://127.0.0.1:" + port, "--engine-token-env", "ZERO_FIX_FIXTURE_ENGINE_TOKEN", "--engine-workspace", repo, "--reasoning", "low"] : []),
      ...verificationArgs, ...(absentFromCheckout ? ["--base", "main"] : []), ...(multi ? ["--include-file", configPath] : []),
      ...(profile === "unlocated finding" ? ["--source-file", sourcePath] : []), "--format", "json", "--no-pr",
    ], { cwd: repo, timeout: 45000, env: { ...gitEnv,
      ZERO_FIX_FIXTURE_ENGINE_TOKEN: "synthetic-loopback-fixture-engine-token",
      ...(setup || online ? { TMPDIR: root, TEMP: root, TMP: root } : {}),
      DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
      DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? (process.env.HOME ? join(process.env.HOME, ".docker") : undefined),
      ZERO_SANDBOX_DIR: process.env.ZERO_SANDBOX_DIR, GIT_DIR: join(otherRepo, ".git"), GIT_WORK_TREE: otherRepo,
      GIT_INDEX_FILE: join(otherRepo, ".git", "index"), OPENAI_API_KEY: "fixture-api-key", OPENAI_BASE_URL: "http://127.0.0.1:" + port + "/v1",
      OPENAI_WIRE_API: capped ? "responses" : "chat_completions", ZERO_RUNTIME_TRACE: "1", ZERO_SKIP_UPDATE_CHECK: "1", DO_NOT_TRACK: "1" } });
    cancelCli = () => { execution.child.kill("SIGINT"); };
    if (interrupted) {
      const failed = await execution.then(() => undefined, error => error);
      expect(failed).toMatchObject({ code: 130 });
      expect(JSON.parse(failed.stdout)).toMatchObject({ cancelled: true, committed: false, costUnknown: true, checks: [] });
      expect(streamClosed).toBe(true);
      expect(received).toHaveLength(1);
      expect(git("for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/main");
      expect(git("status", "--porcelain")).toBe("");
      expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
      return;
    }
    if (checkTerminated) {
      const result = execution.then(() => undefined, error => error);
      const interval = setInterval(() => {
        if (existsSync(checkStarted)) { clearInterval(interval); execution.child.kill("SIGTERM"); }
      }, 20);
      const failed = await result.finally(() => clearInterval(interval));
      expect(failed).toMatchObject({ code: 143 });
      const cancelled = JSON.parse(failed.stdout);
      expect(cancelled).toMatchObject({ cancelled: true, committed: false, checks: [{ code: 130 }] });
      expect(cancelled.costUsd).toBeGreaterThan(0);
      expect(received).toHaveLength(1);
      expect(existsSync(join(root, "second-check"))).toBe(false);
      expect(git("for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/main");
      expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
      return;
    }
    const { stdout, stderr } = await execution.catch(error => {
      throw new Error(error.stdout ? `${error.message}\nCLI report:\n${error.stdout}` : error.message, { cause: error });
    });
    const output = JSON.parse(stdout);
    if (attachedBulk) {
      expect(handshakes).toBe(2);
      expect(output).toMatchObject({ attempted: 2, costUsd: 0.002, totals: { committed: 2, failed: 0 } });
      expect(received.map(entry => JSON.parse(entry.body).finding.path).sort()).toEqual([sourcePath, secondWorkflow].sort());
      const state = JSON.parse(readFileSync(join(home, ".0", "burndown.json"), "utf8"));
      expect(state.runs).toEqual([expect.objectContaining({ attempted: 2, tokens: 480, costUsd: 0.002 })]);
      for (const item of output.items) {
        const path = item.finding === "fixture-second" ? secondWorkflow : sourcePath;
        expect(git("diff", "--name-only", sourceHead, item.commit)).toBe(path);
      }
      expect(git("rev-parse", "HEAD")).toBe(sourceHead);
      expect(git("status", "--porcelain")).toBe("");
      return;
    }
    expect(stderr).toContain(`implementation=pi-ai provider=openai model=${model}`);
    let report = output;
    if (bulk) {
      expect(output).toMatchObject({ attempted: 1, totals: { committed: 1, failed: 0 }, items: [expect.objectContaining({ result: "committed", checksPassing: true, tokens: 240 })] });
      expect(stderr).not.toContain("starting one for this scan");
      report = { ...output.items[0], committed: true, verified: output.items[0].checksPassing, checks: [] };
    }
    expect(report).toMatchObject({ committed: true, verified: true, tokens: capped ? 4536 : 240, checks: patchOnly ? [] : setup ? [{ command: "network-off canary", code: 0 }, { code: 0 }] : [{ code: 0 }] });
    expect(report.costUsd).toBeGreaterThan(0);
    expect(report.costUsd).toBeLessThan(0.05);
    expect(received).toHaveLength(capped ? 2 : 1);
    if (capped) {
      expect(received[1]?.body).toContain("earlier response was capped");
      expect(received[1]?.body).not.toContain("fixture-partial-json");
    }
    expect(received[0]?.header).toBe("Bearer fixture-api-key");
    const body = JSON.parse(received[0]!.body);
    expect(body.model).toBe(model);
    expect(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens).toBe(4096);
    expect(body.tools ?? []).toEqual([]);
    if (maven) expect(received[0]!.body).toContain("Do not override an external parent POM or BOM.");
    if (verifiedSourceReuse) expect(stderr).toContain("using the file pinned by the saved verification");
    if (uncitedMaven) expect(stderr).toContain("using the sole committed Java build file in the fix scope");
    if (multi) expect(received[0]!.body).not.toContain("outside primary source window");
    expect(git("rev-parse", "HEAD")).toBe(checkoutHead);
    expect(git("rev-parse", report.branch + "^")).toBe(sourceHead);
    expect(report.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(report.commit).toBe(git("rev-parse", report.branch));
    const fixState = JSON.parse(readFileSync(join(home, ".0", "burndown.json"), "utf8"));
    expect(Object.values(fixState.findings)).toEqual([expect.objectContaining({ commit: report.commit, tokens: report.tokens, costUsd: report.costUsd })]);
    if (bulk) expect(fixState.runs).toEqual([expect.objectContaining({ attempted: 1, tokens: 240, costUsd: output.costUsd })]);
    expect(git("show", report.branch + ":" + sourcePath)).toContain(edit.replacement);
    if (fileScanTarget) {
      expect(stderr).toContain("source file recorded as the finding’s scan target");
      expect(git("diff", "--name-only", "-z", sourceHead, report.commit)).toBe(sourcePath + "\0");
    }
    if (directoryScanTarget) {
      expect(stderr).toContain("sole eligible committed source file from the finding’s scan directory");
      expect(git("diff", "--name-only", "-z", sourceHead, report.commit)).toBe(sourcePath + "\0");
    }
    if (snapshotCollision) expect(git("show", report.branch + ":" + relativePath)).toBe(original.trimEnd());
    if (relativeFindingPath) {
      expect(stderr).toContain("resolved the finding path inside its recorded scan directory");
      expect(git("diff", "--name-only", "-z", sourceHead, report.commit)).toBe(sourcePath + "\0");
    }
    if (soleSource) {
      expect(stderr).toContain("sole eligible committed source file");
      expect(git("diff", "--name-only", "-z", sourceHead, report.commit)).toBe(sourcePath + "\0");
      expect(git("show", report.branch + ":README.md")).toBe("Synthetic remediation fixture.");
    } else {
      expect(git("show", report.branch + ":" + siblingPath)).toBe(original.trimEnd());
      expect(git("show", report.branch + ":" + configPath)).toBe(multi ? "const debug = false;" : "const debug = true;");
    }
    if (absentFromCheckout) expect(() => readFileSync(join(repo, sourcePath))).toThrow(/ENOENT/);
    else expect(readFileSync(join(repo, sourcePath), "utf8")).toBe(prefix + source);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
}, 60_000);

it("validates an attached proposal against the client snapshot before applying it", async () => {
  const input = await fixture();
  const { factory } = runtime();
  const preview = await proposePiFix({ ...input, preview: true }, factory);
  expect(preview).toMatchObject({ failed: false, proposal: { output: JSON.stringify(proposal) } });
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);

  const mismatch = await proposePiFix({
    ...input, requestProposal: async () => ({
      ...preview, proposal: { ...preview.proposal!, payloadDigest: "0".repeat(64) },
    }),
  });
  expect(mismatch).toMatchObject({ failed: true, tokens: 240 });
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);

  const result = await proposePiFix({
    ...input, requestProposal: async (head, digest, requestSignal, request) => {
      expect(head).toBe(preview.sourceHead);
      expect(digest).toBe(preview.proposal?.payloadDigest);
      expect(createHash("sha256").update(JSON.stringify([request.system, request.payload])).digest("hex")).toBe(digest);
      expect(request.budget).toBe(input.budget);
      expect(requestSignal.aborted).toBe(false);
      return preview;
    },
  });
  expect(result).toMatchObject({ failed: false, tokens: 240 });
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original.replace("console.log(info.apiToken);", proposal.replacement));
});


it("charges source capture time against the remediation deadline", async () => {
  const input = await fixture();
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const requestProposal = vi.fn();
  try {
    const result = await proposePiFix({
      ...input, timeoutMs: 5000, requestProposal,
      async git(...args) { const output = await input.git(...args); now += 5000; return output; },
    });
    expect(result).toMatchObject({ failed: true, timedOut: true, costUsd: 0, tokens: 0 });
    expect(requestProposal).not.toHaveBeenCalled();
    expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
  } finally { clock.mockRestore(); }
});

it.each(["operator cancellation", "deadline", "unresolved receipt"])("keeps attached usage without applying an interrupted proposal (%s)", async mode => {
  const input = await fixture();
  const { factory } = runtime();
  const preview = await proposePiFix({ ...input, preview: true }, factory);
  const cancellation = new AbortController();
  const result = await proposePiFix({
    ...input, timeoutMs: mode === "deadline" ? 500 : input.timeoutMs, signal: cancellation.signal,
    requestProposal: async (_head, _digest, signal) => {
      if (mode === "deadline") {
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      } else cancellation.abort();
      return mode === "unresolved receipt" ? { failed: true, timedOut: false, budgetExhausted: false, costUnknown: true,
        error: "Engine remediation response unavailable for session fixture." } : preview;
    },
  });
  expect(result).toMatchObject({ failed: true, timedOut: mode === "deadline",
    ...(mode === "unresolved receipt" ? { costUnknown: true, error: expect.stringContaining("session fixture") } : { tokens: 240, costUsd: preview.costUsd }) });
  expect(result.proposal).toBeUndefined();
  expect(readFileSync(join(input.folder, "example.js"), "utf8")).toBe(original);
});

it.each([true, false])("preserves attached remediation accounting after cleanup fails (saved receipt %s)", async measured => {
  const input = await fixture();
  const head = "a".repeat(40);
  const payloadDigest = "b".repeat(64);
  const proposal = { failed: true, timedOut: false, budgetExhausted: false, costUsd: 0.01, tokens: 240 };
  const dispose = vi.fn(async () => { throw new Error("Relay close failed"); });
  const request = vi.fn(async (_method: string, path: string) => {
    if (path === "/api/console/sessions") return { session: { id: "fixture" } };
    if (measured && path.endsWith("/fix-status")) return {
      state: "complete", workspace: input.folder, findingId: input.finding.id, head, payloadDigest, proposal,
    };
    if (path.endsWith("/configuration")) return {};
    throw new Error("Engine connection lost");
  });
  const result = await proposeFixOnAttachedPi(async () => ({ request, dispose, supportsCapability: async () => true }),
    input.folder, input, head, payloadDigest, new AbortController().signal);

  expect(result).toMatchObject(measured ? proposal : { costUnknown: true, error: expect.stringContaining("session fixture") });
  expect(request.mock.calls.filter(([, path]) => path.endsWith("/fix-proposal"))).toHaveLength(1);
  expect(dispose).toHaveBeenCalledOnce();
});
