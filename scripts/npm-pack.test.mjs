import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  ALIAS_PACKAGE, API_FILES, MAIN_PACKAGE, PLATFORMS, assertWellFormed, buildPackages, copyLicenses, distTag, dryPack,
  platformPackageName, readChecksums, smoke, stableVersion, verifyBinaries,
} from "./npm-pack.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "9.8.7";
const isWindows = process.platform === "win32";

const STUB = `#!/bin/sh
case "$1" in
  --version) echo "${VERSION}" ;;
  --exit) exit "$2" ;;
  --signal) kill -TERM $$ ;;
  --env) echo "$ZERO_INSTALL_METHOD" ;;
  --foxguard) echo "$ZERO_FOXGUARD_PATH" ;;
  --args) shift; printf '%s\\n' "$@" ;;
esac
`;

/** A dist directory with stub binaries and a checksums.txt, as stage-release-assets.sh would write. */
function fakeDist() {
  const dist = mkdtempSync(join(tmpdir(), "npm-dist-"));
  const lines = [];
  for (const platform of PLATFORMS) {
    for (const asset of [platform.asset, platform.foxguardAsset]) {
      const file = join(dist, asset);
      writeFileSync(file, platform.os === "win32" ? "MZ-stub" : STUB);
      chmodSync(file, 0o755);
      lines.push(`${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${asset}`);
    }
  }
  writeFileSync(join(dist, "checksums.txt"), `${lines.join("\n")}\n`);
  return dist;
}

function build() {
  const dist = fakeDist();
  const out = mkdtempSync(join(tmpdir(), "npm-out-"));
  return { dist, out, packages: buildPackages({ distDir: dist, outDir: out, version: VERSION }) };
}

const manifestOf = (pkg) => JSON.parse(readFileSync(join(pkg.dir, "package.json"), "utf8"));

test("versions: only stable x.y.z is published", () => {
  assert.equal(stableVersion("0.47.0"), "0.47.0");
  for (const bad of ["0.47", "0.47.0-rc.1", "v0.47.0", "", undefined]) assert.throws(() => stableVersion(bad));
});

test("distTag never moves latest backwards", () => {
  assert.equal(distTag("1.2.3"), "latest");
  assert.equal(distTag("1.2.3", null), "latest");
  assert.equal(distTag("1.2.3", ""), "latest");
  assert.equal(distTag("1.2.4", "1.2.3"), "latest");
  assert.equal(distTag("1.10.0", "1.9.9"), "latest");
  assert.equal(distTag("1.2.3", "1.2.3"), "latest");
  assert.equal(distTag("0.46.0", "0.47.0"), "backport-0.46.0");
  assert.equal(distTag("1.9.9", "1.10.0"), "backport-1.9.9");
  assert.throws(() => distTag("1.2.3", "1.2.3-rc.1"));
  assert.throws(() => distTag("1.2.3-rc.1", "1.2.0"));
});

test("buildPackages tags every package from the registry's latest", () => {
  const dist = fakeDist();
  const out = mkdtempSync(join(tmpdir(), "npm-out-"));
  const tags = (currentLatest) => buildPackages({ distDir: dist, outDir: out, version: VERSION, currentLatest }).map((p) => p.tag);
  assert.ok(tags(null).every((t) => t === "latest"));
  assert.ok(tags("99.0.0").every((t) => t === `backport-${VERSION}`));
});

test("copyLicenses throws when a license file is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "lic-root-"));
  const dir = mkdtempSync(join(tmpdir(), "lic-dir-"));
  writeFileSync(join(root, "LICENSE-MIT"), "mit");
  assert.throws(() => copyLicenses(dir, root), /LICENSE-APACHE/);
  writeFileSync(join(root, "LICENSE-APACHE"), "apache");
  copyLicenses(dir, root);
  assert.equal(readFileSync(join(dir, "LICENSE-APACHE"), "utf8"), "apache");
});

