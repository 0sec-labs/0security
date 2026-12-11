import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runPromptsCommit, runPromptsDiff, runPromptsHistory, runPromptsInit, runPromptsLabel, runPromptsList, runPromptsRender, runPromptsRollback, runPromptsShow, type PromptsDeps } from "../prompts.js";

function harness() {
  const cwd = mkdtempSync(join(tmpdir(), "prompts-cli-"));
  const out: string[] = []; const err: string[] = [];
  const deps: PromptsDeps = { out: t => { out.push(t); }, err: t => { err.push(t); }, cwd: () => cwd, env: { ZERO_PROMPTS_AUTHOR: "ana" } };
  return { cwd, deps, out, err, text: () => out.join(""), clear: () => { out.length = 0; err.length = 0; } };
}

afterEach(() => { process.exitCode = undefined; });

describe("0 prompts", () => {
  it("init, commit, label, edit, diff, history, rollback and render", () => {
    const h = harness();
    runPromptsInit({}, h.deps);
    const file = join(h.cwd, "prompts", "support-reply.yaml");
    expect(readFileSync(file, "utf8")).toMatch(/template: \|/);
    h.clear(); runPromptsList({}, h.deps); expect(h.text()).toMatch(/support-reply {2}[0-9a-f]{12} \(not committed\) {2}versions 0/);
    h.clear(); runPromptsCommit([], {}, h.deps); expect(h.text()).toMatch(/recorded/);
    h.clear(); runPromptsLabel("support-reply", "current", "production", {}, h.deps); expect(h.text()).toMatch(/support-reply:production -> [0-9a-f]{12}\n/);
    writeFileSync(file, readFileSync(file, "utf8").replace("three sentences", "two sentences"));
    h.clear(); runPromptsDiff("support-reply:production", undefined, {}, h.deps);
    expect(h.text()).toMatch(/- You are .* three sentences/); expect(h.text()).toMatch(/\+ You are .* two sentences/);
    expect(process.exitCode).toBe(1); process.exitCode = undefined;
    runPromptsLabel("support-reply", "current", "production", {}, h.deps);
    h.clear(); runPromptsHistory("support-reply", {}, h.deps); expect(h.text().split("\n")[0]).toMatch(/label production -> [0-9a-f]{12} \(was [0-9a-f]{12}\) by ana/);
    h.clear(); runPromptsRollback("support-reply", "production", {}, h.deps); expect(h.text()).toMatch(/rolled back/);
    h.clear(); runPromptsRender("support-reply:production", { var: ["question=Where is my order?"] }, h.deps);
    expect(h.text()).toMatch(/three sentences[\s\S]*Customer: Where is my order\?/);
    h.clear(); runPromptsShow("support-reply:production", { format: "json" }, h.deps);
    expect(JSON.parse(h.text())).toMatchObject({ name: "support-reply", label: "production", labels: ["production"] });
  });

  it("usage errors exit 2 with the store's message", () => {
    const h = harness();
    runPromptsShow("missing", {}, h.deps);
    expect(process.exitCode).toBe(2); expect(h.err.join("")).toMatch(/has no file missing\.yaml/);
    process.exitCode = undefined;
    runPromptsInit({}, h.deps); h.clear();
    runPromptsRender("support-reply", {}, h.deps);
    expect(process.exitCode).toBe(2); expect(h.err.join("")).toMatch(/--var question=/);
  });
});
