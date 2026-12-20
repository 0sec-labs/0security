#!/usr/bin/env bash
#
# smoke-installed-cli.sh <cli> — the release smoke of an installed 0security: the `0security` command that
# install.sh writes (or the npm package's bin/0.js). .github/workflows/release.yml runs it on the package it is
# about to publish, installed from the staged release assets.
set -euo pipefail
# Smoke runs are fresh installs by design; they must never count as users.
export DO_NOT_TRACK=1
CLI="$(cd "$(dirname "${1:?usage: smoke-installed-cli.sh <cli>}")" && pwd)/$(basename "$1")"
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
run() { case "$CLI" in *.js) node "$CLI" "$@" ;; *) "$CLI" "$@" ;; esac; }

smoke_dir="$(mktemp -d)"
dashboard_pid=""
cleanup() {
  [ -n "$dashboard_pid" ] && { kill "$dashboard_pid" >/dev/null 2>&1 || true; wait "$dashboard_pid" >/dev/null 2>&1 || true; }
  rm -rf "$smoke_dir"
}
trap cleanup EXIT

# An installed 0security can be started from inside any source checkout. Its packaged
# console must win over an unrelated stale workspace build.
mkdir -p "$smoke_dir/packages/web/dist"
printf '<html><body>stale checkout dashboard</body></html>' > "$smoke_dir/packages/web/dist/index.html"
(
  cd "$smoke_dir"
  run --version
  run --help | grep -q "AI security agents for code, dependencies"
  run --db-path dashboard.db --port 48123 --no-open --ready-json > dashboard.log 2>&1 &
  echo $! > dashboard.pid
)
dashboard_pid="$(cat "$smoke_dir/dashboard.pid")"
(
  cd "$smoke_dir"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const deadline = Date.now() + 30_000;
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
    exit 1
  }
  node --input-type=module -e '
    const response = await fetch("http://127.0.0.1:48123/findings");
    const html = await response.text();
    if (!response.ok || !html.includes("/assets/") || html.includes("stale checkout dashboard")) {
      throw new Error(`The packaged console did not serve its HTML (${response.status}).`);
    }
  '
)
kill "$dashboard_pid" >/dev/null 2>&1 || true; wait "$dashboard_pid" >/dev/null 2>&1 || true; dashboard_pid=""

node scripts/smoke-extension-runtime.mjs "$CLI"
node scripts/smoke-web-setup.mjs "$CLI"
node scripts/smoke-folder-access.mjs "$CLI"
node scripts/smoke-scan-autostart.mjs "$CLI"
# Every pi-ai model route must load its provider module inside the package (Bedrock shipped without it in v0.48.x).
node scripts/smoke-provider-routes.mjs "$CLI"

# Negative proof for the e2e license test key (#1063): a token signed by the checked-in test key must not be trusted by
# the release build, neither for `license status` nor for a paid gate.
E2E_TOKEN="$(node scripts/e2e-license-gates.mjs --print-token)"
license_json="$(ZERO_LICENSE="$E2E_TOKEN" HOME="$smoke_dir" run license status --json)"
LICENSE_JSON="$license_json" node --input-type=module -e '
  const v = JSON.parse(process.env.LICENSE_JSON);
  if (v.state !== "invalid" || v.reason !== "unknown-key" || (v.features ?? []).length !== 0) {
    console.error(`FAIL: the release build must reject the e2e test key (invalid/unknown-key), got ${process.env.LICENSE_JSON}`);
    process.exit(1);
  }
'
if ZERO_LICENSE="$E2E_TOKEN" HOME="$smoke_dir" run config audit-export --limit 1 >/dev/null 2>&1; then
  echo "FAIL: the release build ran a paid command with the e2e test key"; exit 1
fi
echo "release build rejects the e2e test key"

echo "installed CLI smoke passed: $CLI"
