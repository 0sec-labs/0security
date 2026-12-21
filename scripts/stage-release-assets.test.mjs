import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = join(import.meta.dirname, "stage-release-assets.sh");
const platforms = ["darwin-arm64", "linux-x64", "linux-arm64", "windows-x64.exe"];
const ciScripts = ["install.sh", "0-ci-scan.sh", "0-ci-publish.sh"];
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function staged({ skipTarball = false, skipFox } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "0-stage-test-"));
  if (!skipTarball) writeFileSync(join(dir, "0security.tgz"), "npm package\n");
  for (const p of platforms) if (p !== skipFox) writeFileSync(join(dir, `foxguard-${p}`), `foxguard ${p}\n`);
  return dir;
}

test("checksums.txt lists the npm package, every foxguard asset and the CI scripts, with their digests", () => {
  const dir = staged();
  try {
    const run = spawnSync("bash", [script, dir], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const names = ["0security.tgz", ...platforms.map((p) => `foxguard-${p}`)];
    assert.deepEqual(readdirSync(dir).sort(), [...names, ...ciScripts, "checksums.txt"].sort());
    const lines = readFileSync(join(dir, "checksums.txt"), "utf8").trim().split("\n");
    assert.equal(lines.length, names.length + ciScripts.length);
    for (const name of names) assert.ok(lines.includes(`${sha(readFileSync(join(dir, name)))}  ${name}`), name);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the release manifest includes the checksums of the CI scripts from the checkout", () => {
  const dir = staged();
  try {
    const run = spawnSync("bash", [script, dir], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const lines = readFileSync(join(dir, "checksums.txt"), "utf8").trim().split("\n");
    for (const name of ciScripts) {
      const source = join(import.meta.dirname, "..", name === "install.sh" ? "" : "deploy/ci/scripts", name);
      const bytes = readFileSync(source);
      assert.deepEqual(readFileSync(join(dir, name)), bytes);
      assert.ok(lines.includes(`${sha(bytes)}  ${name}`), name);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a missing npm package fails and writes no checksums.txt", () => {
  const dir = staged({ skipTarball: true });
  try {
    const run = spawnSync("bash", [script, dir], { encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /missing 0security\.tgz/);
    assert.equal(existsSync(join(dir, "checksums.txt")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a missing foxguard asset fails and writes no checksums.txt", () => {
  const dir = staged({ skipFox: "linux-x64" });
  try {
    const run = spawnSync("bash", [script, dir], { encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /missing foxguard-linux-x64/);
    assert.equal(existsSync(join(dir, "checksums.txt")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unrelated files in the folder, such as standalone binaries, are not listed", () => {
  const dir = staged();
  try {
    writeFileSync(join(dir, "stray.txt"), "x");
    writeFileSync(join(dir, "0-linux-x64"), "old binary");
    assert.equal(spawnSync("bash", [script, dir], { encoding: "utf8" }).status, 0);
    const text = readFileSync(join(dir, "checksums.txt"), "utf8");
    assert.ok(!text.includes("stray") && !text.includes("0-linux-x64"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
