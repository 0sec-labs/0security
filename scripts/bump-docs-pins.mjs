#!/usr/bin/env node
// Release pins in the docs (image tags, the GitHub Action `version:`, the compose example) must equal the CLI
// version in packages/cli/package.json, or use `latest`. The release commit runs `node scripts/bump-docs-pins.mjs <version>`
// to rewrite them; `--check` (wired into `pnpm docs:check`) fails when one lags behind.
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, relative, sep } from "node:path";

const SKIP_FILES = new Set(["changelog.md"]);
// Each rule captures a prefix, then a version of `parts` numeric components (3 = X.Y.Z, 2 = the X.Y image tag).
const RULES = [
  { re: /(0sec-labs\/0security:v?)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(0sec-labs\/0security:v?)(\d+\.\d+)(?![\d.])/g, parts: 2 },
  { re: /(ZERO_IMAGE_TAG=v?)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(version:\s*v?)(\d+\.\d+\.\d+)(?=\s*#\s*Pin the CLI)/g, parts: 3 },
  { re: /(\bVERSION\s*[=:]\s*['"]?)(\d+\.\d+\.\d+)(?=['"]?\s*(?:#|\/\/)\s*Pin the CLI)/g, parts: 3 },
  { re: /(0sec-labs\/0security@v)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  // The packaged Bitbucket Pipe: image tag, Dockerfile default build argument, and the packaging guide's CLI version.
  { re: /(0security-pipe:)(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
  { re: /(^ARG VERSION=)(\d+\.\d+\.\d+)(?![\d.])/gm, parts: 3 },
  { re: /(installs CLI )(\d+\.\d+\.\d+)(?![\d.])/g, parts: 3 },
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
    if (existsSync(join(root, "ci", name))) out.push(join(root, "ci", name));
  }
  for (const extra of ["README.md", "packages/cli/README.md", "deploy/compose/.env.example", "deploy/compose/README.md",
    "ci/bitbucket-pipe/Dockerfile", "ci/bitbucket-pipe/pipe.yml", "ci/bitbucket-pipe/bitbucket-pipelines.yml", "ci/packaging/README.md"]) {
    if (existsSync(join(root, extra))) out.push(join(root, extra));
  }
  return out;
}

const wanted = (version, parts) => version.split(".").slice(0, parts).join(".");

export function rewrite(text, version) {
  let next = text;
  for (const { re, parts } of RULES) next = next.replace(re, (_, prefix) => `${prefix}${wanted(version, parts)}`);
  return next;
}

export function findStale(root, version = cliVersion(root)) {
  const stale = [];
  for (const file of pinFiles(root)) {
    const text = readFileSync(file, "utf8");
    if (rewrite(text, version) === text) continue;
    text.split("\n").forEach((line, i) => { if (rewrite(line, version) !== line) stale.push(`${relative(root, file)}:${i + 1}: ${line.trim()}`); });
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

function rewriteDigests(text, digest) {
  const lines = text.split("\n");
  for (const pin of digestPins(text)) lines[pin.line] = lines[pin.line].replaceAll(pin.hex, digest(pin.path));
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
  const show = () => execFileSync("git", ["show", `v${version}:${path}`], { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 });
  try { return show(); } catch { /* a checkout without tags: fetch just this one before trusting the working tree */ }
  try {
    if (fetchTag(root, version)) return show();
  } catch { /* the file is not in that tag */ }
  // Only a version that is not tagged yet (being released) may fall back to the working tree.
  if (version === current) return readFileSync(join(root, path));
  return null;
}

export function findStaleDigests(root, current = cliVersion(root)) {
  const stale = [];
  for (const file of pinFiles(root)) {
    for (const pin of digestPins(readFileSync(file, "utf8"))) {
      const where = `${relative(root, file)}:${pin.line + 1}: ${pin.path}`;
      const bytes = pin.version ? fileAtTag(root, pin.path, pin.version, current) : null;
      if (!bytes) stale.push(`${where}: tag v${pin.version} not available locally (git fetch --tags)`);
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
  if (!actual) return [`${ACTION_PIN_FILE}: tag v${version} not available locally (git fetch --tags)`];
  if (actual !== sha) return [`${ACTION_PIN_FILE}: sha ${sha.slice(0, 12)} is not the commit of v${version} (${actual.slice(0, 12)})`];
  return findLaggingActionPin(root, version);
}

const compareVersions = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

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
    const text = readFileSync(file, "utf8"), next = rewriteDigests(rewrite(text, version), digest);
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
