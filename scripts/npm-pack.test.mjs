import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  ALIAS_PACKAGE, API_FILES, MAIN_PACKAGE, PLATFORMS, TARBALL_ASSET, assertWellFormed, buildPackages, copyLicenses, distTag, dryPack,
  packagesFromRelease, platformPackageName, readChecksums, readPin, smoke, stableVersion, verifyFoxguard, writeReleaseTarball,
} from "./npm-pack.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "9.8.7";
const isWindows = process.platform === "win32";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A stand-in for the bundle's dist/0.js: answers the flags the tests use. */
const BUNDLE = `const [flag, ...rest] = process.argv.slice(2);
if (flag === "--version") console.log("${VERSION}");
else if (flag === "--exit") process.exit(Number(rest[0]));
else if (flag === "--env") console.log(process.env.ZERO_INSTALL_METHOD);
else if (flag === "--foxguard") console.log(process.env.ZERO_FOXGUARD_PATH ?? "");
else if (flag === "--args") console.log(rest.join("\\n"));
`;
const FOXGUARD = '#!/bin/sh\necho "foxguard 1.2.3"\n';

/** A bundle directory as scripts/bundle-cli.mjs writes it (without dependencies, so the smoke installs offline). */
function fakeBundle() {
  const dir = mkdtempSync(join(tmpdir(), "npm-bundle-"));
  writeFileSync(join(dir, "0.js"), `#!/usr/bin/env node\n${BUNDLE}`);
  mkdirSync(join(dir, "dashboard"));
  writeFileSync(join(dir, "dashboard", "index.html"), "<html></html>");
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", "stray.js"), "");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "0", version: VERSION, private: true, type: "module", dependencies: {}, engines: { node: ">=24.0.0", pnpm: ">=9" } }));
  writeFileSync(join(dir, "package-lock.json"), "{}");
  return dir;
}

/** The four foxguard assets and a pin file that names them, as scripts/fetch-foxguard.sh would leave them. */
function fakeFoxguard() {
  const dir = mkdtempSync(join(tmpdir(), "npm-foxguard-"));
  const lines = ["tag foxguard-v1.2.3"];
  for (const platform of PLATFORMS) {
    const body = platform.os === "win32" ? "MZ-stub" : FOXGUARD;
    writeFileSync(join(dir, platform.asset), body);
    chmodSync(join(dir, platform.asset), 0o755);
    lines.push(`sha256 ${sha(body)} ${platform.asset}`);
  }
  const pinFile = join(dir, "foxguard.pin");
  writeFileSync(pinFile, `# test pin\n${lines.join("\n")}\n`);
  return { dir, pinFile };
}

function build(extra = {}) {
  const bundle = fakeBundle();
  const foxguard = fakeFoxguard();
  const out = mkdtempSync(join(tmpdir(), "npm-out-"));
  return { bundle, foxguard, out, packages: buildPackages({ bundleDir: bundle, foxguardDir: foxguard.dir, pinFile: foxguard.pinFile, outDir: out, version: VERSION, ...extra }) };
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
  assert.ok(build({ currentLatest: null }).packages.every((p) => p.tag === "latest"));
  assert.ok(build({ currentLatest: "99.0.0" }).packages.every((p) => p.tag === `backport-${VERSION}`));
});

test("copyLicenses throws when a license file is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "lic-root-"));
  const dir = mkdtempSync(join(tmpdir(), "lic-dir-"));
  assert.throws(() => copyLicenses(dir, root), /LICENSE/);
  writeFileSync(join(root, "LICENSE"), "apache");
  copyLicenses(dir, root);
  assert.equal(readFileSync(join(dir, "LICENSE"), "utf8"), "apache");
});

test("checksums.txt parsing handles both sha256sum spellings", () => {
  const a = "a".repeat(64), b = "b".repeat(64);
  const map = readChecksums(`${a}  0security.tgz\n${b} *foxguard-windows-x64.exe\nnot a line\n`);
  assert.equal(map.get("0security.tgz"), a);
  assert.equal(map.get("foxguard-windows-x64.exe"), b);
  assert.equal(map.size, 2);
});

