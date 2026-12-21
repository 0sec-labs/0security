#!/usr/bin/env sh
# Install 0 from an offline bundle. Needs no network: it checks the bundle against its
# MANIFEST.sha256, installs the npm package from the bundled npm cache, puts Foxguard next to it
# and loads the container image if one is included. Needs Node.js 24 and npm.
#
#   sh install-bundle.sh [--no-image]
#
# Compare the SHA-256 of the whole archive with the value you recorded when you built it.
# The manifest only proves the files match each other.
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="${INSTALL_DIR:-${HOME}/.0/bin}"
LOAD_IMAGE=1

fail() { printf '%s\n' "install-bundle: $*" >&2; exit 1; }
for arg in "$@"; do
  case "$arg" in
    --no-image) LOAD_IMAGE=0 ;;
    *) fail "unknown option $arg" ;;
  esac
done

if command -v sha256sum >/dev/null 2>&1; then sha256_file() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then sha256_file() { shasum -a 256 "$1" | awk '{print $1}'; }
else fail "sha256sum or shasum is required"; fi

[ -f "$HERE/MANIFEST.sha256" ] || fail "MANIFEST.sha256 is missing"
[ -f "$HERE/0security.tgz" ] || fail "0security.tgz is missing"
[ -f "$HERE/npm-cache.tgz" ] || fail "npm-cache.tgz is missing"

printf '%s\n' "Checking the bundle..." >&2
listed=0
while read -r digest name; do
  [ -n "$name" ] || continue
  case "$name" in */*|..*) fail "manifest names a path outside the bundle: $name" ;; esac
  [ -f "$HERE/$name" ] || fail "missing file $name"
  [ "$digest" = "$(sha256_file "$HERE/$name")" ] || fail "checksum mismatch for $name; refusing to install"
  listed=$((listed + 1))
done < "$HERE/MANIFEST.sha256"
[ "$listed" -gt 0 ] || fail "the manifest is empty"
for f in "$HERE"/*; do
  base="$(basename "$f")"
  [ "$base" = "MANIFEST.sha256" ] && continue
  grep -q "  ${base}\$" "$HERE/MANIFEST.sha256" || fail "$base is not in the manifest"
done
printf '%s\n' "All ${listed} files match the manifest." >&2

command -v node >/dev/null 2>&1 || fail "Node.js 24 or newer is required"
node_version="$(node -p 'process.versions.node' 2>/dev/null || true)"
case "${node_version%%.*}" in
  ''|*[!0-9]*) node_major=0 ;;
  *) node_major="${node_version%%.*}" ;;
esac
[ "$node_major" -ge 24 ] || fail "Node.js 24 or newer is required, found ${node_version:-an unknown version}"
command -v npm >/dev/null 2>&1 || fail "npm is required (it comes with Node.js)"

mkdir -p "$INSTALL_DIR"
work="$(mktemp -d "${TMPDIR:-/tmp}/0-bundle.XXXXXX")"
stage=""
trap 'rm -rf "$work" ${stage:+"$stage"}' EXIT HUP INT TERM
gzip -dc "$HERE/npm-cache.tgz" | (cd "$work" && tar xf -)

# --offline: npm reads every dependency from the bundled cache and never contacts a registry. The registry named
# here only selects the cache entries build-bundle.sh wrote.
printf '%s\n' "Installing 0security with npm (offline)..." >&2
stage="$(mktemp -d "${INSTALL_DIR}/.0security.new.XXXXXX")"
npm install --global --prefix "$stage" --offline --cache "$work/npm-cache" --registry https://registry.npmjs.org/ --omit=optional --omit=dev \
  --ignore-scripts --no-audit --no-fund --loglevel=error "$HERE/0security.tgz" >&2 \
  || fail "npm could not install 0security.tgz from the bundled cache"
[ -f "$stage/lib/node_modules/0security/bin/0.js" ] || fail "npm did not install the 0security package"
rm -rf "${INSTALL_DIR}/.0security"
mv "$stage" "${INSTALL_DIR}/.0security"
stage=""

for f in "$HERE"/foxguard-*; do
  [ -f "$f" ] || continue
  cp "$f" "${INSTALL_DIR}/.foxguard.new.$$"
  chmod 755 "${INSTALL_DIR}/.foxguard.new.$$"
  mv -f "${INSTALL_DIR}/.foxguard.new.$$" "${INSTALL_DIR}/foxguard"
  printf '%s\n' "Installed ${INSTALL_DIR}/foxguard." >&2
done

# The same wrapper the install script writes: it runs the package on Node.js and points it at the Foxguard
# installed next to it.
quoted_install_dir="$(printf '%s' "$INSTALL_DIR" | sed "s/'/'\\\\''/g")"
quoted_node="$(command -v node | sed "s/'/'\\\\''/g")"
cat > "${INSTALL_DIR}/.0security.wrapper.$$" <<WRAPPER
#!/bin/sh
# 0security, installed from an offline bundle. To update it, build and install a newer bundle; it never updates itself.
ZERO_INSTALL_METHOD=bundle
ZERO_INSTALL_DIR='${quoted_install_dir}'
export ZERO_INSTALL_METHOD ZERO_INSTALL_DIR
if [ -z "\${ZERO_FOXGUARD_PATH:-}" ] && [ -x "\$ZERO_INSTALL_DIR/foxguard" ]; then
  ZERO_FOXGUARD_PATH="\$ZERO_INSTALL_DIR/foxguard"
  export ZERO_FOXGUARD_PATH
fi
node_bin='${quoted_node}'
[ -x "\$node_bin" ] || node_bin=node
exec "\$node_bin" "\$ZERO_INSTALL_DIR/.0security/lib/node_modules/0security/bin/0.js" "\$@"
WRAPPER
chmod 755 "${INSTALL_DIR}/.0security.wrapper.$$"
mv -f "${INSTALL_DIR}/.0security.wrapper.$$" "${INSTALL_DIR}/0security"
ln -sf 0security "${INSTALL_DIR}/0"
printf '%s\n' "Installed ${INSTALL_DIR}/0security (and the 0 alias)." >&2

if [ "$LOAD_IMAGE" = 1 ] && [ -f "$HERE/image.tar.gz" ]; then
  runtime=""
  for candidate in docker podman; do command -v "$candidate" >/dev/null 2>&1 && { runtime="$candidate"; break; }; done
  if [ -n "$runtime" ]; then
    gzip -dc "$HERE/image.tar.gz" | "$runtime" load >&2
    printf '%s\n' "Loaded the image $(cat "$HERE/image.ref" 2>/dev/null || echo "") with $runtime." >&2
  else
    printf '%s\n' "No docker or podman found. Load image.tar.gz into your registry or runtime yourself." >&2
  fi
fi

printf '%s\n' "Next: point 0 at your in-network model endpoint. Set DO_NOT_TRACK=1 to turn off telemetry and update checks, and firewall the network for a true air gap." >&2
