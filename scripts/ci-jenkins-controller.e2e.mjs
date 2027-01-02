// The Jenkins recipes on a real Jenkins controller (issues #688, #453, #445).
//
// Builds a throwaway Jenkins LTS controller in Docker (scripts/ci-jenkins-controller/), with two inbound agents on
// distinct nodes, and runs three pull request builds:
//   - deploy/ci/Jenkinsfile, the plain template, on a change with findings;
//   - deploy/ci/jenkins-library/Jenkinsfile, which loads the shared library exported by
//     deploy/ci/packaging/package-jenkins-library.sh, on a change with findings;
//   - the same library pipeline on a clean change.
// Each Jenkinsfile runs unchanged. What stands in for the outside world:
//   - curl: requests for the pinned release (raw files at the tag, release assets) are answered from a local mirror.
//     The raw files are the real files at the release tag, so the pinned checksums in the Jenkinsfile are checked for
//     real. The mirror's release holds the installer of v0.49.0 (the last release that installs a single binary) and
//     a stand-in `0security` binary, listed in a checksums.txt the installer verifies.
//   - 0security: scripts/ci-jenkins-controller/0security-standin.sh. It writes a fixture report and sends uploads to
//   - a fake Bitbucket Data Center Code Insights server run by this script.
// It asserts the build result (the scan's exit code), which node ran each step with which credential, the report and
// the annotations the fake server received, and the archived report files.
//
// Not covered here: a live Bitbucket server, the real 0security CLI, and a real model. See docs/src/content/docs/ci.md.
//
// Skipped without a working `docker` (set ZERO_TEST_REQUIRE_DOCKER=1 to fail instead). The first run downloads the
// Jenkins image and plugins (about two minutes); later runs reuse the build cache.
// Run: pnpm test:ci-jenkins-controller
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digestPins, pathAtVersion } from "./bump-docs-pins.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const currentTag = `v${JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8")).version}`;
const assets = join(repo, "scripts/ci-jenkins-controller");
// The last release whose installer downloads a single binary; newer installers fall back to it when a release has no
// npm package, so the stand-in binary works for every pinned version.
const LEGACY_INSTALLER_TAG = "v0.49.0";
const IMAGE = "0security-ci-jenkins-test:local";
const MODEL_KEY = "test-model-key-not-real-1234";
const BITBUCKET_TOKEN = "test-bitbucket-token-not-real-5678";
const log = (message) => console.log(`ci-jenkins-controller: ${message}`);

if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
  if (process.env.ZERO_TEST_REQUIRE_DOCKER === "1") {
    console.error("ci-jenkins-controller: docker is not available and ZERO_TEST_REQUIRE_DOCKER=1");
    process.exit(1);
  }
  log("skipped (docker is not available)");
  process.exit(0);
}

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, env: gitEnv, encoding: "utf8" }).trim();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = (path) => readFileSync(join(repo, path), "utf8");

/** A file as it is at a release tag; fetches only that tag when the checkout has none (CI checkouts carry no tags). */
function atTag(tag, path) {
  const show = () => execFileSync("git", ["show", `${tag}:${path}`], { cwd: repo, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 });
  try { return show(); } catch { /* fetch the tag below */ }
  // The release-prep PR bumps the pins before the tag exists; check its staged bytes against the working tree.
  if (tag === currentTag) return readFileSync(join(repo, path));
  execFileSync("git", ["fetch", "--quiet", "--no-tags", "origin", `refs/tags/${tag}:refs/tags/${tag}`], { cwd: repo, stdio: ["ignore", "ignore", "inherit"], timeout: 60000, env: gitEnv });
  return show();
}

const plainJenkinsfile = read("deploy/ci/Jenkinsfile");
const libraryJenkinsfile = read("deploy/ci/jenkins-library/Jenkinsfile");
const plainVersion = plainJenkinsfile.match(/VERSION = '(\d+\.\d+\.\d+)'/)[1];
const libraryVersion = libraryJenkinsfile.match(/version: '(\d+\.\d+\.\d+)'/)[1];

// ---- the build context ----
const work = mkdtempSync(join(tmpdir(), "0-ci-jenkins-"));
const context = join(work, "context");
const fixtures = join(context, "fixtures");
mkdirSync(join(fixtures, "mirror"), { recursive: true });
for (const file of ["Dockerfile", "plugins.txt", "offline-curl.sh"]) copyFileSync(join(assets, file), join(context, file));
copyFileSync(join(repo, "deploy/ci/rehearsal/fixture-scan.json"), join(fixtures, "fixture-scan.json"));

// The release mirror: raw files at the tag for every checksum the plain Jenkinsfile pins, and the release assets.
const put = (path, bytes, mode = 0o644) => { const file = join(fixtures, "mirror", path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); chmodSync(file, mode); };
const pins = digestPins(plainJenkinsfile);
assert.ok(pins.length >= 3, "the plain Jenkinsfile pins install.sh and both scripts");
for (const pin of pins) {
  const bytes = atTag(`v${pin.version}`, pathAtVersion(pin.path, pin.version));
  assert.equal(sha256(bytes), pin.hex, `${pin.path} at v${pin.version} matches the pinned checksum`);
  put(`raw/v${pin.version}/${pin.path}`, bytes);
}
const standin = readFileSync(join(assets, "0security-standin.sh"));
const legacyInstaller = atTag(LEGACY_INSTALLER_TAG, "install.sh");
for (const version of new Set([plainVersion, libraryVersion])) {
  const release = `releases/v${version}`;
  const files = { "install.sh": legacyInstaller, "0security-linux-arm64": standin, "0security-linux-x64": standin };
  for (const [name, bytes] of Object.entries(files)) put(`${release}/${name}`, bytes, 0o755);
  put(`${release}/checksums.txt`, Object.entries(files).map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`).join(""));
}