test("the pin file: an unpinned one is refused with the fix, a pinned one is read like fetch-foxguard.sh reads it", () => {
  assert.throws(() => readPin("# nothing yet\ntag none\n"), /no Foxguard release is pinned .*fill in its tag and sha256 lines/);
  const pin = readPin(`tag foxguard-v0.15.0\r\nsha256 ${"c".repeat(64)} foxguard-linux-x64\r\n`);
  assert.equal(pin.tag, "foxguard-v0.15.0");
  assert.equal(pin.sums.get("foxguard-linux-x64"), "c".repeat(64));
  assert.throws(() => readPin("tag foxguard-v0.15.0\nbogus line\n"), /unknown line/);
  // The committed pin parses (or says plainly that nothing is pinned yet).
  try { readPin(readFileSync(join(ROOT, "deploy/foxguard.pin"), "utf8")); } catch (error) { assert.match(error.message, /no Foxguard release is pinned/); }
});

test("packages come out in publish order: foxguard packages, then 0security, then 0sec-cli", () => {
  const { packages } = build();
  assert.deepEqual(packages.map((p) => p.name), [...PLATFORMS.map(platformPackageName), MAIN_PACKAGE, ALIAS_PACKAGE]);
  assert.deepEqual(PLATFORMS.map(platformPackageName), ["@0security/foxguard-linux-x64", "@0security/foxguard-linux-arm64", "@0security/foxguard-darwin-arm64", "@0security/foxguard-win32-x64"]);
  assert.deepEqual(packages.map((p) => p.kind), ["platform", "platform", "platform", "platform", "main", "alias"]);
});

test("every package is stamped with the version and has no install-time code", () => {
  const { packages } = build();
  for (const pkg of packages) {
    const manifest = manifestOf(pkg);
    assert.equal(manifest.version, VERSION);
    assert.equal("scripts" in manifest, false, `${pkg.name} has scripts`);
    assert.deepEqual(manifest.publishConfig, { access: "public", provenance: true });
    assert.equal(manifest.license, "Apache-2.0");
    assert.match(manifest.repository.url, /0sec-labs\/0security/);
  }
});

test("foxguard packages are limited by os and cpu and carry the pinned executable byte for byte", () => {
  const { packages, foxguard } = build();
  for (const platform of PLATFORMS) {
    const pkg = packages.find((p) => p.name === platformPackageName(platform));
    const manifest = manifestOf(pkg);
    assert.deepEqual(manifest.os, [platform.os]);
    assert.deepEqual(manifest.cpu, [platform.cpu]);
    const binary = join(pkg.dir, "bin", platform.bin);
    assert.equal(sha(readFileSync(binary)), sha(readFileSync(join(foxguard.dir, platform.asset))));
    if (!isWindows) assert.ok(statSync(binary).mode & 0o100, `${platform.bin} is not executable`);
    assert.match(readFileSync(join(pkg.dir, "README.md"), "utf8"), /foxguard-v1\.2\.3/);
  }
});

test("0security carries the bundle under dist/, its runtime dependencies, the foxguard packages pinned exactly, and needs Node 24", () => {
  const { packages } = build();
  const main = packages.find((p) => p.name === MAIN_PACKAGE);
  const manifest = manifestOf(main);
  assert.equal(manifest.type, "module");
  assert.deepEqual(manifest.optionalDependencies, Object.fromEntries(PLATFORMS.map((p) => [platformPackageName(p), VERSION])));
  assert.equal(manifest.engines.node, ">=24.0.0");
  assert.deepEqual(manifest.dependencies, {});
  assert.deepEqual(Object.keys(manifest.bin).sort(), ["0", "0security"]);
  assert.ok(existsSync(join(main.dir, "dist", "0.js")));
  assert.ok(existsSync(join(main.dir, "dist", "dashboard", "index.html")));
  for (const skipped of ["node_modules", "package.json", "package-lock.json"]) assert.equal(existsSync(join(main.dir, "dist", skipped)), false, `dist/${skipped} must not be copied`);
  assert.equal(readFileSync(join(main.dir, "bin", "0.js"), "utf8"), readFileSync(join(ROOT, "deploy/npm/launcher.mjs"), "utf8"));
});

