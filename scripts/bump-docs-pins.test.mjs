import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { bump, digestPins, findStale, findStaleActionPin, findStaleDigests, pinAction, rewrite } from "./bump-docs-pins.mjs";

const fixture = (version, doc) => {
  const root = mkdtempSync(join(tmpdir(), "pins-"));
  mkdirSync(join(root, "packages/cli"), { recursive: true });
  mkdirSync(join(root, "docs/src/content/docs"), { recursive: true });
  writeFileSync(join(root, "packages/cli/package.json"), JSON.stringify({ version }));
  writeFileSync(join(root, "docs/src/content/docs/a.md"), doc);
  writeFileSync(join(root, "docs/src/content/docs/changelog.md"), "ghcr.io/0sec-labs/0security:v0.1.0\n");
  return root;
};

test("rewrite moves image, minor-tag, compose and action pins and leaves latest alone", () => {
  const text = "0sec-labs/0security:v0.36.0\n0sec-labs/0security:0.36\nZERO_IMAGE_TAG=v0.30.1\n  version: v0.36.0 # Pin the CLI release\n0sec-labs/0security:latest\nversion: 1.2.3\n";
  assert.equal(rewrite(text, "0.37.0"), "0sec-labs/0security:v0.37.0\n0sec-labs/0security:0.37\nZERO_IMAGE_TAG=v0.37.0\n  version: v0.37.0 # Pin the CLI release\n0sec-labs/0security:latest\nversion: 1.2.3\n");
});

test("findStale reports lagging pins and bump clears them; the changelog is exempt", () => {
  const root = fixture("0.37.0", "ghcr.io/0sec-labs/0security:v0.36.0\n");
  assert.equal(findStale(root).length, 1);
  assert.deepEqual(bump(root, "0.37.0"), ["docs/src/content/docs/a.md"]);
  assert.deepEqual(findStale(root), []);
  assert.match(readFileSync(join(root, "docs/src/content/docs/a.md"), "utf8"), /v0\.37\.0/);
});

test("bump rewrites pinned script digests from the working tree; findStaleDigests compares with the file at the tag", () => {
  const root = fixture("0.37.0", "VERSION=0.37.0 # Pin the CLI\n  fetch install.sh " + "a".repeat(64) + "\n");
  writeFileSync(join(root, "install.sh"), "echo hi\n");
  const digest = createHash("sha256").update("echo hi\n").digest("hex");
  assert.equal(digestPins(readFileSync(join(root, "docs/src/content/docs/a.md"), "utf8"))[0].version, "0.37.0");
  assert.equal(findStaleDigests(root).length, 1);
  bump(root, "0.37.0");
  assert.match(readFileSync(join(root, "docs/src/content/docs/a.md"), "utf8"), new RegExp(`fetch install.sh ${digest}`));
  assert.deepEqual(findStaleDigests(root), []);
  // A pin for a tag that is neither this release nor in git cannot be checked, which counts as a failure.
  writeFileSync(join(root, "docs/src/content/docs/a.md"), "VERSION=0.30.0\nfetch install.sh " + digest + "\n");
  assert.match(findStaleDigests(root)[0], /tag v0\.30\.0 not available/);
});

test("the ci init Action pin must be the commit of its release tag, and pinAction moves it", () => {
  const root = fixture("0.37.0", "x\n");
  const vcs = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  mkdirSync(join(root, "packages/cli/src/commands"), { recursive: true });
  const pin = join(root, "packages/cli/src/commands/ci-init-pin.ts");
  writeFileSync(pin, `export const ACTION_PIN = {\n  version: "0.36.0",\n  sha: "${"a".repeat(40)}",\n} as const;\n`);
  vcs("init", "-q"); vcs("add", "."); vcs("commit", "-q", "-m", "one"); vcs("tag", "-a", "v0.36.0", "-m", "v0.36.0");
  const tagged = vcs("rev-parse", "v0.36.0^{}");
  assert.match(findStaleActionPin(root)[0], /is not the commit of v0\.36\.0/);
  assert.equal(pinAction(root, "0.36.0"), tagged);
  assert.deepEqual(findStaleActionPin(root), []);
  assert.match(readFileSync(pin, "utf8"), new RegExp(`sha: "${tagged}"`));
  writeFileSync(pin, readFileSync(pin, "utf8").replace("0.36.0", "0.99.0"));
  assert.match(findStaleActionPin(root)[0], /tag v0\.99\.0 not available/);
  assert.throws(() => pinAction(root, "0.99.0"), /not found/);
});

