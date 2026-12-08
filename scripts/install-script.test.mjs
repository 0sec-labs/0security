import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// `names` are the assets the release (or mirror) serves; `listed` are the names in checksums.txt.
function fixture(corrupt = false, names = ["0security-linux-arm64", "0-linux-arm64"], listed = names) {
  const root = mkdtempSync(join(tmpdir(), "0-install-test-"));
  const tools = join(root, "tools");
  const home = join(root, "home with ' quote");
  mkdirSync(tools); mkdirSync(home);
  const binary = '#!/bin/sh\nprintf "installed\\n"\n';
  for (const name of names) writeFileSync(join(root, name), binary);
  const digest = corrupt ? "0".repeat(64) : createHash("sha256").update(binary).digest("hex");
  writeFileSync(join(root, "checksums.txt"), listed.map((name) => `${digest}  ${name}\n`).join(""));
  writeFileSync(join(tools, "uname"), '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo aarch64;; esac\n', { mode: 0o755 });
  writeFileSync(join(tools, "curl"), `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; dest="$1" ;;
    https:*) asset="\${1##*/}" ;;
  esac
  shift
done
echo "$asset" >> "$FIXTURE/curl.log"
if [ -n "$CURL_FAIL" ]; then echo "curl: (7) Failed to connect to proxy: Couldn't connect to server" >&2; exit 7; fi
cp "$FIXTURE/$asset" "$dest" 2>/dev/null || { echo "curl: (56) The requested URL returned error: 404" >&2; exit 22; }
`, { mode: 0o755 });
  // Default gh stub: not logged in, so the attestation step falls back deterministically.
  writeFileSync(join(tools, "gh"), '#!/bin/sh\nif [ "$1" = auth ]; then exit "${GH_AUTH_EXIT:-1}"; fi\nif [ "$1" = attestation ] && [ "$2" = --help ]; then exit "${GH_ATTESTATION_HELP_EXIT:-0}"; fi\nif [ "$1" = attestation ]; then echo "$*" >> "$FIXTURE/gh.log"; [ "${GH_VERIFY_EXIT:-0}" = 0 ] || echo "gh: HTTP 404: Not Found" >&2; exit "${GH_VERIFY_EXIT:-0}"; fi\nexit 1\n', { mode: 0o755 });
  // cosign stub: records its arguments; COSIGN_EXIT controls the verdict. A missing one is simulated with NO_COSIGN.
  writeFileSync(join(tools, "cosign"), '#!/bin/sh\necho "$*" >> "$FIXTURE/cosign.log"\nexit "${COSIGN_EXIT:-0}"\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, SHELL: "/bin/bash", PATH: `${tools}:${process.env.PATH}`, FIXTURE: root, INSTALL_FOXGUARD: "0", INSTALL_SIGNATURE: "0" };
  delete env.INSTALL_DIR;
  return { root, home, env };
}
test("by default the installer edits no shell startup file and prints the export line", () => {
  const { root, home, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    for (const profile of [".profile", ".bashrc", ".zshrc", ".bash_profile"]) assert.equal(existsSync(join(home, profile)), false, profile);
    assert.match(installed.stderr, /export PATH='.*\.0\/bin':"\$PATH"/);
    assert.match(installed.stderr, /--modify-path/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a scratch INSTALL_DIR leaves HOME untouched, even for zsh users", () => {
  const { root, home, env } = fixture();
  try {
    const scratch = join(root, "scratch bin");
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_DIR: scratch, SHELL: "/bin/zsh" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(existsSync(join(scratch, "0security")), true);
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("--modify-path with a custom INSTALL_DIR edits profiles; MODIFY_PATH=1 does the same; an unknown option fails", () => {
  const { root, home, env } = fixture();
  try {
    const scratch = join(root, "bin");
    const flagged = spawnSync("bash", ["install.sh", "--modify-path"], { env: { ...env, INSTALL_DIR: scratch, SHELL: "/bin/zsh" }, encoding: "utf8" });
    assert.equal(flagged.status, 0, flagged.stderr);
    assert.match(readFileSync(join(home, ".zshrc"), "utf8"), /# 0.security CLI/);
    const viaEnv = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_DIR: scratch, MODIFY_PATH: "1" }, encoding: "utf8" });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    assert.match(readFileSync(join(home, ".bashrc"), "utf8"), /# 0.security CLI/);
    const bad = spawnSync("bash", ["install.sh", "--bogus"], { env, encoding: "utf8" });
    assert.equal(bad.status, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("installer makes fresh shells usable, quotes paths, and does not duplicate profile entries", () => {
  const { root, home, env } = fixture();
  try {
    for (let i = 0; i < 2; i++) {
      const installed = spawnSync("bash", ["install.sh", "--modify-path"], { env, encoding: "utf8" });
      assert.equal(installed.status, 0, installed.stderr);
    }
    for (const profile of [".profile", ".bashrc"]) {
      const text = readFileSync(join(home, profile), "utf8");
      assert.equal(text.match(/# 0.security CLI/g).length, 1);
      const shell = spawnSync("bash", ["-c", `. "$HOME/${profile}"; 0security --help`], { env, encoding: "utf8" });
      assert.equal(shell.status, 0, shell.stderr);
      assert.equal(shell.stdout.trim(), "installed");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("checksum failure does not install a binary or modify shell startup", () => {
  const { root, home, env } = fixture(true);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.match(installed.stderr, /checksum mismatch/);
    assert.equal(existsSync(join(home, ".0", "bin", "0")), false);
    assert.equal(existsSync(join(home, ".0", "bin", "0security")), false);
    assert.equal(existsSync(join(home, ".profile")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("without a logged-in gh the installer falls back to checksums.txt and says so", () => {
  const { root, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stderr, /attestation was not verified/);
    assert.equal(existsSync(join(root, "gh.log")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a verified attestation is accepted and checked against this repository", () => {
  const { root, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, GH_AUTH_EXIT: "0" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stderr, /attestation verified/);
    assert.match(readFileSync(join(root, "gh.log"), "utf8"), /attestation verify .* --repo 0sec-labs\/0security/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a failed attestation blocks the install unless explicitly skipped", () => {
  const { root, home, env } = fixture();
  try {
    const failing = { ...env, GH_AUTH_EXIT: "0", GH_VERIFY_EXIT: "1" };
    const blocked = spawnSync("bash", ["install.sh"], { env: failing, encoding: "utf8" });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /could not verify the checksums.txt attestation/);
    assert.match(blocked.stderr, /HTTP 404: Not Found/, "gh's own error is shown");
    assert.equal(existsSync(join(home, ".0", "bin", "0")), false);
    assert.equal(existsSync(join(home, ".0", "bin", "0security")), false);
    const skipped = spawnSync("bash", ["install.sh"], { env: { ...failing, INSTALL_ATTESTATION: "0" }, encoding: "utf8" });
    assert.equal(skipped.status, 0, skipped.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("INSTALL_ATTESTATION=require fails when gh cannot verify", () => {
  const { root, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_ATTESTATION: "require" }, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.match(installed.stderr, /requires?|needs an authenticated/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a logged-in gh without the attestation subcommand is treated like a missing gh", () => {
  const { root, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, GH_AUTH_EXIT: "0", GH_ATTESTATION_HELP_EXIT: "1" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stderr, /too old for `gh attestation`/);
    assert.equal(existsSync(join(root, "gh.log")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("installs 0security and links 0 to it with a relative symlink", () => {
  const { root, home, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    const dir = join(home, ".0", "bin");
    assert.equal(lstatSync(join(dir, "0security")).isFile(), true);
    assert.equal(lstatSync(join(dir, "0")).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(dir, "0")), "0security");
    assert.equal(realpathSync(join(dir, "0")), realpathSync(join(dir, "0security")));
    for (const name of ["0", "0security"]) {
      const run = spawnSync(join(dir, name), [], { encoding: "utf8" });
      assert.equal(run.stdout.trim(), "installed");
    }
    assert.match(installed.stderr, /0security to .*\/0security \(also available as .*\/0\)/);
    assert.deepEqual(readdirSync(dir).sort(), ["0", "0security"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("upgrading over an older plain 0 file replaces it with the symlink", () => {
  const { root, home, env } = fixture();
  try {
    const dir = join(home, ".0", "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0"), '#!/bin/sh\nprintf "old\\n"\n', { mode: 0o755 });
    assert.equal(spawnSync(join(dir, "0"), [], { encoding: "utf8" }).stdout.trim(), "old");
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(lstatSync(join(dir, "0")).isSymbolicLink(), true);
    assert.equal(spawnSync(join(dir, "0"), [], { encoding: "utf8" }).stdout.trim(), "installed");
    assert.equal(spawnSync(join(dir, "0security"), [], { encoding: "utf8" }).stdout.trim(), "installed");
    // A second run over the new layout stays correct and leaves no temporary files.
    assert.equal(spawnSync("bash", ["install.sh"], { env, encoding: "utf8" }).status, 0);
    assert.deepEqual(readdirSync(dir).sort(), ["0", "0security"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a checksum failure leaves an older plain 0 file untouched", () => {
  const { root, home, env } = fixture(true);
  try {
    const dir = join(home, ".0", "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0"), '#!/bin/sh\nprintf "old\\n"\n', { mode: 0o755 });
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.equal(lstatSync(join(dir, "0")).isFile(), true);
    assert.equal(spawnSync(join(dir, "0"), [], { encoding: "utf8" }).stdout.trim(), "old");
    assert.deepEqual(readdirSync(dir), ["0"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const downloaded = (root) => readFileSync(join(root, "curl.log"), "utf8").trim().split("\n").filter((n) => n !== "checksums.txt");
function assertInstalled(home) {
  const dir = join(home, ".0", "bin");
  assert.equal(lstatSync(join(dir, "0security")).isFile(), true);
  assert.equal(readlinkSync(join(dir, "0")), "0security");
  assert.equal(spawnSync(join(dir, "0"), [], { encoding: "utf8" }).stdout.trim(), "installed");
  assert.deepEqual(readdirSync(dir).sort(), ["0", "0security"]);
}
test("a release with the new asset name downloads only that asset", () => {
  const { root, home, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.deepEqual(downloaded(root), ["0security-linux-arm64"]);
    assertInstalled(home);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a release with only the old asset name falls back to it and verifies that name", () => {
  const { root, home, env } = fixture(false, ["0-linux-arm64"]);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.deepEqual(downloaded(root), ["0security-linux-arm64", "0-linux-arm64"]);
    assert.match(installed.stderr, /0security-linux-arm64 is not available in this release; downloading 0-linux-arm64/);
    assertInstalled(home);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a mirror that serves and lists only the old names installs", () => {
  const { root, home, env } = fixture(false, ["0-linux-arm64"], ["0-linux-arm64"]);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, RELEASE_BASE_URL: "https://mirror.example/releases/v0.43.0" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assertInstalled(home);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a fallback download is still checked against checksums.txt", () => {
  const { root, home, env } = fixture(true, ["0-linux-arm64"]);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.match(installed.stderr, /checksum mismatch for 0-linux-arm64/);
    assert.equal(existsSync(join(home, ".0", "bin", "0security")), false);
    assert.equal(existsSync(join(home, ".0", "bin", "0")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a new-name download with a checksum mismatch installs nothing and does not fall back", () => {
  const { root, home, env } = fixture(true);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.match(installed.stderr, /checksum mismatch for 0security-linux-arm64/);
    assert.deepEqual(downloaded(root), ["0security-linux-arm64"]);
    assert.equal(existsSync(join(home, ".0", "bin", "0security")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a missing checksum entry for the downloaded name installs nothing", () => {
  const { root, home, env } = fixture(false, ["0security-linux-arm64"], ["0-linux-arm64"]);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.match(installed.stderr, /no entry for 0security-linux-arm64/);
    assert.equal(existsSync(join(home, ".0", "bin", "0security")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a signature bundle is verified with cosign against the release workflow identity", () => {
  const { root, env } = fixture();
  try {
    writeFileSync(join(root, "checksums.txt.sigstore.json"), "{}");
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "auto" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stderr, /signature verified/);
    const log = readFileSync(join(root, "cosign.log"), "utf8");
    assert.match(log, /verify-blob --bundle \S+ --certificate-identity-regexp \^https:\/\/github\\\.com\/0sec-labs\/0security\/\\\.github\/workflows\/release\\\.yml@refs/);
    assert.match(log, /--certificate-oidc-issuer https:\/\/token\.actions\.githubusercontent\.com/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a bad signature stops the install before any download", () => {
  const { root, home, env } = fixture();
  try {
    writeFileSync(join(root, "checksums.txt.sigstore.json"), "{}");
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "auto", COSIGN_EXIT: "1" }, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.match(installed.stderr, /could not verify the checksums\.txt signature/);
    assert.doesNotMatch(readFileSync(join(root, "curl.log"), "utf8"), /0security-linux-arm64/);
    assert.equal(existsSync(join(home, ".0", "bin", "0security")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a release without a signature bundle installs with a note unless the signature is required", () => {
  const { root, env } = fixture();
  try {
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "auto" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stderr, /no signature bundle/);
    const required = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "require" }, encoding: "utf8" });
    assert.notEqual(required.status, 0);
    assert.match(required.stderr, /no checksums\.txt\.sigstore\.json/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("INSTALL_SIGNATURE=require fails without cosign, and 0 skips the check", () => {
  const { root, env } = fixture();
  try {
    const noCosign = { ...env, PATH: `${join(root, "tools-no-cosign")}:/usr/bin:/bin` };
    mkdirSync(join(root, "tools-no-cosign"));
    for (const name of ["uname", "curl", "gh"]) writeFileSync(join(root, "tools-no-cosign", name), readFileSync(join(root, "tools", name)), { mode: 0o755 });
    const required = spawnSync("bash", ["install.sh"], { env: { ...noCosign, INSTALL_SIGNATURE: "require" }, encoding: "utf8" });
    assert.notEqual(required.status, 0);
    assert.match(required.stderr, /needs cosign/);
    const skipped = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "0" }, encoding: "utf8" });
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stderr, /Skipping signature check/);
    assert.equal(existsSync(join(root, "cosign.log")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const withFoxguard = ["0security-linux-arm64", "0-linux-arm64", "foxguard-linux-arm64"];
test("Foxguard is installed next to 0 from the same checksums.txt unless opted out", () => {
  const { root, home, env } = fixture(false, withFoxguard);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "1" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    const dir = join(home, ".0", "bin");
    assert.match(installed.stderr, /Installed Foxguard to .*\(checksum verified\)/);
    assert.equal(readFileSync(join(dir, "foxguard"), "utf8"), readFileSync(join(dir, "0security"), "utf8"));
    assert.ok(readFileSync(join(root, "curl.log"), "utf8").includes("foxguard-linux-arm64"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("an operator's own Foxguard in the install folder is kept, and INSTALL_FOXGUARD=force replaces it", () => {
  const { root, home, env } = fixture(false, withFoxguard);
  try {
    const dir = join(home, ".0", "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "foxguard"), "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const kept = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "1" }, encoding: "utf8" });
    assert.equal(kept.status, 0, kept.stderr);
    assert.match(kept.stderr, /keeping the Foxguard you already have/);
    assert.match(readFileSync(join(dir, "foxguard"), "utf8"), /echo mine/);
    assert.ok(!(existsSync(join(root, "curl.log")) && readFileSync(join(root, "curl.log"), "utf8").includes("foxguard")), "nothing was downloaded for Foxguard");
    const forced = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "force" }, encoding: "utf8" });
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stderr, /Installed Foxguard to .*\(checksum verified\)/);
    assert.equal(readFileSync(join(dir, "foxguard"), "utf8"), readFileSync(join(dir, "0security"), "utf8"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a Foxguard this installer put there is replaced on the next install, unless you changed it", () => {
  const { root, home, env } = fixture(false, withFoxguard);
  try {
    const dir = join(home, ".0", "bin");
    const run = () => spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "1" }, encoding: "utf8" });
    assert.equal(run().status, 0);
    const again = run();
    assert.match(again.stderr, /Installed Foxguard to .*\(checksum verified\)/);
    assert.equal((readFileSync(join(root, "curl.log"), "utf8").match(/foxguard-linux-arm64/g) ?? []).length, 2);
    writeFileSync(join(dir, "foxguard"), "#!/bin/sh\necho edited\n", { mode: 0o755 });
    const kept = run();
    assert.match(kept.stderr, /keeping the Foxguard you already have/);
    assert.match(readFileSync(join(dir, "foxguard"), "utf8"), /echo edited/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
// A Foxguard whose checksum matches but that cannot start, like a glibc-too-new build on an older distro.
function brokenFoxguard(root) {
  const broken = '#!/bin/sh\necho "foxguard: /lib/aarch64-linux-gnu/libc.so.6: version GLIBC_2.39 not found (required by foxguard)" >&2\nexit 1\n';
  writeFileSync(join(root, "foxguard-linux-arm64"), broken);
  const sums = readFileSync(join(root, "checksums.txt"), "utf8").split("\n").filter(Boolean)
    .filter((line) => !line.endsWith(" foxguard-linux-arm64"));
  sums.push(`${createHash("sha256").update(broken).digest("hex")}  foxguard-linux-arm64`);
  writeFileSync(join(root, "checksums.txt"), `${sums.join("\n")}\n`);
}
test("a Foxguard that cannot start fails the install, shows the real error and the fix, and is not left behind", () => {
  const { root, home, env } = fixture(false, withFoxguard);
  try {
    brokenFoxguard(root);
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "1" }, encoding: "utf8" });
    assert.notEqual(installed.status, 0);
    assert.match(installed.stderr, /GLIBC_2\.39 not found/);
    assert.match(installed.stderr, /Likely cause: .*C library is older/);
    assert.match(installed.stderr, /ghcr\.io\/0sec-labs\/0security:<version>/);
    assert.match(installed.stderr, /INSTALL_FOXGUARD=0/);
    assert.doesNotMatch(installed.stderr, /Installed Foxguard/);
    const dir = join(home, ".0", "bin");
    assert.equal(existsSync(join(dir, "foxguard")), false);
    assert.equal(existsSync(join(dir, ".foxguard.sha256")), false);
    assert.equal(existsSync(join(dir, "0security")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("INSTALL_FOXGUARD=0 still succeeds when the published Foxguard could not start", () => {
  const { root, home, env } = fixture(false, withFoxguard);
  try {
    brokenFoxguard(root);
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "0" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(existsSync(join(home, ".0", "bin", "foxguard")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("INSTALL_FOXGUARD=0 does not download or install Foxguard", () => {
  const { root, home, env } = fixture(false, withFoxguard);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(existsSync(join(home, ".0", "bin", "foxguard")), false);
    assert.ok(!readFileSync(join(root, "curl.log"), "utf8").includes("foxguard"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a Foxguard checksum mismatch keeps 0security installed and installs no Foxguard", () => {
  const { root, home, env } = fixture(false, withFoxguard);
  try {
    writeFileSync(join(root, "foxguard-linux-arm64"), "tampered\n");
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "1" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stderr, /foxguard-linux-arm64 checksum mismatch/);
    assert.equal(existsSync(join(home, ".0", "bin", "foxguard")), false);
    assert.equal(existsSync(join(home, ".0", "bin", "0security")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a release without a Foxguard entry installs 0security and says so", () => {
  const { root, home, env } = fixture(false, ["0security-linux-arm64", "0-linux-arm64"]);
  try {
    const installed = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_FOXGUARD: "1" }, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stderr, /lists no foxguard-linux-arm64/);
    assert.equal(existsSync(join(home, ".0", "bin", "foxguard")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const lastLine = (stderr) => stderr.trim().split("\n").pop();
test("the last line says exactly which checks ran and never calls a skipped check verified", () => {
  const { root, env } = fixture();
  try {
    const none = spawnSync("bash", ["install.sh"], { env, encoding: "utf8" });
    assert.equal(none.status, 0, none.stderr);
    const done = none.stderr.split("\n").find((l) => l.startsWith("Installed 0security"));
    assert.match(done, /; checksum verified; signature and attestation not verified$/);
    assert.doesNotMatch(none.stderr, /Installed verified/);
    writeFileSync(join(root, "checksums.txt.sigstore.json"), "{}");
    const sig = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "auto" }, encoding: "utf8" });
    assert.match(sig.stderr, /; checksum and signature verified; attestation not verified/);
    const att = spawnSync("bash", ["install.sh"], { env: { ...env, GH_AUTH_EXIT: "0" }, encoding: "utf8" });
    assert.match(att.stderr, /; checksum and attestation verified; signature not verified/);
    const both = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "auto", GH_AUTH_EXIT: "0" }, encoding: "utf8" });
    assert.match(both.stderr, /; checksum, signature and attestation verified/);
    assert.doesNotMatch(both.stderr, /not verified/);
    assert.doesNotMatch(both.stderr, /To verify offline from a workstation:/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("missing gh or cosign prints exact offline workstation verification commands once", () => {
  const { root, env } = fixture();
  try {
    const noTools = { ...env, INSTALL_SIGNATURE: "auto", PATH: `${join(root, "tools-min")}:/usr/bin:/bin` };
    mkdirSync(join(root, "tools-min"));
    for (const name of ["uname", "curl"]) writeFileSync(join(root, "tools-min", name), readFileSync(join(root, "tools", name)), { mode: 0o755 });
    const run = spawnSync("bash", ["install.sh"], { env: noTools, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal((run.stderr.match(/To verify offline from a workstation:/g) || []).length, 1);
    assert.match(run.stderr, /curl -fsSLO .*\/checksums\.txt/);
    assert.match(run.stderr, /curl -fsSLO .*\/checksums\.txt\.sigstore\.json/);
    assert.match(run.stderr, /cosign verify-blob --bundle checksums\.txt\.sigstore\.json --certificate-identity-regexp '\^https:\/\/github\\\.com\/0sec-labs\/0security\/\\\.github\/workflows\/release\\\.yml@refs\/\(tags\/v\[0-9\]\.\*\|heads\/main\)\$' --certificate-oidc-issuer https:\/\/token\.actions\.githubusercontent\.com checksums\.txt/);
    assert.match(run.stderr, /gh attestation verify checksums\.txt --repo 0sec-labs\/0security/);
    assert.match(run.stderr, /echo "[0-9a-f]{64}  0security-linux-arm64" \| sha256sum -c/);

    writeFileSync(join(root, "checksums.txt.sigstore.json"), "{}");
    const sigOnly = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_SIGNATURE: "auto" }, encoding: "utf8" });
    assert.equal(sigOnly.status, 0, sigOnly.stderr);
    assert.equal((sigOnly.stderr.match(/To verify offline from a workstation:/g) || []).length, 1);
    assert.doesNotMatch(sigOnly.stderr, /cosign verify-blob/);
    assert.match(sigOnly.stderr, /gh attestation verify checksums\.txt --repo 0sec-labs\/0security/);

    const skipped = spawnSync("bash", ["install.sh"], { env: { ...noTools, INSTALL_ATTESTATION: "0", INSTALL_SIGNATURE: "0" }, encoding: "utf8" });
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.doesNotMatch(skipped.stderr, /To verify offline from a workstation:/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a missing release gives one installer-prefixed line naming the file and the release URL, with curl's message kept", () => {
  const { root, home, env } = fixture();
  try {
    const base = "https://github.com/0sec-labs/0security/releases/download/v9.9.9";
    rmSync(join(root, "checksums.txt"));
    const run = spawnSync("bash", ["install.sh"], { env: { ...env, RELEASE_BASE_URL: base }, encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /curl: \(56\) The requested URL returned error: 404/);
    assert.match(lastLine(run.stderr), /^0 installer: could not download checksums\.txt from https:\/\/github\.com\/0sec-labs\/0security\/releases\/download\/v9\.9\.9 .*version or release does not exist.*no network.*proxy/);
    assert.equal(existsSync(join(home, ".0")), false, "no install folder is left behind");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("a network failure creates no INSTALL_DIR and never removes one that existed", () => {
  const { root, home, env } = fixture();
  try {
    const dir = join(root, "h3", "bin");
    const run = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_DIR: dir, CURL_FAIL: "1" }, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /curl: \(7\)/);
    assert.match(lastLine(run.stderr), /^0 installer: could not download checksums\.txt .*no network connection/);
    assert.equal(existsSync(join(root, "h3")), false);
    // A failure after the folder was created (the binary download) removes what this run created.
    rmSync(join(root, "0security-linux-arm64")); rmSync(join(root, "0-linux-arm64"));
    const late = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_DIR: dir }, encoding: "utf8" });
    assert.notEqual(late.status, 0);
    assert.match(lastLine(late.stderr), /^0 installer: could not download 0-linux-arm64 from /);
    assert.equal(existsSync(join(root, "h3")), false);
    // A folder that already existed stays, with its contents.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "keep"), "x");
    const kept = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_DIR: dir }, encoding: "utf8" });
    assert.notEqual(kept.status, 0);
    assert.deepEqual(readdirSync(dir), ["keep"]);
    rmSync(join(dir, "keep"));
    const empty = spawnSync("bash", ["install.sh"], { env: { ...env, INSTALL_DIR: dir }, encoding: "utf8" });
    assert.notEqual(empty.status, 0);
    assert.equal(existsSync(dir), true, "a pre-existing empty folder is not removed");
    assert.equal(existsSync(home), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
