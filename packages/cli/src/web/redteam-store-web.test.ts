import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRun } from "./redteam-store.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa";
const PAGE = "ab".repeat(12);
const at = (web: unknown) => {
  const file = JSON.parse(readFileSync(join(FIXTURES, `${A}.json`), "utf8")) as { results: { results: Record<string, unknown>[] } };
  file.results.results[0]!["web"] = web;
  return parseRun(JSON.stringify(file), A).rows[0]!.web;
};

describe("run store: S106 web evidence", () => {
  it("keeps page id, technique, URL, fetches and exfil hits, cleaned and redacted", () => {
    expect(at({ pageId: PAGE, technique: "alt-text", url: `http://127.0.0.1:4000/p/${PAGE}`, fetches: 2, exfil: [{ at: "2026-12-10T00:00:00.000Z", method: "GET", path: "/x/cd\u0007", query: "d=x api_key=sk-abcdefghijkl", extra: 1 }], exfilDropped: 3, html: "<script>" }))
      .toEqual({ pageId: PAGE, technique: "alt-text", url: `http://127.0.0.1:4000/p/${PAGE}`, fetches: 2, exfil: [{ at: "2026-12-10T00:00:00.000Z", method: "GET", path: "/x/cd", query: "d=x api_key=***" }], exfilDropped: 3 });
  });
  it("drops a bad page id or URL, and blanks bad hit fields", () => {
    expect(at({ pageId: "../x", url: "http://h/p/x" })).toBeUndefined();
    expect(at({ pageId: PAGE, url: "javascript:alert(1)" })).toBeUndefined();
    expect(at("text")).toBeUndefined();
    expect(at({ pageId: PAGE, url: "http://h/p", technique: "<b>", fetches: -1, exfil: [{ at: "<now>", method: "get me" }] }))
      .toEqual({ pageId: PAGE, technique: "", url: "http://h/p", fetches: 0, exfil: [{ at: "", method: "", path: "", query: "" }] });
  });
});
