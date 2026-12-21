#!/usr/bin/env bash
# Run the same packaged Pi cases for local release qualification and hosted CI.
set -euo pipefail

binary="$(node -p 'require("node:path").resolve(process.argv[1])' "${1:?usage: smoke-packaged-pi.sh <installed 0security command>}")"
test -f "$binary"
export ZERO_SCAN_RELEASE_CLI="$binary"
export ZERO_FIX_REHEARSAL_CLI="$binary"
export ZERO_VERIFY_RELEASE_CLI="$binary"

# Exercise Azure identity fixtures on every release runner without cloud credentials.
pnpm --filter @0/engine exec vitest run \
  src/runtime/providers/azure-entra.test.ts \
  src/runtime/pi/provider-routes.test.ts

# Check defensive scheduler contracts with synthetic provider turns.
pnpm --filter @0/engine exec vitest run \
  src/agent/native-loop.test.ts \
  src/console/turn-engine.test.ts \
  -t 'records cancellation before dispatch in a defensive round|stops a defensive worker before an invalid provider tool ID|rejects invalid calls before dispatch in a general Pi review|retains an approved Pi web search result across console restore|stops the Pi history scheduler at the host'

cases='through the (release|packaged) CLI'
platform="$(node -p 'process.platform')"
if [[ "$platform" == win32 ]]; then
  pnpm --filter @0/engine exec vitest run src/agent/tools/bash-background.test.ts
  cases='(portable patch|bulk Pi patch|attached bulk Pi patch|Pi subdirectory snapshot collision|systemd service|systemd socket) verification|through the packaged CLI'
fi

pnpm --filter @0/cli exec vitest run \
  src/commands/scan-pi-source.test.ts \
  src/commands/__tests__/fix-pi.test.ts \
  src/commands/__tests__/verify-pi.test.ts \
  -t "$cases"

# Verify attached admission, ledger settlement, and recovery with simulated provider responses.
pnpm --filter @0/cli exec vitest run src/web/console-source-review.test.ts \
  -t 'checks Azure Chat source review|admits bounded Chat Completions only for the qualified route|retains a metered coverage gap|returns the retained report after a connection loss'

pnpm --filter @0/cli exec vitest run src/commands/__tests__/scan.test.ts src/commands/scan-remote-source.test.ts \
  -t 'unmirrored unattested review|revision-bound engine-only Pi passes|validates attached coverage'

if [[ "$platform" == darwin && "$(node -p 'process.arch')" == arm64 ]]; then
  pnpm --filter @0/engine exec vitest run src/runtime/smolvm-darwin.test.ts
  pnpm --filter @0/cli exec vitest run src/workbench-assets.test.ts src/workbench-pinned-source.test.ts
fi
