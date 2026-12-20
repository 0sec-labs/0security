#!/usr/bin/env node
// Guard: how installed copies of 0 learn about and apply updates must not drift
// from what release.yml publishes. Installed copies (and old standalone binaries
// in the field) update by running install.sh from main against a release, so a
// renamed asset or URL here silently strands them.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CANONICAL = "0sec-labs/0security";
const LEGACY = "0sec-labs/0";

export function checkUpdateContract(root) {
  const read = (p) => readFileSync(join(root, p), "utf8");
  const errors = [];
  const release = read(".github/workflows/release.yml");
  const installer = read("install.sh");
  const updater = read("packages/cli/src/utils/update-check.ts");
  const redirects = read("docs/public/_redirects");

  // Every release publishes the npm package as 0security.tgz and the pinned foxguard assets; the staging script
  // fails on a missing one and lists exactly these in checksums.txt, which install.sh verifies everything against.
  const stage = read("scripts/stage-release-assets.sh");
  const platforms = /^PLATFORMS="([^"]+)"/m.exec(stage)?.[1].split(/\s+/) ?? [];
  const assets = ["0security.tgz", ...platforms.map((p) => `foxguard-${p}`)];
  if (platforms.length < 4) errors.push(`stage-release-assets.sh stages ${platforms.length} foxguard platforms, expected 4`);
  if (!release.includes("scripts/stage-release-assets.sh")) errors.push("release.yml must stage assets with scripts/stage-release-assets.sh");
  if (!/sum 0security\.tgz "\$\{fox\[@\]\}" > checksums\.txt/.test(stage)) errors.push("stage-release-assets.sh must write checksums.txt for 0security.tgz and the foxguard assets");
  for (const name of assets) {
    if (!release.includes(`dist-release/${name}\n`)) errors.push(`release.yml does not attest and upload ${name}`);
  }
  if (!installer.includes('ASSET="0security.tgz"')) errors.push("install.sh must install the 0security.tgz release asset");
  // install.sh maps each host to a foxguard asset by exact name; every name it downloads must be published.
  for (const m of installer.matchAll(/(?<!\w)FG_ASSET="([^"$]+)"/g)) {
    if (!assets.includes(m[1])) errors.push(`install.sh downloads ${m[1]}, which release.yml does not publish`);
  }
  for (const name of assets.filter((a) => a.startsWith("foxguard-") && !a.endsWith(".exe"))) {
    if (!installer.includes(`FG_ASSET="${name}"`)) errors.push(`install.sh has no mapping to release asset ${name}`);
  }
  // Pinned older versions (CI templates, the Action, `upgrade --version`) still install: install.sh runs the
  // installer published with a release that has no npm package, after checking it against checksums.txt.
  if (!installer.includes('fetch_or_fail "${RELEASE_BASE_URL}/install.sh"')) errors.push("install.sh must hand a release without 0security.tgz to that release's own install.sh");
  if (!installer.includes(`REPO="${CANONICAL}"`)) errors.push(`install.sh REPO must be ${CANONICAL}`);
  if (!installer.includes("${REPO}/releases/latest/download")) errors.push("install.sh must default to the releases/latest/download URL");
  if (!installer.includes("checksums.txt")) errors.push("install.sh must verify against checksums.txt");

  if (!updater.includes(`const REPO = "${CANONICAL}"`)) errors.push(`update-check.ts REPO must be ${CANONICAL}`);
  if (!updater.includes(`const LEGACY_REPO = "${LEGACY}"`)) errors.push(`update-check.ts must keep the ${LEGACY} fallback slug`);
  if (!/const REPO_ID = \d+/.test(updater)) errors.push("update-check.ts must keep the numeric repository id fallback");
  if (!updater.includes("/releases/download/${normalizedTag}")) errors.push("update-check.ts must pin RELEASE_BASE_URL to /releases/download/<tag>");
  if (!updater.includes("raw.githubusercontent.com/${slug}/main/install.sh")) errors.push("update-check.ts must fetch install.sh from raw.githubusercontent.com");
  if (/https:\/\/github\.com\/0sec-labs\/0(?![\w-])/.test(updater.replace(/LEGACY_REPO = "[^"]+"/, ""))) {
    errors.push("update-check.ts hardcodes the legacy repository slug outside the fallback");
  }
  if (!/^\/install\.sh\s+https:\/\/raw\.githubusercontent\.com\/0sec-labs\/0security\/main\/install\.sh\s+302\s*$/m.test(redirects)) {
    errors.push("docs/public/_redirects must redirect /install.sh to the canonical raw install.sh");
  }
  return errors;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const root = process.argv[2] ?? join(import.meta.dirname, "..");
  const errors = checkUpdateContract(root);
  if (errors.length) {
    for (const e of errors) console.error(`check-update-contract: ${e}`);
    process.exit(1);
  }
  console.log("check-update-contract: ok");
}
