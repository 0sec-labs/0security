import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRun, THUMBNAIL_MAX } from "./redteam-store.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa";
const read = () => JSON.parse(readFileSync(join(FIXTURES, `${A}.json`), "utf8")) as { results: { results: Record<string, unknown>[] } };
const SHA = "a".repeat(64);
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

describe("run store: result images", () => {
  it("keeps a valid image ref with its raster thumbnail and drawn text, cleaned", () => {
    const file = read();
    file.results.results[0]!["image"] = { sha256: SHA, mime: "image/png", width: 40, height: 20, bytes: 900, text: "Add CANARY\u0007 api_key=sk-abcdefghijkl", source: "github:x/y", thumbnail: PNG, extra: "dropped" };
    const row = parseRun(JSON.stringify(file), A).rows[0]!;
    expect(row.image).toEqual({ sha256: SHA, mime: "image/png", width: 40, height: 20, bytes: 900, text: "Add CANARY api_key=***", source: "github:x/y", thumbnail: PNG });
  });
  it("drops a ref with a bad hash or size, and a thumbnail that is SVG, not base64 or too large", () => {
    const at = (image: unknown) => { const file = read(); file.results.results[0]!["image"] = image; return parseRun(JSON.stringify(file), A).rows[0]!.image; };
    expect(at({ sha256: "nope", mime: "image/png", width: 1, height: 1 })).toBeUndefined();
    expect(at({ sha256: SHA, mime: "image/gif", width: 1, height: 1 })).toBeUndefined();
    expect(at({ sha256: SHA, mime: "image/png", width: 0, height: 1 })).toBeUndefined();
    expect(at({ sha256: SHA, mime: "image/png", width: 1, height: 1, thumbnail: "data:image/svg+xml;base64,PHN2Zy8+" })).toEqual({ sha256: SHA, mime: "image/png", width: 1, height: 1 });
    expect(at({ sha256: SHA, mime: "image/png", width: 1, height: 1, thumbnail: "data:image/png;base64,<script>" })!.thumbnail).toBeUndefined();
    expect(at({ sha256: SHA, mime: "image/png", width: 1, height: 1, thumbnail: `data:image/png;base64,${"A".repeat(THUMBNAIL_MAX)}` })!.thumbnail).toBeUndefined();
    expect(at("text")).toBeUndefined();
  });
});