test("0security takes the runtime dependencies and the Node range from the bundle's manifest", () => {
  const bundle = fakeBundle();
  writeFileSync(join(bundle, "package.json"), JSON.stringify({ name: "0", version: VERSION, dependencies: { "tree-sitter": "0.22.4" }, engines: { node: ">=24.1.0" } }));
  const foxguard = fakeFoxguard();
  const main = buildPackages({ bundleDir: bundle, foxguardDir: foxguard.dir, pinFile: foxguard.pinFile, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION }).find((p) => p.kind === "main");
  assert.deepEqual(manifestOf(main).dependencies, { "tree-sitter": "0.22.4" });
  assert.equal(manifestOf(main).engines.node, ">=24.1.0");
  writeFileSync(join(bundle, "package.json"), JSON.stringify({ name: "0", version: "1.0.0" }));
  assert.throws(() => buildPackages({ bundleDir: bundle, foxguardDir: foxguard.dir, pinFile: foxguard.pinFile, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION }), /bundle .* is version 1\.0\.0/);
  rmSync(join(bundle, "0.js"));
  assert.throws(() => buildPackages({ bundleDir: bundle, foxguardDir: foxguard.dir, pinFile: foxguard.pinFile, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION }), /not a CLI bundle/);
});

test("0sec-cli forwards to 0security at the same exact version and keeps the old bin names", () => {
  const { packages } = build();
  const pkg = packages.find((p) => p.name === ALIAS_PACKAGE);
  const manifest = manifestOf(pkg);
  assert.deepEqual(manifest.dependencies, { [MAIN_PACKAGE]: VERSION });
  assert.deepEqual(Object.keys(manifest.bin).sort(), ["0", "0sec"]);
  assert.match(readFileSync(join(pkg.dir, "bin/0.js"), "utf8"), /await import\("0security\/bin\/0\.js"\)/);
});

/** The main package built with a stub API bundle, as `--api` would build it. */
function buildWithApi() {
  const apiDir = mkdtempSync(join(tmpdir(), "npm-api-"));
  for (const name of API_FILES) writeFileSync(join(apiDir, name), name.endsWith(".js") ? "export const API_VERSION = 1;\n" : "export declare const API_VERSION = 1;\n");
  return { apiDir, ...build({ apiDir }) };
}

test("without --api the main package exports nothing; with it, only ./api, ./matchers, the launcher and package.json", () => {
  const plain = manifestOf(build().packages.find((p) => p.kind === "main"));
  assert.equal(plain.exports, undefined);
  assert.ok(!plain.files.includes("api"));

  const { apiDir, packages } = buildWithApi();
  const main = packages.find((p) => p.kind === "main");
  const manifest = manifestOf(main);
  assert.deepEqual(manifest.exports, {
    "./api": { types: "./api/index.d.ts", import: "./api/index.js" },
    "./matchers": { types: "./api/matchers.d.ts", import: "./api/matchers.js" },
    "./bin/0.js": "./bin/0.js",
    "./package.json": "./package.json",
  });
  assert.ok(manifest.files.includes("api"));
  for (const name of API_FILES) assert.ok(existsSync(join(main.dir, "api", name)));

  rmSync(join(apiDir, "types.d.ts"));
  assert.throws(() => build({ apiDir }), /missing types\.d\.ts/);
  rmSync(join(main.dir, "api", "index.d.ts"));
  assert.throws(() => assertWellFormed(main), /export \.\/api\/index\.d\.ts is missing/);
  writeFileSync(join(main.dir, "api", "index.d.ts"), "");
  rmSync(join(main.dir, "api", "matchers.js"));
  assert.throws(() => assertWellFormed(main), /export \.\/api\/matchers\.js is missing/);
});

