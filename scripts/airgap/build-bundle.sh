#!/usr/bin/env sh
# Build an offline install bundle for 0. Run it on a connected machine, then carry the
# resulting archive into the isolated network.
#
#   scripts/airgap/build-bundle.sh --version 0.50.0 --out ./bundle [--platform linux-x64] [--image] [--chart]
#
# The release must ship 0security.tgz, so it must be newer than v0.49.0. v0.49.0 and older shipped standalone
# binaries and are refused. --image pulls the image for --platform (linux-x64: linux/amd64; linux-arm64 and
# darwin-arm64: linux/arm64).
#
# The bundle holds the release's npm package (0security.tgz), the Foxguard binary for --platform, an npm
# cache with every runtime dependency (npm-cache.tgz, so the isolated side installs with no registry), the
# checksums and signature bundles, optionally the container image and the Helm chart, a MANIFEST.sha256 over
# every file, and install-bundle.sh. The release signature is verified here, on the connected side, before
# anything is packed. Needs Node.js 24 and npm here; the isolated machine needs Node.js 24 and npm too.
set -eu

REPO="0sec-labs/0security"
VERSION=""
OUT=""
PLATFORM="linux-x64"
WITH_IMAGE=0
WITH_CHART=0
ALLOW_UNSIGNED=0
RELEASE_BASE_URL="${RELEASE_BASE_URL:-}"
IMAGE_NAME="${IMAGE_NAME:-ghcr.io/${REPO}}"

fail() { printf '%s\n' "build-bundle: $*" >&2; exit 1; }
usage() {
  printf '%s\n' "usage: build-bundle.sh --version X.Y.Z --out DIR [--platform linux-x64|linux-arm64|darwin-arm64] [--image] [--chart] [--allow-unsigned]" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --platform) PLATFORM="${2:-}"; shift 2 ;;
    --image) WITH_IMAGE=1; shift ;;
    --chart) WITH_CHART=1; shift ;;
    --allow-unsigned) ALLOW_UNSIGNED=1; shift ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done
[ -n "$VERSION" ] && [ -n "$OUT" ] || usage
case "$VERSION" in [0-9]*.[0-9]*.[0-9]*) ;; *) fail "--version must look like 0.50.0" ;; esac
case "$PLATFORM" in linux-x64|linux-arm64|darwin-arm64) ;; *) fail "unsupported --platform $PLATFORM" ;; esac
[ -n "$RELEASE_BASE_URL" ] || RELEASE_BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"

command -v curl >/dev/null 2>&1 || fail "curl is required"
if command -v sha256sum >/dev/null 2>&1; then sha256_file() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then sha256_file() { shasum -a 256 "$1" | awk '{print $1}'; }
else fail "sha256sum or shasum is required"; fi

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
command -v npm >/dev/null 2>&1 || fail "npm is required to collect the dependencies (it comes with Node.js 24)"
NAME="0security.tgz"
FOXGUARD="foxguard-${PLATFORM}"
mkdir -p "$OUT"
[ -z "$(ls -A "$OUT")" ] || fail "$OUT is not empty; choose a new folder"

fetch() { curl --fail --location --silent --show-error --retry 3 "${RELEASE_BASE_URL}/$1" -o "$OUT/$1"; }

printf '%s\n' "Downloading ${NAME}, ${FOXGUARD} and checksums..." >&2
fetch checksums.txt
listed() { awk -v asset="$1" '$2 == asset || $2 == ("*" asset) { print $1; exit }' "$OUT/checksums.txt"; }
[ -n "$(listed "$NAME")" ] || fail "checksums.txt has no entry for ${NAME}; this release predates the npm package (v0.49.0 and older); bundle a later release"
fetch "$NAME"
[ "$(listed "$NAME")" = "$(sha256_file "$OUT/$NAME")" ] || fail "checksum mismatch for ${NAME}"
if [ -n "$(listed "$FOXGUARD")" ]; then
  fetch "$FOXGUARD"
  [ "$(listed "$FOXGUARD")" = "$(sha256_file "$OUT/$FOXGUARD")" ] || fail "checksum mismatch for ${FOXGUARD}"