test("the ci init Action pin may trail the CLI by one release but not two", () => {
  const root = fixture("0.38.0", "x\n");
  const vcs = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  mkdirSync(join(root, "packages/cli/src/commands"), { recursive: true });
  const pin = join(root, "packages/cli/src/commands/ci-init-pin.ts");
  writeFileSync(pin, `export const ACTION_PIN = {\n  version: "0.36.0",\n  sha: "${"a".repeat(40)}",\n} as const;\n`);
  vcs("init", "-q"); vcs("add", "."); vcs("commit", "-q", "-m", "one"); vcs("tag", "-a", "v0.36.0", "-m", "v0.36.0");
  pinAction(root, "0.36.0");
  vcs("commit", "-qam", "two"); vcs("tag", "-a", "v0.37.0", "-m", "v0.37.0");
  // CLI 0.38.0 is being released: the previous release is 0.37.0, and a pin of 0.36.0 is two releases old.
  assert.match(findStaleActionPin(root)[0], /pin v0\.36\.0 lags the previous release v0\.37\.0/);
  pinAction(root, "0.37.0");
  assert.deepEqual(findStaleActionPin(root), []);
});

test("the packaged Bitbucket Pipe files are pinned too: image tag, Dockerfile ARG and the guide's CLI version", () => {
  const text = "image: ghcr.io/0sec-labs/0security-pipe:0.45.0\n# docker build -t 0security-pipe:0.45.0 .\nFROM debian\nARG VERSION=0.45.0\nThe image installs CLI 0.45.0 from its release.\n";
  assert.equal(rewrite(text, "0.47.0"), text.replaceAll("0.45.0", "0.47.0"));
  const root = fixture("0.47.0", "nothing\n");
  mkdirSync(join(root, "ci/bitbucket-pipe"), { recursive: true });
  writeFileSync(join(root, "ci/bitbucket-pipe/Dockerfile"), "ARG VERSION=0.45.0\n");
  writeFileSync(join(root, "ci/bitbucket-pipe/pipe.yml"), "image: ghcr.io/0sec-labs/0security-pipe:0.45.0\n");
  assert.equal(findStale(root).length, 2);
  bump(root, "0.47.0");
  assert.deepEqual(findStale(root), []);
  assert.equal(readFileSync(join(root, "ci/bitbucket-pipe/Dockerfile"), "utf8"), "ARG VERSION=0.47.0\n");
});

test("bump refuses to hash a pinned path that leaves the repository", () => {
  const root = fixture("0.37.0", "VERSION=0.37.0 # Pin the CLI\n  fetch ../outside.sh " + "a".repeat(64) + "\n");
  assert.throws(() => bump(root, "0.37.0"), /outside the repository/);
});

test("bump refuses a pinned path that is a symlink out of the repository", () => {
  const root = fixture("0.37.0", "VERSION=0.37.0 # Pin the CLI\n  fetch ci/escape.sh " + "a".repeat(64) + "\n");
  const outside = join(mkdtempSync(join(tmpdir(), "pins-out-")), "secret");
  writeFileSync(outside, "x");
  mkdirSync(join(root, "ci"), { recursive: true });
  symlinkSync(outside, join(root, "ci/escape.sh"));
  assert.throws(() => bump(root, "0.37.0"), /outside the repository/);
});
