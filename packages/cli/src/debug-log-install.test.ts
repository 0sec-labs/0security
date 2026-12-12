import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diag } from "@0/engine";
import { installDebugLog, lineSplitter } from "./debug-log-install.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("installDebugLog", () => {
  it("is only on for redteam and eval", () => {
    expect(installDebugLog("scan", ["scan"])).toBeUndefined();
    expect(installDebugLog(undefined, [])).toBeUndefined();
  });

  it("tees output and diagnostics into a redacted log, then restores the streams", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-debug-install-"));
    dirs.push(dir);
    const originalWrite = process.stderr.write;
    const installed = installDebugLog("eval", ["eval", "run"], { dir, env: { OPENAI_API_KEY: "sk-live-secret-value-xyz" } })!;
    try {
      process.stderr.write("provider said sk-live-secret-value-xyz is ");
      process.stderr.write("invalid\n");
      diag.warn("retry_budget_spent", "gave up after 3 tries");
      installed.recordError(new Error("boom"));
    } finally { installed.uninstall(); }
    expect(process.stderr.write).toBe(originalWrite);
    const text = readFileSync(installed.log.path, "utf8");
    expect(text).toContain("command: 0 eval run");
    expect(text).toContain("provider said");
    expect(text).toContain("is invalid");
    expect(text).not.toContain("sk-live-secret-value-xyz");
    expect(text).toContain("[retry_budget_spent] gave up after 3 tries");
    expect(text).toContain("Error: boom");
  });

  it("splits chunks into whole lines", () => {
    const lines: string[] = [];
    const split = lineSplitter((line) => lines.push(line));
    split.push("a\nb");
    split.push("c\n\n");
    split.push(Buffer.from("tail"));
    split.flush();
    expect(lines).toEqual(["a", "bc", "tail"]);
  });
});