// The repository under review: main, and one pull request branch per build. Each branch carries its Jenkinsfile
// (Pipeline script from SCM); the clean branch has the marker that makes the stand-in scan find nothing.
const seed = join(work, "seed");
mkdirSync(seed);
git(seed, "init", "-q");
writeFileSync(join(seed, "README.md"), "fixture\n");
git(seed, "add", ".");
git(seed, "commit", "-q", "-m", "base");
const branches = {};
for (const [branch, jenkinsfile, clean] of [["pr-plain", plainJenkinsfile, false], ["pr-library", libraryJenkinsfile, false], ["pr-library-clean", libraryJenkinsfile, true]]) {
  git(seed, "checkout", "-q", "-b", branch, "main");
  writeFileSync(join(seed, "Jenkinsfile"), jenkinsfile);
  writeFileSync(join(seed, "change.txt"), `${branch}\n`);
  if (clean) writeFileSync(join(seed, ".zero-test-clean"), "");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", branch);
  branches[branch] = git(seed, "rev-parse", "HEAD");
}
git(work, "clone", "-q", "--bare", seed, join(fixtures, "origin.git"));

// The shared library as the packaging script exports it, in its own repository, pinned to that commit.
const exported = join(work, "library");
execFileSync("sh", [join(repo, "deploy/ci/packaging/package-jenkins-library.sh"), exported], { stdio: "inherit" });
git(exported, "init", "-q");
git(exported, "add", ".");
git(exported, "commit", "-q", "-m", "0security library");
const libraryCommit = git(exported, "rev-parse", "HEAD");
git(work, "clone", "-q", "--bare", exported, join(fixtures, "library.git"));
writeFileSync(join(context, "casc.yaml"), readFileSync(join(assets, "casc.yaml"), "utf8").replaceAll("__LIBRARY_COMMIT__", libraryCommit));

const jobs = { plain: "pr-plain", library: "pr-library", "library-clean": "pr-library-clean" };
const jobXml = readFileSync(join(assets, "job.xml"), "utf8");
for (const [job, branch] of Object.entries(jobs)) {
  mkdirSync(join(context, "jobs", job), { recursive: true });
  writeFileSync(join(context, "jobs", job, "config.xml"), jobXml.replaceAll("__BRANCH__", branch));
}