else
  printf '%s\n' "This release lists no ${FOXGUARD}; the bundle installs 0security without Foxguard." >&2
fi
printf '%s\n' "Checksums verified." >&2

IDENTITY="^https://github\\.com/${REPO}/\\.github/workflows/release\\.yml@refs/(tags/v[0-9].*|heads/main)\$"
ISSUER="https://token.actions.githubusercontent.com"
if [ "$ALLOW_UNSIGNED" = 1 ]; then
  printf '%s\n' "Skipping the signature check (--allow-unsigned)." >&2
else
  command -v cosign >/dev/null 2>&1 || fail "cosign is required to verify the signature (or pass --allow-unsigned)"
  fetch checksums.txt.sigstore.json || fail "this release has no signature bundle (or pass --allow-unsigned)"
  cosign verify-blob --bundle "$OUT/checksums.txt.sigstore.json" \
    --certificate-identity-regexp "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "$OUT/checksums.txt" >/dev/null 2>&1 \
    || fail "the checksums.txt signature did not verify"
  printf '%s\n' "Signature verified." >&2
fi

# Fill a private npm cache with the package's runtime dependencies. install-bundle.sh installs from it with
# --offline. --ignore-scripts: nothing from the dependencies runs here. The cache is keyed by registry URL, so
# both sides name the public registry explicitly.
printf '%s\n' "Collecting the npm dependencies..." >&2
deps="$(mktemp -d "${TMPDIR:-/tmp}/0-airgap.XXXXXX")"
trap 'rm -rf "$deps"' EXIT HUP INT TERM
npm install --global --prefix "$deps/prefix" --cache "$deps/npm-cache" --registry https://registry.npmjs.org/ --omit=optional --omit=dev --ignore-scripts \
  --no-audit --no-fund --loglevel=error "$OUT/$NAME" >&2 || fail "npm could not install ${NAME} to collect its dependencies"
tar czf "$OUT/npm-cache.tgz" -C "$deps" npm-cache

if [ "$WITH_IMAGE" = 1 ]; then
  command -v docker >/dev/null 2>&1 || fail "docker is required for --image"
  IMAGE="${IMAGE_NAME}:v${VERSION}"
  if [ "$ALLOW_UNSIGNED" != 1 ]; then
    cosign verify "$IMAGE" \
      --certificate-identity-regexp "^https://github\\.com/${REPO}/\\.github/workflows/docker-publish\\.yml@refs/heads/main\$" \
      --certificate-oidc-issuer "$ISSUER" >/dev/null 2>&1 || fail "the image signature did not verify"
    printf '%s\n' "Image signature verified." >&2
  fi
  # The image for the platform the bundle installs on: x64 hosts run linux/amd64, arm64 hosts (and a Mac's
  # container runtime) run linux/arm64.
  case "$PLATFORM" in linux-x64) IMAGE_PLATFORM="linux/amd64" ;; *) IMAGE_PLATFORM="linux/arm64" ;; esac
  docker pull --platform "$IMAGE_PLATFORM" "$IMAGE" >&2
  docker save "$IMAGE" | gzip > "$OUT/image.tar.gz"
  printf '%s\n' "$IMAGE" > "$OUT/image.ref"
fi

if [ "$WITH_CHART" = 1 ]; then
  [ -d "$ROOT/deploy/helm/zero" ] || fail "deploy/helm/zero not found next to this script"
  tar czf "$OUT/zero-chart.tgz" -C "$ROOT/deploy/helm" zero
fi

cp "$HERE/install-bundle.sh" "$OUT/install-bundle.sh"
printf '%s\n' "$VERSION" > "$OUT/VERSION"

# One manifest over every file except itself. install-bundle.sh checks it before it installs.
# shellcheck disable=SC2094  # MANIFEST.sha256 is skipped inside the loop
( cd "$OUT" && for f in *; do
    [ "$f" = MANIFEST.sha256 ] && continue
    printf '%s  %s\n' "$(sha256_file "$f")" "$f"
  done > MANIFEST.sha256 )

printf '%s\n' "Bundle ready in $OUT. Archive it, record the SHA-256 of the archive, and carry it in." >&2