test("a foxguard asset that does not match the pin, or a missing one, or an unpinned pin, is refused", () => {
  const tampered = fakeFoxguard();
  writeFileSync(join(tampered.dir, "foxguard-linux-x64"), "tampered");
  assert.throws(() => buildPackages({ bundleDir: fakeBundle(), foxguardDir: tampered.dir, pinFile: tampered.pinFile, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION }), /foxguard-linux-x64 does not match the pinned foxguard-v1\.2\.3/);
  const missing = fakeFoxguard();
  rmSync(join(missing.dir, "foxguard-darwin-arm64"));
  assert.throws(() => verifyFoxguard(missing.dir, readPin(readFileSync(missing.pinFile, "utf8"))), /missing foxguard-darwin-arm64/);
  const unlisted = fakeFoxguard();
  assert.throws(() => verifyFoxguard(unlisted.dir, { tag: "foxguard-v1.2.3", sums: new Map() }), /no sha256 for foxguard-linux-x64/);
  const unpinned = fakeFoxguard();
  writeFileSync(unpinned.pinFile, "tag none\n");
  assert.throws(() => buildPackages({ bundleDir: fakeBundle(), foxguardDir: unpinned.dir, pinFile: unpinned.pinFile, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION }), /no Foxguard release is pinned/);
});

test("assertWellFormed rejects install scripts, wrong limits, loose pins and a CommonJS main package", () => {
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
  writeFileSync(join(main.dir, "package.json"), JSON.stringify({ ...mainOriginal, optionalDependencies: { ...mainOriginal.optionalDependencies, [platformPackageName(PLATFORMS[0])]: "^9.8.7" } }));
  assert.throws(() => assertWellFormed(main), /pinned/);
  writeFileSync(join(main.dir, "package.json"), JSON.stringify({ ...mainOriginal, type: undefined }));
  assert.throws(() => assertWellFormed(main), /ES module package/);
});

test("npm pack --dry-run lists foxguard, the launcher and the bundle, and no node_modules", () => {
  const { packages } = build();
  assert.ok(dryPack(packages[0]).includes("bin/foxguard"));
  const files = dryPack(packages.find((p) => p.kind === "main"));
  for (const path of ["bin/0.js", "dist/0.js", "dist/dashboard/index.html", "schema/redteam.schema.json"]) assert.ok(files.includes(path), path);
});

test("with --api, npm pack --dry-run of 0security lists api/index.js and the rest of the API, and refuses a package that drops them", () => {
  const main = buildWithApi().packages.find((p) => p.kind === "main");
  const files = dryPack(main);
  for (const name of API_FILES) assert.ok(files.includes(`api/${name}`), `api/${name} is not packed`);
  const manifest = manifestOf(main);
  writeFileSync(join(main.dir, "package.json"), JSON.stringify({ ...manifest, files: manifest.files.filter((entry) => entry !== "api") }));
  assert.throws(() => dryPack(main), /exports the API but would not ship api\/index\.js/);
});

