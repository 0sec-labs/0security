#!/usr/bin/env bash
#
# ci-changed.sh [base-ref] — decide which verify groups a change can affect.
# Prints KEY=true|false lines (GITHUB_OUTPUT format):
#   code     dashboard/browser/smoke/unit groups
#   engine   engine suite
#   docs     docs site build (and, on main, deploy)
#   docker   Docker image + server-mode smoke
#   deps     dependency manifests changed (advisory audit)
#   rust     packages/foxguard (crate, Cargo workspace, toolchain pin) changed (Foxguard tests)
#   glibc    the Linux release build or its glibc guards changed (Linux glibc baseline job)
#   installer install.sh or its test changed (installer test job)
#   netns    the sandbox / egress-netns code or its tests changed (live Linux namespace job)
#   redsandbox the red-team agent sandbox, honeypot broker or the commands that start agents changed (hostile-agent job)
#
# Safe by construction: on tags, for new branches (no base), when the
# diff cannot be computed, or when the workflow itself changed, everything runs.
# A skipped group still reports success so the aggregate `verify` job stays the
# single required check.
set -uo pipefail
BASE="${1:-}"
KEYS="code engine docs docker deps rust glibc installer netns windows redsandbox"
all() { for k in $KEYS; do printf '%s=true\n' "$k"; done; exit 0; }
case "${GITHUB_REF:-}" in refs/tags/*) all ;; esac
# On main the caller passes the last green Main sha as the base.
[ -n "$BASE" ] && ! [[ "$BASE" =~ ^0+$ ]] || BASE="$(git merge-base HEAD origin/main 2>/dev/null || true)"
[ -n "$BASE" ] || all
files="$(git diff --name-only "$BASE" HEAD 2>/dev/null)" || all
[ -n "$files" ] || all
for k in $KEYS; do eval "$k=false"; done
while IFS= read -r f; do
  case "$f" in
    .github/workflows/main.yml|scripts/ci-changed.sh) all ;;
  esac
  case "$f" in
    docs/*|*.md|LICENSE*) ;;                       # docs only: no test group
    packages/foxguard/*) ;;                                        # Rust only: the rust group, not the TypeScript groups
    packages/web/*) code=true ;;                                   # dashboard: engine suite cannot see it
    *) code=true; engine=true ;;                                   # engine, cli, root, scripts, workflows: everything
  esac
  case "$f" in
    # The code-index tools run the real `foxguard graph` binary in the engine suite (foxguard-java.test.ts).
    packages/foxguard/src/graph/*|packages/foxguard/src/cli.rs|packages/foxguard/src/main.rs|packages/foxguard/tests/fixtures/java_graph_app/*) engine=true ;;
  esac
  case "$f" in
    docs/*|README.md|packages/cli/*|packages/engine/*|scripts/check-docs-site.mjs|scripts/sync-cli-docs.mjs|scripts/check-docs-commands*|package.json|pnpm-lock.yaml) docs=true ;;
  esac
  case "$f" in
    packages/foxguard/*) docker=true ;;  # the image builds Foxguard from source
    deploy/docker/*|scripts/smoke-server-mode.mjs|deploy/compose/*|packages/cli/src/web/server-mode*|packages/cli/src/web/dashboard-http.ts|packages/cli/src/commands/dashboard.ts) docker=true ;;
  esac
  case "$f" in
    packages/foxguard/*|scripts/ensure-rust.sh|scripts/build-foxguard.sh) rust=true ;;
  esac
  case "$f" in
    # Everything that can move the glibc floor of the Linux build: the crate's dependency and toolchain inputs,
    # the build and guard scripts, the release workflow (Bun pin included).
    packages/foxguard/Cargo.toml|packages/foxguard/Cargo.lock|packages/foxguard/rust-toolchain.toml|packages/foxguard/build.rs|scripts/build-foxguard-linux-compat.sh|scripts/check-glibc-baseline.sh|scripts/verify-foxguard-containers.sh|scripts/ensure-rust.sh|scripts/bun-compile.sh|.github/workflows/release.yml) glibc=true ;;
  esac
  case "$f" in
    install.sh|scripts/install-script.test.mjs) installer=true ;;
  esac
  case "$f" in
    packages/engine/src/sandbox/*|packages/engine/src/plugins/extensions/*|scripts/ci-netns-live.sh) netns=true ;;
  esac
  case "$f" in
    packages/engine/src/sandbox/windows.ts|packages/engine/src/sandbox/backend.ts|packages/engine/src/sandbox/policy.ts|packages/engine/src/plugins/extensions/__tests__/windows-sandbox.test.ts|packages/engine/src/plugins/extensions/__tests__/sandbox.test.ts|packages/cli/src/web/github-webhook.test.ts|packages/engine/src/sandbox/__tests__/*|packages/engine/src/redteam/script-worker/*) windows=true ;;
  esac
  case "$f" in
    packages/engine/src/sandbox/*|packages/engine/src/redteam/honeypot*|packages/cli/src/commands/redteam-isolation.ts|packages/cli/src/commands/redteam-run.ts|packages/cli/src/commands/redteam-attack.ts|packages/cli/src/commands/redteam-config-run.ts|packages/cli/src/commands/eval.ts|packages/cli/src/commands/__tests__/redteam-hostile.live.test.ts) redsandbox=true ;;
  esac
  case "$f" in
    package.json|packages/*/package.json|pnpm-lock.yaml|pnpm-workspace.yaml) deps=true ;;
  esac
done <<< "$files"
for k in $KEYS; do printf '%s=%s\n' "$k" "${!k}"; done
