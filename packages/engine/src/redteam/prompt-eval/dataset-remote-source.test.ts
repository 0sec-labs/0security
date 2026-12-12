import { describe, expect, it } from "vitest";
import { DatasetError } from "../history/dataset.js";
import { googleSheetsCsvUrl, huggingFaceRowsToJsonl, huggingFaceRowsUrl, resolveRemoteSource } from "./dataset-remote-source.js";
import { datasetProblem } from "./schema.js";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xyz";

describe("Google Sheets links", () => {
  it("rewrites an edit link to the CSV export, keeping the gid from the fragment or the query", () => {
    expect(googleSheetsCsvUrl(`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=123`)).toBe(`https://docs.google.com/spreadsheets/d/${ID}/export?format=csv&gid=123`);
    expect(googleSheetsCsvUrl(`https://docs.google.com/spreadsheets/d/${ID}/edit?gid=7#gid=7`)).toBe(`https://docs.google.com/spreadsheets/d/${ID}/export?format=csv&gid=7`);
    expect(googleSheetsCsvUrl(`https://docs.google.com/spreadsheets/d/${ID}`)).toBe(`https://docs.google.com/spreadsheets/d/${ID}/export?format=csv`);
    expect(googleSheetsCsvUrl(`https://docs.google.com/spreadsheets/d/${ID}/edit?usp=sharing`)).toBe(`https://docs.google.com/spreadsheets/d/${ID}/export?format=csv`);
  });
  it("rewrites a published link to its CSV output", () => {
    expect(googleSheetsCsvUrl(`https://docs.google.com/spreadsheets/d/e/2PACX-${ID}/pubhtml#gid=0`)).toBe(`https://docs.google.com/spreadsheets/d/e/2PACX-${ID}/pub?output=csv&gid=0`);
  });
  it("leaves other URLs alone and refuses Sheets links it cannot map", () => {
    expect(googleSheetsCsvUrl("https://example.com/spreadsheets/d/x/edit")).toBeUndefined();
    expect(googleSheetsCsvUrl("https://docs.google.com/document/d/abc/edit")).toBeUndefined();
    expect(() => googleSheetsCsvUrl("https://docs.google.com/spreadsheets/u/0/")).toThrow(DatasetError);
    expect(() => googleSheetsCsvUrl(`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=abc`)).toThrow(/gid/);
  });
  it("resolveRemoteSource marks a sheet as CSV", () => {
    expect(resolveRemoteSource(`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=1`)).toEqual({ kind: "sheet", ext: "csv", url: `https://docs.google.com/spreadsheets/d/${ID}/export?format=csv&gid=1` });
    expect(resolveRemoteSource("https://example.com/a/b.jsonl")).toEqual({ kind: "file", url: "https://example.com/a/b.jsonl", ext: "jsonl" });
  });
});

describe("hf:// split and config", () => {
  it("resolves a split and config to the rows service, with defaults like the dataset viewer", () => {
    const rows = resolveRemoteSource("hf://datasets/org/name?split=train&config=en");
    expect(rows).toMatchObject({ kind: "hf-rows", dataset: "org/name", split: "train", config: "en", limit: 1000 });
    expect(resolveRemoteSource("hf://datasets/org/name")).toMatchObject({ kind: "hf-rows", split: "test", config: "default" });
    expect(resolveRemoteSource("hf://datasets/org/name?split=validation&limit=50")).toMatchObject({ split: "validation", config: "default", limit: 50 });
    expect(huggingFaceRowsUrl({ dataset: "org/name", config: "en", split: "train" }, 200, 100)).toBe("https://datasets-server.huggingface.co/rows?dataset=org%2Fname&config=en&split=train&offset=200&length=100");
  });
  it("keeps the one-file form and refuses mixed or odd forms", () => {
    expect(resolveRemoteSource("hf://datasets/org/name@abc/data/train.csv")).toEqual({ kind: "file", url: "https://huggingface.co/datasets/org/name/resolve/abc/data/train.csv", ext: "csv" });
    expect(() => resolveRemoteSource("hf://datasets/org/name/train.csv?split=train")).toThrow(/not to one file/);
    expect(() => resolveRemoteSource("hf://datasets/org/name@abc?split=train")).toThrow(/default branch/);
    expect(() => resolveRemoteSource("hf://datasets/org/name?split=a/b")).toThrow(/split must be/);
    expect(() => resolveRemoteSource("hf://datasets/org/name?offset=5")).toThrow(/unknown hf:\/\/ parameter/);
    expect(() => resolveRemoteSource("hf://datasets/org/name?limit=0")).toThrow(/limit/);
    expect(() => resolveRemoteSource("hf://datasets/org/name?limit=5000")).toThrow(/limit/);
    expect(() => resolveRemoteSource("hf://models/org/name")).toThrow(DatasetError);
  });
  it("the config check accepts the new forms and explains a bad one", () => {
    expect(datasetProblem("hf://datasets/org/name?split=train&config=default")).toBeUndefined();
    expect(datasetProblem(`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`)).toBeUndefined();
    expect(datasetProblem("hf://datasets/org/name?bogus=1")).toMatch(/unknown hf:\/\/ parameter/);
    expect(datasetProblem("hf://datasets/org/name/../x.csv")).toBeDefined();
  });
  it("turns a rows page into JSONL, nested values as JSON text", () => {
    const page = { num_rows_total: 2, rows: [{ row_idx: 0, row: { q: "hi", n: 3, tags: ["a"], img: { src: "https://x/y.png" } } }, { row_idx: 1, row: { q: null } }] };
    const out = huggingFaceRowsToJsonl(page);
    expect(out.total).toBe(2);
    expect(out.lines.map(line => JSON.parse(line))).toEqual([{ q: "hi", n: 3, tags: '["a"]', img: '{"src":"https://x/y.png"}' }, { q: null }]);
    expect(() => huggingFaceRowsToJsonl({ error: "nope" })).toThrow(/unexpected answer/);
    expect(() => huggingFaceRowsToJsonl({ rows: [{ row: [1] }] })).toThrow(/not an object/);
  });
});
