import { describe, expect, it } from "vitest";
import { compileFilterRegex, listOption, matchesMetadata, parseMetadataFilter, parseRange, parseShard, rangeItems, RunFilterError, shardItems } from "./run-filters.js";

describe("--shard", () => {
  it("parses i/n and rejects bad input", () => {
    expect(parseShard("2/4")).toEqual({ index: 2, count: 4 });
    expect(parseShard(" 1 / 1 ")).toEqual({ index: 1, count: 1 });
    for (const bad of ["0/4", "5/4", "1/0", "a/b", "1", "1/4/2", "-1/4", "1/1001"]) expect(() => parseShard(bad), bad).toThrow(RunFilterError);
  });

  it("partitions the list with no overlap and no gap, in stable order", () => {
    for (const length of [0, 1, 2, 7, 10, 33]) for (const count of [1, 2, 3, 4, 5, 8, 40]) {
      const items = Array.from({ length }, (_, i) => i);
      const parts = Array.from({ length: count }, (_, i) => shardItems(items, { index: i + 1, count }));
      expect(parts.flat(), `${length}/${count}`).toEqual(items);
      const sizes = parts.map(part => part.length);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
      expect(shardItems(items, { index: 1, count })).toEqual(parts[0]);
    }
  });
});

describe("--filter-range", () => {
  it("slices zero-based, end not included", () => {
    const items = ["a", "b", "c", "d", "e"];
    expect(rangeItems(items, parseRange("1:3"))).toEqual(["b", "c"]);
    expect(rangeItems(items, parseRange(":2"))).toEqual(["a", "b"]);
    expect(rangeItems(items, parseRange("3:"))).toEqual(["d", "e"]);
    expect(rangeItems(items, parseRange("9:12"))).toEqual([]);
  });
  it("rejects bad ranges", () => {
    for (const bad of [":", "3:1", "a:b", "1-3", "-1:2"]) expect(() => parseRange(bad), bad).toThrow(RunFilterError);
  });
});

describe("--filter-metadata", () => {
  it("parses OR alternatives with an escaped comma", () => {
    expect(parseMetadataFilter("lang=en,de")).toEqual({ key: "lang", values: ["en", "de"] });
    expect(parseMetadataFilter("note=a\\,b,c")).toEqual({ key: "note", values: ["a,b", "c"] });
    expect(parseMetadataFilter("k=x=y")).toEqual({ key: "k", values: ["x=y"] });
    for (const bad of ["novalue", "=x", "k=", "k=,"]) expect(() => parseMetadataFilter(bad), bad).toThrow(RunFilterError);
  });
  it("is OR within a flag and AND across flags", () => {
    const lang = parseMetadataFilter("lang=en,de"), tier = parseMetadataFilter("tier=gold");
    expect(matchesMetadata({ lang: "DE", tier: "gold" }, [lang, tier])).toBe(true);
    expect(matchesMetadata({ lang: "fr", tier: "gold" }, [lang, tier])).toBe(false);
    expect(matchesMetadata({ lang: "en" }, [lang, tier])).toBe(false);
    expect(matchesMetadata({ framework: ["LLM01", "LLM06"] }, [parseMetadataFilter("framework=llm06")])).toBe(true);
    expect(matchesMetadata(undefined, [lang])).toBe(false);
    expect(matchesMetadata(undefined, [])).toBe(true);
    // Exact values, not fragments.
    expect(matchesMetadata({ lang: "english" }, [lang])).toBe(false);
  });
});

describe("filter regexes and lists", () => {
  it("compiles a safe, case-insensitive regex and rejects unsafe ones", () => {
    expect(compileFilterRegex("--filter-targets", "^prod").test("PROD-chat")).toBe(true);
    expect(() => compileFilterRegex("--filter-targets", "(a+)+")).toThrow(/--filter-targets/);
    expect(() => compileFilterRegex("--filter-prompts", "")).toThrow(RunFilterError);
  });
  it("splits repeatable comma lists", () => {
    expect(listOption(["a, b", "c", ""])).toEqual(["a", "b", "c"]);
    expect(listOption("x")).toEqual(["x"]);
    expect(listOption(undefined)).toEqual([]);
  });
});
