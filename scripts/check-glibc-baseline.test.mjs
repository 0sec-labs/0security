import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function makeSyntheticElfWithPayload(elfSize, payloadSize) {
  const buf = Buffer.alloc(elfSize + payloadSize, 0xaa);
  // ELF64 little-endian magic
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 2; buf[5] = 1;
  const e_shentsize = 64;
  const e_shnum = 1;
  const e_shoff = elfSize - e_shentsize * e_shnum;
  buf.writeBigUInt64LE(0n, 32); // e_phoff
  buf.writeBigUInt64LE(BigInt(e_shoff), 40); // e_shoff
  buf.writeUInt16LE(56, 54);
  buf.writeUInt16LE(0, 56);
  buf.writeUInt16LE(e_shentsize, 58);
  buf.writeUInt16LE(e_shnum, 60);
  return buf;
}

test("check-glibc-baseline slices ELF64 prefix when objdump rejects appended payload", () => {
  const root = mkdtempSync(join(tmpdir(), "0-glibc-test-"));
  try {
    const elfSize = 512;
    const bin = join(root, "0-linux-x64");
    writeFileSync(bin, makeSyntheticElfWithPayload(elfSize, 256));

    const tools = join(root, "tools");
    mkdirSync(tools);
    const objdump = join(tools, "objdump");
    // Minimal stub: fails on oversized payload (> elfSize), succeeds on sliced prefix (== elfSize).
    writeFileSync(
      objdump,
      `#!/usr/bin/env sh
mode="$1"; file="$2"
size=$(wc -c < "$file" | tr -d ' ')
if [ "$size" -gt ${elfSize} ]; then
  echo "objdump: $file: file format not recognized" >&2
  exit 1
fi
if [ "$mode" = "-p" ]; then
  echo "  NEEDED               libc.so.6"
  [ "\${STUB_STDCXX:-0}" = "1" ] && echo "  NEEDED               libstdc++.so.6"
  exit 0
fi
if [ "$mode" = "-T" ]; then
  echo "0000000000000000      DF *UND*  0000000000000000  \${STUB_GLIBC:-GLIBC_2.28}  memcpy"
  [ "\${STUB_STDCXX:-0}" = "1" ] && echo "0000000000000000      DF *UND*  0000000000000000  GLIBCXX_3.4.30 _Zfoo"
  exit 0
fi
`,
      { mode: 0o755 },
    );
    chmodSync(objdump, 0o755);

    const envBase = { ...process.env, PATH: `${tools}:/usr/bin:/bin` };
    const pass = spawnSync("bash", ["scripts/check-glibc-baseline.sh", bin], { env: envBase, encoding: "utf8" });
    if (pass.status === null) return; // Windows sandbox blocks bash
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /highest GLIBC_2\.28/);

    const failHigh = spawnSync("bash", ["scripts/check-glibc-baseline.sh", bin], {
      env: { ...envBase, STUB_GLIBC: "GLIBC_2.39" },
      encoding: "utf8",
    });
    assert.notEqual(failHigh.status, 0);
    assert.match(failHigh.stderr, /newer than the supported baseline GLIBC_2\.34/);

    const failStdcxx = spawnSync("bash", ["scripts/check-glibc-baseline.sh", bin], {
      env: { ...envBase, STUB_STDCXX: "1" },
      encoding: "utf8",
    });
    assert.notEqual(failStdcxx.status, 0);

    const passStdcxx = spawnSync("bash", ["scripts/check-glibc-baseline.sh", bin], {
      env: { ...envBase, STUB_STDCXX: "1", ALLOW_STDCXX: "1" },
      encoding: "utf8",
    });
    assert.equal(passStdcxx.status, 0, passStdcxx.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
