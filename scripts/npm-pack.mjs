#!/usr/bin/env node
// Builds the npm packages of 0security. It NEVER publishes: the release workflow runs `npm publish` on what
// this script writes, and only when the repository variable NPM_PUBLISH_ENABLED is "true".
//
// Build from a fresh build (release.yml `build` job, dry runs, local checks):
//   node scripts/npm-pack.mjs --bundle dist --foxguard <dir> --out npm-out [--version x.y.z] [--latest x.y.z|none]
//                             [--api dist-api] [--tarball-dir <dir>] [--pack] [--smoke]
// Prepare a publish from the published GitHub release (release.yml `npm-publish` job):
//   node scripts/npm-pack.mjs --release <dir> --out npm-out --version x.y.z [--latest x.y.z|none] [--pack]
//
// Packages, in publish order (the foxguard packages first, so 0security never points at a version that does not exist):
//   @0security/foxguard-linux-x64, -linux-arm64, -darwin-arm64, -win32-x64   one foxguard executable each, `os`/`cpu`
//       limited. The bytes are the pinned 0sec-labs/foxguard release assets, checked against deploy/foxguard.pin.
//   0security   the CLI for Node.js 24 or newer: the bundle from scripts/bundle-cli.mjs under dist/ (dist/0.js, its chunks
//       and the web console), the launcher bin/0.js, the runtime dependencies the bundle declares, the foxguard
//       packages as optionalDependencies, and with --api the programmatic API (`0security/api`, `0security/matchers`).
//   0sec-cli    forwards to 0security (old package name)
//
// There are no install scripts anywhere. With --tarball-dir the 0security tarball is also written as
// <dir>/0security.tgz: the release asset that install.sh verifies and installs, and the exact file npm-publish
// publishes (--release reads it back instead of rebuilding the package).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const SCOPE = "@0security";
export const MAIN_PACKAGE = "0security";
export const ALIAS_PACKAGE = "0sec-cli";
/** The release asset name of the 0security tarball (stable, so releases/latest/download/0security.tgz works). */
export const TARBALL_ASSET = "0security.tgz";
export const PIN_FILE = join(ROOT, "deploy/foxguard.pin");

/**
 * `asset` is the 0sec-labs/foxguard release asset; `bin` is its file name inside the platform package. foxguard is the
 * static analysis engine `0security scan` runs first; the launcher points the CLI at it through ZERO_FOXGUARD_PATH.
 */
export const PLATFORMS = [
  { id: "linux-x64", os: "linux", cpu: "x64", asset: "foxguard-linux-x64", bin: "foxguard" },
  { id: "linux-arm64", os: "linux", cpu: "arm64", asset: "foxguard-linux-arm64", bin: "foxguard" },
  { id: "darwin-arm64", os: "darwin", cpu: "arm64", asset: "foxguard-darwin-arm64", bin: "foxguard" },
  { id: "win32-x64", os: "win32", cpu: "x64", asset: "foxguard-windows-x64.exe", bin: "foxguard.exe" },
];

export const platformPackageName = (platform) => `${SCOPE}/foxguard-${platform.id}`;

const DESCRIPTION = "Open-source security agents for your repositories.";
const KEYWORDS = ["security", "ai", "agent", "vulnerability", "scanner", "sast", "appsec"];
/** What the bundle directory must not contribute to the package: npm writes its own manifest, README and LICENSE come from the repository. */
const BUNDLE_SKIP = new Set(["package.json", "package-lock.json", "node_modules", "README.md", "LICENSE"]);

export function stableVersion(version) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`npm-pack: "${version}" is not a stable x.y.z version; only stable releases are published to npm.`);
  }
  return version;
}

const parts = (version) => version.split(".").map(Number);

/** True when stable version `a` is greater than stable version `b`. */
export function isGreater(a, b) {
  const [x, y] = [parts(stableVersion(a)), parts(stableVersion(b))];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * The dist-tag for a version, given the registry's current `latest` (null, undefined or "" when the
 * package was never published). A version takes `latest` unless the registry's is newer; an older
 * one (a manual dispatch for an old tag) is published as `backport-<version>` so `latest` never moves
 * backwards. Republishing the current latest keeps `latest`.
 */
export function distTag(version, currentLatest) {
  stableVersion(version);
  if (currentLatest === null || currentLatest === undefined || currentLatest === "") return "latest";
  return isGreater(currentLatest, version) ? `backport-${version}` : "latest";
}

/** Parses `sha256sum` output: `<64 hex>  <name>` or `<64 hex> *<name>`. */
export function readChecksums(text) {
  const sums = new Map();
  for (const line of text.split("\n")) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (match) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

/** Parses deploy/foxguard.pin (the format scripts/fetch-foxguard.sh reads): { tag, sums }. Throws while nothing is pinned. */
export function readPin(text, file = "deploy/foxguard.pin") {
  let tag = null;
  const sums = new Map();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const words = line.split(/\s+/);
    if (words[0] === "tag" && words.length === 2) tag = words[1];
    else if (words[0] === "sha256" && words.length === 3 && /^[0-9a-f]{64}$/.test(words[1])) sums.set(words[2], words[1]);
    else throw new Error(`npm-pack: unknown line in ${file}: ${line}`);
  }
  if (!tag || tag === "none") throw new Error(`npm-pack: no Foxguard release is pinned in ${file}; fill in its tag and sha256 lines first`);
  return { tag, sums };
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Throws unless every foxguard asset exists in `dir` and hashes to the pinned SHA-256 (and, when given, to checksums.txt). */
export function verifyFoxguard(dir, pin, checksums = null) {
  for (const platform of PLATFORMS) {
    const file = join(dir, platform.asset);
    if (!existsSync(file)) throw new Error(`npm-pack: missing ${platform.asset} in ${dir}`);
    const pinned = pin.sums.get(platform.asset);
    if (!pinned) throw new Error(`npm-pack: deploy/foxguard.pin has no sha256 for ${platform.asset}`);
    const actual = sha256File(file);
    if (actual !== pinned) throw new Error(`npm-pack: ${platform.asset} does not match the pinned ${pin.tag} (expected ${pinned}, got ${actual})`);
    if (checksums && checksums.get(platform.asset) !== actual) throw new Error(`npm-pack: ${platform.asset} does not match checksums.txt`);
  }
}

function common(version) {
  return {
    version,
    license: "Apache-2.0",
    homepage: "https://0.security",
    repository: { type: "git", url: "git+https://github.com/0sec-labs/0security.git" },
    bugs: { url: "https://github.com/0sec-labs/0security/issues" },
  };
}

const publishConfig = { access: "public", provenance: true };

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function copyLicenses(dir, root = ROOT) {
  if (!existsSync(join(root, "LICENSE"))) throw new Error(`npm-pack: missing LICENSE in ${root}; the packages must ship the license`);
  copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
}

function platformReadme(platform, tag) {
  return `# ${platformPackageName(platform)}\n\nThe ${platform.os} ${platform.cpu} build of foxguard (${tag}, from https://github.com/0sec-labs/foxguard), the static analysis engine of [0security](https://www.npmjs.com/package/${MAIN_PACKAGE}). Install \`${MAIN_PACKAGE}\` instead of this package; npm picks this one for you.\n`;
}

/** The files scripts/bundle-api.mjs writes, shipped under api/ in the main package. */
export const API_FILES = ["index.js", "index.d.ts", "types.d.ts", "matchers.js", "matchers.d.ts"];
/** What the main package exports with --api: the programmatic API and the test matchers built on it. */
export const API_EXPORTS = {
  "./api": { types: "./api/index.d.ts", import: "./api/index.js" },
  "./matchers": { types: "./api/matchers.d.ts", import: "./api/matchers.js" },
  // 0sec-cli's launcher imports 0security/bin/0.js; an exports map hides every path it does not list.
  "./bin/0.js": "./bin/0.js",
  "./package.json": "./package.json",
};

function writePlatformPackages(outDir, foxguardDir, version, tag, pinTag) {
  const packages = [];
  for (const platform of PLATFORMS) {
    const name = platformPackageName(platform);
    const dir = join(outDir, `foxguard-${platform.id}`);
    mkdirSync(join(dir, "bin"), { recursive: true });
    const target = join(dir, "bin", platform.bin);
    copyFileSync(join(foxguardDir, platform.asset), target);
    chmodSync(target, 0o755);
    copyLicenses(dir);
    writeFileSync(join(dir, "README.md"), platformReadme(platform, pinTag));
    writeJson(join(dir, "package.json"), {
      name,
      description: `foxguard for ${platform.os} ${platform.cpu}, used by 0security.`,
      ...common(version),
      os: [platform.os],
      cpu: [platform.cpu],
      files: ["bin", "README.md", "LICENSE"],
      publishConfig,
    });
    packages.push({ name, dir, version, kind: "platform", tag });
  }
  return packages;
}

function writeAliasPackage(outDir, version, tag) {
  const aliasDir = join(outDir, ALIAS_PACKAGE);
  mkdirSync(join(aliasDir, "bin"), { recursive: true });
  writeFileSync(join(aliasDir, "bin/0.js"), `#!/usr/bin/env node\n// 0sec-cli is the old name of 0security. It runs the same program.\nawait import("${MAIN_PACKAGE}/bin/0.js");\n`);
  chmodSync(join(aliasDir, "bin/0.js"), 0o755);
  writeFileSync(join(aliasDir, "README.md"), `# ${ALIAS_PACKAGE}\n\nThe old name of [${MAIN_PACKAGE}](https://www.npmjs.com/package/${MAIN_PACKAGE}). It installs \`${MAIN_PACKAGE}\` and runs it. Use \`npx ${MAIN_PACKAGE}\` or \`npm install -g ${MAIN_PACKAGE}\` from now on.\n`);
  copyLicenses(aliasDir);
  writeJson(join(aliasDir, "package.json"), {
    name: ALIAS_PACKAGE,
    description: `The old name of ${MAIN_PACKAGE}. ${DESCRIPTION}`,
    ...common(version),
    type: "module",
    bin: { 0: "bin/0.js", "0sec": "bin/0.js" },
    files: ["bin", "README.md", "LICENSE"],
    dependencies: { [MAIN_PACKAGE]: version },
    engines: { node: ">=24.0.0" },
    publishConfig,
  });
  return { name: ALIAS_PACKAGE, dir: aliasDir, version, kind: "alias", tag };
}

/**
 * Writes every package under outDir from a fresh build and returns them in publish order. `bundleDir` is the output of
 * scripts/bundle-cli.mjs (0.js, chunks/, dashboard/ and its package.json); `foxguardDir` holds the four foxguard assets,
 * each checked against the pin. Writes outDir/packages.json. With apiDir, the main package also exports the programmatic
 * API as `0security/api` and the test matchers as `0security/matchers`.
 */
export function buildPackages({ bundleDir, foxguardDir, outDir, version, currentLatest = null, apiDir = null, pinFile = PIN_FILE }) {
  stableVersion(version);
  const tag = distTag(version, currentLatest);
  const pin = readPin(readFileSync(pinFile, "utf8"), pinFile);
  verifyFoxguard(foxguardDir, pin);
  const bundleManifestPath = join(bundleDir, "package.json");
  if (!existsSync(join(bundleDir, "0.js")) || !existsSync(bundleManifestPath)) throw new Error(`npm-pack: ${bundleDir} is not a CLI bundle (no 0.js or package.json); run pnpm build first`);
  const bundleManifest = JSON.parse(readFileSync(bundleManifestPath, "utf8"));
  if (bundleManifest.version !== version) throw new Error(`npm-pack: the bundle in ${bundleDir} is version ${bundleManifest.version}, expected ${version}`);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const packages = writePlatformPackages(outDir, foxguardDir, version, tag, pin.tag);

  const mainDir = join(outDir, MAIN_PACKAGE);
  mkdirSync(join(mainDir, "bin"), { recursive: true });
  for (const entry of readdirSync(bundleDir)) {
    if (!BUNDLE_SKIP.has(entry)) cpSync(join(bundleDir, entry), join(mainDir, "dist", entry), { recursive: true });
  }
  copyFileSync(join(ROOT, "deploy/npm/launcher.mjs"), join(mainDir, "bin/0.js"));
  chmodSync(join(mainDir, "bin/0.js"), 0o755);
  copyFileSync(join(ROOT, "deploy/npm/README.md"), join(mainDir, "README.md"));
  // The JSON Schema of redteam.yaml, so an editor can point at node_modules/0security/schema/redteam.schema.json offline.
  mkdirSync(join(mainDir, "schema"), { recursive: true });
  copyFileSync(join(ROOT, "deploy/npm/redteam.schema.json"), join(mainDir, "schema/redteam.schema.json"));
  copyLicenses(mainDir);
  if (apiDir) {
    mkdirSync(join(mainDir, "api"), { recursive: true });
    for (const name of API_FILES) {
      if (!existsSync(join(apiDir, name))) throw new Error(`npm-pack: missing ${name} in ${apiDir}; run scripts/bundle-api.mjs first`);
      copyFileSync(join(apiDir, name), join(mainDir, "api", name));
    }
  }
  writeJson(join(mainDir, "package.json"), {
    name: MAIN_PACKAGE,
    description: DESCRIPTION,
    keywords: KEYWORDS,
    ...common(version),
    type: "module",
    bin: { 0: "bin/0.js", [MAIN_PACKAGE]: "bin/0.js" },
    ...(apiDir ? { exports: API_EXPORTS } : {}),
    files: ["bin", "dist", ...(apiDir ? ["api"] : []), "schema", "README.md", "LICENSE"],
    dependencies: bundleManifest.dependencies ?? {},
    optionalDependencies: Object.fromEntries(PLATFORMS.map((platform) => [platformPackageName(platform), version])),
    engines: { node: bundleManifest.engines?.node ?? ">=24.0.0" },
    publishConfig,
  });
  packages.push({ name: MAIN_PACKAGE, dir: mainDir, version, kind: "main", tag });
  packages.push(writeAliasPackage(outDir, version, tag));

  for (const pkg of packages) assertWellFormed(pkg);
  writeJson(join(outDir, "packages.json"), { version, packages: packages.map(({ name, dir, version: v, tag: t }) => ({ name, dir, version: v, tag: t })) });
  return packages;
}

function tar(args, options = {}) {
  const result = spawnSync("tar", args, { encoding: "utf8", maxBuffer: 1 << 26, ...options });
  if (result.status !== 0) throw new Error(`npm-pack: tar ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout;
}

/**
 * Prepares a publish from the files of a published GitHub release in releaseDir: checksums.txt (its signature already
 * verified by the caller), 0security.tgz and the four foxguard assets. Every file must match checksums.txt, the foxguard
 * assets must also match the pin, and the tarball must be 0security at `version` pointing at exactly these foxguard
 * packages. The main package is published from the tarball itself, so npm gets the bytes install.sh verifies.
 */
export function packagesFromRelease({ releaseDir, outDir, version, currentLatest = null, pinFile = PIN_FILE }) {
  stableVersion(version);
  const tag = distTag(version, currentLatest);
  const checksumsPath = join(releaseDir, "checksums.txt");
  if (!existsSync(checksumsPath)) throw new Error(`npm-pack: missing checksums.txt in ${releaseDir}`);
  const checksums = readChecksums(readFileSync(checksumsPath, "utf8"));
  const pin = readPin(readFileSync(pinFile, "utf8"), pinFile);
  verifyFoxguard(releaseDir, pin, checksums);
  const tarball = join(releaseDir, TARBALL_ASSET);
  if (!existsSync(tarball)) throw new Error(`npm-pack: missing ${TARBALL_ASSET} in ${releaseDir}`);
  if (checksums.get(TARBALL_ASSET) !== sha256File(tarball)) throw new Error(`npm-pack: ${TARBALL_ASSET} does not match checksums.txt`);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const packages = writePlatformPackages(outDir, releaseDir, version, tag, pin.tag);
  const mainDir = join(outDir, MAIN_PACKAGE);
  mkdirSync(mainDir, { recursive: true });
  tar(["-xzf", tarball, "-C", mainDir, "--strip-components=1"]);
  const manifest = JSON.parse(readFileSync(join(mainDir, "package.json"), "utf8"));
  if (manifest.name !== MAIN_PACKAGE || manifest.version !== version) throw new Error(`npm-pack: ${TARBALL_ASSET} is ${manifest.name}@${manifest.version}, expected ${MAIN_PACKAGE}@${version}`);
  // Checked like a built package; npm publishes the tarball file, not this unpacked copy.
  assertWellFormed({ name: MAIN_PACKAGE, dir: mainDir, version, kind: "main", tag });
  packages.push({ name: MAIN_PACKAGE, dir: resolve(tarball), version, kind: "main", tag, unpacked: mainDir });
  packages.push(writeAliasPackage(outDir, version, tag));
  for (const pkg of packages.filter((item) => item.kind !== "main")) assertWellFormed(pkg);
  writeJson(join(outDir, "packages.json"), { version, packages: packages.map(({ name, dir, version: v, tag: t }) => ({ name, dir, version: v, tag: t })) });
  return packages;
}

/** Throws if a generated package could run code at install time or points at a file that is not there. */
export function assertWellFormed(pkg) {
  const manifest = JSON.parse(readFileSync(join(pkg.dir, "package.json"), "utf8"));
  if (manifest.name !== pkg.name) throw new Error(`npm-pack: ${pkg.dir} is named ${manifest.name}, expected ${pkg.name}`);
  if ("scripts" in manifest) throw new Error(`npm-pack: ${pkg.name} must have no scripts (no install-time code)`);
  if ("gypfile" in manifest) throw new Error(`npm-pack: ${pkg.name} must not build anything at install time`);
  for (const file of Object.values(manifest.bin ?? {})) {
    if (!existsSync(join(pkg.dir, file))) throw new Error(`npm-pack: ${pkg.name} bin target ${file} is missing`);
  }
  if (pkg.kind === "platform") {
    const platform = PLATFORMS.find((item) => platformPackageName(item) === pkg.name);
    const binary = join(pkg.dir, "bin", platform.bin);
    if (!existsSync(binary) || statSync(binary).size === 0) throw new Error(`npm-pack: ${pkg.name} has no ${platform.bin}`);
    if (JSON.stringify(manifest.os) !== JSON.stringify([platform.os]) || JSON.stringify(manifest.cpu) !== JSON.stringify([platform.cpu])) {
      throw new Error(`npm-pack: ${pkg.name} must be limited to ${platform.os}/${platform.cpu}`);
    }
  }
  if (pkg.kind === "main") {
    if (manifest.type !== "module") throw new Error(`npm-pack: ${pkg.name} must be an ES module package (the bundle and the launcher are ES modules)`);
    if (!existsSync(join(pkg.dir, "dist", "0.js"))) throw new Error(`npm-pack: ${pkg.name} has no dist/0.js`);
    if (manifest.exports) {
      if (JSON.stringify(manifest.exports) !== JSON.stringify(API_EXPORTS)) throw new Error(`npm-pack: ${pkg.name} may export only ${Object.keys(API_EXPORTS).join(", ")}`);
      for (const entry of [API_EXPORTS["./api"], API_EXPORTS["./matchers"]]) {
        for (const file of [entry.types, entry.import]) {
          if (!existsSync(join(pkg.dir, file))) throw new Error(`npm-pack: ${pkg.name} export ${file} is missing`);
        }
      }
    }
    const wanted = PLATFORMS.map(platformPackageName).sort();
    const have = Object.keys(manifest.optionalDependencies ?? {}).sort();
    if (JSON.stringify(wanted) !== JSON.stringify(have)) throw new Error(`npm-pack: ${pkg.name} optionalDependencies must be exactly the foxguard packages`);
    for (const [dep, range] of Object.entries(manifest.optionalDependencies)) {
      if (range !== manifest.version) throw new Error(`npm-pack: ${dep} must be pinned to ${manifest.version}, got ${range}`);
    }
  }
}

function npm(args, options = {}) {
  return spawnSync("npm", args, { encoding: "utf8", maxBuffer: 1 << 26, shell: process.platform === "win32", ...options });
}

/** `npm pack --dry-run` for one package; returns the file list. Throws if npm refuses. */
export function dryPack(pkg) {
  const result = npm(["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: pkg.unpacked ?? pkg.dir });
  if (result.status !== 0) throw new Error(`npm-pack: npm pack --dry-run failed for ${pkg.name}:\n${result.stderr}`);
  const [report] = JSON.parse(result.stdout);
  const files = report.files.map((file) => file.path);
  if (files.some((path) => path.startsWith("node_modules/"))) throw new Error(`npm-pack: ${pkg.name} would ship node_modules`);
  if (!files.includes("package.json")) throw new Error(`npm-pack: ${pkg.name} would ship no package.json`);
  if (pkg.kind === "main") {
    for (const path of ["bin/0.js", "dist/0.js"]) if (!files.includes(path)) throw new Error(`npm-pack: ${pkg.name} would not ship ${path}`);
    if (JSON.parse(readFileSync(join(pkg.unpacked ?? pkg.dir, "package.json"), "utf8")).exports) {
      const missing = API_FILES.map((name) => `api/${name}`).filter((path) => !files.includes(path));
      if (missing.length) throw new Error(`npm-pack: ${pkg.name} exports the API but would not ship ${missing.join(", ")}`);
    }
  }
  return files;
}

/** Packs one package directory into dest and returns the tarball path. */
export function packTo(pkg, dest) {
  mkdirSync(dest, { recursive: true });
  const packed = npm(["pack", "--json", "--ignore-scripts", "--pack-destination", dest], { cwd: pkg.dir });
  if (packed.status !== 0) throw new Error(`npm-pack: npm pack failed for ${pkg.name}:\n${packed.stderr}`);
  return join(dest, JSON.parse(packed.stdout)[0].filename.replace(/^@/, "").replace(/\//g, "-"));
}

/** Writes the 0security tarball as <dest>/0security.tgz (the release asset) and returns its path. */
export function writeReleaseTarball(packages, dest) {
  const main = packages.find((pkg) => pkg.kind === "main");
  const packed = packTo(main, dest);
  const target = join(dest, TARBALL_ASSET);
  renameSync(packed, target);
  return target;
}

/**
 * Installs 0security, the alias and this machine's foxguard package from tarballs into a scratch project, then runs
 * `--version` through both commands and starts the foxguard the launcher would find. When the main package carries the
 * API, it also imports `0security/api` and `0security/matchers` and, given apiExample, runs that script there (it must
 * exit 0). The bundle's runtime dependencies come from the registry, as for any npm install.
 */
export function smoke(packages, { expectVersion, apiExample = null }) {
  const host = PLATFORMS.find((item) => item.os === process.platform && item.cpu === process.arch);
  const work = mkdtempSync(join(tmpdir(), "npm-pack-smoke-"));
  try {
    const tarballs = packages
      .filter((item) => item.kind !== "platform" || (host && item.name === platformPackageName(host)))
      .map((pkg) => (pkg.dir.endsWith(".tgz") ? pkg.dir : packTo(pkg, work)));
    const project = join(work, "project");
    mkdirSync(project);
    writeFileSync(join(project, "package.json"), '{"name":"smoke","private":true}\n');
    const install = npm(["install", "--no-audit", "--no-fund", "--no-package-lock", "--omit=optional", "--ignore-scripts", ...tarballs], { cwd: project });
    if (install.status !== 0) throw new Error(`npm-pack: smoke install failed:\n${install.stderr}`);
    const env = { ...process.env, DO_NOT_TRACK: "1" };
    delete env.ZERO_FOXGUARD_PATH;
    const outputs = [];
    for (const entry of [join("node_modules", MAIN_PACKAGE, "bin", "0.js"), join("node_modules", ALIAS_PACKAGE, "bin", "0.js")]) {
      const run = spawnSync(process.execPath, [entry, "--version"], { cwd: project, encoding: "utf8", env });
      if (run.status !== 0) throw new Error(`npm-pack: ${entry} --version exited ${run.status}:\n${run.stderr}`);
      if (!run.stdout.includes(expectVersion)) throw new Error(`npm-pack: ${entry} --version printed ${JSON.stringify(run.stdout.trim())}, expected ${expectVersion}`);
      outputs.push(run.stdout.trim());
    }
    let foxguard = null;
    if (host) {
      // The lookup the launcher does: the platform package resolved from 0security's own folder.
      const probe = `import { createRequire } from "node:module"; process.stdout.write(createRequire(${JSON.stringify(pathToFileURL(join(project, "node_modules", MAIN_PACKAGE, "bin", "0.js")).href)}).resolve(${JSON.stringify(`${platformPackageName(host)}/bin/${host.bin}`)}));`;
      const found = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: project, encoding: "utf8", env });
      if (found.status !== 0) throw new Error(`npm-pack: 0security cannot find ${platformPackageName(host)}:\n${found.stderr}`);
      const run = spawnSync(found.stdout, ["--version"], { encoding: "utf8", env });
      if (run.status !== 0) throw new Error(`npm-pack: the packaged foxguard does not start (exit ${run.status}):\n${run.stderr}`);
      foxguard = run.stdout.trim();
    }
    const main = packages.find((pkg) => pkg.kind === "main");
    const api = Boolean(main && JSON.parse(readFileSync(join(main.unpacked ?? main.dir, "package.json"), "utf8")).exports);
    if (api) {
      const probe = 'const api = await import("0security/api"); await import("0security/matchers"); console.log(Object.keys(api).length);';
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: project, encoding: "utf8", env });
      if (run.status !== 0 || !(Number(run.stdout.trim()) > 0)) throw new Error(`npm-pack: import of ${MAIN_PACKAGE}/api from the installed package failed (exit ${run.status}):\n${run.stderr}`);
      if (apiExample) {
        copyFileSync(apiExample, join(project, "api-example.mjs"));
        const example = spawnSync(process.execPath, ["api-example.mjs"], { cwd: project, encoding: "utf8", env });
        if (example.status !== 0) throw new Error(`npm-pack: ${apiExample} exited ${example.status} against the installed package:\n${example.stdout}${example.stderr}`);
      }
    }
    return { ok: true, platform: host?.id ?? null, outputs, foxguard, api };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const options = { bundle: null, foxguard: null, release: null, out: null, version: null, latest: null, api: null, tarballDir: null, pack: false, smoke: false };
  const value = (i) => {
    if (argv[i] === undefined || argv[i].startsWith("--")) throw new Error(`npm-pack: ${argv[i - 1]} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bundle") options.bundle = value(++i);
    else if (arg === "--foxguard") options.foxguard = value(++i);
    else if (arg === "--release") options.release = value(++i);
    else if (arg === "--out") options.out = value(++i);
    else if (arg === "--version") options.version = value(++i);
    else if (arg === "--latest") options.latest = value(++i);
    else if (arg === "--api") options.api = value(++i);
    else if (arg === "--tarball-dir") options.tarballDir = value(++i);
    else if (arg === "--pack") options.pack = true;
    else if (arg === "--smoke") options.smoke = true;
    else throw new Error(`npm-pack: unknown argument ${arg}`);
  }
  const usage = "usage: npm-pack.mjs (--bundle <dist> --foxguard <dir> | --release <dir>) --out <dir> [--version x.y.z] [--latest x.y.z|none] [--api <dir>] [--tarball-dir <dir>] [--pack] [--smoke]";
  if (!options.out || (options.release ? options.bundle || options.foxguard || options.api || options.tarballDir : !options.bundle || !options.foxguard)) throw new Error(usage);
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const rootVersion = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  const version = options.version ?? rootVersion;
  if (version !== rootVersion) throw new Error(`npm-pack: version ${version} does not match package.json (${rootVersion}); build from the tagged commit`);
  const currentLatest = options.latest === "none" ? null : options.latest;
  const packages = options.release
    ? packagesFromRelease({ releaseDir: resolve(options.release), outDir: resolve(options.out), version, currentLatest })
    : buildPackages({ bundleDir: resolve(options.bundle), foxguardDir: resolve(options.foxguard), outDir: resolve(options.out), version, currentLatest, apiDir: options.api ? resolve(options.api) : null });
  for (const pkg of packages) console.log(`npm-pack: ${pkg.name}@${pkg.version} -> ${pkg.dir} (dist-tag ${pkg.tag})`);
  if (options.pack) {
    // dryPack also refuses a main package that would not ship its launcher, its bundle or the API it exports.
    for (const pkg of packages) console.log(`npm-pack: ${pkg.name} would publish ${dryPack(pkg).length} files`);
  }
  if (options.tarballDir) console.log(`npm-pack: wrote ${writeReleaseTarball(packages, resolve(options.tarballDir))}`);
  if (options.smoke) {
    // With --api, the smoke also runs the documented echo example against the installed `0security/api`.
    const result = smoke(packages, { expectVersion: version, apiExample: options.api ? join(ROOT, "examples/api/evals-echo.mjs") : null });
    console.log(`npm-pack: smoke ok${result.platform ? ` on ${result.platform} (foxguard: ${result.foxguard})` : " (no foxguard package for this machine)"}${result.api ? ", 0security/api imported and examples/api/evals-echo.mjs passed" : ""}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