// ---- the fake Bitbucket server ----
const calls = [];
const requests = [];
const reports = new Set();
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    if (req.url === "/__calls" && req.method === "POST") { calls.push(body); return res.end(); }
    const path = req.url;
    requests.push({ method: req.method, path, authorization: req.headers.authorization, target: req.headers["x-zero-target"], body });
    if (!path.startsWith("/rest/insights/latest/")) { res.statusCode = 404; return res.end(); }
    if (req.method === "DELETE") { res.statusCode = reports.delete(path) ? 204 : 404; return res.end(); }
    if (req.method === "PUT") { reports.add(path); res.setHeader("Content-Type", "application/json"); return res.end(body); }
    if (req.method === "POST" && path.endsWith("/annotations")) { res.statusCode = 204; return res.end(); }
    res.statusCode = 405;
    res.end();
  });
});
await new Promise((ok) => server.listen(0, "0.0.0.0", ok));
const serverPort = server.address().port;

// ---- the controller ----
let container = "";
let failed = true;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(what, seconds, check) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out after ${seconds}s waiting for ${what}`);
    await sleep(1000);
  }
}

try {
  log("building the controller image (the first run downloads Jenkins and its plugins)");
  execFileSync("docker", ["build", "-q", "-t", IMAGE, context], { stdio: ["ignore", "ignore", "inherit"] });
  container = docker("run", "-d", "-p", "127.0.0.1::8080", "--add-host", "host.docker.internal:host-gateway", "-e", `ZERO_TEST_BITBUCKET=http://host.docker.internal:${serverPort}`, IMAGE);
  const port = docker("port", container, "8080/tcp").split("\n")[0].split(":").pop();
  const jenkins = `http://127.0.0.1:${port}`;
  const get = async (path) => { const response = await fetch(`${jenkins}${path}`); if (!response.ok) throw new Error(`${path}: ${response.status}`); return response; };
  const json = async (path) => (await get(path)).json();
  const text = async (path) => (await get(path)).text();

  log(`starting Jenkins on ${jenkins}`);
  await until("Jenkins and its configuration", 240, async () => (await json("/computer/scan-node/api/json")).displayName === "scan-node");
  docker("exec", container, "curl", "-fsS", "-o", "/tmp/agent.jar", "http://127.0.0.1:8080/jnlpJars/agent.jar");
  for (const node of ["scan-node", "publish-node"]) {
    const form = new URLSearchParams({ script: `print(jenkins.model.Jenkins.get().getComputer('${node}').getJnlpMac())` });
    const secret = (await (await fetch(`${jenkins}/scriptText`, { method: "POST", body: form })).text()).trim();
    assert.match(secret, /^[0-9a-f]{64}$/, `agent secret for ${node}`);
    docker("exec", "-d", container, "java", "-jar", "/tmp/agent.jar", "-url", "http://127.0.0.1:8080/", "-secret", secret, "-name", node, "-webSocket", "-workDir", `/tmp/agents/${node}`);
  }
  for (const node of ["scan-node", "publish-node"]) await until(`agent ${node} online`, 120, async () => !(await json(`/computer/${node}/api/json`)).offline);

  log("running the builds");
  for (const job of Object.keys(jobs)) {
    const response = await fetch(`${jenkins}/job/${job}/build`, { method: "POST" });
    assert.equal(response.status, 201, `queue ${job}`);
  }
  const results = {};
  for (const job of Object.keys(jobs)) {
    results[job] = await until(`build ${job}`, 420, async () => { const build = await json(`/job/${job}/1/api/json`); return !build.building && build.result ? build : null; });
    results[job].console = await text(`/job/${job}/1/consoleText`);
    log(`${job}: ${results[job].result}`);
  }

  // ---- assertions ----
  const report = (commit) => `/rest/insights/latest/projects/PROJECT/repos/repo/commits/${commit}/reports/0-security`;
  const callsFor = (commit) => calls.filter((call) => call.includes(commit));
  for (const [job, branch] of Object.entries(jobs)) {
    const { result, console: output } = results[job];
    const commit = branches[branch];
    const clean = job === "library-clean";
    assert.equal(result, clean ? "SUCCESS" : "FAILURE", `${job}: the build carries the scan's exit code\n${output}`);
    assert.ok(!output.includes(MODEL_KEY) && !output.includes(BITBUCKET_TOKEN), `${job}: no credential in the build log`);
    assert.match(output, /checksum verified/, `${job}: the installer verified the binary`);
    assert.doesNotMatch(output, /checksum mismatch/, `${job}: every pinned checksum matched`);

    // The scan ran in the checkout with only the model key; the upload ran with only the Bitbucket token.
    const uploads = callsFor(commit).filter((call) => call.startsWith("findings upload"));
    assert.equal(uploads.length, 1, `${job}: one upload for ${commit}\n${calls.join("\n")}`);
    assert.match(uploads[0], new RegExp(`--to bitbucket-dc --commit ${commit} --repo PROJECT/repo --url https://bitbucket.example.com`), job);
    assert.match(uploads[0], /model_key= bitbucket_token=set$/, `${job}: the upload saw the token and not the model key`);
    if (job !== "plain") assert.match(uploads[0], /node=publish-node /, `${job}: the publisher node uploaded`);

    const sent = requests.filter((request) => request.path.startsWith(report(commit)));
    assert.deepEqual(sent.map((request) => request.method), clean ? ["DELETE", "PUT"] : ["DELETE", "PUT", "POST"], `${job}: report requests`);
    for (const request of sent) {
      assert.equal(request.authorization, `Bearer ${BITBUCKET_TOKEN}`, `${job}: the Bitbucket credential`);
      assert.equal(request.target, "https://bitbucket.example.com", `${job}: the configured server`);
    }
    const put = JSON.parse(sent[1].body);
    assert.equal(put.result, clean ? "PASS" : "FAIL", `${job}: report result`);
    if (!clean) {
      const { annotations } = JSON.parse(sent[2].body);
      assert.deepEqual(annotations.map((a) => [a.severity, a.path, a.line]), [["HIGH", "README.md", 1], ["MEDIUM", "README.md", 2], ["LOW", "README.md", 3]], `${job}: annotations`);
    }

    // The archived report is the one the scan wrote.
    const archived = JSON.parse(await text(`/job/${job}/1/artifact/scan.json`));
    assert.equal(archived.findings.length, clean ? 0 : 3, `${job}: archived scan.json`);
    if (job !== "plain") {
      assert.equal((await text(`/job/${job}/1/artifact/scan.exit`)).trim(), clean ? "0" : "1", `${job}: archived scan.exit`);
      assert.equal((await text(`/job/${job}/1/artifact/scan.commit`)).trim(), commit, `${job}: archived scan.commit`);
    }
  }
  // The scan steps: model key present, Bitbucket token absent, on the right node.
  for (const call of calls.filter((c) => c.startsWith("scan "))) {
    assert.match(call, /--diff origin\/main --format json -o \S+scan\.json --fail-on high --budget 3/, call);
    assert.match(call, /model_key=set bitbucket_token=$/, `the scan saw the model key and not the token: ${call}`);
  }
  assert.equal(calls.filter((c) => c.startsWith("scan ") && c.includes("node=scan-node ")).length, 2, "the library scanned on the scan node");
  assert.equal(calls.filter((c) => c.startsWith("scan ") && c.includes("node=built-in ")).length, 1, "the plain template scanned on the controller");
  const mirrored = docker("exec", container, "cat", "/tmp/offline-curl.log");
  assert.match(mirrored, new RegExp(`raw.githubusercontent.com/0sec-labs/0security/v${plainVersion}/install.sh`));
  assert.match(mirrored, new RegExp(`releases/download/v${libraryVersion}/install.sh`), "the library installer fell back to the release's own installer");
  failed = false;
  log(`passed: deploy/ci/Jenkinsfile and the shared library (commit ${libraryCommit.slice(0, 12)}) on Jenkins 2.580.2; report, annotations and exit codes as expected`);
} finally {
  if (failed && container) {
    try { console.error(docker("logs", "--tail", "80", container)); } catch { /* the container is gone */ }
    console.error(`calls:\n${calls.join("\n")}\nrequests:\n${requests.map((r) => `${r.method} ${r.path}`).join("\n")}`);
  }
  if (container) spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  spawnSync("docker", ["rmi", IMAGE], { stdio: "ignore" });
  server.close();
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