test("0security ships the redteam.yaml JSON Schema for offline editor checks", () => {
  const main = build().packages.find((p) => p.kind === "main");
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

/** A release folder as npm-publish downloads it: the tarball, the foxguard assets and checksums.txt over all of them. */
function fakeRelease() {
  const { packages, foxguard } = build();
  const dir = mkdtempSync(join(tmpdir(), "npm-release-"));
  writeReleaseTarball(packages, dir);
  for (const platform of PLATFORMS) copyFileSync(join(foxguard.dir, platform.asset), join(dir, platform.asset));
  const names = [TARBALL_ASSET, ...PLATFORMS.map((p) => p.asset)];
  writeFileSync(join(dir, "checksums.txt"), names.map((name) => `${sha(readFileSync(join(dir, name)))}  ${name}\n`).join(""));
  return { dir, pinFile: foxguard.pinFile };
}

test("--tarball-dir writes 0security.tgz, and --release publishes that exact file with fresh foxguard and alias packages", () => {
  const release = fakeRelease();
  const tarball = join(release.dir, TARBALL_ASSET);
  const before = sha(readFileSync(tarball));
  const out = mkdtempSync(join(tmpdir(), "npm-out-"));
  const packages = packagesFromRelease({ releaseDir: release.dir, outDir: out, version: VERSION, pinFile: release.pinFile });
  assert.deepEqual(packages.map((p) => p.name), [...PLATFORMS.map(platformPackageName), MAIN_PACKAGE, ALIAS_PACKAGE]);
  const main = packages.find((p) => p.kind === "main");
  assert.equal(main.dir, tarball, "npm publishes the release asset itself");
  assert.equal(sha(readFileSync(tarball)), before);
  assert.ok(dryPack(main).includes("dist/0.js"));
  const listing = JSON.parse(readFileSync(join(out, "packages.json"), "utf8"));
  assert.equal(listing.packages.find((p) => p.name === MAIN_PACKAGE).dir, tarball);
});

test("--release refuses a tarball or a foxguard asset that does not match checksums.txt, the pin or the version", () => {
  const changed = fakeRelease();
  writeFileSync(join(changed.dir, TARBALL_ASSET), "tampered");
  assert.throws(() => packagesFromRelease({ releaseDir: changed.dir, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION, pinFile: changed.pinFile }), /0security\.tgz does not match checksums\.txt/);
  const foxguard = fakeRelease();
  writeFileSync(join(foxguard.dir, "foxguard-linux-arm64"), "tampered");
  assert.throws(() => packagesFromRelease({ releaseDir: foxguard.dir, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION, pinFile: foxguard.pinFile }), /does not match the pinned/);
  const version = fakeRelease();
  assert.throws(() => packagesFromRelease({ releaseDir: version.dir, outDir: mkdtempSync(join(tmpdir(), "o-")), version: "9.8.8", pinFile: version.pinFile }), /is 0security@9\.8\.7, expected 0security@9\.8\.8/);
  const none = fakeRelease();
  rmSync(join(none.dir, "checksums.txt"));
  assert.throws(() => packagesFromRelease({ releaseDir: none.dir, outDir: mkdtempSync(join(tmpdir(), "o-")), version: VERSION, pinFile: none.pinFile }), /missing checksums\.txt/);
});

// The launcher, run against a fake node_modules tree with the stub bundle and a stub foxguard for this machine.
const hostPlatform = PLATFORMS.find((p) => p.os === process.platform && p.cpu === process.arch);
const launcherTest = isWindows || !hostPlatform ? { skip: "no stub foxguard for this platform" } : {};

function launcherTree({ withPlatformPackage = true, underNpx = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), "npm-launcher-"));
  const tree = underNpx ? join(base, "_npx", "cache-entry") : base;
  mkdirSync(tree, { recursive: true });
  const pkg = join(tree, "node_modules", "0security");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), '{"name":"0security","type":"module"}\n');
  copyFileSync(join(ROOT, "deploy/npm/launcher.mjs"), join(pkg, "bin", "0.js"));
  writeFileSync(join(pkg, "dist", "0.js"), `#!/usr/bin/env node\n${BUNDLE}`);
  if (withPlatformPackage) {
    const dir = join(tree, "node_modules", "@0security", `foxguard-${hostPlatform.id}`, "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "foxguard"), FOXGUARD);
    chmodSync(join(dir, "foxguard"), 0o644);
  }
  return tree;
}

const runLauncher = (tree, args, options = {}) =>
  spawnSync(process.execPath, [join(tree, "node_modules", "0security", "bin", "0.js"), ...args], { encoding: "utf8", ...options });

test("launcher: runs the bundle in the same process, with the arguments and the exit code", launcherTest, () => {
  const tree = launcherTree();
  assert.equal(runLauncher(tree, ["--version"]).stdout.trim(), VERSION);
  assert.equal(runLauncher(tree, ["--args", "a b", "--flag", "c"]).stdout, "a b\n--flag\nc\n");
  for (const code of [0, 1, 2, 42]) assert.equal(runLauncher(tree, ["--exit", String(code)]).status, code);
});

