#!/usr/bin/env node
// Builds the npm packages that wrap the release binaries. It NEVER publishes: the release
// workflow runs `npm publish` on the directories this script writes, and only when the
// repository variable NPM_PUBLISH_ENABLED is "true".
//
//   node scripts/npm-pack.mjs --dist dist-bin --out npm-out [--version 0.47.0] [--latest <registry latest|none>] [--api dist-api] [--pack] [--smoke]
//
// Packages, in publish order (platform packages first, so the main package never points at a
// version that does not exist yet):
//   @0security/cli-linux-x64, -linux-arm64, -darwin-arm64, -win32-x64   the binary, `os`/`cpu` limited
//   0security                                                           launcher, optionalDependencies, and with --api
//                                                                       the programmatic API (`0security/api`, from scripts/bundle-api.mjs)
//                                                                       and the test matchers (`0security/matchers`)
//   0sec-cli                                                            forwards to 0security (old package name)
//
// There are no install scripts anywhere. Every binary is checked against checksums.txt first.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const SCOPE = "@0security";
export const MAIN_PACKAGE = "0security";
export const ALIAS_PACKAGE = "0sec-cli";

/**
 * `asset` and `foxguardAsset` are the release binary names; `bin` and `foxguardBin` are their file names
 * inside the platform package. Foxguard is the static analysis engine `0 scan` runs first; the install
 * script puts it next to `0`, so the npm package carries it too and the launcher points `0` at it.
 */
export const PLATFORMS = [
  { id: "linux-x64", asset: "0-linux-x64", os: "linux", cpu: "x64", bin: "0", foxguardAsset: "foxguard-linux-x64", foxguardBin: "foxguard" },
  { id: "linux-arm64", asset: "0-linux-arm64", os: "linux", cpu: "arm64", bin: "0", foxguardAsset: "foxguard-linux-arm64", foxguardBin: "foxguard" },
  { id: "darwin-arm64", asset: "0-darwin-arm64", os: "darwin", cpu: "arm64", bin: "0", foxguardAsset: "foxguard-darwin-arm64", foxguardBin: "foxguard" },
  { id: "win32-x64", asset: "0-windows-x64.exe", os: "win32", cpu: "x64", bin: "0.exe", foxguardAsset: "foxguard-windows-x64.exe", foxguardBin: "foxguard.exe" },
];

export const platformPackageName = (platform) => `${SCOPE}/cli-${platform.id}`;

const DESCRIPTION = "Open-source security agents for your repositories.";
const KEYWORDS = ["security", "ai", "agent", "vulnerability", "scanner", "sast", "appsec"];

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

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Throws unless every binary exists, is listed in checksums.txt and hashes to the listed value. */
export function verifyBinaries(distDir, checksums) {
  for (const platform of PLATFORMS) {
    for (const asset of [platform.asset, platform.foxguardAsset]) {
      const file = join(distDir, asset);
      if (!existsSync(file)) throw new Error(`npm-pack: missing ${asset} in ${distDir}`);
      const expected = checksums.get(asset);
      if (!expected) throw new Error(`npm-pack: ${asset} is not listed in checksums.txt`);
      const actual = sha256File(file);
      if (actual !== expected) throw new Error(`npm-pack: ${asset} does not match checksums.txt (expected ${expected}, got ${actual})`);
    }
  }
}

