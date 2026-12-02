import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A build that cannot start a worker thread: constructing one throws.
vi.mock("node:worker_threads", async importOriginal => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return { ...actual, Worker: class { constructor() { throw new Error("Worker is not available in this build"); } } };
});

const { buildInventory, parseMatcherConfig } = await import("./index.js");
const { IsolatedWorkerUnavailableError } = await import("./isolated-regex.js");

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tree = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "no-worker-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); }
  return root;
};
const CONFIG = JSON.stringify({ version: 1, lineMatchers: [{ kind: "cron", exts: ["ts"], linePattern: "\\bticker\\(", examples: { match: ["ticker(1)"], noMatch: ["tick(1)"] } }] });
const ACTIONABLE = /added matchers run in an isolated worker and this build cannot start one.*Worker is not available.*use the npm\/native build or omit --matchers\/--repo-matchers/;

describe("when the isolated worker cannot start", () => {
  it("added matchers are refused with an error that names the cause and the way out", () => {
    expect(() => parseMatcherConfig(CONFIG, "json")).toThrow(ACTIONABLE);
    expect(() => parseMatcherConfig(CONFIG, "json")).toThrow(IsolatedWorkerUnavailableError);
    const file = join(tree({ "m.json": CONFIG }), "m.json");
    expect(() => buildInventory(tree({ "a.ts": "ticker(1);\n" }), { matchersFile: file })).toThrow(ACTIONABLE);
  });

  it("the built-in matchers are unaffected and nothing falls back to matching in this thread", () => {
    const inventory = buildInventory(tree({ "a.ts": "app.get('/x', h);\nexec(cmd);\nticker(1);\n" }));
    expect(inventory.units.map(unit => unit.kind).sort()).toEqual(["exec", "http-route"]);
    expect(parseMatcherConfig(CONFIG, "json", { trusted: true }).lineMatchers).toHaveLength(1);
  });
});