test("checksums.txt parsing handles both sha256sum spellings", () => {
  const a = "a".repeat(64), b = "b".repeat(64);
  const map = readChecksums(`${a}  0-linux-x64\n${b} *0-windows-x64.exe\nnot a line\n`);
  assert.equal(map.get("0-linux-x64"), a);
  assert.equal(map.get("0-windows-x64.exe"), b);
  assert.equal(map.size, 2);
});

test("packages come out in publish order: platform packages, then 0security, then 0sec-cli", () => {
  const { packages } = build();
  assert.deepEqual(packages.map((p) => p.name), [...PLATFORMS.map(platformPackageName), MAIN_PACKAGE, ALIAS_PACKAGE]);
  assert.deepEqual(packages.map((p) => p.kind), ["platform", "platform", "platform", "platform", "main", "alias"]);
});

test("every package is stamped with the version and has no install-time code", () => {
  const { packages } = build();
  for (const pkg of packages) {
    const manifest = manifestOf(pkg);
    assert.equal(manifest.version, VERSION);
    assert.equal("scripts" in manifest, false, `${pkg.name} has scripts`);
    assert.deepEqual(manifest.publishConfig, { access: "public", provenance: true });
    assert.equal(manifest.license, "MIT OR Apache-2.0");
    assert.match(manifest.repository.url, /0sec-labs\/0security/);
  }
});

test("platform packages are limited by os and cpu and carry an executable binary", () => {
  const { packages } = build();
  for (const platform of PLATFORMS) {
    const pkg = packages.find((p) => p.name === platformPackageName(platform));
    const manifest = manifestOf(pkg);
    assert.deepEqual(manifest.os, [platform.os]);
    assert.deepEqual(manifest.cpu, [platform.cpu]);
    for (const bin of [platform.bin, platform.foxguardBin]) {
      const binary = join(pkg.dir, "bin", bin);
      assert.ok(statSync(binary).size > 0, `${bin} is empty`);
      if (!isWindows) assert.ok(statSync(binary).mode & 0o100, `${bin} is not executable`);
    }
  }
});

test("0security pins the four platform packages exactly and needs Node 18", () => {
  const { packages } = build();
  const manifest = manifestOf(packages.find((p) => p.name === MAIN_PACKAGE));
  assert.deepEqual(manifest.optionalDependencies, Object.fromEntries(PLATFORMS.map((p) => [platformPackageName(p), VERSION])));
  assert.equal(manifest.engines.node, ">=18");
  assert.deepEqual(Object.keys(manifest.bin).sort(), ["0", "0security"]);
  assert.equal("dependencies" in manifest, false);
});

test("0sec-cli forwards to 0security at the same exact version and keeps the old bin names", () => {
  const { packages } = build();
  const pkg = packages.find((p) => p.name === ALIAS_PACKAGE);
  const manifest = manifestOf(pkg);
  assert.deepEqual(manifest.dependencies, { [MAIN_PACKAGE]: VERSION });
  assert.deepEqual(Object.keys(manifest.bin).sort(), ["0", "0sec"]);
  assert.match(readFileSync(join(pkg.dir, "bin/0.js"), "utf8"), /require\("0security\/bin\/0\.js"\)/);
});

