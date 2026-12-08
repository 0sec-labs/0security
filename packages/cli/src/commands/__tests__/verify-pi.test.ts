import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { verifyOnPi } from "../verify-pi.js";

vi.mock("../../web/operator-services.js", () => ({ webRuntimeEnv: () => ({}) }));

it.each(["success", "dirty", "symlink", "configured filter", "unknown spend", "changed during dispatch", "budget"] as const)(
  "advises from exact committed source and accounts for dispatch (%s)", async mode => {
    const root = mkdtempSync(join(tmpdir(), "verify-pi-"));
    const path = join(root, "settings.ts");
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null",
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
    try {
      git("init", "-q");
      writeFileSync(join(root, "untouched.ts"), "// UNRELATED_FIXTURE\n");
      if (mode === "symlink") symlinkSync("untouched.ts", path);
      else writeFileSync(path, "export const retentionDays = 20;\n");
      git("add", "."); git("commit", "-qm", "Settings");
      const head = git("rev-parse", "HEAD");
      if (mode === "dirty") writeFileSync(path, "// DIRTY_FIXTURE\n");
      if (mode === "configured filter") git("config", "filter.fixture.clean", "false");
      const executeNative = vi.fn(async (_system: string, messages: unknown, tools: unknown[]) => {
        const prompt = JSON.stringify(messages);
        expect(prompt).toContain("1: export const retentionDays = 20;");
        expect(prompt).not.toMatch(/load_skill|UNRELATED_FIXTURE|DIRTY_FIXTURE/);
        expect(tools).toEqual([]);
        if (mode === "changed during dispatch") writeFileSync(path, "// CHANGED_FIXTURE\n");
        return { content: [{ type: "text", text: "verdict" }], stopReason: "end_turn",
          ...(mode === "unknown spend" ? {} : { usage: { inputTokens: 100, outputTokens: 10 } }) };
      });
      const createRuntime = vi.fn(() => ({
        resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini",
        resolvedProvider: () => "openai", connectionIdentity: () => "test",
        outputTokenLimit: 2048, isAvailable: async () => true, executeNative,
      }));
      const result = await verifyOnPi({ folder: root, model: "gpt-4o-mini", budget: mode === "budget" ? 0.0001 : 0.3,
        timeoutMs: 10_000, findings: [{ id: "one", path, title: "Check setting", description: "Data retention", category: "privacy", startLine: 1 }],
      }, createRuntime as never);
      if (mode === "dirty" || mode === "symlink") {
        expect(result).toBeUndefined();
        expect(createRuntime).not.toHaveBeenCalled();
      } else if (mode === "budget") {
        expect(result).toMatchObject({ budgetExhausted: true, costUsd: 0 });
        expect(executeNative).not.toHaveBeenCalled();
      } else {
        expect(executeNative).toHaveBeenCalledOnce();
        if (mode === "unknown spend") expect(result).toMatchObject({ costUnknown: true });
        else if (mode === "changed during dispatch") {
          expect(result?.costUsd).toBeGreaterThan(0);
          expect(result?.reply).toBeUndefined();
          expect(result?.evidence).toBeUndefined();
        } else expect(result).toMatchObject({ reply: "verdict", tokens: 110, evidence: { head, lines: new Map([["settings.ts", 1]]) } });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
