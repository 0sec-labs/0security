import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { currentWorkbenchAssets } from "./workbench-assets.js";

const assets = vi.hoisted(() => ({ archive: undefined as string | undefined }));
vi.mock("./workbench-cli.generated.js", () => ({ get embeddedWorkbenchCli() { return assets.archive; } }));

const roots: string[] = [];
afterEach(() => {
  assets.archive = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("locates the companion guest distribution for a standalone executable", () => {
  const root = mkdtempSync(join(tmpdir(), "zero-workbench-assets-")); roots.push(root);
  const distribution = join(root, "lib", "workbench-cli"); mkdirSync(distribution, { recursive: true });
  writeFileSync(join(distribution, "0.js"), "// guest entry");
  expect(currentWorkbenchAssets("file:///$bunfs/root/index.js", join(root, "bin", "0"))).toEqual({ cliDist: realpathSync(distribution) });
});
it("does not silently fall back to the older VM image when companion files are missing", () => {
  const root = mkdtempSync(join(tmpdir(), "zero-workbench-assets-")); roots.push(root);
  expect(() => currentWorkbenchAssets("file:///$bunfs/root/index.js", join(root, "bin", "0"))).toThrow("distribution is unavailable");
});

it("extracts the exact embedded guest distribution from an isolated standalone executable (#1370)", () => {
  const root = mkdtempSync(join(tmpdir(), "zero-workbench-embedded-"));
  roots.push(root);
  writeFileSync(join(root, "0.js"), "// embedded guest");
  const tarBin = process.platform === "win32" ? "tar.exe" : "tar";
  assets.archive = execFileSync(tarBin, ["-czf", "-", "-C", root, "0.js"]).toString("base64");
  const moduleUrl = "file:///$bunfs/root/index.js";
  const located = currentWorkbenchAssets(moduleUrl, join(root, "0"));
  roots.push(located.cliDist);
  expect(readFileSync(join(located.cliDist, "0.js"), "utf8")).toBe("// embedded guest");
  expect(located.cliDist).toMatch(process.platform === "darwin" ? /^\/private\/tmp\/0-workbench-cli-/ : /0-workbench-cli-/);
  expect(currentWorkbenchAssets(moduleUrl, join(root, "0"))).toEqual(located);
});
