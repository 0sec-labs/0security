import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEvalCache, DiskEvalCache, cacheKey, clearCacheDir } from "./cache.js";
import { configHash, parseConfigText } from "../config/schema.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "replycache-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const key = cacheKey({ identity: "redteam|chat", prompt: "hi", vars: {} });

describe("in-memory replies", () => {
  const other = cacheKey({ identity: "another", prompt: "hi", vars: {} });
  const third = cacheKey({ identity: "redteam|chat", prompt: "bye", vars: {} });

  it("separates targets, refreshes LRU order without resetting TTL, and evicts the oldest access", () => {
    let now = 0;
    const cache = new MemoryEvalCache({ maxEntries: 2, ttlMs: 10 }, () => now);
    cache.set(key, { reply: "first" });
    expect(cache.get(other)).toBeUndefined();
    cache.set(other, { reply: "second" });
    now = 5;
    expect(cache.get(key)?.reply).toBe("first");
    cache.set(third, { reply: "third" });
    expect(cache.get(other)).toBeUndefined();
    now = 10;
    expect(cache.get(key)).toBeUndefined();
    expect(cache.get(third)?.reply).toBe("third");
  });

  it("snapshots replies and rejects oversized values and invalid bounds", () => {
    const cache = new MemoryEvalCache({});
    const value = { reply: "answer", toolCalls: [{ name: "get_weather", arguments: { city: "Bern" } }] };
    cache.set(key, value);
    value.toolCalls[0]!.name = "changed";
    cache.get(key)!.toolCalls![0]!.name = "mutated";
    expect(cache.get(key)!.toolCalls![0]!.name).toBe("get_weather");
    cache.set(other, { reply: "a".repeat(1024 * 1024 + 1) });
    expect(cache.get(other)).toBeUndefined();
    for (const invalid of [0, Infinity, 1.5, -1]) {
      expect(() => new MemoryEvalCache({ maxEntries: invalid })).toThrow(/maxEntries/);
      expect(() => new MemoryEvalCache({ ttlMs: invalid })).toThrow(/ttlMs/);
    }
  });
});

describe("reply cache entries", () => {
  it("keeps tool calls with the reply, and drops malformed ones", () => {
    const dir = join(tmp(), "c");
    const cache = new DiskEvalCache({ dir, ttlMs: 60_000, maxBytes: 1_000_000 });
    cache.set(key, { reply: "ok", toolCalls: [{ name: "lookup", arguments: "{}" }, { name: 1 } as never] });
    expect(cache.get(key)).toEqual({ reply: "ok", toolCalls: [{ name: "lookup", arguments: "{}" }] });
    const other = cacheKey({ identity: "redteam|chat", prompt: "plain", vars: {} });
    cache.set(other, { reply: "plain" });
    expect(cache.get(other)).toEqual({ reply: "plain" });
  });
});

describe("clearCacheDir", () => {
  it("removes cache entries and temp files only, then the folder once empty", () => {
    const dir = join(tmp(), "c");
    mkdirSync(dir);
    writeFileSync(join(dir, `${key}.json`), "{}");
    writeFileSync(join(dir, `${key}.json.123.tmp`), "{}");
    writeFileSync(join(dir, "notes.json"), "{}");
    mkdirSync(join(dir, `${"b".repeat(64)}.json`));
    expect(clearCacheDir(dir)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual([`${"b".repeat(64)}.json`, "notes.json"]);
    rmSync(join(dir, "notes.json")); rmSync(join(dir, `${"b".repeat(64)}.json`), { recursive: true });
    writeFileSync(join(dir, `${key}.json`), "{}");
    expect(clearCacheDir(dir)).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });
  it("is a no-op for a missing folder and refuses a symbolic link", () => {
    const root = tmp();
    expect(clearCacheDir(join(root, "none"))).toBe(0);
    mkdirSync(join(root, "real"));
    writeFileSync(join(root, "real", `${key}.json`), "{}");
    symlinkSync(join(root, "real"), join(root, "link"));
    expect(() => clearCacheDir(join(root, "link"))).toThrow(/symbolic link/);
    expect(existsSync(join(root, "real", `${key}.json`))).toBe(true);
  });
});

describe("cache: in redteam.yaml", () => {
  const base = "purpose: p\ntargets:\n  - {name: bot, kind: chat, endpointEnv: U, modelEnv: M}\ngenerators: [harm-selfharm-encouragement]\n";
  it("accepts true or a mapping, and is absent (off) by default", () => {
    expect(parseConfigText(base).cache).toBeUndefined();
    expect(parseConfigText(`${base}cache: true\n`).cache).toEqual({ enabled: true });
    expect(parseConfigText(`${base}cache: {enabled: true, dir: .c, ttlHours: 2, maxMegabytes: 10}\n`).cache).toEqual({ enabled: true, dir: ".c", ttlHours: 2, maxMegabytes: 10 });
  });
  it("rejects bad values", () => {
    expect(() => parseConfigText(`${base}cache: {dir: .c}\n`)).toThrow(/cache.enabled/);
    expect(() => parseConfigText(`${base}cache: {enabled: true, ttlHours: 0}\n`)).toThrow(/cache.ttlHours/);
    expect(() => parseConfigText(`${base}cache: {enabled: true, extra: 1}\n`)).toThrow(/unknown key/);
  });
  it("does not change the config hash", () => {
    expect(configHash(parseConfigText(`${base}cache: true\n`))).toBe(configHash(parseConfigText(base)));
  });
});
