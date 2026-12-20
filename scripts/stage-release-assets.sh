#!/usr/bin/env bash
# Stage the release assets and write checksums.txt.
#
# Usage: scripts/stage-release-assets.sh <dir>
#
# <dir> holds 0security.tgz (the npm package, written by scripts/npm-pack.mjs --tarball-dir) and the foxguard
# release assets foxguard-<platform> (the 0sec-labs/foxguard release pinned in deploy/foxguard.pin, fetched by
# scripts/fetch-foxguard.sh). The installer and the two scripts the CI templates download are copied in from the
# checkout. checksums.txt lists exactly these files, so one signed and attested manifest verifies everything
# install.sh and the CI templates fetch, and unrelated files in <dir> never enter it.
set -euo pipefail

dir="${1:?usage: stage-release-assets.sh <dir>}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLATFORMS="darwin-arm64 linux-x64 linux-arm64 windows-x64.exe"

if command -v sha256sum >/dev/null 2>&1; then
  sum() { sha256sum "$@"; }
else
  sum() { shasum -a 256 "$@"; }
fi

cd "$dir"
[ -f 0security.tgz ] || { echo "stage-release-assets: missing 0security.tgz in $dir" >&2; exit 1; }
fox=()
for p in $PLATFORMS; do
  [ -f "foxguard-$p" ] || { echo "stage-release-assets: missing foxguard-$p in $dir" >&2; exit 1; }
  fox+=("foxguard-$p")
done
cp "$root/install.sh" "$root/deploy/ci/scripts/0-ci-scan.sh" "$root/deploy/ci/scripts/0-ci-publish.sh" .
sum 0security.tgz "${fox[@]}" > checksums.txt
sum install.sh 0-ci-scan.sh 0-ci-publish.sh >> checksums.txt
