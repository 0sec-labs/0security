#!/usr/bin/env bash
# Fail when a Linux binary needs a glibc newer than the supported baseline, or a
# shared library that a minimal image does not ship. Reads the ELF dynamic
# symbol table and NEEDED list; does not run the binary.
#
# For bun-compiled binaries with an appended payload, strips the trailing payload
# past the ELF section/program headers into a temporary file before invoking objdump.
#
# Usage: scripts/check-glibc-baseline.sh <binary>...   (MAX_GLIBC overrides 2.34, ALLOW_STDCXX=1 for bun)
# 2.34 is Amazon Linux 2023, the oldest supported baseline.
set -euo pipefail

max="${MAX_GLIBC:-2.34}"
allow_stdcxx="${ALLOW_STDCXX:-0}"
[ "$#" -gt 0 ] || { echo "usage: check-glibc-baseline.sh <binary>..." >&2; exit 2; }
command -v objdump >/dev/null 2>&1 || { echo "check-glibc-baseline: objdump (binutils) is required" >&2; exit 2; }
# Only core system libraries; anything else would be missing on a slim image.
allowed='^(libc\.so\.6|libm\.so\.6|libdl\.so\.2|libpthread\.so\.0|librt\.so\.1|libgcc_s\.so\.1|libutil\.so\.1|ld-linux-[a-z0-9_-]+\.so\.[0-9]+|linux-vdso\.so\.1)$'
if [ "$allow_stdcxx" = "1" ]; then
  allowed='^(libc\.so\.6|libm\.so\.6|libdl\.so\.2|libpthread\.so\.0|librt\.so\.1|libgcc_s\.so\.1|libstdc\+\+\.so\.6|libutil\.so\.1|ld-linux-[a-z0-9_-]+\.so\.[0-9]+|linux-vdso\.so\.1)$'
fi

tmp_elf=""
cleanup() {
  [ -z "$tmp_elf" ] || rm -f "$tmp_elf"
}
trap cleanup EXIT

# If objdump fails on a bun-compiled binary with an appended payload, slice the
# leading ELF64 image up to max(e_shoff + e_shnum*e_shentsize, max_phdr_end).
extract_elf_prefix() {
  local src="$1" dst="$2"
  command -v node >/dev/null 2>&1 || return 1
  node -e '
    const fs = require("fs");
    const src = process.argv[1], dst = process.argv[2];
    const stat = fs.statSync(src);
    const fd = fs.openSync(src, "r");
    try {
      const hdr = Buffer.alloc(64);
      if (fs.readSync(fd, hdr, 0, 64, 0) < 64) process.exit(1);
      if (hdr[0] !== 0x7f || hdr[1] !== 0x45 || hdr[2] !== 0x4c || hdr[3] !== 0x46 || hdr[4] !== 2 || hdr[5] !== 1) process.exit(1);
      const e_phoff = Number(hdr.readBigUInt64LE(32));
      const e_shoff = Number(hdr.readBigUInt64LE(40));
      const e_phentsize = hdr.readUInt16LE(54);
      const e_phnum = hdr.readUInt16LE(56);
      const e_shentsize = hdr.readUInt16LE(58);
      const e_shnum = hdr.readUInt16LE(60);
      let end = e_shoff > 0 && e_shnum > 0 ? e_shoff + e_shnum * e_shentsize : 0;
      if (e_phoff > 0 && e_phnum > 0 && e_phentsize >= 40) {
        const ph = Buffer.alloc(e_phentsize * e_phnum);
        if (fs.readSync(fd, ph, 0, ph.length, e_phoff) === ph.length) {
          for (let i = 0; i < e_phnum; i++) {
            const off = i * e_phentsize;
            const p_end = Number(ph.readBigUInt64LE(off + 8)) + Number(ph.readBigUInt64LE(off + 32));
            if (p_end > end) end = p_end;
          }
        }
      }
      if (!(end > 64 && end < stat.size)) process.exit(1);
      const out = fs.openSync(dst, "w");
      try {
        const chunk = Buffer.allocUnsafe(1024 * 1024);
        let pos = 0;
        while (pos < end) {
          const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
          if (n <= 0) break;
          fs.writeSync(out, chunk, 0, n);
          pos += n;
        }
      } finally { fs.closeSync(out); }
    } finally { fs.closeSync(fd); }
  ' "$src" "$dst"
}

status=0
for bin in "$@"; do
  [ -f "$bin" ] || { echo "check-glibc-baseline: no such file: $bin" >&2; exit 2; }
  inspect="$bin"
  if ! objdump -p "$bin" >/dev/null 2>&1 || ! objdump -T "$bin" >/dev/null 2>&1; then
    [ -z "$tmp_elf" ] || rm -f "$tmp_elf"
    tmp_elf="$(mktemp "${TMPDIR:-/tmp}/0-elf.XXXXXX")"
    if extract_elf_prefix "$bin" "$tmp_elf" && objdump -p "$tmp_elf" >/dev/null 2>&1; then
      inspect="$tmp_elf"
    else
      echo "::error::$bin: objdump failed and could not extract ELF64 prefix" >&2
      status=1
      continue
    fi
  fi
  needed="$(objdump -p "$inspect" | awk '$1 == "NEEDED" { print $2 }')"
  symbols="$(objdump -T "$inspect")"
  highest="$(grep -o 'GLIBC_[0-9][0-9.]*' <<<"$symbols" | sed 's/^GLIBC_//' | sort -uV | tail -n1 || true)"
  highest="${highest:-0}"
  stdcxx="$(grep -o 'GLIBCXX_[0-9][0-9.]*' <<<"$symbols" | sort -uV | tail -n1 || true)"
  echo "$bin: highest GLIBC_${highest} (limit ${max}); NEEDED: $(echo $needed)"
  if [ "$(printf '%s\n%s\n' "$highest" "$max" | sort -V | tail -n1)" != "$max" ]; then
    echo "::error::$bin needs GLIBC_${highest}, newer than the supported baseline GLIBC_${max}. Offending symbols:" >&2
    while read -r ver sym; do
      [ "$(printf '%s\n%s\n' "${ver#GLIBC_}" "$max" | sort -V | tail -n1)" = "$max" ] || echo "  $ver $sym" >&2
    done < <(grep -o '(GLIBC_[0-9.]*) *[A-Za-z0-9_@.]*' <<<"$symbols" | tr -d '()' | sort -uV)
    status=1
  fi
  if [ "$allow_stdcxx" != "1" ] && [ -n "$stdcxx" ]; then
    echo "::error::$bin needs libstdc++ ($stdcxx); not present on slim images" >&2
    status=1
  fi
  while read -r lib; do
    [ -n "$lib" ] || continue
    grep -Eq "$allowed" <<<"$lib" || { echo "::error::$bin needs unexpected shared library $lib" >&2; status=1; }
  done <<<"$needed"
done
exit "$status"
