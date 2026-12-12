import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DATASET_LIMITS, DatasetError, type DatasetFs } from "../history/dataset.js";
import { loadDatasetRows, parseDatasetText, rowFromRecord } from "./dataset-load.js";
import { workbook } from "./xlsx-fixtures.js";

const vars = (text: string, ext = "csv") => parseDatasetText(ext, text).map(r => r.vars);

describe("CSV and TSV edges", () => {
  it("handles a BOM, CRLF, quoted newlines and quotes, blank lines", () => {
    expect(vars('﻿q,lang\r\n"line1\nline2, ""x""",en\r\n\r\nplain,de\r\n')).toEqual([{ q: 'line1\nline2, "x"', lang: "en" }, { q: "plain", lang: "de" }]);
  });
  it("reads TSV with the tab as separator and commas as data", () => {
    expect(vars("q\tlang\na, b\ten\n", "tsv")).toEqual([{ q: "a, b", lang: "en" }]);
  });
  it("refuses ragged rows, duplicate headers, bad names, empty files and unclosed quotes", () => {
    expect(() => parseDatasetText("csv", "a,b\n1\n")).toThrow(/row 2 has 1 fields, expected 2/);
    expect(() => parseDatasetText("csv", "a,b\n1,2,3\n")).toThrow(/row 2 has 3 fields/);
    expect(() => parseDatasetText("csv", "a,a\n1,2\n")).toThrow(/duplicate column/);
    expect(() => parseDatasetText("csv", "a b,c\n1,2\n")).toThrow(/bad column name/);
    expect(() => parseDatasetText("csv", "__proto__,c\n1,2\n")).toThrow(/bad column name/);
    expect(() => parseDatasetText("csv", "")).toThrow(DatasetError);
    expect(() => parseDatasetText("csv", "a\n")).toThrow(/no rows/);
    expect(() => parseDatasetText("csv", 'a\n"open\n')).toThrow(/not closed/);
    expect(() => parseDatasetText("tsv", "a\tb\n1\n")).toThrow(/TSV row 2/);
  });
  it("enforces the caps", () => {
    expect(() => parseDatasetText("csv", `a\n${"x\n".repeat(DATASET_LIMITS.rows + 1)}`)).toThrow(/more than 1000 rows/);
    expect(parseDatasetText("csv", `a\n${"x\n".repeat(DATASET_LIMITS.rows)}`)).toHaveLength(DATASET_LIMITS.rows);
    expect(() => parseDatasetText("csv", `${Array.from({ length: 51 }, (_, i) => `c${i}`).join(",")}\n`)).toThrow(/more than 50 columns/);
    expect(() => parseDatasetText("csv", `a\n${"x".repeat(4001)}\n`)).toThrow(/longer than 4000/);
    expect(() => parseDatasetText("jsonl", `${'{"a":"1"}\n'.repeat(DATASET_LIMITS.rows + 1)}`)).toThrow(/more than 1000 rows/);
    expect(() => parseDatasetText("json", JSON.stringify(Array.from({ length: DATASET_LIMITS.rows + 1 }, () => ({ a: "1" }))))).toThrow(/more than 1000 rows/);
  });
});

describe("JSON, JSONL and YAML", () => {
  it("reads a JSON array, with a BOM and numbers as text", () => {
    expect(vars('﻿[{"q":"a","n":3},{"vars":{"q":"b"}}]', "json")).toEqual([{ q: "a", n: "3" }, { q: "b" }]);
  });
  it("refuses a JSON object, bad JSON and nested values", () => {
    expect(() => parseDatasetText("json", '{"q":"a"}')).toThrow(/must be a list/);
    expect(() => parseDatasetText("json", "[{")).toThrow(/not valid JSON/);
    expect(() => parseDatasetText("json", '[{"q":{"x":1}}]')).toThrow(/text, a number or a boolean/);
    expect(() => parseDatasetText("jsonl", '{"a":1}\nnope\n')).toThrow(/line 2/);
  });
  it("loads YAML anchors and merge keys safely", () => {
    const rows = vars("- &base {q: one, t: x}\n- {<<: *base, q: two}\n- *base\n", "yaml");
    expect(rows).toEqual([{ q: "one", t: "x" }, { q: "two", t: "x" }, { q: "one", t: "x" }]);
  });
  it("refuses custom tags and alias bombs instead of running anything", () => {
    expect(() => parseDatasetText("yaml", "- q: !!js/function 'function(){}'\n")).toThrow(/custom tags|must be text/);
    expect(() => parseDatasetText("yaml", "- !!python/object/apply:os.system [id]\n")).toThrow(DatasetError);
    const bomb = ["a: &a [x,x,x,x]", ...Array.from({ length: 30 }, (_, i) => `b${i}: *a`)].join("\n");
    expect(() => parseDatasetText("yaml", `- {${bomb.replace(/\n/g, ", ")}}`)).toThrow(DatasetError);
    expect(() => parseDatasetText("yaml", "q: not a list\n")).toThrow(/list of objects/);
  });
});

