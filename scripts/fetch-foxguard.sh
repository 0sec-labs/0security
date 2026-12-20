#!/usr/bin/env bash
# Fetch the pinned Foxguard release assets and verify each against the SHA-256 in deploy/foxguard.pin.
# Foxguard is built and released in its own repository (0sec-labs/foxguard); this repository never compiles it.
#
# Usage:
#   scripts/fetch-foxguard.sh --status                    prints "unpinned" or "pinned <tag>"; fails on a malformed pin
#   scripts/fetch-foxguard.sh <dest-dir> <asset>...       e.g. foxguard-linux-x64 foxguard-darwin-arm64
#
# Exit codes: 0 ok, 2 usage or malformed pin, 3 nothing is pinned, 1 download or checksum failure.
# A checksum is never skipped: an asset with no pin line, a missing download or a mismatch fails.
#
# Environment (all optional):
#   FOXGUARD_PIN_FILE     pin file (default deploy/foxguard.pin)
#   FOXGUARD_REPO         the GitHub repository that publishes the releases (default 0sec-labs/foxguard)
#   FOXGUARD_BASE_URL     where the assets live (default the GitHub release of the pinned tag); file:// works
#   FOXGUARD_CACHE_DIR    offline cache: <dir>/<tag>/<asset> is used when its checksum matches, and filled after a download
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pin_file="${FOXGUARD_PIN_FILE:-$root/deploy/foxguard.pin}"
repo="${FOXGUARD_REPO:-0sec-labs/foxguard}"

fail() { echo "fetch-foxguard: $*" >&2; exit "${2:-1}"; }

if command -v sha256sum >/dev/null 2>&1; then
  sha256_file() { sha256sum "$1" | awk '{print $1}'; }
else
  sha256_file() { shasum -a 256 "$1" | awk '{print $1}'; }
fi

[ -f "$pin_file" ] || fail "no pin file at $pin_file" 2

tag=""; tag_lines=0; seen_assets=" "
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  case "$line" in ''|'#'*) continue ;; esac
  read -r -a w <<< "$line"
  case "${w[0]}" in
    tag) [ ${#w[@]} -eq 2 ] || fail "malformed tag line: $line" 2; tag="${w[1]}"; tag_lines=$((tag_lines + 1)) ;;
    sha256)
      [ ${#w[@]} -eq 3 ] || fail "malformed sha256 line: $line" 2
      printf '%s' "${w[1]}" | grep -Eq '^[0-9a-f]{64}$' || fail "not a lowercase SHA-256: ${w[1]}" 2
      printf '%s' "${w[2]}" | grep -Eq '^foxguard-[A-Za-z0-9._-]+$' || fail "not a foxguard asset name: ${w[2]}" 2
      case "$seen_assets" in *" ${w[2]} "*) fail "duplicate sha256 for ${w[2]}" 2 ;; esac
      seen_assets+="${w[2]} " ;;
    *) fail "unknown pin line: $line" 2 ;;
  esac
done < "$pin_file"
[ "$tag_lines" -eq 1 ] || fail "the pin file needs exactly one tag line" 2
if [ "$tag" != none ]; then
  printf '%s' "$tag" | grep -Eq '^foxguard-v[0-9]+\.[0-9]+\.[0-9]+$' || fail "tag must be foxguard-vX.Y.Z or none, found $tag" 2
fi

if [ "${1:-}" = "--status" ]; then
  if [ "$tag" = none ]; then echo unpinned; else echo "pinned $tag"; fi
  exit 0
fi

dest="${1:?usage: fetch-foxguard.sh <dest-dir> <asset>...}"; shift
[ $# -gt 0 ] || fail "name at least one asset" 2
[ "$tag" != none ] || fail "no Foxguard release is pinned in $pin_file. Fill in the tag and sha256 lines of a published https://github.com/$repo release (see the comment in that file)." 3

base="${FOXGUARD_BASE_URL:-https://github.com/$repo/releases/download/$tag}"
mkdir -p "$dest"
for asset in "$@"; do
  printf '%s' "$asset" | grep -Eq '^foxguard-[A-Za-z0-9._-]+$' || fail "not a foxguard asset name: $asset" 2
  expected="$(awk -v a="$asset" '{ sub(/\r$/, ""); if ($1 == "sha256" && $3 == a) { print $2; exit } }' "$pin_file")"
  [ -n "$expected" ] || fail "$pin_file has no sha256 for $asset"
  tmp="$(mktemp "$dest/.$asset.XXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  cached="${FOXGUARD_CACHE_DIR:+$FOXGUARD_CACHE_DIR/$tag/$asset}"
  if [ -n "$cached" ] && [ -f "$cached" ] && [ "$(sha256_file "$cached")" = "$expected" ]; then
    cp "$cached" "$tmp"
    echo "fetch-foxguard: $asset from the cache" >&2
  else
    curl --fail --location --silent --show-error --retry 3 "$base/$asset" -o "$tmp" || fail "download of $base/$asset failed"
    [ "$(sha256_file "$tmp")" = "$expected" ] || fail "checksum mismatch for $asset (pinned $expected, got $(sha256_file "$tmp"))"
    if [ -n "$cached" ]; then mkdir -p "$(dirname "$cached")"; cp "$tmp" "$cached"; fi
    echo "fetch-foxguard: $asset downloaded, checksum verified" >&2
  fi
  chmod 755 "$tmp"
  mv -f "$tmp" "$dest/$asset"
  trap - EXIT
done
