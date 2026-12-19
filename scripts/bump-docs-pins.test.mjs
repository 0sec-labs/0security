import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { bump, digestPins, findStale, findStaleActionPin, findStaleDigests, pathAtVersion, pinAction, rewrite, PATH_MOVES, workingTreePath } from "./bump-docs-pins.mjs";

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

test("bump refuses to hash a pinned path that leaves the repository", () => {
  const root = fixture("0.37.0", "VERSION=0.37.0 # Pin the CLI\n  fetch ../outside.sh " + "a".repeat(64) + "\n");
  assert.throws(() => bump(root, "0.37.0"), /outside the repository/);
});

test("bump refuses a pinned path that is a symlink out of the repository", () => {
  const root = fixture("0.37.0", "VERSION=0.37.0 # Pin the CLI\n  fetch deploy/ci/escape.sh " + "a".repeat(64) + "\n");
  const outside = join(mkdtempSync(join(tmpdir(), "pins-out-")), "secret");
  writeFileSync(outside, "x");
  mkdirSync(join(root, "deploy/ci"), { recursive: true });
  symlinkSync(outside, join(root, "deploy/ci/escape.sh"));
  assert.throws(() => bump(root, "0.37.0"), /outside the repository/);
});

test("pathAtVersion keeps the old path below the move's first release and uses the new one from it", () => {
  const [{ firstVersion }] = PATH_MOVES;
  assert.equal(pathAtVersion("ci/scripts/x.sh", "0.48.0"), "ci/scripts/x.sh");
  assert.equal(pathAtVersion("deploy/ci/scripts/x.sh", "0.48.0"), "ci/scripts/x.sh");
  assert.equal(pathAtVersion("ci/scripts/x.sh", firstVersion), "deploy/ci/scripts/x.sh");
  assert.equal(pathAtVersion("deploy/ci/scripts/x.sh", "9.0.0"), "deploy/ci/scripts/x.sh");
  assert.equal(pathAtVersion("install.sh", "9.0.0"), "install.sh");
  assert.equal(workingTreePath("ci/scripts/x.sh"), "deploy/ci/scripts/x.sh");
  assert.equal(workingTreePath("deploy/ci/scripts/x.sh"), "deploy/ci/scripts/x.sh");
  assert.equal(pathAtVersion("a/x", "1.0.0", [{ from: "a/", to: "b/", firstVersion: "1.0.0" }]), "b/x");
  assert.equal(pathAtVersion("a/x", "0.9.9", [{ from: "a/", to: "b/", firstVersion: "1.0.0" }]), "a/x");
});

// A scratch repo whose old tag holds the script at ci/ and whose working tree (and new tag) holds it at deploy/ci/.
const movedRepo = () => {
  const [{ firstVersion }] = PATH_MOVES;
  const root = fixture("0.48.0", "");
  const vcs = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const script = "echo scan\n", hex = createHash("sha256").update(script).digest("hex");
  const doc = (version, path) => `VERSION=${version} # Pin the CLI\n  fetch ${path} ${hex}\n`;
  mkdirSync(join(root, "ci/scripts"), { recursive: true });
  writeFileSync(join(root, "ci/scripts/x.sh"), script);
  vcs("init", "-q"); vcs("add", "."); vcs("commit", "-q", "-m", "old layout"); vcs("tag", "-a", "v0.48.0", "-m", "v0.48.0");
  mkdirSync(join(root, "deploy/ci"), { recursive: true });
  vcs("mv", "ci/scripts", "deploy/ci/scripts");
  return { root, vcs, hex, doc, firstVersion, page: join(root, "docs/src/content/docs/a.md") };
};

test("a pin at the old release resolves the old path at its tag and passes while the tree has the new layout", () => {
  const { root, doc, page } = movedRepo();
  writeFileSync(page, doc("0.48.0", "ci/scripts/x.sh"));
  assert.deepEqual(findStaleDigests(root), []);
  // Naming the new path for an old tag is wrong: the file is not there.
  writeFileSync(page, doc("0.48.0", "deploy/ci/scripts/x.sh"));
  assert.match(findStaleDigests(root)[0], /at v0\.48\.0 the file is ci\/scripts\/x\.sh/);
});

