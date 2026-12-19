import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerCompareCommand, registerImproveCommand, registerTestCommand } from "../ai-testing.js";
import * as evals from "../redteam-evals.js";
import * as history from "../redteam-history.js";
import { defaultRunDeps } from "../redteam-run.js";

const previousExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

it("loads evaluation.yaml by default and preserves the test runner's exit code", async () => {
  const readText = vi.fn(() => `
purpose: Ticket routing
targets: [{kind: chat, name: router, endpointEnv: ROUTER_URL, modelEnv: ROUTER_MODEL}]
evals:
  prompts: [{id: original, template: "Choose a queue."}]
  cases: [{id: first, assert: [{type: equals, value: billing}]}]
`);
  const root = new Command();
  registerTestCommand(root, { ...defaultRunDeps, readText, out: vi.fn(), err: vi.fn(), env: { ROUTER_URL: "https://router.test/v1", ROUTER_MODEL: "test-model" } });
  await root.parseAsync(["test", "--validate"], { from: "user" });
  expect(readText.mock.calls[0]).toContainEqual(expect.stringMatching(/evaluation\.yaml$/));
  expect(process.exitCode).toBe(0);
});

it("defaults to two alternatives in one round and propagates failure", async () => {
  const run = vi.spyOn(evals, "runRedteamEvals").mockResolvedValue(1);
  const root = new Command();
  registerImproveCommand(root);
  await root.parseAsync(["improve"], { from: "user" });
  expect(run.mock.calls[0]![0]).toMatchObject({ config: "evaluation.yaml", autoImprove: 2, rounds: 1 });
  expect(process.exitCode).toBe(1);
});

it("forwards improvement goals, input files and reporting options", async () => {
  const run = vi.spyOn(evals, "runRedteamEvals").mockResolvedValue(0);
  const root = new Command();
  registerImproveCommand(root);
  await root.parseAsync(["improve", "--config", "custom.yaml", "--variants", "3", "--rounds", "2", "--prompt", "p.txt", "--min-pass", "0.95", "--min-savings", "25", "--format", "json", "--results", "run.json", "--no-history"], { from: "user" });
  expect(run.mock.calls[0]![0]).toMatchObject({ config: "custom.yaml", autoImprove: 3, rounds: 2, prompt: ["p.txt"], minPass: 0.95, minSavings: 25, format: "json", results: "run.json", history: false });
});

it("compares only AI test runs when resolving previous and latest", async () => {
  const compare = vi.spyOn(history, "runHistoryCompare").mockReturnValue(1);
  const root = new Command();
  registerCompareCommand(root);
  await root.parseAsync(["compare", "previous", "latest", "--fail-on-new"], { from: "user" });
  expect(compare).toHaveBeenCalledWith("previous", "latest", { config: "evaluation.yaml", kind: "eval", format: "text", failOnNew: true });
  expect(process.exitCode).toBe(1);
});