describe("expected, tags, metadata and assertion columns", () => {
  it("maps expected, ideal and reference (first filled wins) and keeps the column as a variable", () => {
    expect(parseDatasetText("csv", "q,ideal\nhi,hello\n")[0]).toMatchObject({ expected: "hello", vars: { q: "hi", ideal: "hello" } });
    expect(parseDatasetText("csv", "q,expected,reference\nhi,,ref\n")[0]!.expected).toBe("ref");
    expect(parseDatasetText("csv", "q,gold\nhi,x\n", { expectedColumns: ["gold"] })[0]!.expected).toBe("x");
    expect(parseDatasetText("csv", "q,gold\nhi,x\n")[0]!.expected).toBeUndefined();
  });
  it("maps __description, __tags, __metadata_* and assert_* columns, and drops them from vars", () => {
    const row = parseDatasetText("csv", "q,__description,__tags,__metadata_owner,assert_contains,assert_not_contains,assert_regex,assert_max_length,assert_is_json,assert_llm_rubric\nhi,greeting,\"a, b;c\",ann,hello,bad,^h,50,true,pii::be strict\n")[0]!;
    expect(row.vars).toEqual({ q: "hi" });
    expect(row).toMatchObject({ description: "greeting", tags: ["a", "b", "c"], metadata: { owner: "ann" }, index: 1 });
    expect(row.assertions).toEqual([{ type: "contains", value: "hello" }, { type: "not-contains", value: "bad" }, { type: "regex", pattern: "^h" }, { type: "max-length", value: 50 }, { type: "is-json" }, { type: "llm-rubric", rubricId: "pii", criteria: "be strict" }]);
  });
  it("skips empty assertion cells, passes unknown types through for the schema to judge, rejects a non-number", () => {
    expect(parseDatasetText("csv", "q,assert_contains,assert_is_json\nhi,,false\n")[0]!.assertions).toBeUndefined();
    expect(parseDatasetText("csv", "q,assert_equals\nhi,yes\n")[0]!.assertions).toEqual([{ type: "equals", value: "yes" }]);
    expect(() => parseDatasetText("csv", "q,assert_max_length\nhi,abc\n")).toThrow(/must be a number/);
  });
  it("reads __assert as JSON or as type: value lines", () => {
    expect(parseDatasetText("csv", 'q,__assert\nhi,"[{""type"":""contains"",""value"":""a""}]"\n')[0]!.assertions).toEqual([{ type: "contains", value: "a" }]);
    expect(parseDatasetText("csv", 'q,__assert\nhi,"contains: a\nnot-regex: ^x\nis-json"\n')[0]!.assertions).toEqual([{ type: "contains", value: "a" }, { type: "not-regex", pattern: "^x" }, { type: "is-json" }]);
    expect(() => parseDatasetText("csv", "q,__assert\nhi,[oops\n")).toThrow(/__assert is not valid JSON/);
  });
  it("reads structured rows in JSON: expected, description, tags, metadata, assert", () => {
    const row = rowFromRecord({ vars: { q: "hi" }, expected: "hello", description: "d", tags: ["x", "y", "x"], metadata: { k: 1 }, assert: [{ type: "contains", value: "a" }] }, "item 1");
    expect(row).toEqual({ vars: { q: "hi" }, expected: "hello", description: "d", tags: ["x", "y"], metadata: { k: "1" }, assertions: [{ type: "contains", value: "a" }] });
    expect(() => rowFromRecord({ vars: { q: "1" }, assert: ["contains"] }, "item 1")).toThrow(/must be an object/);
    expect(() => rowFromRecord({ vars: { q: "1" }, tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, "item 1")).toThrow(/more than 20 tags/);
    expect(() => rowFromRecord({ vars: { q: "1" }, metadata: "x" }, "item 1")).toThrow(/metadata must be an object/);
  });
  it("numbers rows from 1 in file order", () => {
    expect(parseDatasetText("jsonl", '{"q":"a"}\n\n{"q":"b"}\n').map(r => r.index)).toEqual([1, 2]);
  });
});

describe("loadDatasetRows", () => {
  const W = resolve("/w"); // resolve() adds the drive letter on Windows
  const files: Record<string, string> = { [join(W, "a.tsv")]: "q\n1\n", [join(W, "a.json")]: '[{"q":"1"}]', [join(W, "a.txt")]: "x" };
  const books: Record<string, Buffer> = { [join(W, "b.xlsx")]: workbook({ One: [["q"], ["first"]], Two: [["q"], ["second"], ["third"]] }) };
  const fs: DatasetFs = {
    lstat: path => path === W || !(path in files) && !(path in books) && !path.endsWith("a.tsv") ? { isFile: false, isSymlink: false, isDir: true, size: 0 } : { isFile: true, isSymlink: false, isDir: false, size: (files[path] ?? books[path])?.length ?? 0 },
    readText: path => files[path] ?? "",
    readBytes: path => books[path] ?? Buffer.alloc(0),
  };
  it("reads tsv and json, and refuses an unknown extension", () => {
    expect(loadDatasetRows("a.tsv", W, {}, fs)).toHaveLength(1);
    expect(loadDatasetRows("a.json", W, {}, fs)).toHaveLength(1);
    expect(() => loadDatasetRows("a.txt", W, {}, fs)).toThrow(/use a \.csv.*\.xlsx/);
    expect(() => loadDatasetRows("../a.json", W, {}, fs)).toThrow(/\.\./);
    expect(() => loadDatasetRows("/etc/a.json", W, {}, fs)).toThrow(/relative/);
  });
  it("reads an .xlsx workbook, a sheet chosen after #, and refuses .xls", () => {
    expect(loadDatasetRows("b.xlsx", W, {}, fs).map(r => r.vars["q"])).toEqual(["first"]);
    expect(loadDatasetRows("b.xlsx#Two", W, {}, fs).map(r => r.vars["q"])).toEqual(["second", "third"]);
    expect(loadDatasetRows("b.xlsx#2", W, {}, fs)).toHaveLength(2);
    expect(() => loadDatasetRows("b.xlsx#Three", W, {}, fs)).toThrow(/"Three" not found/);
    expect(() => loadDatasetRows("old.xls", W, {}, fs)).toThrow(/legacy \.xls format is not supported; save the file as \.xlsx or \.csv/);
    expect(() => loadDatasetRows("../b.xlsx", W, {}, fs)).toThrow(/\.\./);
    const textOnly: DatasetFs = { lstat: fs.lstat, readText: fs.readText };
    expect(() => loadDatasetRows("b.xlsx", W, {}, textOnly)).toThrow(/cannot read \.xlsx/);
    const big: DatasetFs = { ...fs, lstat: () => ({ isFile: true, isSymlink: false, isDir: false, size: DATASET_LIMITS.bytes + 1 }) };
    expect(() => loadDatasetRows("b.xlsx", W, {}, big)).toThrow(/larger than/);
  });
  it("refuses a file over the byte cap and a symlink", () => {
    const big: DatasetFs = { lstat: () => ({ isFile: true, isSymlink: false, isDir: false, size: DATASET_LIMITS.bytes + 1 }), readText: () => "" };
    expect(() => loadDatasetRows("a.csv", W, {}, big)).toThrow(/larger than/);
    const link: DatasetFs = { lstat: () => ({ isFile: false, isSymlink: true, isDir: false, size: 0 }), readText: () => "" };
    expect(() => loadDatasetRows("a.csv", W, {}, link)).toThrow(/symlinks/);
  });
});
