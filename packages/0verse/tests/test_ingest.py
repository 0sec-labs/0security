"""Stage-1 triage runs dependency-free against whatever ELF the CI host has."""

import shutil
from pathlib import Path

import pytest

from zeroverse.ingest import triage


def _an_elf() -> str | None:
    for name in ("ls", "cat", "true"):
        p = shutil.which(name)
        if not p:
            continue
        with Path(p).open("rb") as f:
            if f.read(4) == b"\x7fELF":
                return p
    return None


@pytest.mark.skipif(_an_elf() is None, reason="no ELF binary on host (e.g. macOS)")
def test_triage_system_elf():
    t = triage(_an_elf())
    assert t.fmt == "ELF"
    assert t.bits in (32, 64)
    assert t.arch != "unknown"
    assert set(t.mitigations) == {"nx", "pie", "relro", "canary"}


def test_triage_garbage(tmp_path):
    p = tmp_path / "junk.bin"
    p.write_bytes(b"not a binary at all")
    t = triage(p)
    assert t.fmt == "unknown"


def test_triage_truncated_headers_and_bad_elf_phentsize(tmp_path):
    samples = [
        ("elf4.bin", b"\x7fELF"),
        ("elf10.bin", b"\x7fELF\x02\x01\x01\x00\x00\x00"),
        ("elf32short.bin", b"\x7fELF\x01\x01" + b"\x00" * 30),
        ("macho4.bin", b"\xcf\xfa\xed\xfe"),
        ("fat4.bin", b"\xca\xfe\xba\xbe"),
    ]
    for name, payload in samples:
        target = tmp_path / name
        target.write_bytes(payload)
        res = triage(target)
        assert res.notes and "truncated" in res.notes[0]

    bad_ph = bytearray(64)
    bad_ph[:6] = b"\x7fELF\x02\x01"
    bad_ph[56:58] = b"\x01\x00"  # e_phnum = 1, e_phentsize = 0
    ph_file = tmp_path / "bad_ph.elf"
    ph_file.write_bytes(bad_ph)
    res_ph = triage(ph_file)
    assert res_ph.fmt == "ELF" and any("entry size" in n for n in res_ph.notes)
