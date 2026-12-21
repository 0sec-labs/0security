#!/bin/sh
# Run scripts/ci-packaging-jenkins.test.groovy (the shared library's control flow under a Jenkins step harness) with a
# pinned Apache Groovy jar from Maven Central, checked against its SHA-256. Needs Java 17 or newer and curl.
# The jar is cached in ZERO_GROOVY_CACHE (default: ${XDG_CACHE_HOME:-$HOME/.cache}/0security-ci).
# Run: pnpm test:ci-jenkins-groovy
set -eu
GROOVY_VERSION=4.0.33
GROOVY_SHA256=5240a9151289115e4d447d6b6d4cb9ac8a9fc6374e079714dfeeffda42323be8
root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
command -v java >/dev/null 2>&1 || { echo "ci-packaging-jenkins-groovy: java is required" >&2; exit 1; }
cache="${ZERO_GROOVY_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/0security-ci}"
jar="$cache/groovy-$GROOVY_VERSION.jar"
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
if [ ! -f "$jar" ] || [ "$(sha "$jar")" != "$GROOVY_SHA256" ]; then
  mkdir -p "$cache"
  curl -fsSL --retry 6 --retry-delay 10 --retry-all-errors -o "$jar.part" "https://repo1.maven.org/maven2/org/apache/groovy/groovy/$GROOVY_VERSION/groovy-$GROOVY_VERSION.jar"
  [ "$(sha "$jar.part")" = "$GROOVY_SHA256" ] || { rm -f "$jar.part"; echo "ci-packaging-jenkins-groovy: checksum mismatch for groovy-$GROOVY_VERSION.jar" >&2; exit 1; }
  mv -f "$jar.part" "$jar"
fi
exec java -cp "$jar" groovy.ui.GroovyMain "$root/scripts/ci-packaging-jenkins.test.groovy" "$root"