test("without --api the main package exports nothing; with it, only ./api and ./matchers, marked as ES modules", () => {
  const { packages } = build();
  const plain = manifestOf(packages.find((p) => p.kind === "main"));
  assert.equal(plain.exports, undefined);
  assert.ok(!plain.files.includes("api"));

  const apiDir = mkdtempSync(join(tmpdir(), "npm-api-"));
  for (const name of API_FILES) writeFileSync(join(apiDir, name), name.endsWith(".js") ? "export const API_VERSION = 1;\n" : "export declare const API_VERSION = 1;\n");
  const out = mkdtempSync(join(tmpdir(), "npm-out-"));
  const main = buildPackages({ distDir: fakeDist(), outDir: out, version: VERSION, apiDir }).find((p) => p.kind === "main");
  const manifest = manifestOf(main);
  assert.deepEqual(manifest.exports, {
    "./api": { types: "./api/index.d.ts", import: "./api/index.js" },
    "./matchers": { types: "./api/matchers.d.ts", import: "./api/matchers.js" },
    "./bin/0.js": "./bin/0.js",
    "./package.json": "./package.json",
  });
  assert.ok(manifest.files.includes("api"));
  assert.equal(manifest.type, undefined, "the CommonJS launcher must stay CommonJS");
  assert.deepEqual(JSON.parse(readFileSync(join(main.dir, "api", "package.json"), "utf8")), { type: "module" });
  for (const name of API_FILES) assert.ok(existsSync(join(main.dir, "api", name)));

  rmSync(join(apiDir, "types.d.ts"));
  assert.throws(() => buildPackages({ distDir: fakeDist(), outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION, apiDir }), /missing types\.d\.ts/);
  rmSync(join(main.dir, "api", "index.d.ts"));
  assert.throws(() => assertWellFormed(main), /export \.\/api\/index\.d\.ts is missing/);
  writeFileSync(join(main.dir, "api", "index.d.ts"), "");
  rmSync(join(main.dir, "api", "matchers.js"));
  assert.throws(() => assertWellFormed(main), /export \.\/api\/matchers\.js is missing/);
});

test("a binary that does not match checksums.txt is refused", () => {
  const dist = fakeDist();
  writeFileSync(join(dist, "0-linux-x64"), "tampered");
  assert.throws(() => buildPackages({ distDir: dist, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION }), /does not match checksums\.txt/);
});

test("a missing binary, an unlisted binary and a missing checksums.txt are refused", () => {
  const missing = fakeDist();
  rmSync(join(missing, "0-darwin-arm64"));
  assert.throws(() => verifyBinaries(missing, readChecksums(readFileSync(join(missing, "checksums.txt"), "utf8"))), /missing 0-darwin-arm64/);
  const unlisted = fakeDist();
  assert.throws(() => verifyBinaries(unlisted, new Map()), /not listed in checksums\.txt/);
  const none = fakeDist();
  rmSync(join(none, "checksums.txt"));
  assert.throws(() => buildPackages({ distDir: none, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION }), /missing checksums\.txt/);
});

test("a missing foxguard binary is refused like a missing 0 binary", () => {
  const dist = fakeDist();
  rmSync(join(dist, "foxguard-linux-arm64"));
  assert.throws(() => verifyBinaries(dist, readChecksums(readFileSync(join(dist, "checksums.txt"), "utf8"))), /missing foxguard-linux-arm64/);
});

test("assertWellFormed rejects install scripts, wrong limits and loose pins", () => {
  const { packages } = build();
  const platform = packages[0];
  const original = readFileSync(join(platform.dir, "package.json"), "utf8");
  const write = (change) => writeFileSync(join(platform.dir, "package.json"), JSON.stringify({ ...JSON.parse(original), ...change }));
  write({ scripts: { postinstall: "node x.js" } });
  assert.throws(() => assertWellFormed(platform), /no scripts/);
  write({ os: ["darwin"] });
  assert.throws(() => assertWellFormed(platform), /limited to/);
  writeFileSync(join(platform.dir, "package.json"), original);
  const main = packages.find((p) => p.kind === "main");
  const mainOriginal = JSON.parse(readFileSync(join(main.dir, "package.json"), "utf8"));
  mainOriginal.optionalDependencies[platformPackageName(PLATFORMS[0])] = "^9.8.7";
  writeFileSync(join(main.dir, "package.json"), JSON.stringify(mainOriginal));
  assert.throws(() => assertWellFormed(main), /pinned/);
});

