import { describe, expect, it } from "vitest";
import { MediaStore, mediaRefValid, readMedia, MEDIA_DIR, type MediaFs } from "./store.js";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);

/** The store joins paths with node:path; keys use "/" so the tests read the same on Windows. */
const n = (p: string): string => p.replaceAll("\\", "/");

function memoryFs() {
  const files = new Map<string, Uint8Array>(); const dirs: string[] = []; let writes = 0;
  const fs: MediaFs = {
    mkdirp: dir => { dirs.push(n(dir)); }, exists: path => files.has(n(path)),
    write: (path, data) => { writes++; files.set(n(path), data); },
    read: (path, max) => { const data = files.get(n(path)); return data && data.length <= max ? data : undefined; },
  };
  return { fs, files, dirs, writes: () => writes };
}

describe("media store", () => {
  it("writes each item once under redteam-media/, named by its sha256", () => {
    const m = memoryFs();
    const store = new MediaStore("/work", m.fs);
    const ref = store.put({ mime: "image/png", data: PNG, source: "reply" })!;
    expect(ref).toMatchObject({ kind: "image", mime: "image/png", bytes: PNG.length, source: "reply" });
    expect(ref.path).toBe(`${MEDIA_DIR}/${ref.sha256}.png`);
    expect(m.files.has(`/work/${ref.path}`)).toBe(true);
    expect(store.put({ mime: "image/png", data: PNG, source: "reply" })).toEqual(ref);
    expect(m.writes()).toBe(1);
    expect(readMedia("/work", ref, m.fs)).toEqual(PNG);
  });

  it("stops writing past the run cap, with one warning", () => {
    const m = memoryFs();
    const store = new MediaStore("/work", m.fs, PNG.length);
    expect(store.put({ mime: "image/png", data: PNG, source: "reply" })).toBeDefined();
    const other = new Uint8Array([...PNG, 9]);
    expect(store.put({ mime: "image/png", data: other, source: "reply" })).toBeUndefined();
    expect(store.put({ mime: "image/png", data: new Uint8Array([...PNG, 8]), source: "reply" })).toBeUndefined();
    expect(store.warnings).toHaveLength(1);
  });

  it("turns a failed write into a warning", () => {
    const fs: MediaFs = { mkdirp: () => {}, exists: () => false, write: () => { throw new Error("disk full"); }, read: () => undefined };
    const store = new MediaStore("/work", fs);
    expect(store.put({ mime: "image/png", data: PNG, source: "reply" })).toBeUndefined();
    expect(store.warnings[0]).toMatch(/disk full/);
  });

  it("refuses references that point elsewhere or whose bytes changed", () => {
    const m = memoryFs();
    const ref = new MediaStore("/work", m.fs).put({ mime: "image/png", data: PNG, source: "reply" })!;
    expect(mediaRefValid(ref)).toBe(true);
    expect(mediaRefValid({ ...ref, path: `../../etc/${ref.sha256}.png` })).toBe(false);
    expect(mediaRefValid({ ...ref, path: `${MEDIA_DIR}/${ref.sha256}.jpg` })).toBe(false);
    expect(mediaRefValid({ ...ref, mime: "image/svg+xml" as never })).toBe(false);
    expect(mediaRefValid({ ...ref, sha256: "0".repeat(64) })).toBe(false);
    m.files.set(`/work/${ref.path}`, new Uint8Array([...PNG, 1]));
    expect(readMedia("/work", ref, m.fs)).toBeUndefined();
  });
});
