import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkUpdateContract } from "./check-update-contract.mjs";

const repo = join(import.meta.dirname, "..");
const files = [".github/workflows/release.yml", "install.sh", "scripts/stage-release-assets.sh", "packages/cli/src/utils/update-check.ts", "docs/public/_redirects"];

function copy() {
  const root = mkdtempSync(join(tmpdir(), "update-contract-"));
  for (const f of files) { mkdirSync(dirname(join(root, f)), { recursive: true }); cpSync(join(repo, f), join(root, f)); }
  return root;
}

test("the repository satisfies the update contract", () => {
  assert.deepEqual(checkUpdateContract(repo), []);
});

test("renaming a release asset is caught", () => {
  const root = copy();
  const p = join(root, ".github/workflows/release.yml");
  writeFileSync(p, readFileSync(p, "utf8").replaceAll("foxguard-linux-x64", "foxguard-linux-amd64"));
  assert.ok(checkUpdateContract(root).some((e) => e.includes("foxguard-linux-x64")));
});

test("dropping the npm package or a foxguard asset from the release is caught", () => {
  for (const name of ["0security.tgz", "foxguard-linux-x64"]) {
    const root = copy();
    const p = join(root, ".github/workflows/release.yml");
    writeFileSync(p, readFileSync(p, "utf8").replaceAll(`dist-release/${name}\n`, ""));
    assert.ok(checkUpdateContract(root).some((e) => e.includes(name)), name);
  }
});

test("an installer that downloads an asset the release does not publish, or drops the older-release handoff, is caught", () => {
  const root = copy();
  const p = join(root, "install.sh");
  writeFileSync(p, readFileSync(p, "utf8").replace('FG_ASSET="foxguard-linux-arm64"', 'FG_ASSET="foxguard-linux-aarch64"').replace('fetch_or_fail "${RELEASE_BASE_URL}/install.sh"', "true"));
  const errors = checkUpdateContract(root);
  assert.ok(errors.some((e) => e.includes("downloads foxguard-linux-aarch64")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("no mapping to release asset foxguard-linux-arm64")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("own install.sh")), errors.join("\n"));
});

test("dropping the legacy slug fallback is caught", () => {
  const root = copy();
  const p = join(root, "packages/cli/src/utils/update-check.ts");
  writeFileSync(p, readFileSync(p, "utf8").replace(/const LEGACY_REPO = "[^"]+";/, ""));
  assert.ok(checkUpdateContract(root).some((e) => e.includes("fallback slug")));
});
