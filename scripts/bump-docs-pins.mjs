#!/usr/bin/env node
// Release pins in the docs (image tags, the GitHub Action `version:`, the compose example) must equal the CLI
// version in packages/cli/package.json, or use `latest`. The release commit runs `node scripts/bump-docs-pins.mjs <version>`
// to rewrite them; `--check` (wired into `pnpm docs:check`) fails when one lags behind.
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, relative, sep } from "node:path";

// Repository paths that moved. A release tag is immutable, so a pin to a version below `firstVersion` must keep naming
// the OLD path (the file at that tag), and a pin to `firstVersion` or later names the NEW one. The bump rewrites the
// path prefix together with the version. MAINTAINER: set `firstVersion` to the release that actually ships the move
// (it is the next minor after the CLI version that was current when the move landed); if it is wrong, `--check` fails
// once the pins reach that tag because the file is not at the path it names.
export const PATH_MOVES = [{ from: "ci/", to: "deploy/ci/", firstVersion: "0.49.0" }];

const versionCompare = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

/** The path a pin to release `version` must name for `path` (accepts either layout). */
export function pathAtVersion(path, version, moves = PATH_MOVES) {
  for (const { from, to, firstVersion } of moves) {
    const moved = versionCompare(version, firstVersion) >= 0;
    if (moved && path.startsWith(from)) path = to + path.slice(from.length);
    else if (!moved && path.startsWith(to)) path = from + path.slice(to.length);
  }
  return path;
}

/** Where the file lives in the working tree (the newest layout). */
export const workingTreePath = (path, moves = PATH_MOVES) => moves.reduce((p, { from, to }) => (p.startsWith(from) ? to + p.slice(from.length) : p), path);

