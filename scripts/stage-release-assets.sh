#!/usr/bin/env bash
# Stage the release binaries and CI scripts and write checksums.txt.
#
# Usage: scripts/stage-release-assets.sh <dir>
#
# <dir> holds the built binaries named 0-<platform> and the Foxguard scanner
# built from packages/foxguard, named foxguard-<platform>. Each 0 binary is copied, not
# rebuilt, to 0security-<platform> so both names carry identical bytes. The old
# 0-<platform> names stay published because installed copies update through them.
# checksums.txt covers every name in both sets and every foxguard binary, so one
# attested manifest verifies everything the installer fetches. It also covers the
# installer and the two scripts downloaded by the CI templates.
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
old=() new=() fox=()
for p in $PLATFORMS; do
  [ -f "0-$p" ] || { echo "stage-release-assets: missing 0-$p in $dir" >&2; exit 1; }
  cp -f "0-$p" "0security-$p"
  [ -f "foxguard-$p" ] || { echo "stage-release-assets: missing foxguard-$p in $dir" >&2; exit 1; }
  old+=("0-$p")
  fox+=("foxguard-$p")
  new+=("0security-$p")
done
cp "$root/install.sh" "$root/deploy/ci/scripts/0-ci-scan.sh" "$root/deploy/ci/scripts/0-ci-publish.sh" .
sum "${old[@]}" "${new[@]}" "${fox[@]}" > checksums.txt
sum install.sh 0-ci-scan.sh 0-ci-publish.sh >> checksums.txt