test("bumping to the first release with the move rewrites version and path together, and --check passes at the new tag", () => {
  const { root, vcs, doc, page, firstVersion } = movedRepo();
  writeFileSync(page, doc("0.48.0", "ci/scripts/x.sh"));
  writeFileSync(join(root, "packages/cli/package.json"), JSON.stringify({ version: firstVersion }));
  assert.deepEqual(bump(root, firstVersion), ["docs/src/content/docs/a.md"]);
  assert.equal(readFileSync(page, "utf8"), doc(firstVersion, "deploy/ci/scripts/x.sh"));
  // Being released: no tag yet, so the working tree answers.
  assert.deepEqual(findStaleDigests(root), []);
  vcs("add", "."); vcs("commit", "-q", "-m", "release"); vcs("tag", "-a", `v${firstVersion}`, "-m", firstVersion);
  assert.deepEqual(findStaleDigests(root), []);
  // A bump to a release below the move restores the old path.
  writeFileSync(page, doc(firstVersion, "deploy/ci/scripts/x.sh"));
  bump(root, "0.48.0");
  assert.equal(readFileSync(page, "utf8"), doc("0.48.0", "ci/scripts/x.sh"));
  // A pin that kept the old path after the move fails the check.
  writeFileSync(page, doc(firstVersion, "ci/scripts/x.sh"));
  assert.match(findStaleDigests(root)[0], new RegExp(`at v${firstVersion.replaceAll(".", "\\.")} the file is deploy/ci/scripts/x\\.sh`));
});

// #1060: every pin the release prep used to fix by hand is covered by the bump and fails `--check` when it lags.
const handPins = {
  "deploy/ci/jenkins-library/Jenkinsfile": "          repo: 'PROJECT/repo', bitbucketUrl: 'https://bitbucket.example.com', version: '0.36.0'\n",
  "deploy/ci/packaging/README.md": "sh deploy/ci/packaging/package-jenkins-library.sh /tmp/0security-jenkins-0.36.0\n",
  "docs/src/content/docs/ci.md": "      - uses: 0sec-labs/0security@v0.36.0\n        id: scan\n        with:\n          version: 0.36.0\n          fail-on: high\n"
    + "            | RELEASE_BASE_URL=https://github.com/0sec-labs/0security/releases/download/v0.36.0 bash\n| `version` | required | Release to install, for example `0.36.0`. |\n",
  "docs/src/content/docs/self-hosted-trial.md": "git clone --depth 1 --branch v0.36.0 https://github.com/0sec-labs/0security && cd 0security/deploy/compose\n- `ZERO_IMAGE_TAG=v0.36.0`, to match the checkout.\nsome batches failed on v0.35.0.\n",
  "docs/src/content/docs/server-mode.md": "Tags: `latest`, `edge` (nightly, newest green main), `v0.36.0`, `0.36` (latest 0.36.x), `<sha>`.\n",
  "deploy/helm/zero/Chart.yaml": "version: 0.1.0\nappVersion: \"0.36.0\"\n",
  "package.json": "{\n  \"name\": \"x\",\n  \"version\": \"0.36.0\",\n  \"engines\": { \"node\": \"1.2.3\" }\n}\n",  "packages/python/pyproject.toml": "[project]\nname = \"0security\"\nversion = \"0.36.0\"\nrequires-python = \">=3.10\"\n",
  "packages/python/uv.lock": "version = 1\n\n[[package]]\nname = \"0security\"\nversion = \"0.36.0\"\nsource = { editable = \".\" }\n\n[[package]]\nname = \"pytest\"\nversion = \"0.36.0\"\n",
};

