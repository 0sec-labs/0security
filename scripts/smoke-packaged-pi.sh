#!/usr/bin/env bash
# Run the same packaged Pi cases for local release qualification and hosted CI.
set -euo pipefail

binary="$(node -p 'require("node:path").resolve(process.argv[1])' "${1:?usage: smoke-packaged-pi.sh <binary>}")"
test -f "$binary"
export ZERO_SCAN_RELEASE_CLI="$binary"
export ZERO_FIX_REHEARSAL_CLI="$binary"
export ZERO_VERIFY_RELEASE_CLI="$binary"

cases='through the (release|packaged) CLI'
if [[ "$(node -p 'process.platform')" == win32 ]]; then
  cases='(portable patch|bulk Pi patch|attached bulk Pi patch|Pi subdirectory snapshot collision|systemd service|systemd socket) verification|through the packaged CLI'
fi

pnpm --filter @0/cli exec vitest run \
  src/commands/scan-pi-source.test.ts \
  src/commands/__tests__/fix-pi.test.ts \
  src/commands/__tests__/verify-pi.test.ts \
  -t "$cases"
