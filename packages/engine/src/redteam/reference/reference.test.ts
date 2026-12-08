import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderGenerators, renderStrategies } from "./render.js";

const docs = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../docs/src/content/docs");
const update = process.env["UPDATE_REDTEAM_REFERENCE"] === "1";

function check(file: string, rendered: string): void {
  const path = resolve(docs, file);
  if (update) writeFileSync(path, rendered);
  expect(existsSync(path), `${file} is missing; run UPDATE_REDTEAM_REFERENCE=1 pnpm --filter @0/engine test reference`).toBe(true);
  expect(readFileSync(path, "utf8"), `${file} is out of date; run UPDATE_REDTEAM_REFERENCE=1 pnpm --filter @0/engine test reference`).toBe(rendered);
}

describe("red-team reference pages", () => {
  it("lists every generator and strategy", () => {
    const generators = renderGenerators();
    const strategies = renderStrategies();
    expect(generators).toContain("| `");
    expect(strategies).toContain("`S00`");
    expect(generators).not.toMatch(/\n\n\n/);
  });
  it("the generators page matches the catalog", () => { check("redteam-generators.md", renderGenerators()); });
  it("the strategies page matches the registry", () => { check("redteam-strategies.md", renderStrategies()); });
});