test("npm pack --dry-run lists the binary and the launcher, and no node_modules", () => {
  const { packages } = build();
  assert.ok(dryPack(packages[0]).includes("bin/0"));
  assert.ok(dryPack(packages.find((p) => p.kind === "main")).includes("bin/0.js"));
});

/** The main package built with a stub API bundle, as `--api` would build it. */
function buildWithApi() {
  const apiDir = mkdtempSync(join(tmpdir(), "npm-api-"));
  for (const name of API_FILES) writeFileSync(join(apiDir, name), name.endsWith(".js") ? "export const API_VERSION = 1;\n" : "export declare const API_VERSION = 1;\n");
  return buildPackages({ distDir: fakeDist(), outDir: mkdtempSync(join(tmpdir(), "npm-out-")), version: VERSION, apiDir });
}

test("with --api, npm pack --dry-run of 0security lists api/index.js and the rest of the API, and refuses a package that drops them", () => {
  const main = buildWithApi().find((p) => p.kind === "main");
  const files = dryPack(main);
  for (const name of [...API_FILES, "package.json"]) assert.ok(files.includes(`api/${name}`), `api/${name} is not packed`);
  const manifest = manifestOf(main);
  writeFileSync(join(main.dir, "package.json"), JSON.stringify({ ...manifest, files: manifest.files.filter((entry) => entry !== "api") }));
  assert.throws(() => dryPack(main), /exports the API but would not ship api\/index\.js/);
});

test("0security ships the redteam.yaml JSON Schema for offline editor checks", () => {
  const { packages } = build();
  const main = packages.find((p) => p.kind === "main");
  assert.ok(dryPack(main).includes("schema/redteam.schema.json"));
  assert.equal(JSON.parse(readFileSync(join(main.dir, "schema/redteam.schema.json"), "utf8")).title, "0security redteam.yaml");
});

test("packages.json lists every package in publish order for the workflow", () => {
  const { out } = build();
  const listing = JSON.parse(readFileSync(join(out, "packages.json"), "utf8"));
  assert.equal(listing.version, VERSION);
  assert.equal(listing.packages.length, 6);
  assert.equal(listing.packages.at(-1).name, ALIAS_PACKAGE);
  assert.ok(listing.packages.every((p) => p.tag === "latest" && existsSync(p.dir)));
});

test("the repository holds no package.json for the published packages", () => {
  assert.equal(existsSync(join(ROOT, "deploy/npm/package.json")), false);
});

// The launcher, run against a fake node_modules tree with a stub binary for this machine.
const hostPlatform = PLATFORMS.find((p) => p.os === process.platform && p.cpu === process.arch);
const launcherTest = isWindows || !hostPlatform ? { skip: "no stub binary for this platform" } : {};

function launcherTree({ withPlatformPackage = true } = {}) {
  const tree = mkdtempSync(join(tmpdir(), "npm-launcher-"));
  mkdirSync(join(tree, "node_modules", "0security", "bin"), { recursive: true });
  copyFileSync(join(ROOT, "deploy/npm/launcher.cjs"), join(tree, "node_modules", "0security", "bin", "0.js"));
  if (withPlatformPackage) {
    const dir = join(tree, "node_modules", "@0security", `cli-${hostPlatform.id}`, "bin");
    mkdirSync(dir, { recursive: true });
    for (const name of ["0", "foxguard"]) {
      writeFileSync(join(dir, name), STUB);
      chmodSync(join(dir, name), 0o755);
    }
  }
  return tree;
}

const runLauncher = (tree, args, options = {}) =>
  spawnSync(process.execPath, [join(tree, "node_modules", "0security", "bin", "0.js"), ...args], { encoding: "utf8", ...options });

test("launcher: runs the platform binary, forwards arguments, stdout and the exit code", launcherTest, () => {
  const tree = launcherTree();
  assert.equal(runLauncher(tree, ["--version"]).stdout.trim(), VERSION);
  assert.equal(runLauncher(tree, ["--args", "a b", "--flag", "c"]).stdout, "a b\n--flag\nc\n");
  for (const code of [0, 1, 2, 42]) assert.equal(runLauncher(tree, ["--exit", String(code)]).status, code);
});

