import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRun } from "./redteam-store.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa";
const at = (retry: unknown) => {
  const file = JSON.parse(readFileSync(join(FIXTURES, `${A}.json`), "utf8")) as { results: { results: Record<string, unknown>[] } };
  file.results.results[0]!["retry"] = retry;
  return parseRun(JSON.stringify(file), A).rows[0]!.retry;
};

describe("run store: retried results (S108)", () => {
  it("keeps the source run and first strategy", () => {
    expect(at({ from: "20261001T100000Z-bbbbbbbb", hash: "abc", strategy: "S31" })).toEqual({ from: "20261001T100000Z-bbbbbbbb", strategy: "S31" });
  });
  it("drops a bad run id and a strategy with markup", () => {
    expect(at({ from: "<b>x</b>", strategy: "S31" })).toBeUndefined();
    expect(at({ from: "20261001T100000Z-bbbbbbbb", strategy: "<i>" })).toEqual({ from: "20261001T100000Z-bbbbbbbb", strategy: "baseline" });
    expect(at("yes")).toBeUndefined();
  });
});