function common(version) {
  return {
    version,
    license: "MIT OR Apache-2.0",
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
  for (const name of ["LICENSE-MIT", "LICENSE-APACHE"]) {
    if (!existsSync(join(root, name))) throw new Error(`npm-pack: missing ${name} in ${root}; the packages must ship both licenses`);
    copyFileSync(join(root, name), join(dir, name));
  }
}

function platformReadme(platform) {
  return `# ${platformPackageName(platform)}\n\nThe ${platform.os} ${platform.cpu} binaries (0 and foxguard) for [0security](https://www.npmjs.com/package/${MAIN_PACKAGE}). Install \`${MAIN_PACKAGE}\` instead of this package; npm picks this one for you.\n`;
}

/** The files scripts/bundle-api.mjs writes, shipped under api/ in the main package. */
export const API_FILES = ["index.js", "index.d.ts", "types.d.ts", "matchers.js", "matchers.d.ts"];
/** What the main package exports with --api: the programmatic API and the test matchers built on it. */
export const API_EXPORTS = {
  "./api": { types: "./api/index.d.ts", import: "./api/index.js" },
  "./matchers": { types: "./api/matchers.d.ts", import: "./api/matchers.js" },
  // 0sec-cli's launcher requires 0security/bin/0.js; an exports map hides every path it does not list.
  "./bin/0.js": "./bin/0.js",
  "./package.json": "./package.json",
};

/**
 * Writes every package under outDir and returns them in publish order. Reads binaries from
 * distDir and checks them against distDir/checksums.txt. Writes outDir/packages.json. With
 * apiDir, the main package also exports the programmatic API as `0security/api` and the test matchers as `0security/matchers`.
 */
export function buildPackages({ distDir, outDir, version, currentLatest = null, apiDir = null }) {
  stableVersion(version);
  const tag = distTag(version, currentLatest);
  const checksumsPath = join(distDir, "checksums.txt");
  if (!existsSync(checksumsPath)) throw new Error(`npm-pack: missing checksums.txt in ${distDir}`);
  verifyBinaries(distDir, readChecksums(readFileSync(checksumsPath, "utf8")));

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const packages = [];

  for (const platform of PLATFORMS) {
    const name = platformPackageName(platform);
    const dir = join(outDir, `cli-${platform.id}`);
    mkdirSync(join(dir, "bin"), { recursive: true });
    for (const [asset, bin] of [[platform.asset, platform.bin], [platform.foxguardAsset, platform.foxguardBin]]) {
      const target = join(dir, "bin", bin);
      copyFileSync(join(distDir, asset), target);
      chmodSync(target, 0o755);
    }
    copyLicenses(dir);
    writeFileSync(join(dir, "README.md"), platformReadme(platform));
    writeJson(join(dir, "package.json"), {
      name,
      description: `${DESCRIPTION} The ${platform.os} ${platform.cpu} binaries.`,
      ...common(version),
      os: [platform.os],
      cpu: [platform.cpu],
      files: ["bin", "README.md", "LICENSE-MIT", "LICENSE-APACHE"],
      publishConfig,
    });
    packages.push({ name, dir, version, kind: "platform", tag });
  }

  const mainDir = join(outDir, MAIN_PACKAGE);
  mkdirSync(join(mainDir, "bin"), { recursive: true });
  copyFileSync(join(ROOT, "deploy/npm/launcher.cjs"), join(mainDir, "bin/0.js"));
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
    // The launcher in bin/ is CommonJS; this marks only api/ as ES modules, for Node and for TypeScript.
    writeJson(join(mainDir, "api", "package.json"), { type: "module" });
  }
  writeJson(join(mainDir, "package.json"), {
    name: MAIN_PACKAGE,
    description: DESCRIPTION,
    keywords: KEYWORDS,
    ...common(version),
    bin: { 0: "bin/0.js", [MAIN_PACKAGE]: "bin/0.js" },
    ...(apiDir ? { exports: API_EXPORTS } : {}),
    files: ["bin", ...(apiDir ? ["api"] : []), "schema", "README.md", "LICENSE-MIT", "LICENSE-APACHE"],
    optionalDependencies: Object.fromEntries(PLATFORMS.map((platform) => [platformPackageName(platform), version])),
    engines: { node: ">=18" },
    publishConfig,
  });
  packages.push({ name: MAIN_PACKAGE, dir: mainDir, version, kind: "main", tag });

  const aliasDir = join(outDir, ALIAS_PACKAGE);
  mkdirSync(join(aliasDir, "bin"), { recursive: true });
  writeFileSync(join(aliasDir, "bin/0.js"), `#!/usr/bin/env node\n"use strict";\n// 0sec-cli is the old name of 0security. It runs the same program.\nrequire("${MAIN_PACKAGE}/bin/0.js");\n`);
  chmodSync(join(aliasDir, "bin/0.js"), 0o755);
  writeFileSync(join(aliasDir, "README.md"), `# ${ALIAS_PACKAGE}\n\nThe old name of [${MAIN_PACKAGE}](https://www.npmjs.com/package/${MAIN_PACKAGE}). It installs \`${MAIN_PACKAGE}\` and runs it. Use \`npx ${MAIN_PACKAGE}\` or \`npm install -g ${MAIN_PACKAGE}\` from now on.\n`);
  copyLicenses(aliasDir);
  writeJson(join(aliasDir, "package.json"), {
    name: ALIAS_PACKAGE,
    description: `The old name of ${MAIN_PACKAGE}. ${DESCRIPTION}`,
    ...common(version),
    bin: { 0: "bin/0.js", "0sec": "bin/0.js" },
    files: ["bin", "README.md", "LICENSE-MIT", "LICENSE-APACHE"],
    dependencies: { [MAIN_PACKAGE]: version },
    engines: { node: ">=18" },
    publishConfig,
  });
  packages.push({ name: ALIAS_PACKAGE, dir: aliasDir, version, kind: "alias", tag });

  for (const pkg of packages) assertWellFormed(pkg);
  writeJson(join(outDir, "packages.json"), { version, packages: packages.map(({ name, dir, version: v, tag }) => ({ name, dir, version: v, tag })) });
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
    for (const bin of [platform.bin, platform.foxguardBin]) {
      const binary = join(pkg.dir, "bin", bin);
      if (!existsSync(binary) || statSync(binary).size === 0) throw new Error(`npm-pack: ${pkg.name} has no ${bin}`);
    }
    if (JSON.stringify(manifest.os) !== JSON.stringify([platform.os]) || JSON.stringify(manifest.cpu) !== JSON.stringify([platform.cpu])) {
      throw new Error(`npm-pack: ${pkg.name} must be limited to ${platform.os}/${platform.cpu}`);
    }
  }
  if (pkg.kind === "main" && manifest.exports) {
    if (JSON.stringify(manifest.exports) !== JSON.stringify(API_EXPORTS)) throw new Error(`npm-pack: ${pkg.name} may export only ${Object.keys(API_EXPORTS).join(", ")}`);
    for (const entry of [API_EXPORTS["./api"], API_EXPORTS["./matchers"]]) {
      for (const file of [entry.types, entry.import]) {
        if (!existsSync(join(pkg.dir, file))) throw new Error(`npm-pack: ${pkg.name} export ${file} is missing`);
      }
    }
  }
  if (pkg.kind === "main") {
    const wanted = PLATFORMS.map(platformPackageName).sort();
    const have = Object.keys(manifest.optionalDependencies ?? {}).sort();
    if (JSON.stringify(wanted) !== JSON.stringify(have)) throw new Error(`npm-pack: ${pkg.name} optionalDependencies must be exactly the platform packages`);
    for (const [dep, range] of Object.entries(manifest.optionalDependencies)) {
      if (range !== manifest.version) throw new Error(`npm-pack: ${dep} must be pinned to ${manifest.version}, got ${range}`);
    }
  }
}

