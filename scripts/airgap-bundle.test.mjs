import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const airgap = join(dirname(fileURLToPath(import.meta.url)), "airgap");
const build = join(airgap, "build-bundle.sh");
const install = join(airgap, "install-bundle.sh");

// A fake release served by a curl stub, and an npm stub that installs the tarball, so no network is used.
function release({ corrupt = false, foxguard = true, platform = "linux-x64" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "0-airgap-test-"));
  const served = join(root, "served");
  const tools = join(root, "tools");
  const pkg = join(root, "pkg");
  mkdirSync(served); mkdirSync(tools); mkdirSync(join(pkg, "package", "bin"), { recursive: true });
  writeFileSync(join(pkg, "package", "package.json"), '{"name":"0security","version":"0.44.0"}\n');
  writeFileSync(join(pkg, "package", "bin", "0.js"), 'console.log(process.env.ZERO_FOXGUARD_PATH ? "installed with foxguard" : "installed");\n');
  const packed = spawnSync("tar", ["czf", join(served, "0security.tgz"), "-C", pkg, "package"]);
  assert.equal(packed.status, 0);
  const sum = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const lines = [`${corrupt ? "0".repeat(64) : sum(readFileSync(join(served, "0security.tgz")))}  0security.tgz`];
  if (foxguard) {
    writeFileSync(join(served, `foxguard-${platform}`), "#!/bin/sh\necho foxguard\n");
    lines.push(`${sum(readFileSync(join(served, `foxguard-${platform}`)))}  foxguard-${platform}`);
  }
  writeFileSync(join(served, "checksums.txt"), `${lines.join("\n")}\n`);
  writeFileSync(join(tools, "curl"), `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; dest="$1" ;; http*) asset="\${1##*/}" ;; esac
  shift
done
cp "${served}/$asset" "$dest" 2>/dev/null || exit 22
`, { mode: 0o755 });
  // Without --offline it fills the cache (the connected side); with it, it needs that cache and installs.
  writeFileSync(join(tools, "npm"), `#!/bin/sh
printf '%s\\n' "$*" >> "${join(root, "npm.log")}"
offline=""; prefix=""; cache=""; tgz=""
while [ "$#" -gt 0 ]; do
  case "$1" in --offline) offline=1 ;; --prefix) shift; prefix="$1" ;; --cache) shift; cache="$1" ;; *.tgz) tgz="$1" ;; esac
  shift
done
if [ -z "$offline" ]; then mkdir -p "$cache" && echo dep > "$cache/dep"; exit 0; fi
[ -f "$cache/dep" ] || { echo "no cached dependency" >&2; exit 1; }
mkdir -p "$prefix/lib/node_modules/0security"
tar xzf "$tgz" -C "$prefix/lib/node_modules/0security" --strip-components=1
`, { mode: 0o755 });
  // docker records its arguments and saves an empty image.
  writeFileSync(join(tools, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "${join(root, "docker.log")}"
[ "$1" = save ] && printf 'image'
exit 0
`, { mode: 0o755 });
  const env = { ...process.env, HOME: join(root, "home"), PATH: `${tools}:${process.env.PATH}` };
  mkdirSync(env.HOME);
  return { root, env };
}

function buildBundle(env, out, extra = []) {
  return spawnSync("sh", [build, "--version", "0.44.0", "--out", out, "--allow-unsigned", ...extra], { env, encoding: "utf8" });
}

test("the bundle holds the npm package, foxguard, the npm cache, checksums, a manifest and the installer", () => {
  const { root, env } = release();
  try {
    const out = join(root, "bundle");
    const built = buildBundle(env, out);
    assert.equal(built.status, 0, built.stderr);
    assert.deepEqual(readdirSync(out).sort(), ["0security.tgz", "foxguard-linux-x64", "npm-cache.tgz", "MANIFEST.sha256", "VERSION", "checksums.txt", "install-bundle.sh"].sort());
    assert.match(readFileSync(join(out, "MANIFEST.sha256"), "utf8"), /^[0-9a-f]{64} {2}0security\.tgz$/m);
    assert.match(readFileSync(join(out, "MANIFEST.sha256"), "utf8"), /^[0-9a-f]{64} {2}npm-cache\.tgz$/m);
    assert.match(readFileSync(join(root, "npm.log"), "utf8"), /--ignore-scripts/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a release without the platform's foxguard still bundles", () => {
  const { root, env } = release({ foxguard: false });
  try {
    const out = join(root, "bundle");
    const built = buildBundle(env, out);
    assert.equal(built.status, 0, built.stderr);
    assert.match(built.stderr, /lists no foxguard-linux-x64/);
    assert.equal(existsSync(join(out, "foxguard-linux-x64")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a checksum mismatch stops the build, and an unsigned release needs --allow-unsigned", () => {
  const bad = release({ corrupt: true });
  try {
    const built = buildBundle(bad.env, join(bad.root, "bundle"));
    assert.notEqual(built.status, 0);
    assert.match(built.stderr, /checksum mismatch/);
  } finally { rmSync(bad.root, { recursive: true, force: true }); }
  const { root, env } = release();
  try {
    const built = spawnSync("sh", [build, "--version", "0.44.0", "--out", join(root, "bundle")], { env, encoding: "utf8" });
    assert.notEqual(built.status, 0);
    assert.match(built.stderr, /cosign is required|no signature bundle/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the offline installer verifies the manifest, installs offline, puts foxguard next to it and links 0", () => {
  const { root, env } = release();
  try {
    const out = join(root, "bundle");
    assert.equal(buildBundle(env, out).status, 0);
    const installDir = join(root, "bin");
    const ran = spawnSync("sh", [join(out, "install-bundle.sh")], { env: { ...env, INSTALL_DIR: installDir }, encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stderr, /DO_NOT_TRACK=1/);
    assert.equal(spawnSync(join(installDir, "0security"), { encoding: "utf8", env: { ...env, ZERO_FOXGUARD_PATH: "" } }).stdout.trim(), "installed with foxguard");
    assert.equal(existsSync(join(installDir, "foxguard")), true);
    assert.match(readFileSync(join(root, "npm.log"), "utf8"), /--offline/);
    assert.equal(lstatSync(join(installDir, "0")).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(installDir, "0")), "0security");
    // The wrapper marks a bundle install, so 0 never offers to update itself over the network.
    const wrapper = readFileSync(join(installDir, "0security"), "utf8");
    assert.match(wrapper, /^ZERO_INSTALL_METHOD=bundle$/m);
    assert.doesNotMatch(wrapper, /ZERO_INSTALL_METHOD=script/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the offline installer refuses a changed file and an extra file", () => {
  const { root, env } = release();
  try {
    const out = join(root, "bundle");
    assert.equal(buildBundle(env, out).status, 0);
    const installDir = join(root, "bin");
    writeFileSync(join(out, "foxguard-linux-x64"), '#!/bin/sh\necho tampered\n');
    const changed = spawnSync("sh", [join(out, "install-bundle.sh")], { env: { ...env, INSTALL_DIR: installDir }, encoding: "utf8" });
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /checksum mismatch/);
    assert.equal(existsSync(join(installDir, "0security")), false);

    const again = join(root, "bundle2");
    assert.equal(buildBundle(env, again).status, 0);
    writeFileSync(join(again, "extra.sh"), "echo hi\n");
    const extra = spawnSync("sh", [join(again, "install-bundle.sh")], { env: { ...env, INSTALL_DIR: installDir }, encoding: "utf8" });
    assert.notEqual(extra.status, 0);
    assert.match(extra.stderr, /not in the manifest/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the offline installer contains no network command", () => {
  const text = readFileSync(install, "utf8").replace(/^\s*#.*$/gm, "");
  assert.doesNotMatch(text, /\b(curl|wget|ssh|scp|gh|nc)\b/);
});

test("--image pulls the image for --platform", () => {
  for (const [platform, image] of [["linux-x64", "linux/amd64"], ["linux-arm64", "linux/arm64"]]) {
    const { root, env } = release({ platform });
    try {
      const built = buildBundle(env, join(root, "bundle"), ["--platform", platform, "--image"]);
      assert.equal(built.status, 0, built.stderr);
      assert.match(readFileSync(join(root, "docker.log"), "utf8"), new RegExp(`^pull --platform ${image} ghcr\\.io/0sec-labs/0security:v0\\.44\\.0$`, "m"));
      assert.equal(existsSync(join(root, "bundle", "image.tar.gz")), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
