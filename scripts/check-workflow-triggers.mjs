#!/usr/bin/env node
// Guard: CI must stay lean without weakening the release gate.
//  - No workflow except main.yml runs on a branch push without a paths filter.
//  - docker-publish.yml must not trigger on plain main pushes or Main runs on main.
//  - release.yml keeps its v* tag trigger and nightly schedule; main.yml runs on v* tags.
//  - release.yml keeps its Main gate: a `main-gate` job that polls `0: Main` for the
//    tag's own run and commit, and the publishing `release` job needs it (and `build`).
//  - release.yml uploads to PyPI only from its pypi-publish job: trusted publishing (id-token, no token) in the
//    `pypi` environment, after the GitHub Release, for real stable releases only, behind vars.PYPI_PUBLISH_ENABLED.
//  - docker-publish.yml publishes only after a successful Main on the tag commit and
//    still refuses any image name other than ghcr.io/<owner>/0security.
//  - Every image must use the engine name and publish from docker-publish.yml.
//  - No pull_request_target workflow checks out or references PR head code.
//  - Every third-party action is pinned by a full commit SHA.
// Dependency-free: reads only the top-level `on:` block of each workflow.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const UNFILTERED_PUSH_ALLOWED = new Set(["main.yml"]);
const PYPI_UPLOAD = /gh-action-pypi-publish|upload\.pypi\.org|twine\s+upload|uv\s+publish/;

function onBlock(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (start < 0) return [];
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l) && !/^\s*#/.test(l)) break;
    out.push(l.replace(/\s+#.*$/, ""));
  }
  return out;
}

