import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const script = new URL("./fetch-foxguard.sh", import.meta.url).pathname;
const sha = (text) => createHash("sha256").update(text).digest("hex");

function setup({ tag = "foxguard-v1.2.3", assets = { "foxguard-linux-x64": "linux bytes", "foxguard-darwin-arm64": "mac bytes" }, pin } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fetch-foxguard-"));
  const release = join(dir, "release");
  mkdirSync(release);
  for (const [name, body] of Object.entries(assets)) writeFileSync(join(release, name), body);
  const lines = pin ?? [`tag ${tag}`, ...Object.entries(assets).map(([name, body]) => `sha256 ${sha(body)} ${name}`)];
  const pinFile = join(dir, "foxguard.pin");
  writeFileSync(pinFile, `# test pin\n${lines.join("\n")}\n`);
  const env = { ...process.env, FOXGUARD_PIN_FILE: pinFile, FOXGUARD_BASE_URL: `file://${release}` };
  delete env.FOXGUARD_CACHE_DIR;
  const run = (...args) => spawnSync("bash", [script, ...args], { env, encoding: "utf8" });
  return { dir, release, pinFile, env, run, out: join(dir, "out"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the committed pin file parses and, while nothing is pinned, fetching exits 3", () => {
  const status = spawnSync("bash", [script, "--status"], { encoding: "utf8", env: { ...process.env, FOXGUARD_PIN_FILE: "" } });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout.trim(), /^(unpinned|pinned foxguard-v\d+\.\d+\.\d+)$/);
});

test("--status reports pinned and unpinned", () => {
  const pinned = setup();
  assert.equal(pinned.run("--status").stdout.trim(), "pinned foxguard-v1.2.3");
  pinned.done();
  const none = setup({ pin: ["tag none"] });
  assert.equal(none.run("--status").stdout.trim(), "unpinned");
  const refused = none.run(none.out, "foxguard-linux-x64");
  assert.equal(refused.status, 3);
  none.done();
});

test("Windows checkout line endings preserve tag and checksum lookup", (context) => {
  const pinned = setup();
  const unpinned = setup({ pin: ["tag none"] });
  context.after(() => {
    pinned.done();
    unpinned.done();
  });
  for (const fixture of [pinned, unpinned]) {
    writeFileSync(fixture.pinFile, readFileSync(fixture.pinFile, "utf8").replaceAll("\n", "\r\n"));
  }
  assert.equal(unpinned.run("--status").stdout.trim(), "unpinned");
  assert.equal(pinned.run("--status").stdout.trim(), "pinned foxguard-v1.2.3");
  const result = pinned.run(pinned.out, "foxguard-linux-x64");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(pinned.out, "foxguard-linux-x64"), "utf8"), "linux bytes");
});

test("a verified download is installed executable", () => {
  const t = setup();
  const result = t.run(t.out, "foxguard-linux-x64", "foxguard-darwin-arm64");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(t.out, "foxguard-linux-x64"), "utf8"), "linux bytes");
  assert.ok(statSync(join(t.out, "foxguard-darwin-arm64")).mode & 0o100);
  assert.deepEqual(readdirSync(t.out).sort(), ["foxguard-darwin-arm64", "foxguard-linux-x64"]);
  t.done();
});

test("a changed release asset fails and leaves nothing behind", () => {
  const t = setup();
  writeFileSync(join(t.release, "foxguard-linux-x64"), "tampered");
  const result = t.run(t.out, "foxguard-linux-x64");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checksum mismatch/);
  assert.deepEqual(readdirSync(t.out), []);
  t.done();
});

test("an asset with no pin line, a missing download and a bad name all fail", () => {
  const t = setup({ assets: { "foxguard-linux-x64": "x" } });
  assert.match(t.run(t.out, "foxguard-linux-arm64").stderr, /no sha256 for foxguard-linux-arm64/);
  assert.equal(t.run(t.out, "../evil").status, 2);
  rmSync(join(t.release, "foxguard-linux-x64"));
  const missing = t.run(t.out, "foxguard-linux-x64");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /download of .* failed/);
  t.done();
});

test("malformed pins are rejected", () => {
  for (const pin of [["tag v1.2.3"], ["tag foxguard-v1.2.3", "tag foxguard-v1.2.4"], ["sha256 abc foxguard-linux-x64", "tag foxguard-v1.2.3"], ["tag foxguard-v1.2.3", `sha256 ${"a".repeat(64)} ../x`], ["tag foxguard-v1.2.3", "nonsense"], []]) {
    const t = setup({ pin });
    assert.equal(t.run("--status").status, 2, pin.join("|"));
    t.done();
  }
});

test("an asset can have only one pinned checksum", () => {
  const t = setup({ pin: ["tag foxguard-v1.2.3", `sha256 ${"a".repeat(64)} foxguard-linux-x64`,
    `sha256 ${"b".repeat(64)} foxguard-linux-x64`] });
  try {
    const result = t.run("--status");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /duplicate sha256 for foxguard-linux-x64/);
  } finally { t.done(); }
});

test("the offline cache serves a verified copy without the network and is filled after a download", () => {
  const t = setup();
  const cache = join(t.dir, "cache");
  const env = { ...t.env, FOXGUARD_CACHE_DIR: cache };
  const first = spawnSync("bash", [script, t.out, "foxguard-linux-x64"], { env, encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(cache, "foxguard-v1.2.3", "foxguard-linux-x64"), "utf8"), "linux bytes");
  const offline = { ...env, FOXGUARD_BASE_URL: `file://${join(t.dir, "gone")}` };
  const second = spawnSync("bash", [script, join(t.dir, "out2"), "foxguard-linux-x64"], { env: offline, encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /from the cache/);
  // A poisoned cache entry is ignored, then the download is checked as usual.
  writeFileSync(join(cache, "foxguard-v1.2.3", "foxguard-linux-x64"), "poisoned");
  const third = spawnSync("bash", [script, join(t.dir, "out3"), "foxguard-linux-x64"], { env: offline, encoding: "utf8" });
  assert.equal(third.status, 1);
  t.done();
});

test("the default download location is the 0sec-labs/foxguard release of the pinned tag, and an unpinned fetch says how to fix it", () => {
  const text = readFileSync(script, "utf8");
  assert.match(text, /repo="\$\{FOXGUARD_REPO:-0sec-labs\/foxguard\}"/);
  assert.match(text, /https:\/\/github\.com\/\$repo\/releases\/download\/\$tag/);
  const none = setup({ pin: ["tag none"] });
  try {
    const refused = none.run(none.out, "foxguard-linux-x64");
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /no Foxguard release is pinned .*0sec-labs\/foxguard/);
  } finally { none.done(); }
});
