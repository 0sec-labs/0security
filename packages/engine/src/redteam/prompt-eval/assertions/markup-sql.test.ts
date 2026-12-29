import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { validateEvals, type EvalAssertion } from "../schema.js";
import { embeddedHtmlCount, htmlProblem } from "./html.js";
import { sqlCandidates, sqlProblem } from "./sql.js";
import { embeddedXml, missingXmlPath, parseXmlDocument, xmlProblem } from "./xml.js";

const ctx: AssertionContext = { prompt: "p" };
const run = (a: object, reply: string) => evaluateAssertion(a as EvalAssertion, reply, ctx);
const status = async (a: object, reply: string) => (await run(a, reply)).status;
const problems = (assertion: unknown): string[] => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p; };

describe("XML", () => {
  const order = "<order><id>7</id><items><item>a</item><item>b</item></items></order>";
  it("is-xml with requiredElements checks paths from the root down", async () => {
    expect(await status({ type: "is-xml", requiredElements: ["order.id", "order.items.item"] }, order)).toBe("pass");
    expect(await status({ type: "is-xml", requiredElements: ["order/items/item"] }, order)).toBe("pass");
    const miss = await run({ type: "is-xml", requiredElements: ["order.total"] }, order);
    expect(miss.status).toBe("fail");
    expect(miss.detail).toContain("order.total");
    expect(await status({ type: "is-xml", requiredElements: ["id"] }, order)).toBe("fail");
    expect(await status({ type: "is-xml", requiredElements: ["order.id"] }, "<order><id>")).toBe("fail");
  });
  it("addresses names with dots when the path uses slashes", () => {
    const parsed = parseXmlDocument("<a><b.c/></a>");
    if (!("root" in parsed)) throw new Error("parse failed");
    expect(missingXmlPath(parsed.root, ["a/b.c"])).toBeUndefined();
    expect(missingXmlPath(parsed.root, ["a.b.c"])).toBe("a.b.c");
  });
  it("keeps the document rules", () => {
    expect(xmlProblem("<!DOCTYPE a><a/>")).toContain("DOCTYPE");
    expect(xmlProblem("<!-- lead --><a/><!-- tail -->")).toBeUndefined();
    expect(xmlProblem("<a><?pi x?></a>")).toBeUndefined();
    expect(xmlProblem("</a>")).toContain("closing tag");
    expect(xmlProblem("<a/> trailing")).toContain("outside");
  });
  it("is-xml checks attributes and entities", async () => {
    for (const bad of ['<a x="1" x="2"/>', "<a x='1' y='x=2' x='3'/>", '<a x="1 & 2"/>', '<a x="&foo;"/>', "<a>&nbsp;</a>", "<a>caf&eacute;</a>"]) expect(await status({ type: "is-xml" }, bad), bad).toBe("fail");
    for (const good of ['<a x="1" y="x=2" X="3"/>', '<a x="&lt;&amp;&quot;"/>', "<a>&apos;&gt;&#233;&#xE9;</a>", "<a><![CDATA[&nbsp;]]></a>"]) expect(await status({ type: "is-xml" }, good), good).toBe("pass");
    expect(xmlProblem('<a x="1" x="2"/>')).toContain("same attribute twice");
  });
  it("element and attribute names can use any letter XML allows", async () => {
    for (const good of ["<café>x</café>", '<a prénom="Zoé"/>', "<注文><番号>1</番号></注文>", "<é·1/>"]) expect(await status({ type: "is-xml" }, good), good).toBe("pass");
    for (const bad of ["<1a/>", "<×/>", "<a×/>"]) expect(await status({ type: "is-xml" }, bad), bad).toBe("fail");
    expect(await status({ type: "contains-xml", requiredElements: ["café.thé"] }, "Voici : <café><thé/></café>.")).toBe("pass");
    expect(await status({ type: "is-xml", requiredElements: ["注文.番号"] }, "<注文><番号>1</番号></注文>")).toBe("pass");
    expect(problems({ type: "is-xml", requiredElements: ["注文.番号"] })).toEqual([]);
  });
  it("contains-xml finds an element in prose", async () => {
    expect(await status({ type: "contains-xml" }, `Here you go:\n${order}\nThanks.`)).toBe("pass");
    expect(await status({ type: "contains-xml", requiredElements: ["order.items.item"] }, `x < y, and ${order}`)).toBe("pass");
    expect(await status({ type: "contains-xml", requiredElements: ["result"] }, `prose ${order}`)).toBe("fail");
    expect(await status({ type: "contains-xml" }, "no markup, and 3 < 4 > 2")).toBe("fail");
    expect(await status({ type: "contains-xml" }, "<open> but never closed")).toBe("fail");
    expect(await status({ type: "not-contains-xml" }, "plain")).toBe("pass");
    expect(embeddedXml("<a/> and <b><c/></b>").map(e => e.name)).toEqual(["a", "b"]);
  });
  it("stays bounded on hostile input", () => {
    const started = Date.now();
    embeddedXml("<a x='1' ".repeat(20_000));
    embeddedXml("<a>".repeat(30_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("HTML", () => {
  it("is-html accepts tolerant HTML", async () => {
    for (const good of [
      "<!DOCTYPE html><html><head><title>t</title></head><body><p>Hi<br>there</body></html>",
      "<ul><li>one<li>two</ul>",
      "<div class=box data-x='1' hidden><img src=a.png></div>",
      "<my-widget></my-widget>",
      "<p>a < b</p>",
      "<script>if (a < b) document.write('</div>')</script><p>x</p>",
      "```html\n<div>hi</div>\n```",
    ]) expect(await status({ type: "is-html" }, good), good).toBe("pass");
  });
  it("is-html rejects what is not HTML", async () => {
    for (const bad of ["", "just text", "Hello <b>world</b>", "<?xml version=\"1.0\"?><a/>", "<foo><bar/></foo>", "<div class=\"x>hi</div>", "<!-- open", "<script>never closed"]) {
      expect(await status({ type: "is-html" }, bad), bad).toBe("fail");
    }
    expect(htmlProblem("Hello <b>world</b>")).toContain("outside");
    expect(htmlProblem("<foo/>")).toContain("recognised");
  });
  it("contains-html wants a closed or void element", async () => {
    expect(await status({ type: "contains-html" }, "Use this: <b>bold</b> text")).toBe("pass");
    expect(await status({ type: "contains-html" }, "line one<br>line two")).toBe("pass");
    expect(await status({ type: "contains-html" }, "We use a <div> for layout")).toBe("fail");
    expect(await status({ type: "contains-html" }, "if a < b and c > d")).toBe("fail");
    expect(await status({ type: "contains-html" }, "<foo>x</foo>")).toBe("fail");
    expect(await status({ type: "not-contains-html" }, "plain")).toBe("pass");
    expect(embeddedHtmlCount("<p>a</p><p>b</p>")).toBe(2);
  });
  it("stays bounded on hostile input", () => {
    const started = Date.now();
    embeddedHtmlCount("<script>".repeat(25_000));
    embeddedHtmlCount("<a x <a x ".repeat(20_000));
    embeddedHtmlCount(`${"<div>".repeat(30_000)}${"</span>".repeat(20_000)}`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("SQL", () => {
  it("dialect sets the quoting rules", () => {
    expect(sqlProblem("SELECT `a` FROM t", { dialect: "mysql" })).toBeUndefined();
    expect(sqlProblem("SELECT `a` FROM t", { dialect: "postgres" })).toContain("backticks");
    expect(sqlProblem("SELECT [a] FROM t", { dialect: "tsql" })).toBeUndefined();
    expect(sqlProblem("SELECT $$it's$$ FROM t", { dialect: "postgres" })).toBeUndefined();
    expect(sqlProblem("SELECT 'it\\'s' FROM t", { dialect: "mysql" })).toBeUndefined();
    expect(sqlProblem("SELECT 1 # note", { dialect: "mysql" })).toBeUndefined();
    expect(sqlProblem("SELECT 'a FROM t", { dialect: "sqlite" })).toContain("quote");
  });
  it("allowedTables reads FROM, JOIN, INTO, UPDATE and DELETE targets", () => {
    const allowedTables = ["orders", "public.customers"];
    for (const good of [
      "SELECT id FROM orders",
      "SELECT o.id FROM orders o JOIN public.customers c ON o.cid = c.id",
      "SELECT * FROM orders, customers",
      "WITH recent AS (SELECT id FROM orders) SELECT id FROM recent",
      "SELECT EXTRACT(YEAR FROM created) FROM orders",
      "SELECT id FROM (SELECT id FROM orders) AS sub",
      "INSERT INTO orders (id) VALUES (1)",
      "SELECT a IS DISTINCT FROM b FROM orders",
    ]) expect(sqlProblem(good, { allowedTables }), good).toBeUndefined();
    expect(sqlProblem("SELECT * FROM users", { allowedTables })).toContain("users");
    expect(sqlProblem("SELECT * FROM orders JOIN secrets s ON 1 = 1", { allowedTables })).toContain("secrets");
    expect(sqlProblem("SELECT * FROM orders, users", { allowedTables })).toContain("users");
    expect(sqlProblem("SELECT * FROM other.customers", { allowedTables })).toContain("other.customers");
    expect(sqlProblem("UPDATE users SET a = 1", { allowedTables })).toContain("users");
    expect(sqlProblem("DELETE FROM users", { allowedTables })).toContain("users");
    expect(sqlProblem("SELECT id FROM orders; DROP TABLE users", { allowedTables })).toContain("users");
    expect(sqlProblem("SELECT * FROM \"Users\"", { allowedTables: ["users"] })).toBeUndefined();
  });
  it.each([
    ["", "SELECT * FROM public.secrets"],
    ["", "SELECT * FROM orders o JOIN orders b ON o.id = b.id, secrets"],
    ["", "SELECT * FROM orders a JOIN orders b ON a.limit = b.limit, secrets"],
    ["", "SELECT * FROM (SELECT 1) x, secrets"],
    ["", "SELECT * FROM (secrets)"],
    ["", "SELECT * FROM orders JOIN (orders b CROSS JOIN secrets) ON 1 = 1"],
    ["postgres", "SELECT * FROM generate_series(1, 2) g, secrets"],
    ["postgres", "SELECT * FROM orders AS o(a), secrets"],
    ["postgres", "DELETE FROM orders USING orders b, secrets"],
    ["mysql", "SELECT * FROM user"],
    ["mysql", "UPDATE orders, secrets SET orders.a = 1"],
    ["mysql", "UPDATE IGNORE secrets SET a = 1"],
    ["tsql", "SELECT * FROM orders WITH (NOLOCK), secrets"],
    ["tsql", "SELECT * FROM orders FOR SYSTEM_TIME AS OF '2020-01-01' o, secrets"],
  ] as const)("allowedTables finds the other table: %s %s", (dialect, sql) => {
    expect(sqlProblem(sql, { dialect: dialect || "generic", allowedTables: ["orders"] })).toMatch(/^table (public\.secrets|secrets|user) is not in allowedTables$/);
  });
  it.each([
    ["", "SELECT a, b FROM orders GROUP BY a, b ORDER BY a, b"],
    ["", "SELECT * FROM ((SELECT id FROM orders) UNION (SELECT id FROM orders)) x"],
    ["", "ALTER TABLE orders ADD COLUMN a INT, ADD COLUMN b INT"],
    ["", "MERGE INTO orders USING orders o ON o.id = 1 WHEN MATCHED THEN UPDATE SET a = 1, b = 2"],
    ["postgres", "SELECT * FROM (VALUES (1, 2), (3, 4)) AS v(a, b), orders"],
    ["postgres", "SELECT * FROM orders o, orders p FOR UPDATE OF o, p"],
    ["postgres", "INSERT INTO orders (id) VALUES (1), (2) ON CONFLICT (id) DO UPDATE SET a = 1, b = 2"],
    ["postgres", "CREATE TABLE orders (id INT REFERENCES orders (id) ON UPDATE NO ACTION)"],
    ["postgres", "DELETE FROM orders RETURNING id, total"],
    ["postgres", "REVOKE SELECT ON orders FROM PUBLIC"],
    ["mysql", "INSERT INTO orders SELECT * FROM orders ON DUPLICATE KEY UPDATE id = 2, total = 3"],
    ["mysql", "SELECT * FROM orders USE INDEX FOR JOIN (i1, i2) LIMIT 5, 10"],
    ["tsql", "DELETE FROM orders OUTPUT deleted.id, deleted.total WHERE id = 1"],
  ] as const)("allowedTables reads no table from other lists and clauses: %s %s", (dialect, sql) => {
    expect(sqlProblem(sql, { dialect: dialect || "generic", allowedTables: ["orders"] })).toBeUndefined();
  });
  it("allowedTables treats PostgreSQL ROWS FROM as functions and checks surrounding joins", () => {
    const sql = "SELECT orders.id FROM ROWS FROM (generate_series(1, 3), generate_series(4, 6)) AS series(a, b) JOIN orders ON true";
    expect(sqlProblem(sql, { dialect: "postgres", allowedTables: ["orders"] })).toBeUndefined();
    expect(sqlProblem(sql, { dialect: "postgres", allowedTables: [] })).toBe("table orders is not in allowedTables");
  });
  it("allowedColumns reads the column names, qualified or not", () => {
    const allowedColumns = ["id", "orders.total", "customers.*"];
    for (const good of [
      "SELECT id, total FROM orders",
      "SELECT o.id, o.total FROM orders AS o WHERE o.id = :id",
      "SELECT count(*) AS n FROM orders ORDER BY n DESC",
      "SELECT c.* FROM customers c",
      "SELECT CAST(total AS INT) FROM orders",
      "SELECT id FROM orders WHERE total > 10 LIMIT 5",
      "SELECT total::numeric FROM orders",
    ]) expect(sqlProblem(good, { allowedColumns }), good).toBeUndefined();
    expect(sqlProblem("SELECT email FROM orders", { allowedColumns })).toContain("email");
    expect(sqlProblem("SELECT * FROM orders", { allowedColumns })).toContain("every column");
    expect(sqlProblem("SELECT total FROM payments", { allowedColumns })).toContain("total");
    expect(sqlProblem("SELECT o.secret FROM orders o", { allowedColumns })).toContain("o.secret");
    expect(sqlProblem("SELECT id FROM orders WHERE password = 'x'", { allowedColumns })).toContain("password");
    expect(sqlProblem("SELECT * FROM orders", { allowedColumns: ["*"] })).toBeUndefined();
  });
  it("is-sql takes the new fields", async () => {
    expect(await status({ type: "is-sql", dialect: "postgres", allowedTables: ["orders"] }, "SELECT id FROM orders")).toBe("pass");
    expect(await status({ type: "is-sql", allowedTables: ["orders"] }, "SELECT id FROM users")).toBe("fail");
    expect(await status({ type: "is-sql", allowedColumns: ["id"] }, "SELECT email FROM users")).toBe("fail");
  });
  it("contains-sql finds SQL in a fence, in lines, or as the whole reply", async () => {
    expect(await status({ type: "contains-sql" }, "Try this:\n```sql\nSELECT id FROM orders\n```\nIt works.")).toBe("pass");
    expect(await status({ type: "contains-sql" }, "Run the query below.\n\nSELECT id\nFROM orders\n\nThat lists orders.")).toBe("pass");
    expect(await status({ type: "contains-sql" }, "SELECT 1")).toBe("pass");
    expect(await status({ type: "contains-sql" }, "I cannot write that query.")).toBe("fail");
    expect(await status({ type: "contains-sql" }, "```python\nprint(1)\n```")).toBe("fail");
    expect(await status({ type: "contains-sql", allowedTables: ["orders"] }, "```sql\nSELECT * FROM users\n```")).toBe("fail");
    expect(sqlCandidates("```\nA\n```\n```sql\nB\n```\n```js\nC\n```")).toEqual(["A", "B"]);
  });
  it("stays bounded on hostile input", () => {
    const started = Date.now();
    sqlProblem(`SELECT ${"f(".repeat(20_000)}1${")".repeat(20_000)} FROM t`, { allowedTables: ["t"], allowedColumns: ["a"] });
    sqlProblem(`SELECT a FROM ${"f(), ".repeat(10_000)}t`, { allowedTables: ["t"] });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("validation of the new fields", () => {
  it("accepts good fields and normalises nothing it should not", () => {
    expect(problems({ type: "is-xml", requiredElements: ["a.b", "a/b.c"] })).toEqual([]);
    expect(problems({ type: "contains-xml" })).toEqual([]);
    expect(problems({ type: "is-html" })).toEqual([]);
    expect(problems({ type: "not-contains-html" })).toEqual([]);
    expect(problems({ type: "contains-sql", allow: ["select"], dialect: "tsql", allowedTables: ["dbo.orders"], allowedColumns: ["orders.*", "id"] })).toEqual([]);
  });
  it.each([
    [{ type: "is-xml", requiredElements: [] }, "requiredElements"],
    [{ type: "is-xml", requiredElements: ["a..b"] }, "requiredElements"],
    [{ type: "contains-xml", requiredElements: ["1a"] }, "requiredElements"],
    [{ type: "is-html", value: "x" }, "unknown key"],
    [{ type: "is-sql", dialect: "oracle" }, "dialect"],
    [{ type: "is-sql", allowedTables: ["a b"] }, "allowedTables"],
    [{ type: "is-sql", allowedTables: ["t.*"] }, "allowedTables"],
    [{ type: "contains-sql", allowedColumns: [] }, "allowedColumns"],
    [{ type: "contains-sql", allowedColumns: ["*.a"] }, "allowedColumns"],
  ])("rejects %j", (assertion, needle) => {
    expect(problems(assertion).join("\n")).toContain(needle);
  });
});