test("launcher: marks npx and npm installs and keeps the script, bundle and Action markers", launcherTest, () => {
  const tree = launcherTree();
  assert.equal(runLauncher(tree, ["--env"], { env: { ...process.env, ZERO_INSTALL_METHOD: "docker" } }).stdout.trim(), "npm");
  assert.equal(runLauncher(tree, ["--env"], { env: { ...process.env, ZERO_INSTALL_METHOD: "script" } }).stdout.trim(), "script");
  assert.equal(runLauncher(tree, ["--env"], { env: { ...process.env, ZERO_INSTALL_METHOD: "bundle" } }).stdout.trim(), "bundle");
  assert.equal(runLauncher(tree, ["--env"], { env: { ...process.env, ZERO_INSTALL_METHOD: "action" } }).stdout.trim(), "action");
  const inherited = { ...process.env };
  delete inherited.ZERO_INSTALL_METHOD;
  assert.equal(runLauncher(tree, ["--env"], { env: inherited }).stdout.trim(), "npm");
  assert.equal(runLauncher(launcherTree({ underNpx: true }), ["--env"], { env: inherited }).stdout.trim(), "npx");
});

test("launcher: tells 0 where the packaged foxguard is and makes it executable, unless the user set ZERO_FOXGUARD_PATH", launcherTest, () => {
  const tree = launcherTree();
  const packaged = runLauncher(tree, ["--foxguard"], { env: { ...process.env, ZERO_FOXGUARD_PATH: "" } }).stdout.trim();
  assert.ok(packaged.endsWith(join(`foxguard-${hostPlatform.id}`, "bin", "foxguard")), packaged);
  assert.ok(statSync(packaged).mode & 0o100, "the launcher restores the executable bit");
  assert.equal(runLauncher(tree, ["--foxguard"], { env: { ...process.env, ZERO_FOXGUARD_PATH: "/custom/foxguard" } }).stdout.trim(), "/custom/foxguard");
});

test("launcher: without a foxguard package the program still runs, without ZERO_FOXGUARD_PATH", launcherTest, () => {
  const tree = launcherTree({ withPlatformPackage: false });
  const env = { ...process.env };
  delete env.ZERO_FOXGUARD_PATH;
  assert.equal(runLauncher(tree, ["--version"], { env }).stdout.trim(), VERSION);
  assert.equal(runLauncher(tree, ["--foxguard"], { env }).stdout.trim(), "");
});

test("launcher: an older Node.js gets a clear message and exit 1", launcherTest, () => {
  const tree = launcherTree();
  const preload = join(tree, "old-node.cjs");
  writeFileSync(preload, 'Object.defineProperty(process.versions, "node", { value: "22.11.0" });\n');
  const result = runLauncher(tree, ["--version"], { env: { ...process.env, NODE_OPTIONS: `--require ${preload}` } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /needs Node\.js 24 or newer, and this is Node\.js 22\.11\.0/);
  assert.equal(result.stdout, "");
});

test("launcher: imports only fs and module, so nothing reaches the network or runs install scripts", () => {
  const source = readFileSync(join(ROOT, "deploy/npm/launcher.mjs"), "utf8");
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]).sort();
  assert.deepEqual(imports, ["node:fs", "node:module"]);
  assert.match(source, /await import\("\.\.\/dist\/0\.js"\);\s*$/);
  for (const forbidden of ["fetch(", "postinstall", "child_process", "execSync", "spawn"]) {
    assert.equal(source.includes(forbidden), false, `launcher mentions ${forbidden}`);
  }
});

test("smoke: installs the packages from tarballs, runs --version through both names and finds foxguard", { skip: isWindows || !hostPlatform ? "no stub foxguard for this platform" : false }, () => {
  const { packages } = build();
  const result = smoke(packages, { expectVersion: VERSION });
  assert.equal(result.ok, true);
  assert.deepEqual(result.outputs, [VERSION, VERSION]);
  assert.equal(result.foxguard, "foxguard 1.2.3");
});

test("smoke: with --api, imports 0security/api and 0security/matchers from the installed package and runs the example", { skip: isWindows || !hostPlatform ? "no stub foxguard for this platform" : false }, () => {
  const { packages } = buildWithApi();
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

test("smoke: the release tarball installs as it is published", { skip: isWindows || !hostPlatform ? "no stub foxguard for this platform" : false }, () => {
  const release = fakeRelease();
  const packages = packagesFromRelease({ releaseDir: release.dir, outDir: mkdtempSync(join(tmpdir(), "npm-out-")), version: VERSION, pinFile: release.pinFile });
  assert.deepEqual(smoke(packages, { expectVersion: VERSION }).outputs, [VERSION, VERSION]);
});
