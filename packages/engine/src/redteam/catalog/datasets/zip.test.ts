import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openZip, ZipError } from "./zip.js";
import { makeZip, type FixtureEntry } from "./zip-fixtures.js";

const file = (bytes: Buffer): string => { const path = join(mkdtempSync(join(tmpdir(), "0-zip-")), "a.zip"); writeFileSync(path, bytes); return path; };
const text = (s: string) => new TextEncoder().encode(s);
const ENTRIES: FixtureEntry[] = [
  { name: "test/a/one.png", data: text("first entry ".repeat(50)) },
  { name: "test/b/two.jpg", data: text("stored entry"), method: 0 },
  { name: "test/dir/", data: new Uint8Array(0), method: 0 },
];

describe("openZip", () => {
  for (const zip64 of [false, true]) {
    it(`reads stored and deflated entries${zip64 ? " (zip64)" : ""}, and skips directories`, () => {
      const zip = openZip(file(makeZip(ENTRIES, { zip64, comment: "trailing comment" })));
      try {
        expect([...zip.entries.keys()]).toEqual(["test/a/one.png", "test/b/two.jpg"]);
        expect(zip.read(zip.entries.get("test/a/one.png")!, 4096).toString()).toBe("first entry ".repeat(50));
        expect(zip.read(zip.entries.get("test/b/two.jpg")!, 4096).toString()).toBe("stored entry");
      } finally { zip.close(); }
    });
  }
  it("refuses an entry over the cap, encrypted entries and other methods with a typed error", () => {
    const zip = openZip(file(makeZip([...ENTRIES, { name: "secret", data: text("x"), method: 0, encrypted: true }])));
    try {
      expect(() => zip.read(zip.entries.get("test/a/one.png")!, 100)).toThrow(expect.objectContaining({ code: "too-large" }));
      expect(() => zip.read(zip.entries.get("secret")!, 100)).toThrow(expect.objectContaining({ code: "unsupported" }));
      expect(() => zip.read({ ...zip.entries.get("test/b/two.jpg")!, method: 12 }, 100)).toThrow(expect.objectContaining({ code: "unsupported" }));
      // A lying central directory size (a zip bomb) stops at the cap while inflating.
      expect(() => zip.read({ ...zip.entries.get("test/a/one.png")!, size: 10 }, 100)).toThrow(expect.objectContaining({ code: "too-large" }));
    } finally { zip.close(); }
  });
  it("checks the CRC-32 and the data bounds", () => {
    const zip = openZip(file(makeZip(ENTRIES)));
    try {
      expect(() => zip.read({ ...zip.entries.get("test/b/two.jpg")!, crc: 1 }, 100)).toThrow(/CRC-32/);
      expect(() => zip.read({ ...zip.entries.get("test/b/two.jpg")!, offset: 1_000_000 }, 100)).toThrow(ZipError);
    } finally { zip.close(); }
  });
  it("rejects files that are not zips or are truncated", () => {
    expect(() => openZip(file(Buffer.from("not a zip at all, just some text bytes")))).toThrow(/no end of central directory/);
    const whole = makeZip(ENTRIES);
    expect(() => openZip(file(whole.subarray(40)))).toThrow(ZipError);
  });
});