test("launcher: marks the install as npm for the binary, whatever the parent set", launcherTest, () => {
  const tree = launcherTree();
  assert.equal(runLauncher(tree, ["--env"], { env: { ...process.env, ZERO_INSTALL_METHOD: "docker" } }).stdout.trim(), "npm");
});

test("launcher: tells 0 where the packaged foxguard is, unless the user set ZERO_FOXGUARD_PATH", launcherTest, () => {
  const tree = launcherTree();
  const packaged = runLauncher(tree, ["--foxguard"], { env: { ...process.env, ZERO_FOXGUARD_PATH: "" } }).stdout.trim();
  assert.ok(packaged.endsWith(join(`cli-${hostPlatform.id}`, "bin", "foxguard")), packaged);
  assert.equal(runLauncher(tree, ["--foxguard"], { env: { ...process.env, ZERO_FOXGUARD_PATH: "/custom/foxguard" } }).stdout.trim(), "/custom/foxguard");
});

test("launcher: a binary killed by a signal ends the launcher with the same signal", launcherTest, () => {
  const result = runLauncher(launcherTree(), ["--signal"]);
  assert.equal(result.signal, "SIGTERM");
});

test("launcher: a missing platform package gives a clear message that names the alternatives", launcherTest, () => {
  const result = runLauncher(launcherTree({ withPlatformPackage: false }), ["--version"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not installed/);
  assert.match(result.stderr, /--omit=optional/);
  assert.match(result.stderr, /install\.sh/);
});

test("launcher: an unsupported platform points at the install script and the docs", launcherTest, () => {
  const tree = launcherTree();
  const preload = join(tree, "force-platform.cjs");
  writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "freebsd" });\n');
  const result = runLauncher(tree, ["--version"], { env: { ...process.env, NODE_OPTIONS: `--require ${preload}` } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no npm build for freebsd-/);
  assert.match(result.stderr, /install\.sh/);
  assert.match(result.stderr, /docs\.0\.security/);
});

test("launcher: imports only child_process and fs, so nothing reaches the network or runs install scripts", () => {
  const source = readFileSync(join(ROOT, "deploy/npm/launcher.cjs"), "utf8");
  const imports = [...source.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(imports, ["node:child_process", "node:fs"]);
  for (const forbidden of ["fetch(", "postinstall", "execSync", "exec(", "execFile"]) {
    assert.equal(source.includes(forbidden), false, `launcher mentions ${forbidden}`);
  }
});

test("smoke: installs the packages from tarballs and runs --version through both names", { skip: isWindows || !hostPlatform ? "no stub binary for this platform" : false }, () => {
  const { packages } = build();
  const result = smoke(packages, { expectVersion: VERSION });
  assert.equal(result.ok, true);
  assert.deepEqual(result.outputs, [VERSION, VERSION]);
});

test("smoke: with --api, imports 0security/api and 0security/matchers from the installed package and runs the example", { skip: isWindows || !hostPlatform ? "no stub binary for this platform" : false }, () => {
  const packages = buildWithApi();
  const dir = mkdtempSync(join(tmpdir(), "npm-api-example-"));
  const ok = join(dir, "ok.mjs");
  writeFileSync(ok, 'import { API_VERSION } from "0security/api";\nif (API_VERSION !== 1) process.exit(3);\n');
  const result = smoke(packages, { expectVersion: VERSION, apiExample: ok });
  assert.equal(result.ok, true);
  assert.equal(result.api, true);
  const failing = join(dir, "fail.mjs");
  writeFileSync(failing, 'import "0security/api";\nprocess.exit(1);\n');
  assert.throws(() => smoke(packages, { expectVersion: VERSION, apiExample: failing }), /exited 1 against the installed package/);
});
