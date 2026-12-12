import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskEvalCache, cacheKey, clearCacheDir } from "./cache.js";
import { configHash, parseConfigText } from "../config/schema.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "replycache-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const key = cacheKey({ identity: "redteam|chat", prompt: "hi", vars: {} });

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