function npm(args, options = {}) {
  return spawnSync("npm", args, { encoding: "utf8", ...options });
}

/** `npm pack --dry-run` for one package; returns the file list. Throws if npm refuses. */
export function dryPack(pkg) {
  const result = npm(["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: pkg.dir });
  if (result.status !== 0) throw new Error(`npm-pack: npm pack --dry-run failed for ${pkg.name}:\n${result.stderr}`);
  const [report] = JSON.parse(result.stdout);
  const files = report.files.map((file) => file.path);
  if (files.some((path) => path.startsWith("node_modules/"))) throw new Error(`npm-pack: ${pkg.name} would ship node_modules`);
  if (!files.includes("package.json")) throw new Error(`npm-pack: ${pkg.name} would ship no package.json`);
  if (pkg.kind === "main" && JSON.parse(readFileSync(join(pkg.dir, "package.json"), "utf8")).exports) {
    const missing = [...API_FILES, "package.json"].map((name) => `api/${name}`).filter((path) => !files.includes(path));
    if (missing.length) throw new Error(`npm-pack: ${pkg.name} exports the API but would not ship ${missing.join(", ")}`);
  }
  return files;
}

/**
 * Installs the host platform package, the launcher and the alias from tarballs into a scratch
 * project and runs `--version` through both. When the main package carries the API, it also imports
 * `0security/api` and `0security/matchers` from the installed package and, given apiExample, runs that
 * script there (it must exit 0). Skips when no package matches this machine.
 */
export function smoke(packages, { expectVersion, apiExample = null }) {
  const platform = PLATFORMS.find((item) => item.os === process.platform && item.cpu === process.arch);
  if (!platform) return { skipped: `no npm package for ${process.platform}-${process.arch}` };
  const work = mkdtempSync(join(tmpdir(), "npm-pack-smoke-"));
  try {
    const tarballs = [];
    for (const pkg of packages.filter((item) => item.kind !== "platform" || item.name === platformPackageName(platform))) {
      const packed = npm(["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: pkg.dir });
      if (packed.status !== 0) throw new Error(`npm-pack: npm pack failed for ${pkg.name}:\n${packed.stderr}`);
      tarballs.push(join(work, JSON.parse(packed.stdout)[0].filename.replace(/\//g, "-")));
    }
    const project = join(work, "project");
    mkdirSync(project);
    writeFileSync(join(project, "package.json"), '{"name":"smoke","private":true}\n');
    const install = npm(["install", "--no-audit", "--no-fund", "--no-package-lock", "--ignore-scripts", ...tarballs], { cwd: project });
    if (install.status !== 0) throw new Error(`npm-pack: smoke install failed:\n${install.stderr}`);
    const env = { ...process.env, DO_NOT_TRACK: "1" };
    const outputs = [];
    for (const entry of [join("node_modules", MAIN_PACKAGE, "bin", "0.js"), join("node_modules", ALIAS_PACKAGE, "bin", "0.js")]) {
      const run = spawnSync(process.execPath, [entry, "--version"], { cwd: project, encoding: "utf8", env });
      if (run.status !== 0) throw new Error(`npm-pack: ${entry} --version exited ${run.status}:\n${run.stderr}`);
      if (!run.stdout.includes(expectVersion)) throw new Error(`npm-pack: ${entry} --version printed ${JSON.stringify(run.stdout.trim())}, expected ${expectVersion}`);
      outputs.push(run.stdout.trim());
    }
    const main = packages.find((pkg) => pkg.kind === "main");
    const api = Boolean(main && JSON.parse(readFileSync(join(main.dir, "package.json"), "utf8")).exports);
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
    return { ok: true, platform: platform.id, outputs, api };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const options = { dist: null, out: null, version: null, latest: null, api: null, pack: false, smoke: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dist") options.dist = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--version") options.version = argv[++i];
    else if (arg === "--latest") options.latest = argv[++i];
    else if (arg === "--api") options.api = argv[++i];
    else if (arg === "--pack") options.pack = true;
    else if (arg === "--smoke") options.smoke = true;
    else throw new Error(`npm-pack: unknown argument ${arg}`);
  }
  if (!options.dist || !options.out) throw new Error("usage: npm-pack.mjs --dist <dir with release binaries and checksums.txt> --out <dir> [--version x.y.z] [--latest x.y.z|none] [--api <dir from bundle-api.mjs>] [--pack] [--smoke]");
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const rootVersion = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  const version = options.version ?? rootVersion;
  if (version !== rootVersion) throw new Error(`npm-pack: version ${version} does not match package.json (${rootVersion}); build from the tagged commit`);
  const packages = buildPackages({ distDir: resolve(options.dist), outDir: resolve(options.out), version, currentLatest: options.latest === "none" ? null : options.latest, apiDir: options.api ? resolve(options.api) : null });
  for (const pkg of packages) console.log(`npm-pack: ${pkg.name}@${pkg.version} -> ${pkg.dir}`);
  if (options.pack) {
    // dryPack also refuses a main package that exports the API but would not ship api/.
    for (const pkg of packages) console.log(`npm-pack: ${pkg.name} would publish ${dryPack(pkg).length} files`);
  }
  if (options.smoke) {
    // With --api, the smoke also runs the documented echo example against the installed `0security/api`.
    const result = smoke(packages, { expectVersion: version, apiExample: options.api ? join(ROOT, "examples/api/evals-echo.mjs") : null });
    console.log(result.skipped ? `npm-pack: smoke skipped (${result.skipped})` : `npm-pack: smoke ok on ${result.platform}${result.api ? ", 0security/api imported and examples/api/evals-echo.mjs passed" : ""}`);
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