test("pins that were fixed by hand are rewritten by the bump, and --check fails on each while they lag", () => {
  const root = fixture("0.37.0", "x\n");
  for (const [file, text] of Object.entries(handPins)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const stale = findStale(root, "0.37.0");
  for (const file of Object.keys(handPins)) assert.ok(stale.some((line) => line.startsWith(`${file}:`)), `${file} must fail --check while it lags`);
  assert.ok(stale.some((line) => /ci\.md:4: version: 0\.36\.0$/.test(line)), "the bare version: input is reported on its own line");
  bump(root, "0.37.0");
  assert.deepEqual(findStale(root, "0.37.0"), []);
  const read = (file) => readFileSync(join(root, file), "utf8");
  assert.equal(read("deploy/ci/jenkins-library/Jenkinsfile"), handPins["deploy/ci/jenkins-library/Jenkinsfile"].replace("0.36.0", "0.37.0"));
  assert.equal(read("docs/src/content/docs/ci.md"), handPins["docs/src/content/docs/ci.md"].replaceAll("0.36.0", "0.37.0"));
  assert.equal(read("docs/src/content/docs/self-hosted-trial.md"), handPins["docs/src/content/docs/self-hosted-trial.md"].replaceAll("0.36.0", "0.37.0"), "a historical mention (v0.35.0) is not a pin");
  assert.equal(read("docs/src/content/docs/server-mode.md"), "Tags: `latest`, `edge` (nightly, newest green main), `v0.37.0`, `0.37` (latest 0.37.x), `<sha>`.\n");
  assert.equal(read("deploy/helm/zero/Chart.yaml"), "version: 0.1.0\nappVersion: \"0.37.0\"\n", "the chart version is not the app version");
  assert.equal(read("package.json"), handPins["package.json"].replace("\"0.36.0\"", "\"0.37.0\""), "only the top-level version changes");
  assert.equal(read("packages/python/pyproject.toml"), handPins["packages/python/pyproject.toml"].replace("0.36.0", "0.37.0"), "the Python package follows the npm version");
  assert.equal(read("packages/python/uv.lock"), handPins["packages/python/uv.lock"].replace("0.36.0", "0.37.0"), "only the 0security entry of uv.lock changes");
});

test("the ci init snapshot must match the Action pin, and pinAction rewrites it", () => {
  const root = fixture("0.37.0", "x\n");
  const vcs = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  mkdirSync(join(root, "packages/cli/src/commands/__tests__/__snapshots__"), { recursive: true });
  const pin = join(root, "packages/cli/src/commands/ci-init-pin.ts");
  const snap = join(root, "packages/cli/src/commands/__tests__/__snapshots__/ci-init.test.ts.snap");
  writeFileSync(pin, `export const ACTION_PIN = {\n  version: "0.36.0",\n  sha: "${"a".repeat(40)}",\n} as const;\n`);
  writeFileSync(snap, `- uses: actions/checkout@${"c".repeat(40)} # v7.0.1\n- uses: 0sec-labs/0security@${"a".repeat(40)} # v0.35.0\n  with:\n    version: 0.35.0 # the CLI release; keep it equal to the action release above\n`);
  vcs("init", "-q"); vcs("add", "."); vcs("commit", "-q", "-m", "one"); vcs("tag", "-a", "v0.36.0", "-m", "v0.36.0");
  const tagged = vcs("rev-parse", "v0.36.0^{}");
  assert.ok(findStaleActionPin(root).some((line) => /ci-init\.test\.ts\.snap: does not match the ci init pin/.test(line)));
  pinAction(root, "0.36.0");
  assert.equal(readFileSync(snap, "utf8"), `- uses: actions/checkout@${"c".repeat(40)} # v7.0.1\n- uses: 0sec-labs/0security@${tagged} # v0.36.0\n  with:\n    version: 0.36.0 # the CLI release; keep it equal to the action release above\n`);
  assert.deepEqual(findStaleActionPin(root), []);
});
