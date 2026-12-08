#!/usr/bin/env bash
# Prove a Linux Foxguard binary starts and scans on the distributions we support:
# `--version` plus a scan of a tiny fixture inside each base image. Fails if any
# image cannot run it. Docker pulls the image for the host architecture, so run
# it on an arm64 runner for the arm64 binary and an x86_64 runner for x64.
#
# Usage: scripts/verify-foxguard-containers.sh <foxguard-binary> [<0-binary>]
# The optional second binary (the compiled `0`) must answer `--version`, report its license state and generate an SBOM offline.
# IMAGES overrides the list (space separated).
set -euo pipefail

bin="${1:?usage: verify-foxguard-containers.sh <foxguard-binary>}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
zero="${2:-}"
[ -f "$bin" ] || { echo "verify-foxguard-containers: no such file: $bin" >&2; exit 2; }
bin="$(cd "$(dirname "$bin")" && pwd)/$(basename "$bin")"
zero_mount=()
if [ -n "$zero" ]; then
  [ -f "$zero" ] || { echo "verify-foxguard-containers: no such file: $zero" >&2; exit 2; }
  zero_mount=(-v "$(cd "$(dirname "$zero")" && pwd)/$(basename "$zero"):/usr/local/bin/0:ro")
fi
fixture="$root/scripts/fixtures/foxguard-smoke"
images="${IMAGES:-ubuntu:22.04 debian:12-slim amazonlinux:2023 ubuntu:24.04}"

failed=""
for image in $images; do
  echo "::group::foxguard in $image"
  # Plain images only: no package install, so the binary gets the base image's libc and nothing else.
  if docker run --rm -v "$bin:/usr/local/bin/foxguard:ro" -v "$fixture:/fixture:ro" ${zero_mount[@]+"${zero_mount[@]}"} "$image" sh -ec '
      . /etc/os-release; echo "$PRETTY_NAME, $(uname -m)"
      foxguard --version
      if [ -x /usr/local/bin/0 ]; then
        0 --version
        # Beyond --version: real offline commands, so a runtime that loads but cannot do work fails too (#1061).
        export HOME=/tmp DO_NOT_TRACK=1
        0 license status --json >/dev/null
        mkdir /tmp/sbom-app && printf "flask==3.0.0\n" > /tmp/sbom-app/requirements.txt
        0 sbom generate /tmp/sbom-app --format cyclonedx --output /tmp/sbom.json
        grep -q "\"pkg:pypi/flask" /tmp/sbom.json || { echo "0 sbom generate wrote no component:"; head -c 600 /tmp/sbom.json; exit 1; }
      fi
      out="$(foxguard /fixture --format sarif 2>/tmp/err)" || rc=$?
      # Findings may exit non-zero; only a scan that ran and reported counts.
      echo "$out" | grep -q "\"ruleId\"" || { echo "scan produced no findings:"; cat /tmp/err; echo "$out" | head -c 600; exit 1; }
      echo "scan ok: $(echo "$out" | grep -o "\"ruleId\"" | wc -l) results"
    '; then
    echo "PASS $image"
  else
    echo "::error::foxguard failed in $image"
    failed="$failed $image"
  fi
  echo "::endgroup::"
done
[ -z "$failed" ] || { echo "foxguard could not run in:$failed" >&2; exit 1; }
echo "foxguard ran in every image: $images"
