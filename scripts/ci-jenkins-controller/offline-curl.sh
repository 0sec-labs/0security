#!/bin/sh
# Offline stand-in for curl in the controller test. Requests for the pinned release (raw files at the tag and release
# assets) are answered from /fixtures/mirror; every other request goes to the real curl.
url=""
out=""
prev=""
for arg do
  case "$prev" in -o|--output) out="$arg" ;; esac
  case "$arg" in
    https://raw.githubusercontent.com/0sec-labs/0security/*|https://github.com/0sec-labs/0security/releases/download/*) url="$arg" ;;
  esac
  prev="$arg"
done
[ -n "$url" ] || exec /usr/bin/curl "$@"
case "$url" in
  https://raw.githubusercontent.com/*) file="/fixtures/mirror/raw/${url#https://raw.githubusercontent.com/0sec-labs/0security/}" ;;
  *) file="/fixtures/mirror/releases/${url#https://github.com/0sec-labs/0security/releases/download/}" ;;
esac
case "$file" in *..*) echo "curl: (22) refused $url" >&2; exit 22 ;; esac
printf '%s\n' "$url" >> /tmp/offline-curl.log
[ -f "$file" ] || { echo "curl: (22) The requested URL returned error: 404 ($url)" >&2; exit 22; }
if [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi
