#!/bin/sh
# A real binary/scanner scan in the built image against a synthetic local PR. No public writes.
# Requires Docker. Default is scanner-only, with no model request. Add --model only with an approved spend cap.
set -eu
[ "$#" -ge 1 ] && [ "$#" -le 2 ] || { echo 'usage: qualify-pipe.sh IMAGE [--model]' >&2; exit 2; }
image="$1"
[ -z "${QUALIFICATION_ARTIFACTS:-}" ] || [ ! -e "$QUALIFICATION_ARTIFACTS" ] || { echo 'QUALIFICATION_ARTIFACTS already exists' >&2; exit 2; }
prepass=1
if [ "${2:-}" = --model ]; then
  [ -n "${OPENAI_API_KEY:-}" ] || { echo 'set OPENAI_API_KEY for the actual model scan' >&2; exit 2; }
  prepass=0
elif [ -n "${2:-}" ]; then echo 'unknown qualification option' >&2; exit 2; fi
root="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
mkdir -p "$root/tmp"
temp="$(mktemp -d "$root/tmp/0-pipe-qualification.XXXXXX")"
trap 'rm -rf "$temp"' EXIT HUP INT TERM
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=Qualification GIT_AUTHOR_EMAIL=qualification@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
git init -q --bare "$temp/origin"
git clone -q "$temp/origin" "$temp/work"
cd "$temp/work"
git config remote.origin.url ../origin
git checkout -q -b main
printf '%s\n' 'Synthetic qualification repository; no application code is executed.' > README.md
git add README.md && git -c commit.gpgsign=false commit -q -m base
git push -q origin main
git checkout -q -b security-qualification
printf '%s\n' "const http = require('http');" "http.createServer((req,res) => { const expression = new URL(req.url, 'http://localhost').searchParams.get('expression'); res.end(String(eval(expression))); }).listen(3000);" > server.js
git add server.js && git -c commit.gpgsign=false commit -q -m 'synthetic unsafe expression evaluation'
# Mount the clone where Bitbucket Pipelines puts it. Ancestor folders named "build" once made a scanner skip every file.
clone=/opt/atlassian/pipelines/agent/build
mounts="-v $temp/work:$clone -v $temp/origin:/opt/atlassian/pipelines/agent/origin:ro -w $clone -e BITBUCKET_CLONE_DIR=$clone"
if [ "$prepass" -eq 1 ]; then
  # shellcheck disable=SC2086
  docker run --rm $mounts -e ZEROCI_PREPASS_ONLY=1 -e ZEROCI_BASE_BRANCH=main "$image"
else
  # shellcheck disable=SC2086
  docker run --rm $mounts -e OPENAI_API_KEY -e ZEROCI_BASE_BRANCH=main -e ZEROCI_BUDGET=1 "$image"
fi
[ -s .zero-ci/scan.json ] && [ -s .zero-ci/scan.commit ] && [ -s .zero-ci/scan.exit ]
# A scan that could not run (for example a scanner that does not start in the image) also writes these files, so read the result.
if [ "$prepass" -eq 1 ]; then
  grep -q '"status": "prepass_only"' .zero-ci/scan.json || { echo 'the scanner-only scan did not complete; see .zero-ci/scan.json' >&2; exit 1; }
  grep -Eq '"total": [1-9]' .zero-ci/scan.json || { echo 'the scanner found nothing in the synthetic unsafe file' >&2; exit 1; }
fi
# Publish mode without a token exercises isolation and recorded exit propagation, without contacting Bitbucket.
code=0
# shellcheck disable=SC2086
docker run --rm $mounts -e MODE=publish "$image" || code=$?
case "$code" in 0|1) ;; *) echo "publisher exited $code" >&2; exit "$code" ;; esac
if [ -n "${QUALIFICATION_ARTIFACTS:-}" ]; then
  mkdir -p "$QUALIFICATION_ARTIFACTS"
  cp .zero-ci/scan.json .zero-ci/scan.exit .zero-ci/scan.commit "$QUALIFICATION_ARTIFACTS/"
fi
printf '%s\n' 'Image scan and isolated publish execution completed. Live Code Insights qualification remains separate.'
