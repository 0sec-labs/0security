#!/usr/bin/env bash
#
# smoke-standalone-binary.sh <binary> — the post-compile smoke of a standalone
# `0` executable. Single source for .github/workflows/release.yml (every native
# runner) and `scripts/ci-local.sh --only standalone-smoke` (one platform, in
# minutes, long before a tag exists).
set -euo pipefail
# Smoke runs are fresh installs by design; they must never count as users.
export DO_NOT_TRACK=1
BIN="$(cd "$(dirname "${1:?usage: smoke-standalone-binary.sh <binary>}")" && pwd)/$(basename "$1")"
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Move the build tree's node_modules away before launch. A compiled executable
# must not depend on a native addon that happens to exist in the checkout used
# to produce it.
smoke_dir="$(mktemp -d)"
dashboard_pid=""
restore() {
  [ -n "$dashboard_pid" ] && { kill "$dashboard_pid" >/dev/null 2>&1 || true; wait "$dashboard_pid" >/dev/null 2>&1 || true; }
  [ -d "$ROOT/node_modules.release-build" ] && mv "$ROOT/node_modules.release-build" "$ROOT/node_modules"
  rm -rf "$smoke_dir"
}
mv node_modules node_modules.release-build
trap restore EXIT
smoke_name=0
case "$BIN" in
  *.exe) smoke_name=0.exe ;;
esac
cp "$BIN" "$smoke_dir/$smoke_name"
# A release binary can be launched from inside any source checkout. Its
# embedded UI must win over an unrelated stale workspace build.
mkdir -p "$smoke_dir/packages/web/dist"
printf '<html><body>stale checkout dashboard</body></html>' > "$smoke_dir/packages/web/dist/index.html"
(
  cd "$smoke_dir"
  "./$smoke_name" --version
  "./$smoke_name" --help | grep -q "AI security agents for code, dependencies"
  # Run the dashboard from the same empty directory. This must use the
  # manifest embedded by bun-compile, not workspace assets.
  "./$smoke_name" --db-path dashboard.db --port 48123 --no-open --ready-json > dashboard.log 2>&1 &
  echo $! > dashboard.pid
)
dashboard_pid="$(cat "$smoke_dir/dashboard.pid")"
(
  cd "$smoke_dir"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const deadline = Date.now() + 30_000; // a cold Windows runner scans a fresh 100 MB executable before it runs
    while (Date.now() < deadline) {
      try {
        if (readFileSync("dashboard.log", "utf8").includes("ZERO_DASHBOARD_READY")) process.exit(0);
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Dashboard did not become ready:\n${readFileSync("dashboard.log", "utf8")}`);
  ' || {
    # Say what the process was doing: an empty log with a live process is a slow or hung start, not a crash.
    echo "--- dashboard.log ($(wc -c < dashboard.log) bytes)"; cat dashboard.log
    echo "--- dashboard pid $dashboard_pid alive: $(kill -0 "$dashboard_pid" 2>/dev/null && echo yes || echo no)"
    { tasklist //FI "IMAGENAME eq 0*" 2>/dev/null || ps -ef 2>/dev/null | grep -F "/0" | head; } | head -20
    exit 1
  }
  node --input-type=module -e '
    const response = await fetch("http://127.0.0.1:48123/findings");
    const html = await response.text();
    if (!response.ok || !html.includes("/assets/")) {
      throw new Error(`Embedded dashboard did not serve its HTML (${response.status}).`);
    }
  '
)
kill "$dashboard_pid" >/dev/null 2>&1 || true; wait "$dashboard_pid" >/dev/null 2>&1 || true; dashboard_pid=""
# node_modules must be back before the remaining smokes (they run repo scripts).
mv node_modules.release-build node_modules
trap 'rm -rf "$smoke_dir"' EXIT

bun scripts/check-host-console-worker-bun.ts "$BIN"
node scripts/smoke-extension-runtime.mjs "$BIN"
node scripts/smoke-web-setup.mjs "$BIN"
node scripts/smoke-folder-access.mjs "$BIN"
node scripts/smoke-scan-autostart.mjs "$BIN"
# Every pi-ai model route must load its provider module inside the artifact (Bedrock shipped without it in v0.48.x).
node scripts/smoke-provider-routes.mjs "$BIN"

# Negative proof for the e2e license test key (#1063): a token signed by the checked-in test key must not be trusted by
# the release artifact, neither for `license status` nor for a paid gate.
E2E_TOKEN="$(node scripts/e2e-license-gates.mjs --print-token)"
license_json="$(ZERO_LICENSE="$E2E_TOKEN" HOME="$smoke_dir" "$BIN" license status --json)"
LICENSE_JSON="$license_json" node --input-type=module -e '
  const v = JSON.parse(process.env.LICENSE_JSON);
  if (v.state !== "invalid" || v.reason !== "unknown-key" || (v.features ?? []).length !== 0) {
    console.error(`FAIL: release binary must reject the e2e test key (invalid/unknown-key), got ${process.env.LICENSE_JSON}`);
    process.exit(1);
  }
'
if ZERO_LICENSE="$E2E_TOKEN" HOME="$smoke_dir" "$BIN" config audit-export --limit 1 >/dev/null 2>&1; then
  echo "FAIL: release binary ran a paid command with the e2e test key"; exit 1
fi
echo "release binary rejects the e2e test key"

echo "standalone smoke passed: $BIN"
