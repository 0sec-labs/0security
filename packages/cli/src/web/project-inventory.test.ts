import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { projectInventory } from "./project-inventory.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "inventory-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("distinguishes absent, empty and invalid project reports", async () => {
  expect(await projectInventory(root, "crypto")).toBeNull();
  const file = join(root, "cbom.cdx.json");
  writeFileSync(file, JSON.stringify({ bomFormat: "CycloneDX", components: [] }));
  expect(await projectInventory(root, "crypto")).toMatchObject({ name: "cbom.cdx.json", rows: [], modified: expect.any(String) });
  writeFileSync(file, "{}");
  await expect(projectInventory(root, "crypto")).rejects.toMatchObject({ statusCode: 422 });
});

it("shows only inventory fields and prefers a project report over root lockfiles", async () => {
  writeFileSync(join(root, "requirements.txt"), "demo==1.0.0\n");
  expect(await projectInventory(root, "software")).toMatchObject({ name: "requirements.txt", rows: [{ name: "demo", type: "1.0.0" }] });
  writeFileSync(join(root, "sbom.cdx.json"), JSON.stringify({ bomFormat: "CycloneDX", components: [
    { name: "pack", version: "2", type: "library", description: "sensitive" },
  ] }));
  expect((await projectInventory(root, "software"))?.rows).toEqual([{ name: "pack", type: "2", detail: "" }]);
});

it("refuses symlinks for both inventory files and lockfiles", async () => {
  const source = join(root, "other");
  writeFileSync(source, "");
  for (const name of ["requirements.txt", "cbom.cdx.json"]) symlinkSync(source, join(root, name));
  for (const kind of ["software", "crypto"] as const) {
    await expect(projectInventory(root, kind)).rejects.toMatchObject({ statusCode: 422 });
  }
});