const SKIP_FILES = new Set(["changelog.md"]);
// Each rule captures a prefix, then a version of `parts` numeric components (3 = X.Y.Z, 2 = the X.Y image tag).
const RULES = [
  { re: /(0sec-labs\/0security:v?)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(0sec-labs\/0security:v?)(\d+\.\d+)(?![\d.])/g, parts: 2 },
  { re: /(ZERO_IMAGE_TAG=v?)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(version:\s*v?)(\d+\.\d+\.\d+)(?=\s*#\s*Pin the CLI)/g, parts: 3 },
  { re: /(\bVERSION\s*[=:]\s*['"]?)(\d+\.\d+\.\d+)(?=['"]?\s*(?:#|\/\/)\s*Pin the CLI)/g, parts: 3 },
  { re: /(0sec-labs\/0security@v)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  // Shapes that used to be fixed by hand in every release prep (#1060).
  { re: /(\/releases\/download\/v)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(git clone[^\n]*--branch v)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(\bversion:\s*')(\d+\.\d+\.\d+)(?=')/g, parts: 3 },
  { re: /(0security-jenkins-)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(Release to install, for example `)(\d+\.\d+\.\d+)(?=`)/g, parts: 3 },
  // The image tag list in server-mode.md: `v0.48.0`, `0.48` (latest 0.48.x).
  { re: /(\(nightly, newest green main\), `v)(\d+\.\d+\.\d+)(?=`)/g, parts: 3 },
  { re: /(?<=`v\d+\.\d+\.\d+`, `)()(\d+\.\d+)(?=` \(latest )/g, parts: 2 },
  { re: /(\(latest )(\d+\.\d+)(?=\.x\))/g, parts: 2 },
  // The `version:` input of the Action with no trailing comment, a few lines below its `uses:` line.
  { re: /(0sec-labs\/0security@v\d+\.\d+\.\d+[^\n]*\n(?:[ \t]+(?!version:)[\w-]+:[^\n]*\n)*?[ \t]+version:\s*v?)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
];
// Files that carry the release version itself; each rule applies to its file only.
const VERSION_FILES = [
  { file: "package.json", re: /^(  "version": ")(\d+\.\d+\.\d+)(?=")/m },
  { file: "packages/cli/package.json", re: /^(  "version": ")(\d+\.\d+\.\d+)(?=")/m },
  { file: "deploy/helm/zero/Chart.yaml", re: /^(appVersion: ")(\d+\.\d+\.\d+)(?=")/m },
  // The `0security` Python package publishes to PyPI with the same version as npm (release.yml pypi-build checks it).
  { file: "packages/python/pyproject.toml", re: /^(version = ")(\d+\.\d+\.\d+)(?=")/m },
  { file: "packages/python/uv.lock", re: /^(name = "0security"\nversion = ")(\d+\.\d+\.\d+)(?=")/m },
];

export function cliVersion(root) {
  return JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
}

export function pinFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.mdx?$/.test(name) && !SKIP_FILES.has(name.toLowerCase())) out.push(path);
    }
  };
  walk(join(root, "docs/src/content/docs"));
  for (const name of ["bitbucket-pipelines.yml", "azure-pipelines.yml", "gitlab-ci.yml", "Jenkinsfile"]) {
    if (existsSync(join(root, "deploy/ci", name))) out.push(join(root, "deploy/ci", name));
  }
  // Every red-team gate template (the YAML files and the Jenkinsfile), not the folder's lint settings.
  const redteam = join(root, "deploy/ci/redteam");
  if (existsSync(redteam)) for (const name of readdirSync(redteam).sort()) if (/^[^.].*\.yml$|^Jenkinsfile$/.test(name)) out.push(join(redteam, name));
  for (const { file } of VERSION_FILES) if (existsSync(join(root, file))) out.push(join(root, file));
  for (const extra of ["deploy/ci/jenkins-library/Jenkinsfile", "README.md", "packages/cli/README.md", "deploy/compose/.env.example", "deploy/compose/README.md", "deploy/ci/packaging/README.md"]) {
    if (existsSync(join(root, extra))) out.push(join(root, extra));
  }
  return out;
}

const wanted = (version, parts) => version.split(".").slice(0, parts).join(".");

export function rewrite(text, version, rel = "") {
  let next = text;
  for (const { file, re } of VERSION_FILES) if (rel === file) next = next.replace(re, (_, prefix) => `${prefix}${version}`);
  for (const { re, parts } of RULES) next = next.replace(re, (_, prefix) => `${prefix}${wanted(version, parts)}`);
  return next;
}

export function findStale(root, version = cliVersion(root)) {
  const stale = [];
  for (const file of pinFiles(root)) {
    const text = readFileSync(file, "utf8");
    const rel = relative(root, file), next = rewrite(text, version, rel);
    if (next === text) continue;
    // Rewrites never add or drop lines, so the changed lines are the lagging pins (a pin may span lines: report the changed one).
    const after = next.split("\n");
    text.split("\n").forEach((line, i) => { if (after[i] !== line) stale.push(`${rel}:${i + 1}: ${line.trim()}`); });
  }
  return stale;
}

// CI templates fetch install.sh and the helper scripts by release tag and check each against a SHA-256 written in the
// template (`fetch <path> <sha256>`, or `echo "<sha256>  $RUNNER_TEMP/install.sh"`).
const DIGEST_LINES = [
  /^(\s*(?:- )?fetch )([\w./-]+)( )([0-9a-f]{64})(\s*)$/,
  /^(\s*echo ")([0-9a-f]{64})(  \$RUNNER_TEMP\/)(install\.sh)(" \| sha256sum --check -\s*)$/,
];
const digestOf = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Every pinned digest in a text: { line (0-based), path, hex, version (nearest VERSION pin above, if any) }. */
export function digestPins(text) {
  const pins = []; let version = null;
  text.split("\n").forEach((line, line_) => {
    const v = line.match(/\bVERSION\s*[=:]\s*['"]?(\d+\.\d+\.\d+)/); if (v) version = v[1];
    let m = line.match(DIGEST_LINES[0]); if (m) return pins.push({ line: line_, path: m[2], hex: m[4], version });
    m = line.match(DIGEST_LINES[1]); if (m) pins.push({ line: line_, path: m[4], hex: m[2], version });
  });
  return pins;
}

// `version` is the release the text is being bumped to: the pin names the path as it is at that tag.
function rewriteDigests(text, digest, version) {
  const lines = text.split("\n");
  for (const pin of digestPins(text)) {
    const path = pathAtVersion(pin.path, version);
    lines[pin.line] = lines[pin.line].replace(pin.path, path).replaceAll(pin.hex, digest(workingTreePath(pin.path)));
  }
  return lines.join("\n");
}

const fetched = new Map();
/** Fetches one release tag from origin, once per version. This creates a local tag in the checkout. Never prompts, gives up after 30 s. */
function fetchTag(root, version) {
  const key = `${root}\0${version}`;
  if (!fetched.has(key)) {
    try {
      execFileSync("git", ["fetch", "--quiet", "--no-tags", "origin", `refs/tags/v${version}:refs/tags/v${version}`], { cwd: root, stdio: ["ignore", "ignore", "pipe"], timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      fetched.set(key, true);
    } catch (error) {
      // Say why: a silent failure here makes every edit to a pinned file look like a stale pin.
      console.error(`bump-docs-pins: could not fetch tag v${version}: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
      fetched.set(key, false);
    }
  }
  return fetched.get(key);
}

/** The bytes of `path` at tag v<version> (fetching the tag into a local one if missing); falls back to the working tree only for the version being released. */
function fileAtTag(root, path, version, current) {
  const treePath = workingTreePath(path);
  path = pathAtVersion(path, version);
  const show = () => execFileSync("git", ["show", `v${version}:${path}`], { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 });
  try { return show(); } catch { /* a checkout without tags: fetch just this one before trusting the working tree */ }
  try {
    if (fetchTag(root, version)) return show();
  } catch { /* the file is not in that tag */ }
  // Only a version that is not tagged yet (being released) may fall back to the working tree.
  if (version === current) return readFileSync(join(root, treePath));
  return null;
}

export function findStaleDigests(root, current = cliVersion(root)) {
  const stale = [];
  for (const file of pinFiles(root)) {
    for (const pin of digestPins(readFileSync(file, "utf8"))) {
      const where = `${relative(root, file)}:${pin.line + 1}: ${pin.path}`;
      const bytes = pin.version ? fileAtTag(root, pin.path, pin.version, current) : null;
      const expected = pin.version ? pathAtVersion(pin.path, pin.version) : pin.path;
      if (expected !== pin.path) stale.push(`${where}: at v${pin.version} the file is ${expected}`);
      else if (!bytes) stale.push(`${where}: tag v${pin.version} not available locally (git fetch --tags)`);
      else if (digestOf(bytes) !== pin.hex) stale.push(`${where}: pinned ${pin.hex.slice(0, 12)}, file at v${pin.version} is ${digestOf(bytes).slice(0, 12)}`);
    }
  }
  return stale;
}

// `ci init` writes the Action pinned by the full commit SHA of a release tag (packages/cli/src/commands/ci-init-pin.ts).
// A release cannot name its own commit, so that pin may trail the CLI version; it must still be the commit its tag points to.
const ACTION_PIN_FILE = "packages/cli/src/commands/ci-init-pin.ts";
const tagCommit = (root, version) => {
  const lookup = () => execFileSync("git", ["rev-parse", `v${version}^{}`], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try { return lookup(); } catch { /* CI checkouts carry no tags: fetch just this one */ }
  try {
    if (!fetchTag(root, version)) return null;
    return lookup();
  } catch { return null; }
};

export function findStaleActionPin(root) {
  const file = join(root, ACTION_PIN_FILE);
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const version = text.match(/version:\s*"(\d+\.\d+\.\d+)"/)?.[1], sha = text.match(/\bsha:\s*"([0-9a-f]{40})"/)?.[1];
  if (!version || !sha) return [`${ACTION_PIN_FILE}: no version and 40-character sha found`];
  const actual = tagCommit(root, version);
  const snapshot = findStaleActionSnapshot(root, version, sha);
  if (!actual) return [`${ACTION_PIN_FILE}: tag v${version} not available locally (git fetch --tags)`, ...snapshot];
  if (actual !== sha) return [`${ACTION_PIN_FILE}: sha ${sha.slice(0, 12)} is not the commit of v${version} (${actual.slice(0, 12)})`, ...snapshot];
  return [...snapshot, ...findLaggingActionPin(root, version)];
}

// The `ci init` snapshot embeds the pin; `pinAction` rewrites it, and `--check` fails when it differs from ACTION_PIN.
const ACTION_SNAPSHOT = "packages/cli/src/commands/__tests__/__snapshots__/ci-init.test.ts.snap";
const SNAPSHOT_SHA = /(0sec-labs\/0security@)[0-9a-f]{40}( # v)\d+\.\d+\.\d+/g;
const SNAPSHOT_VERSION = /(version: )\d+\.\d+\.\d+( # the CLI release)/g;
function findStaleActionSnapshot(root, version, sha) {
  const file = join(root, ACTION_SNAPSHOT);
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8"), want = snapshotWith(text, version, sha);
  return want === text ? [] : [`${ACTION_SNAPSHOT}: does not match the ci init pin (v${version}, ${sha.slice(0, 12)}); run: node scripts/bump-docs-pins.mjs --pin-action ${version}`];
}
const snapshotWith = (text, version, sha) => text.replace(SNAPSHOT_SHA, `$1${sha}$2${version}`).replace(SNAPSHOT_VERSION, `$1${version}$2`);

const compareVersions = versionCompare;

/**
 * A release cannot name its own commit, so the pin may trail the CLI version by one release. It may not trail further:
 * the pin must be at least the newest release tag below the CLI version, or a release ships a `ci init` that writes an
 * Action two releases old. Skipped when the checkout has no release tags (the static CI job fetches them).
 */
export function findLaggingActionPin(root, pinVersion) {
  let current;
  try { current = cliVersion(root); } catch { return []; }
  let tags = [];
  try { tags = execFileSync("git", ["tag", "--list", "v[0-9]*.[0-9]*.[0-9]*"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().split("\n").map(tag => tag.trim().replace(/^v/, "")).filter(tag => /^\d+\.\d+\.\d+$/.test(tag)); } catch { return []; }
  const previous = tags.filter(tag => compareVersions(tag, current) < 0).sort(compareVersions).at(-1);
  if (!previous || compareVersions(pinVersion, previous) >= 0) return [];
  return [`${ACTION_PIN_FILE}: pin v${pinVersion} lags the previous release v${previous}; run: node scripts/bump-docs-pins.mjs --pin-action ${previous}`];
}

/** Point the `ci init` pin at release `version`'s tag commit. Run after tagging the release. */
export function pinAction(root, version) {
  const sha = tagCommit(root, version);
  if (!sha) throw new Error(`tag v${version} not found; create or fetch it first`);
  const file = join(root, ACTION_PIN_FILE), text = readFileSync(file, "utf8");
  const next = text.replace(/(version:\s*")\d+\.\d+\.\d+(")/, `$1${version}$2`).replace(/(\bsha:\s*")[0-9a-f]{40}(")/, `$1${sha}$2`);
  if (next !== text) writeFileSync(file, next);
  const snap = join(root, ACTION_SNAPSHOT);
  if (existsSync(snap)) { const old = readFileSync(snap, "utf8"), fixed = snapshotWith(old, version, sha); if (fixed !== old) writeFileSync(snap, fixed); }
  return sha;
}

export function bump(root, version) {
  const changed = [];
  const digest = (path) => {
    // A pin line in a doc is untrusted input: hash only files inside the repository.
    if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`refusing to hash a path outside the repository: ${path}`);
    const real = realpathSync(join(root, path));
    if (!real.startsWith(realpathSync(root) + sep)) throw new Error(`refusing to hash a path outside the repository: ${path}`);
    return digestOf(readFileSync(real));
  };
  for (const file of pinFiles(root)) {
    const text = readFileSync(file, "utf8"), next = rewriteDigests(rewrite(text, version, relative(root, file)), digest, version);
    if (next !== text) { writeFileSync(file, next); changed.push(relative(root, file)); }
  }
  return changed;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const root = join(import.meta.dirname, "..");
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const version = cliVersion(root), stale = findStale(root, version), badDigests = findStaleDigests(root, version), badPin = findStaleActionPin(root);
    if (badPin.length) {
      console.error("the Action pin that `0security ci init` writes must be the commit of its release tag; after tagging a release run: node scripts/bump-docs-pins.mjs --pin-action " + version);
      for (const line of badPin) console.error(`  ${line}`);
      process.exit(1);
    }
    if (badDigests.length) {
      console.error("pinned script digests in the CI templates and docs must equal the file at the pinned tag; after a release run: node scripts/bump-docs-pins.mjs " + version);
      for (const line of badDigests) console.error(`  ${line}`);
      process.exit(1);
    }
    if (stale.length) {
      console.error(`docs pins must equal the CLI version ${version} (or use latest); run: node scripts/bump-docs-pins.mjs ${version}`);
      for (const line of stale) console.error(`  ${line}`);
      process.exit(1);
    }
    console.log(`bump-docs-pins: ok (${version})`);
  } else if (args[0] === "--pin-action") {
    const version = args[1]?.replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) { console.error("usage: node scripts/bump-docs-pins.mjs --pin-action <x.y.z>"); process.exit(2); }
    console.log(`ci init now pins 0sec-labs/0security@${pinAction(root, version)} (v${version})`);
  } else {
    const version = args[0]?.replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) { console.error("usage: node scripts/bump-docs-pins.mjs <x.y.z> | --check | --pin-action <x.y.z>"); process.exit(2); }
    const changed = bump(root, version);
    console.log(changed.length ? `updated ${version} pins in:\n${changed.map((f) => `  ${f}`).join("\n")}` : `pins already at ${version}`);
  }
}