// Returns the indented lines belonging to `key:` at the given indent inside a block.
function child(block, key, indent) {
  const re = new RegExp(`^ {${indent}}${key}:(.*)$`);
  const i = block.findIndex((l) => re.test(l));
  if (i < 0) return null;
  const inline = block[i].match(re)[1].trim();
  const body = [];
  for (const l of block.slice(i + 1)) {
    if (l.trim() === "" || /^\s*#/.test(l)) continue;
    if (new RegExp(`^ {0,${indent}}\\S`).test(l)) break;
    body.push(l);
  }
  return { inline, body: [inline, ...body].join("\n") };
}

// Returns the text of one top-level job (the lines under `  name:` in `jobs:`), or null.
export function jobBlock(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^  ${name}:\\s*$`).test(l));
  if (start < 0) return null;
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^ {0,2}\S/.test(l) && !/^\s*#/.test(l)) break;
    out.push(l);
  }
  return out.join("\n");
}

export function checkWorkflows(files) {
  const errors = [];
  for (const [name, text] of Object.entries(files)) {
    const block = onBlock(text);
    const push = child(block, "push", 2);
    if (push && !UNFILTERED_PUSH_ALLOWED.has(name)) {
      const branches = child(push.body.split("\n"), "branches", 4);
      const tags = child(push.body.split("\n"), "tags", 4);
      const paths = /(^|\n) {4}paths(-ignore)?:/.test(push.body);
      const everyBranch = branches ? /["']?\*\*["']?/.test(branches.body) : !tags;
      if (everyBranch && !paths) errors.push(`${name}: push on every branch without a paths filter; add paths or restrict branches`);
    }
  }
  for (const [name, text] of Object.entries(files)) {
    if (!child(onBlock(text), "pull_request_target", 2)) continue;
    const code = text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    if (/actions\/checkout|pull_request\.head|head_ref|head[._]sha/.test(code)) errors.push(`${name}: a pull_request_target workflow must not check out or reference PR head code`);
  }
  const publish = files["docker-publish.yml"];
  if (publish !== undefined) {
    const block = onBlock(publish);
    if (child(block, "push", 2)) errors.push("docker-publish.yml: must not trigger on push (publish on release tags and nightly only)");
    const wr = child(block, "workflow_run", 2);
    if (wr) {
      const br = child(wr.body.split("\n"), "branches", 4);
      if (!br || /\bmain\b|\*\*/.test(br.body) || !/v\*/.test(br.body)) errors.push("docker-publish.yml: workflow_run must be limited to v* release tags, not main");
    }
    if (!child(block, "schedule", 2)) errors.push("docker-publish.yml: nightly schedule for :edge is missing");
  }
  const release = files["release.yml"];
  if (release !== undefined) {
    const block = onBlock(release);
    const push = child(block, "push", 2);
    if (!push || !/tags:\s*\[?\s*["']v\*["']/.test(push.body.replace(/\n\s*-\s*/g, " "))) errors.push('release.yml: push tags "v*" trigger is missing');
    if (!child(block, "schedule", 2)) errors.push("release.yml: nightly dry-run schedule is missing");
  }
  if (release !== undefined) {
    const gate = jobBlock(release, "main-gate");
    if (gate === null) errors.push("release.yml: the `main-gate` job (green Main on the exact tag commit) is missing");
    else {
      if (!/gh run list[^\n]*--workflow main\.yml/.test(gate) || !/--event push/.test(gate) || !/--branch "?\$TAG"?/.test(gate) || !/--commit "?\$sha"?/.test(gate)) errors.push("release.yml: main-gate must look up the `0: Main` push run for this tag and its commit (gh run list --workflow main.yml --event push --branch $TAG --commit $sha)");
      if (!/conclusion == "success"/.test(gate)) errors.push("release.yml: main-gate must require conclusion == success");
      if (/continue-on-error:\s*true/.test(gate)) errors.push("release.yml: main-gate must not continue on error");
    }
    const releaseJob = jobBlock(release, "release");
    if (releaseJob === null) errors.push("release.yml: the `release` publish job is missing");
    else {
      const needs = (releaseJob.match(/^ {4}needs:\s*(.*)$/m) ?? [])[1] ?? "";
      if (!/\bmain-gate\b/.test(needs) || !/\bbuild\b/.test(needs)) errors.push("release.yml: the `release` job must need both `build` and `main-gate`");
    }
    for (const asset of ["0-darwin-arm64", "0-linux-x64", "0-linux-arm64", "0-windows-x64.exe", "0security-darwin-arm64", "0security-linux-x64", "0security-linux-arm64", "0security-windows-x64.exe", "checksums.txt"]) {
      if (!release.includes(asset)) errors.push(`release.yml: release asset ${asset} is missing`);
    }
    if (/continue-on-error:\s*true/.test(release)) errors.push("release.yml: no job may continue on error");
    // PyPI: trusted publishing from one job in the `pypi` environment, after the GitHub Release, real releases only.
    const pypi = jobBlock(release, "pypi-publish");
    if (pypi === null) errors.push("release.yml: the `pypi-publish` job is missing");
    else {
      const body = pypi.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      const needs = (body.match(/^ {4}needs:\s*(.*)$/m) ?? [])[1] ?? "";
      if (!/\brelease\b/.test(needs) || !/\bpypi-build\b/.test(needs)) errors.push("release.yml: pypi-publish must need `release` and `pypi-build`");
      if (!/vars\.PYPI_PUBLISH_ENABLED\s*==\s*'true'/.test(body)) errors.push("release.yml: pypi-publish must stay behind vars.PYPI_PUBLISH_ENABLED == 'true'");
      if (!/needs\.pypi-build\.outputs\.publish == 'true'/.test(body)) errors.push("release.yml: pypi-publish must skip when pypi-build says not to publish (prereleases)");
      if (!/startsWith\(github\.ref,\s*'refs\/tags\/'\)/.test(body) || !/!inputs\.dry_run\s*&&\s*\(github\.ref\s*==\s*'refs\/heads\/main'\s*\|\|\s*startsWith\(github\.ref,\s*'refs\/tags\/'\)\)/.test(body)) errors.push("release.yml: pypi-publish must run only for a tag push or a non-dry-run dispatch from main or a tag");
      if (!/^ {6}name:\s*pypi\s*$/m.test(body) && !/^ {4}environment:\s*pypi\s*$/m.test(body)) errors.push("release.yml: pypi-publish must run in the `pypi` environment (PyPI trusts that environment)");
      if (!/id-token:\s*write/.test(body)) errors.push("release.yml: pypi-publish needs `id-token: write` (trusted publishing)");
      if (/\bsecrets\.|\bpassword:|PYPI_TOKEN|TWINE_PASSWORD/.test(body)) errors.push("release.yml: pypi-publish must not use a token; trusted publishing needs none");
      if (!/uses:\s*pypa\/gh-action-pypi-publish@/.test(body)) errors.push("release.yml: pypi-publish must upload with pypa/gh-action-pypi-publish");
      if (/\brun:/.test(body)) errors.push("release.yml: pypi-publish must not run commands; pypi-build builds and smokes the package");
    }
    const lines = release.split("\n"), first = lines.findIndex((l) => /^ {2}pypi-publish:\s*$/.test(l));
    const last = pypi === null ? -1 : first + pypi.split("\n").length;
    lines.forEach((line, i) => {
      if (/^\s*#/.test(line) || !PYPI_UPLOAD.test(line)) return;
      if (i <= first || i > last) errors.push(`release.yml:${i + 1}: PyPI uploads are only allowed in the pypi-publish job`);
    });
  }
  for (const [name, text] of Object.entries(files)) {
    if (name !== "release.yml" && text.split("\n").some((l) => !/^\s*#/.test(l) && PYPI_UPLOAD.test(l))) errors.push(`${name}: PyPI uploads are only allowed in release.yml's pypi-publish job`);
  }
  if (publish !== undefined) {
    if (!/RUN_CONCLUSION" = success/.test(publish)) errors.push("docker-publish.yml: must require the Main run to have concluded success");
    if (!/TAG_SHA" = "\$RUN_SHA"/.test(publish)) errors.push("docker-publish.yml: must require the tag to point at the commit Main verified");
    if (!/linux\/amd64/.test(publish) || !/linux\/arm64/.test(publish)) errors.push("docker-publish.yml: must build linux/amd64 and linux/arm64");
    if (!/Verify the staged manifest lists linux\/amd64 and linux\/arm64/.test(publish) || !/imagetools inspect/.test(publish)) errors.push("docker-publish.yml: the check that the manifest lists both platforms is missing");
    else {
      // Nothing mutable may move before the check: only one manifest create (the staging tag) may precede it.
      const verifyAt = publish.indexOf("Verify the staged manifest lists");
      const promoteAt = publish.indexOf("Promote moving and version tags");
      if (promoteAt < verifyAt || promoteAt === -1) errors.push("docker-publish.yml: the platform check must run before the step that promotes moving tags");
      if ((publish.slice(0, verifyAt).match(/imagetools create/g) ?? []).length !== 1) errors.push("docker-publish.yml: only the staging manifest may be pushed before the platform check");
    }
    if (/group:.*github\.ref\b/.test(publish.split("jobs:")[0])) errors.push("docker-publish.yml: the concurrency group must separate release tags from edge (one pending run per group)");
    if (!/Refuse any tag outside/.test(publish) || !/ghcr\.io\/\*\/0security:\*\) ;;/.test(publish)) errors.push("docker-publish.yml: the image-name refusal guard is missing");
  }
  for (const [name, text] of Object.entries(files)) {
    text.split("\n").forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const m of line.matchAll(/ghcr\.io\/([^\s"'`]+)/g)) {
        if (!/^[^/]+\/0security(?![\w-])/.test(m[1]) && !/^\*\/0security/.test(m[1])) errors.push(`${name}:${i + 1}: image ghcr.io/${m[1]} is not ghcr.io/<owner>/0security`);
      }
      const uses = line.match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/);
      if (uses && !uses[1].startsWith("./") && !/@[0-9a-f]{40}$/.test(uses[1])) errors.push(`${name}:${i + 1}: ${uses[1]} must be pinned by a full commit SHA`);
      if (name !== "docker-publish.yml" && /^\s*push:\s*true\s*$/.test(line)) errors.push(`${name}:${i + 1}: only docker-publish.yml may push container images`);
    });
  }
  // Guard: ZERO_E2E_TEST_LICENSE builds a binary that trusts a checked-in test license key (#1063). Only the
  // e2e-license-gates job of release.yml may name it, and that job must not run for a real release.
  for (const [name, text] of Object.entries(files)) {
    if (name === "release.yml") {
      const gates = jobBlock(text, "e2e-license-gates") ?? "";
      const rest = (gates ? text.replace(gates, "") : text).split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      if (rest.includes("ZERO_E2E_TEST_LICENSE")) errors.push("release.yml: ZERO_E2E_TEST_LICENSE may only appear in the e2e-license-gates job; it would embed a test key in a shipped binary");
      if (gates && !/\n    if: .*inputs\.dry_run/.test(`\n${gates}`)) errors.push("release.yml: e2e-license-gates must be skipped for real releases (if: ... inputs.dry_run)");
      if (/upload-artifact|gh release|npm publish|docker push/.test(gates)) errors.push("release.yml: e2e-license-gates must not upload or publish anything");
    } else if (text.includes("ZERO_E2E_TEST_LICENSE")) errors.push(`${name}: ZERO_E2E_TEST_LICENSE is only allowed in release.yml's e2e-license-gates job`);
  }
  const main = files["main.yml"];
  if (main !== undefined) {
    const push = child(onBlock(main), "push", 2);
    if (!push || !/tags:\s*\[?\s*["']v\*["']/.test(push.body.replace(/\n\s*-\s*/g, " "))) errors.push('main.yml: push tags "v*" trigger is missing (releases need a full Main on the tag)');
  }
  return errors;
}

function load(dir) {
  const files = {};
  for (const f of readdirSync(dir)) if (/\.ya?ml$/.test(f)) files[f] = readFileSync(join(dir, f), "utf8");
  return files;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const errors = checkWorkflows(load(join(process.argv[2] ?? ".", ".github/workflows")));
  if (errors.length) {
    for (const e of errors) console.error(`::error::${e}`);
    process.exit(1);
  }
  console.log("workflow triggers ok");
}
