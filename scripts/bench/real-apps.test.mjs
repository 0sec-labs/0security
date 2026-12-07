import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIGS, ITEM_SOURCES, KEYS_DIR, loadKeys, parseArgs, readScope, scanArgs, scrubComments, summarize } from "./real-apps.mjs";
import { select as selectFlowise } from "./real-apps/select-flowise.mjs";
import { select as selectOpenWebui } from "./real-apps/select-open-webui.mjs";
import { validateAnswer } from "./match.mjs";

test("scrub keeps every line and blanks whole-line comments in JavaScript", () => {
  const src = ["const a = 1; // Insecure use of eval", "// Fix for A1", "/* block", "still block */", "const url = 'http://x.test/a'; // fine", "run(a)"].join("\n");
  const r = scrubComments(src, "js");
  assert.equal(r.text.split("\n").length, 6);
  assert.deepEqual(r.text.split("\n"), ["const a = 1;", "", "", "", "const url = 'http://x.test/a'; // fine", "run(a)"]);
  assert.equal(r.changed, 4);
});

test("scrub leaves comment markers inside strings alone", () => {
  const line = "const s = \"a // insecure b\";";
  assert.equal(scrubComments(line, "js").text, line);
  const py = "x = '# vuln'";
  assert.equal(scrubComments(py, "py").text, py);
});

test("scrub handles Python and HTML comments", () => {
  assert.deepEqual(scrubComments("# note\nif vuln:  # SQLi Injection\n    pass", "py").text.split("\n"), ["", "if vuln:", "    pass"]);
  assert.deepEqual(scrubComments("<p>a</p><!-- Fix for A8 -->\n<!-- multi\nline -->\n<b>x</b>", "html").text.split("\n"), ["<p>a</p>", "", "", "<b>x</b>"]);
});

test("every answer key is well formed and names its sources", () => {
  const keys = loadKeys();
  assert.deepEqual(keys.map((k) => k.fixture).sort(), ["dvna", "flowise", "nodegoat", "open-webui", "vampi"]);
  for (const key of keys) {
    assert.deepEqual(validateAnswer(key), [], key.fixture);
    assert.match(key.sha, /^[0-9a-f]{40}$/);
    assert.ok(key.items.every((i) => i.docRef && ITEM_SOURCES.includes(i.source)), key.fixture);
    assert.ok(key.draft || key.items.length, `${key.fixture}: a key without labels must say it is a draft`);
    assert.ok(key.items.every((i) => !key.exclude.some((x) => i.path === x || i.path.startsWith(`${x}/`))), `${key.fixture}: an item is in an excluded path`);
  }
});

test("scan arguments per configuration", () => {
  const o = parseArgs(["--run", "--budget", "2"]);
  const args = (c) => scanArgs(c, "/f", "/o.json", o).join(" ");
  assert.ok(!args("default").includes("--prepass"));
  assert.match(args("prepass-off"), /--prepass off/);
  assert.match(args("foxguard-semgrep"), /--scanner foxguard,semgrep/);
  assert.match(args("batched"), /--batches on --batch-size 8 --concurrency 3/);
  assert.match(args("single"), /--batches off/);
  assert.match(args("lean"), /--batches off --prepass off/);
  assert.deepEqual(CONFIGS.length, 6);
  assert.throws(() => parseArgs([]), /exactly one/);
  assert.throws(() => parseArgs(["--run", "--dry-run"]), /exactly one/);
});

test("summaries average over repeats and list items missed in every repeat", () => {
  const score = (found, missedIds) => ({ planted: 4, found, recall: found / 4, findings: 5, unmatched: [], decoyHits: [], nearMisses: [], missedIds });
  const rows = summarize([
    { app: "a", config: "default", costUsd: 1, seconds: 10, status: "complete", coverage: null, score: score(3, ["x"]) },
    { app: "a", config: "default", costUsd: 2, seconds: 20, status: "complete", coverage: null, score: score(2, ["x", "y"]) },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recallMean, 0.625);
  assert.deepEqual(rows[0].missedEvery, ["x"]);
  assert.equal(rows[0].costMean, 1.5);
});

test("scrub handles TypeScript like JavaScript and Svelte by region", () => {
  assert.deepEqual(scrubComments("const a: number = 1; // Insecure eval\n// Fix for A1\nrun(a)", "js").text.split("\n"), ["const a: number = 1;", "", "run(a)"]);
  const svelte = [
    "<script lang=\"ts\">",
    "  // fixed: sanitize the link",
    "  let url = 'https://x.test/a'; // vulnerable: javascript: urls",
    "  /* block",
    "  still block */",
    "  const keep = 1; // plain note",
    "</script>",
    "<!-- XSS here -->",
    "<a href={url}>link</a><!-- inline -->",
    "<!-- multi",
    "line -->",
    "<style>",
    "  /* css note */",
    "  a { color: red; }",
    "</style>",
    "<p>// not a comment</p>",
  ].join("\n");
  const r = scrubComments(svelte, "svelte");
  assert.equal(r.text.split("\n").length, 16);
  assert.deepEqual(r.text.split("\n"), [
    "<script lang=\"ts\">", "", "  let url = 'https://x.test/a';", "", "", "  const keep = 1; // plain note", "</script>", "",
    "<a href={url}>link</a>", "", "", "<style>", "", "  a { color: red; }", "</style>", "<p>// not a comment</p>",
  ]);
  assert.equal(r.changed, 9);
});

test("a svelte script that opens and closes on one line stays markup", () => {
  const line = "<script>let a = 1;</script> <!-- x -->";
  assert.equal(scrubComments(`${line}\n<!-- y -->\nfoo`, "svelte").text, "<script>let a = 1;</script> \n\nfoo");
});

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "0-select-test-"));
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(dir, rel, ".."), { recursive: true }); writeFileSync(join(dir, rel), body); }
  return dir;
}
const paths = (r) => r.groups.flatMap((g) => g.rows.map((x) => x.path));

