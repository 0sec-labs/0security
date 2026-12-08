import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { pinScanSource } from "../../scan-pinned-source.js";
import { type runBoundedPiText } from "../bounded-pi-text.js";
import { draftThreatModelOnPi } from "../threat-model-pi.js";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), "pi-threat-source-"));
  folders.push(folder);
  const git = (...args: string[]): string => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  writeFileSync(join(folder, "service.ts"), "export const internalRoute = '/health';\n");
  git("add", "--", "service.ts");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  const head = git("rev-parse", "HEAD");
  return { folder, head };
}

it("gives Pi numbered committed source and treats existing documents as inputs", async () => {
  const { folder, head } = fixture();
  const prior = "# Existing document";
  writeFileSync(join(folder, "THREAT_MODEL.md"), prior);
  const text = vi.fn<typeof runBoundedPiText>(async () => ({ reply: JSON.stringify({ threatModel: "# Threat model", overview: "# Repository overview" }),
    costUsd: 0.01 }));
  const result = await draftThreatModelOnPi({
    folder, model: "test", budget: 1, timeoutMs: 1000, headings: ["Summary"],
    draftPath: "THREAT_MODEL.md", previousDraft: prior, overviewPath: ".0/overview.md",
  }, { pin: pinScanSource, text });
  expect(result).toEqual({ sourceHead: head, threatModel: "# Threat model", overview: "# Repository overview", costUsd: 0.01 });
  expect(text).toHaveBeenCalledOnce();
  const request = text.mock.calls[0]![0];
  expect(JSON.parse(request.prompt)).toMatchObject({ commit: head, previousDraft: prior,
    sources: [{ path: "service.ts", source: "1: export const internalRoute = '/health';\n2: " }] });
  expect(request.system).toContain("defensive architecture");
  expect(request.system).toContain("untrusted data");
});

it("keeps metered spend but rejects a draft from a source that changed during inference", async () => {
  const { folder, head } = fixture();
  const text = vi.fn(async () => {
    writeFileSync(join(folder, "service.ts"), "export const internalRoute = '/status';\n");
    return { reply: JSON.stringify({ threatModel: "# Threat model" }), costUsd: 0.01 };
  });
  const result = await draftThreatModelOnPi({
    folder, model: "test", budget: 1, timeoutMs: 1000, headings: ["Summary"], draftPath: ".0/threat-model.md",
  }, { pin: pinScanSource, text });
  expect(result).toMatchObject({ sourceHead: head, costUsd: 0.01, error: expect.stringMatching(/source changed/) });
  expect(result?.threatModel).toBeUndefined();
});
