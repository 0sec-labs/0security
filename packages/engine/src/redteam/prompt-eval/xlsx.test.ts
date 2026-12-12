import { describe, expect, it } from "vitest";
import { DatasetError } from "../history/dataset.js";
import { parseWorkbook } from "./dataset-load.js";
import { readXlsxSheet, splitWorkbookPath, XLSX_LIMITS } from "./xlsx.js";
import { workbook, zip } from "./xlsx-fixtures.js";

const sheetXml = (rows: string) => `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
const bare = (sheet: string, extra: Record<string, string> = {}) => zip({
  "xl/workbook.xml": `<workbook xmlns:r="r"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Type="x/worksheet" Target="/xl/worksheets/data.xml"/></Relationships>`,
  "xl/worksheets/data.xml": sheet, ...extra,
});

describe("readXlsxSheet", () => {
  it("reads shared strings, numbers and booleans, and picks a sheet by name or number", () => {
    const book = workbook({ First: [["q", "n", "ok"], ["hi & bye", 0.1, true], ["x", 42, false]], Second: [["a"], ["b"]] });
    expect(readXlsxSheet(book)).toEqual({ name: "First", rowNumbers: [1, 2, 3], rows: [["q", "n", "ok"], ["hi & bye", "0.1", "true"], ["x", "42", "false"]] });
    expect(readXlsxSheet(book, "Second").rows).toEqual([["a"], ["b"]]);
    expect(readXlsxSheet(book, "2").name).toBe("Second");
    expect(() => readXlsxSheet(book, "3")).toThrow(/sheet 3 does not exist; the workbook has 2 sheets/);
    expect(() => readXlsxSheet(book, "Nope")).toThrow(/"Nope" not found; sheets: First, Second/);
  });

  it("follows absolute relationship targets and reads inline strings, rich text, escapes, gaps and empty rows", () => {
    const book = bare(sheetXml(
      `<row r="1"><c r="A1" t="inlineStr"><is><t>q</t></is></c><c r="C1" t="s"><v>0</v></c></row>` +
      `<row r="2"/><row r="4" spans="1:3"><c r="A4" t="str"><f>A1</f><v>line_x000D_</v></c><c r="B4" s="3"/><c r="C4" t="e"><v>#N/A</v></c></row>`,
    ), { "xl/sharedStrings.xml": `<sst><si><r><rPr><b/></rPr><t>ex</t></r><r><t>pected</t></r><rPh><t>ignored</t></rPh></si></sst>` });
    expect(readXlsxSheet(book)).toEqual({ name: "Data", rowNumbers: [1, 4], rows: [["q", "", "expected"], ["line\r", "", "#N/A"]] });
  });

  it("shows numbers in date and time formats as dates, in the 1900 and 1904 systems", () => {
    const styles = `<styleSheet><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="0.0&quot; days&quot;"/></numFmts>` +
      `<cellXfs count="5"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/></cellXfs></styleSheet>`;
    const row = `<row r="1"><c r="A1" s="1"><v>45293</v></c><c r="B1" s="2"><v>45293</v></c><c r="C1" s="3"><v>2.5</v></c><c r="D1" s="4"><v>45293.5</v></c><c r="E1" s="4"><v>0.25</v></c><c r="F1"><v>45293</v></c><c r="G1" s="1"><v>-3</v></c></row>`;
    expect(readXlsxSheet(bare(sheetXml(row), { "xl/styles.xml": styles })).rows[0]).toEqual(["2024-01-02", "2024-01-02", "2.5", "2024-01-02 12:00:00", "06:00:00", "45293", "-3"]);
    const book1904 = zip({
      "xl/workbook.xml": `<workbook xmlns:r="r"><workbookPr date1904="1"/><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/worksheets/sheet1.xml": sheetXml(`<row r="1"><c r="A1" s="1"><v>0</v></c></row>`), "xl/styles.xml": styles,
    });
    expect(readXlsxSheet(book1904).rows[0]).toEqual(["1904-01-01"]);
  });

  it("reads stored (uncompressed) parts and prefixed tags", () => {
    const book = zip({
      "xl/workbook.xml": `<x:workbook xmlns:x="m"><x:sheets><x:sheet name="S" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`,
      "xl/worksheets/sheet1.xml": `<x:worksheet><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>a</x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>`,
    }, { stored: true });
    expect(readXlsxSheet(book).rows).toEqual([["a"]]);
  });

  it("refuses what is not a workbook, encrypted parts, oversized parts and too many rows or columns", () => {
    expect(() => readXlsxSheet(Buffer.from("a,b\n1,2\n"))).toThrow(/not a ZIP archive/);
    expect(() => readXlsxSheet(zip({ "word/document.xml": "<w/>" }))).toThrow(/not an Excel \.xlsx workbook/);
    expect(() => readXlsxSheet(zip({ "xl/workbook.xml": "<workbook/>" }, { flags: 1 }))).toThrow(/encrypted/);
    // A highly compressible part that inflates past the per-part cap (a ZIP bomb in miniature).
    const bomb = zip({ "xl/workbook.xml": Buffer.alloc(XLSX_LIMITS.entryBytes + 1, 32) });
    expect(bomb.length).toBeLessThan(100_000);
    expect(() => readXlsxSheet(bomb)).toThrow(/larger than/);
    expect(() => readXlsxSheet(bare(sheetXml(`<row r="1"><c r="AY1"><v>1</v></c></row>`)))).toThrow(/beyond column 50/);
    expect(() => readXlsxSheet(bare(sheetXml(Array.from({ length: 1002 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join(""))))).toThrow(/more than 1000 rows/);
    expect(() => readXlsxSheet(bare(sheetXml(`<row r="1"><c r="A1" t="s"><v>5</v></c></row>`)))).toThrow(/shared string 5/);
    expect(() => readXlsxSheet(Buffer.alloc(0))).toThrow(DatasetError);
  });
});

describe("parseWorkbook", () => {
  it("turns a sheet into dataset rows with the CSV column conventions", () => {
    const book = workbook({ Cases: [["q", "expected", "__tags", "assert_contains", null], ["hi", "hello", "a,b", "hel", null], [null, null, null, null, null], ["yo", 7, null, null, null]] });
    const rows = parseWorkbook(book, undefined);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ index: 1, vars: { q: "hi", expected: "hello" }, expected: "hello", tags: ["a", "b"], assertions: [{ type: "contains", value: "hel" }] });
    expect(rows[1]).toMatchObject({ index: 2, vars: { q: "yo", expected: "7" } });
  });

  it("drops blank columns right of the header and reports values under no header, bad headers and empty sheets", () => {
    expect(parseWorkbook(workbook({ S: [["q", ""], ["a", ""]] }), undefined)[0]!.vars).toEqual({ q: "a" });
    expect(() => parseWorkbook(workbook({ S: [["q"], ["a", "stray"]] }), undefined)).toThrow(/row 2 has a value in a column with no header/);
    expect(() => parseWorkbook(workbook({ S: [["q", "q"], ["a", "b"]] }), undefined)).toThrow(/duplicate column/);
    expect(() => parseWorkbook(workbook({ S: [["my col"], ["a"]] }), undefined)).toThrow(/bad column name/);
    expect(() => parseWorkbook(workbook({ S: [["q"]] }), undefined)).toThrow(/header but no rows/);
    expect(() => parseWorkbook(workbook({ S: [] }), undefined)).toThrow(/sheet "S" is empty/);
    expect(() => parseWorkbook(workbook({ S: [["q"], ["x".repeat(4001)]] }), undefined)).toThrow(/sheet "S" row 2 .*longer than 4000/);
  });
});

describe("splitWorkbookPath", () => {
  it("only treats a # after the workbook extension as a sheet selector", () => {
    expect(splitWorkbookPath("data/cases.xlsx")).toEqual({ path: "data/cases.xlsx" });
    expect(splitWorkbookPath("cases.XLSX#Sheet 2")).toEqual({ path: "cases.XLSX", sheet: "Sheet 2" });
    expect(splitWorkbookPath("cases.xlsx#3")).toEqual({ path: "cases.xlsx", sheet: "3" });
    expect(splitWorkbookPath("old.xls")).toEqual({ path: "old.xls" });
    expect(splitWorkbookPath("a#1.csv")).toBeUndefined();
    expect(splitWorkbookPath("cases.xlsx#x/y")).toBeUndefined();
  });
});
