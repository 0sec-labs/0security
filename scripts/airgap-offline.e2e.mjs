#!/usr/bin/env node
// Offline qualification of the air-gap bundle, end to end, on one machine with Docker:
//
//   1. builds the npm package from this checkout (scripts/npm-pack.mjs, the same file a release ships as 0security.tgz),
//      with the pinned Foxguard (scripts/fetch-foxguard.sh, deploy/foxguard.pin);
//   2. stages it as a fake release folder with checksums.txt and builds a bundle from it with
//      scripts/airgap/build-bundle.sh (RELEASE_BASE_URL=file://..., --allow-unsigned: a local build has no signature);
//   3. installs the bundle with install-bundle.sh in `docker run --network none node:24-bookworm-slim`;
//   4. in that same container, runs scripts/airgap/verify-no-egress.mjs against the installed CLI and checks that the
//      install is marked as a bundle install that never updates itself.
//
//   pnpm build && pnpm test:airgap-offline
//
// Steps 1 and 2 need the network (the Foxguard release and the npm registry, like a real connected build machine).
// Step 3 and 4 have none. Skipped (exit 0) when Docker is not available, unless ZERO_TEST_REQUIRE_DOCKER=1. KEEP_AIRGAP_E2E=1 keeps the work folder.
// AIRGAP_NODE_IMAGE overrides the container image.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const image = process.env.AIRGAP_NODE_IMAGE || "node:24-bookworm-slim";
const FOXGUARD_ASSETS = ["foxguard-linux-x64", "foxguard-linux-arm64", "foxguard-darwin-arm64", "foxguard-windows-x64.exe"];

function run(command, args, options = {}) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { cwd: root, stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8", ...options });
  if (result.status !== 0 && !options.allowFailure) {
    if (options.capture) process.stderr.write(`${result.stdout ?? ""}${result.stderr ?? ""}`);
    console.error(`airgap-offline: ${command} exited with ${result.status ?? result.signal}`);
    process.exit(1);
  }
  return result;
}

const info = spawnSync("docker", ["info", "--format", "{{.Architecture}}"], { encoding: "utf8" });
if (info.status !== 0) {
  // CI sets ZERO_TEST_REQUIRE_DOCKER=1 so a runner without Docker fails instead of passing silently.
  if (process.env.ZERO_TEST_REQUIRE_DOCKER === "1") {
    console.error("airgap-offline: Docker is not available and ZERO_TEST_REQUIRE_DOCKER=1");
    process.exit(1);
  }
  console.log("airgap-offline: skipped, Docker is not available");
  process.exit(0);
}
const arch = info.stdout.trim();
const platform = /^(aarch64|arm64)$/.test(arch) ? "linux-arm64" : /^(x86_64|amd64)$/.test(arch) ? "linux-x64" : null;
if (!platform) {
  console.log(`airgap-offline: skipped, no bundle platform for a ${arch} Docker host`);
  process.exit(0);
}
if (!existsSync(join(root, "dist", "0.js"))) {
  console.error("airgap-offline: dist/0.js is missing. Run pnpm build first.");
  process.exit(1);
}
const version = JSON.parse(readFileSync(join(root, "dist", "package.json"), "utf8")).version;

// Under the checkout, not the system temp folder: Docker Desktop and Colima share the home folder with their VM.
const cacheDir = join(root, "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const work = mkdtempSync(join(cacheDir, "airgap-offline-"));
let passed = false;
try {
  // 1. The npm package, built locally. npm-pack needs all four pinned Foxguard assets.
  const foxguard = join(work, "foxguard");
  run("bash", ["scripts/fetch-foxguard.sh", foxguard, ...FOXGUARD_ASSETS]);
  const release = join(work, "release");
  run("node", ["scripts/npm-pack.mjs", "--bundle", "dist", "--foxguard", foxguard, "--out", join(work, "npm-out"), "--tarball-dir", release, "--pack"]);

  // 2. A release folder like the GitHub release: the package, this platform's Foxguard and checksums.txt.
  copyFileSync(join(foxguard, `foxguard-${platform}`), join(release, `foxguard-${platform}`));
  const sum = (file) => createHash("sha256").update(readFileSync(join(release, file))).digest("hex");
  writeFileSync(join(release, "checksums.txt"), ["0security.tgz", `foxguard-${platform}`].map((file) => `${sum(file)}  ${file}\n`).join(""));
  const bundle = join(work, "bundle");
  run("sh", ["scripts/airgap/build-bundle.sh", "--version", version, "--out", bundle, "--platform", platform, "--allow-unsigned"], {
    env: { ...process.env, RELEASE_BASE_URL: pathToFileURL(release).href },
  });

  // 3 and 4. Install and verify with no network at all.
  run("docker", ["pull", "--quiet", image]);
  const inside = [
    "set -eu",
    "sh /bundle/install-bundle.sh --no-image",
    "launcher=$HOME/.0/bin/.0security/lib/node_modules/0security/bin/0.js",
    "test -x $HOME/.0/bin/foxguard",
    "$HOME/.0/bin/0security --version",
    // The wrapper marks the install as a bundle: no self-update, and the instruction names a newer bundle.
    "grep -qx 'ZERO_INSTALL_METHOD=bundle' $HOME/.0/bin/0security",
    "if DO_NOT_TRACK=1 $HOME/.0/bin/0security config doctor upgrade > /tmp/upgrade.txt 2>&1; then echo 'upgrade ran on a bundle install' >&2; exit 1; fi",
    "grep -q 'offline bundle' /tmp/upgrade.txt",
    "node /airgap/verify-no-egress.mjs --cli \"$launcher\"",
  ].join("\n");
  run("docker", ["run", "--rm", "--network", "none", "--tmpfs", "/tmp:size=500m,exec",
    "-v", `${bundle}:/bundle:ro`, "-v", `${join(root, "scripts", "airgap")}:/airgap:ro`, image, "sh", "-c", inside]);
  passed = true;
  console.log(`airgap-offline: PASSED. Bundle of ${version} for ${platform} installed and verified with --network none.`);
} finally {
  if (process.env.KEEP_AIRGAP_E2E === "1" || !passed) console.log(`airgap-offline: work folder kept at ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