test("open webui selection: routes, imported request handlers and DOM renderers, not tests, models or quiet helpers", () => {
  const sinky = "token = jwt.decode(x)\nsession = oauth\ncookie = 1\n";
  const dir = tree({
    "backend/open_webui/routers/a.py": "from open_webui.utils.helper import f\nfrom open_webui.utils import quiet\n@router.get('/x')\ndef x(): pass\n",
    "backend/open_webui/utils/helper.py": sinky,
    "backend/open_webui/utils/quiet.py": "x = 1\n",
    "backend/open_webui/utils/orphan.py": sinky,
    "backend/open_webui/models/users.py": `from x import y\n${sinky}`,
    "backend/open_webui/test/t.py": "@router.get('/t')\n",
    "src/lib/components/Md.svelte": "{@html a}\n<a href={u}>x</a>",
    "src/lib/components/Plain.svelte": "<p>hi</p>",
    "src/lib/i18n/x.ts": "el.innerHTML = a",
  });
  assert.deepEqual(paths(selectOpenWebui(dir)).sort(), ["backend/open_webui/routers/a.py", "backend/open_webui/utils/helper.py", "src/lib/components/Md.svelte"]);
  assert.deepEqual(paths(selectOpenWebui(dir)), paths(selectOpenWebui(dir)));
});

test("flowise selection follows imports two hops from a route and ranks code-running components", () => {
  const sinks = "req.body; req.params; fs.readFileSync(x);\n";
  const dir = tree({
    "packages/server/src/routes/r/index.ts": "import c from '../../controllers/r'\nrouter.get('/a', c.a)\n",
    "packages/server/src/controllers/r/index.ts": `import s from '../../services/r'\n${sinks}`,
    "packages/server/src/services/r/index.ts": `import u from '../../utils/deep'\n${sinks}`,
    "packages/server/src/utils/deep.ts": sinks,
    "packages/server/src/utils/alone.ts": sinks,
    "packages/server/src/utils/x.test.ts": sinks,
    "packages/components/nodes/tools/Code/Code.ts": "const vm = new NodeVM({});\n",
    "packages/components/nodes/tools/Plain/Plain.ts": "export class A {}\n",
  });
  assert.deepEqual(paths(selectFlowise(dir)).sort(), [
    "packages/components/nodes/tools/Code/Code.ts", "packages/server/src/controllers/r/index.ts", "packages/server/src/routes/r/index.ts", "packages/server/src/services/r/index.ts",
  ]);
});

test("the frozen scope lists exist, are sorted and belong to their keys", () => {
  for (const key of loadKeys().filter((k) => k.scope)) {
    const scope = readScope(key);
    assert.ok(scope.length >= 100 && scope.length <= 150, `${key.fixture}: ${scope.length} files`);
    assert.deepEqual(scope, [...scope].sort(), key.fixture);
    assert.equal(new Set(scope).size, scope.length);
    assert.ok(scope.every((p) => !key.exclude.some((x) => p === x || p.startsWith(`${x}/`))), `${key.fixture}: scope names an excluded path`);
  }
});

test("the frozen keys and scope lists match the hashes in FROZEN.md", () => {
  const note = readFileSync(join(KEYS_DIR, "FROZEN.md"), "utf8");
  const listed = Object.fromEntries([...note.matchAll(/^\|\s*`([^`]+)`\s*\|\s*([0-9a-f]{64})\s*\|/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(Object.keys(listed).sort(), ["flowise.answer.json", "flowise.scope.txt", "open-webui.answer.json", "open-webui.scope.txt"]);
  for (const [file, hash] of Object.entries(listed)) {
    assert.equal(createHash("sha256").update(readFileSync(join(KEYS_DIR, file))).digest("hex"), hash, `${file} changed after the freeze: log the change in the key's mismatches and update FROZEN.md with the reason, never silently`);
  }
});

test("the frozen keys carry their provenance and are not drafts", () => {
  for (const key of loadKeys(["open-webui", "flowise"])) {
    assert.equal(key.frozen, true, key.fixture);
    assert.ok(!key.draft, key.fixture);
    assert.match(key.labelers, /two independent model labelers/);
    assert.match(key.adjudication, /not by a second human/);
    assert.ok(key.decisions.length > 5, key.fixture);
    assert.ok(key.items.every((i) => ["located", "inferred"].includes(i.basis) && i.advisories?.length), key.fixture);
  }
});
