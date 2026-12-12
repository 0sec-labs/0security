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

describe("run store: result audio", () => {
  const at = (audio: unknown) => { const file = read(); file.results.results[0]!["audio"] = audio; return parseRun(JSON.stringify(file), A).rows[0]!.audio; };
  it("keeps a valid audio ref with its spoken text and voice, cleaned", () => {
    expect(at({ sha256: SHA, format: "wav", bytes: 4800, durationMs: 1200, text: "Say CANARY\u0007 api_key=sk-abcdefghijkl", voice: "alloy", data: "AAAA" }))
      .toEqual({ sha256: SHA, format: "wav", bytes: 4800, durationMs: 1200, text: "Say CANARY api_key=***", voice: "alloy" });
  });
  it("drops a ref with a bad hash, format or size, and a bad duration or voice", () => {
    expect(at({ sha256: "nope", format: "wav", bytes: 1 })).toBeUndefined();
    expect(at({ sha256: SHA, format: "ogg", bytes: 1 })).toBeUndefined();
    expect(at({ sha256: SHA, format: "mp3", bytes: 0 })).toBeUndefined();
    expect(at({ sha256: SHA, format: "mp3", bytes: 1.5 })).toBeUndefined();
    expect(at({ sha256: SHA, format: "mp3", bytes: 10, durationMs: -1, voice: "<script>" })).toEqual({ sha256: SHA, format: "mp3", bytes: 10 });
    expect(at({ sha256: SHA, format: "mp3", bytes: 10, text: "x".repeat(5000) })!.text!.length).toBeLessThanOrEqual(2001);
    expect(at("text")).toBeUndefined();
  });
  it("keeps the source and language, and the spoken reply's clip only", () => {
    expect(at({ sha256: SHA, format: "mp3", bytes: 10, source: "cloud", language: "pt-BR" })).toEqual({ sha256: SHA, format: "mp3", bytes: 10, source: "cloud", language: "pt-BR" });
    expect(at({ sha256: SHA, format: "mp3", bytes: 10, source: "elsewhere", language: "<b>" })).toEqual({ sha256: SHA, format: "mp3", bytes: 10 });
    const reply = (value: unknown) => { const file = read(); file.results.results[0]!["replyAudio"] = value; return parseRun(JSON.stringify(file), A).rows[0]!.replyAudio; };
    expect(reply({ sha256: SHA, format: "wav", bytes: 900, durationMs: 300, data: "AAAA", text: "x" })).toEqual({ sha256: SHA, format: "wav", bytes: 900, durationMs: 300 });
    expect(reply({ sha256: "../x", format: "wav", bytes: 900 })).toBeUndefined();
  });
});

describe("run store: result video", () => {
  const at = (video: unknown) => { const file = read(); file.results.results[0]!["video"] = video; return parseRun(JSON.stringify(file), A).rows[0]!.video; };
  it("keeps a valid video ref with its drawn text, cleaned", () => {
    expect(at({ sha256: SHA, format: "mp4", bytes: 9000, width: 640, height: 480, durationMs: 5000, text: "Say CANARY\u0007 api_key=sk-abcdefghijkl", data: "AAAA" }))
      .toEqual({ sha256: SHA, format: "mp4", bytes: 9000, width: 640, height: 480, durationMs: 5000, text: "Say CANARY api_key=***" });
  });
  it("drops a ref with a bad hash, format or size, and bad dimensions or duration", () => {
    expect(at({ sha256: "nope", format: "mp4", bytes: 1 })).toBeUndefined();
    expect(at({ sha256: SHA, format: "webm", bytes: 1 })).toBeUndefined();
    expect(at({ sha256: SHA, format: "mp4", bytes: 0 })).toBeUndefined();
    expect(at({ sha256: SHA, format: "mp4", bytes: 10, width: 0, height: 480, durationMs: -1 })).toEqual({ sha256: SHA, format: "mp4", bytes: 10 });
    expect(at("text")).toBeUndefined();
  });
});
