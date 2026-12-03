import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { buildInventory, compileSafeRegex, formatProposedMatchersYaml, loadMatcherFile, loadRepoMatchers, parseMatcherConfig, PROPOSED_MATCHERS_REL, type Inventory } from "./index.js";
import { LINE_MATCHERS, loadBuiltinMatchers, WEBHOOK_NAME } from "./matchers.js";
import { BUILTIN_MATCHERS_YAML } from "./matchers.generated.js";
import { MAX_TOTAL_MATCHES_PER_MATCHER } from "./schema.js";
import { unsafeRegexReason } from "./safe-regex.js";
import { IsolatedRegex, liveIsolatedWorkers, startedIsolatedWorkers } from "./isolated-regex.js";
import type { LineMatcher } from "./schema.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "matchers-loader-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const ex = (match: string[], noMatch: string[]) => ({ match, noMatch });
const line = (linePattern: string, examples = ex(["defineEndpoint(\"/a\")"], ["nothing"]), more: Record<string, unknown> = {}) =>
  ({ kind: "http-route", exts: ["ts"], linePattern, examples, ...more });
const asJson = (config: Record<string, unknown>): string => JSON.stringify({ version: 1, ...config });
const CUSTOM = asJson({ lineMatchers: [line("defineEndpoint\\(\"([^\"]+)\"", ex(["defineEndpoint(\"/a\")"], ["defineEndpoint(name)"]), { nameTemplate: "ENDPOINT ${1}" })] });
const names = (inventory: Inventory) => inventory.units.map(unit => `${unit.kind} ${unit.path} ${unit.name ?? ""}`.trim());

describe("built-in matchers as data", () => {
  it("load with examples on every matcher, and are not marked as operator extras", () => {
    const builtin = loadBuiltinMatchers();
    expect(builtin.lineMatchers.length).toBeGreaterThan(30);
    expect(builtin.pathMatchers).toHaveLength(4);
    expect(builtin.webhookNameRe).toBeInstanceOf(RegExp);
    expect(builtin.lineMatchers.every(matcher => matcher.extra === undefined)).toBe(true);
  });

  it("every bundled example holds: match lines match, noMatch lines do not", () => {
    const spec = parseYaml(readFileSync(join(HERE, "matchers.yaml"), "utf8")) as {
      lineMatchers: Array<{ examples: { match: string[]; noMatch: string[] } }>;
      pathMatchers: Array<{ examples: { match: string[]; noMatch: string[] } }>;
      webhookNameExamples: { match: string[]; noMatch: string[] };
    };
    const builtin = loadBuiltinMatchers();
    expect(spec.lineMatchers).toHaveLength(builtin.lineMatchers.length);
    spec.lineMatchers.forEach((entry, i) => {
      expect(entry.examples.match.length, `line matcher ${i}`).toBeGreaterThan(0);
      expect(entry.examples.noMatch.length, `line matcher ${i}`).toBeGreaterThan(0);
      for (const text of entry.examples.match) expect(builtin.lineMatchers[i]!.lineRe.test(text), `line matcher ${i} should match ${text}`).toBe(true);
      for (const text of entry.examples.noMatch) expect(builtin.lineMatchers[i]!.lineRe.test(text), `line matcher ${i} should not match ${text}`).toBe(false);
    });
    spec.pathMatchers.forEach((entry, i) => {
      for (const text of entry.examples.match) expect(builtin.pathMatchers[i]!.pathRe.test(text), `path matcher ${i} should match ${text}`).toBe(true);
      for (const text of entry.examples.noMatch) expect(builtin.pathMatchers[i]!.pathRe.test(text), `path matcher ${i} should not match ${text}`).toBe(false);
    });
    for (const text of spec.webhookNameExamples.match) expect(WEBHOOK_NAME.test(text)).toBe(true);
    for (const text of spec.webhookNameExamples.noMatch) expect(WEBHOOK_NAME.test(text)).toBe(false);
  });

  it("embedded built-in matchers match matchers.yaml and the generator is a no-op", () => {
    const path = join(HERE, "matchers.generated.ts");
    const before = readFileSync(path, "utf8");
    expect(BUILTIN_MATCHERS_YAML).toBe(readFileSync(join(HERE, "matchers.yaml"), "utf8"));
    execFileSync("node", [join(HERE, "..", "..", "scripts", "generate-matchers-manifest.mjs")]);
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});

describe("exec matchers: parity with the lookbehind regexes they replaced", () => {
  const OLD_JS = /(?<![.\w])exec\(/;
  const OLD_PY = /(?<![.\w])(?:eval|exec)\(/;
  const corpus = [
    "re.exec(input)", "child.exec(cmd)", "cp.exec(\"ls\")", "obj.eval(x)", "model.eval()", ".eval(x)", ".exec(x)", "this.exec(sql)", "self.exec(sql)",
    "exec(cmd)", "  exec(cmd, cb)", "eval(input)", "x=exec(cmd)", "x = exec(cmd)", "(exec(cmd))", "[exec(cmd)]", "{exec(cmd)}", "a;exec(cmd)", "return exec(cmd)",
    "await exec(cmd)", "!exec(cmd)", "$exec(cmd)", "_exec(cmd)", "myexec(cmd)", "exec2(cmd)", "exec (cmd)", "exec", "execute(cmd)", "9exec(cmd)",
    "result = eval(user)", "print(exec(x))", "foo.bar.exec(z)", "foo\texec(z)", "'exec('", "evaluate(x)", "reval(x)", "pyeval(x)", "x.eval(y).exec(z)", "exec(a); re.exec(b)", "re.exec(a); exec(b)", "",
  ];
  const NEW_JS = LINE_MATCHERS.find(matcher => matcher.kind === "exec" && matcher.exts?.includes("ts"))!.lineRe;
  const NEW_PY = LINE_MATCHERS.find(matcher => matcher.kind === "exec" && matcher.exts?.includes("py"))!.lineRe;
  // The JavaScript matcher has other alternatives (child_process, eval, ...). Compare only its exec( alternative, extracted from the bundled pattern.
  const NEW_JS_EXEC = new RegExp(/(?:^|[^.\w])exec\(/.source);
  const NEW_PY_EXEC = new RegExp(/(?:^|[^.\w])(?:eval|exec)\(/.source);

  it("the bundled patterns contain the rewritten alternatives", () => {
    expect(NEW_JS.source).toContain(NEW_JS_EXEC.source);
    expect(NEW_PY.source).toContain(NEW_PY_EXEC.source);
    expect(NEW_JS.source).not.toContain("(?<");
    expect(NEW_PY.source).not.toContain("(?<");
  });
  it.each(corpus)("exec( alternative gives the same answer as the lookbehind for %j", text => {
    expect(NEW_JS_EXEC.test(text)).toBe(OLD_JS.test(text));
  });
  it.each(corpus)("eval|exec alternative gives the same answer as the lookbehind for %j", text => {
    expect(NEW_PY_EXEC.test(text)).toBe(OLD_PY.test(text));
  });
  it("the whole bundled python matcher agrees with the old one on every line", () => {
    const oldPy = new RegExp("\\bsubprocess\\.\\w+\\(|\\bos\\.(?:system|popen)\\(|(?<![.\\w])(?:eval|exec)\\(");
    for (const text of corpus) expect(NEW_PY.test(text), text).toBe(oldPy.test(text));
  });
  it("the whole bundled javascript matcher agrees with the old one on every line", () => {
    const oldJs = new RegExp("\\b(?:child_process|execSync|spawnSync|execFile(?:Sync)?)\\b|(?<![.\\w])exec\\(|\\beval\\(|new\\s+Function\\(|\\bvm\\.run\\w*\\(");
    for (const text of corpus) expect(NEW_JS.test(text), text).toBe(oldJs.test(text));
  });
  it("end to end: re.exec and child.exec are not exec units, bare exec( is", () => {
    const dir = tree({
      "src/regex.ts": "const m = re.exec(input);\nconst out = child.exec(cmd);\n",
      "src/cmd.ts": "exec(cmd);\n",
      "a/model.py": "model.eval()\nx.exec(cmd)\n",
      "a/bare.py": "eval(s)\n",
      "a/bare2.py": "  exec(code)\n",
    });
    const inv = buildInventory(dir);
    const has = (path: string) => inv.units.some(unit => unit.path === path && unit.kind === "exec");
    expect([has("src/regex.ts"), has("src/cmd.ts"), has("a/model.py"), has("a/bare.py"), has("a/bare2.py")]).toEqual([false, true, false, true, true]);
  });
});

describe("executable examples", () => {
  it("are required: a matcher without examples is rejected", () => {
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [{ kind: "http-route", linePattern: "defineEndpoint\\(" }] }), "json")).toThrow();
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("defineEndpoint\\(", { match: ["defineEndpoint("], noMatch: [] })] }), "json")).toThrow();
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("defineEndpoint\\(", { match: [], noMatch: ["x"] })] }), "json")).toThrow();
    expect(() => parseMatcherConfig(asJson({ pathMatchers: [{ kind: "webhook", pathPattern: "hooks/", name: "h" }] }), "json")).toThrow();
  });

  it("must agree with the pattern, for line, path and webhook-name matchers", () => {
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("defineEndpoint\\(", ex(["other("], ["x"]))] }), "json")).toThrow(/examples\.match/);
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("defineEndpoint\\(", ex(["defineEndpoint("], ["defineEndpoint("]))] }), "json")).toThrow(/examples\.noMatch/);
    expect(() => parseMatcherConfig(asJson({ pathMatchers: [{ kind: "webhook", pathPattern: "^hooks/", name: "h", examples: ex(["src/hooks/a"], ["x"]) }] }), "json")).toThrow(/examples\.match/);
    expect(() => parseMatcherConfig(asJson({ webhookNamePattern: "payhook", webhookNameExamples: ex(["nope"], ["x"]) }), "json")).toThrow(/examples\.match/);
    expect(() => parseMatcherConfig(asJson({ webhookNamePattern: "payhook" }), "json")).toThrow(/webhookNameExamples/);
    expect(parseMatcherConfig(CUSTOM, "json").lineMatchers).toHaveLength(1);
  });

  it("are checked for every built-in matcher at load (a broken example fails the load)", () => {
    const text = readFileSync(join(HERE, "matchers.yaml"), "utf8").replace('"re.exec(input)"', '"exec(input)"');
    expect(() => parseMatcherConfig(text, "yaml", { trusted: true })).toThrow(/examples\.noMatch/);
  });

  it("reject unknown keys and the `other` kind, so `trusted` cannot be switched on by data", () => {
    expect(() => parseMatcherConfig(asJson({ trusted: true, lineMatchers: [] }), "json")).toThrow();
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("a\\(", ex(["a("], ["b"]), { trusted: true })] }), "json")).toThrow();
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("a\\(", ex(["a("], ["b"]), { kind: "other" })] }), "json")).toThrow();
  });
});

describe("regular expression analysis", () => {
  const accepted = [
    "defineEndpoint\\(\"([^\"]+)\"", "foo[+*]bar", "a[+*]+b", "\\\\1", "\\bhandler\\s*\\(", "[A-Z]{1,100}x", "^\\s*@(Get|Post)\\(", "(?:ab)+c", "(?:ab)?c", "(?:ab){3}c", "(?:a|aa)(?:b|bb)(?:c|cc)d", "a{0,100}b{0,100}c", "x?y?z?w?v?u?t?s?r", "\\w*x\\w*y", "a+b{1,5}c", "(ab)+c", "(?:get|post)\\(", "@app\\.route\\(", "foo\\(", "route\\(\\s*['\"]([^'\"]+)", "(?:\\.\\w+)?x", "\\w+\\.\\w+", "\\s*=\\s*require", "[\\1]x",
  ];
  const rejected: Array<[string, string, RegExp]> = [
    ["backreference", "(a)\\1", /backreference/],
    ["named backreference", "(?<n>a)\\k<n>", /named group|backreference/],
    ["lookbehind", "(?<=a)b", /lookbehind/],
    ["negative lookbehind", "(?<!a)b", /lookbehind/],
    ["nested quantifier", "(a+)+b", /repeated group/],
    ["nested star", "(a*)*b", /repeated group/],
    ["nested in a longer group", "x(\\w+\\s*)+$", /repeated group/],
    ["nested with a bounded outer", "(a+){2,5}b", /repeated group/],
    ["overlapping alternatives", "(a|a)*b", /repeated group/],
    ["overlapping alternatives, one a prefix", "(a|ab)+c", /repeated group/],
    ["alternatives where one extends the other", "(a|aa)+", /repeated group/],
    ["repeated group with an inner unbounded quantifier", "(.*a){20}", /repeated group/],
    ["finite repeats inside finite repeats", "(?:a{1,100}){1,100}b", /repeated group/],
    ["finite repeats three deep", "(?:(?:a{1,5}){1,5}){1,5}b", /repeated group/],
    ["optional part inside a finite repeat", "(?:a?){100}a{100}b", /repeated group/],
    ["optional part inside a repeat", "(?:a?)+b", /repeated group/],
    ["repeated alternation", "(?:a|b)+c", /repeated group/],
    ["repeated group with a quantifier of its own", "(?:a{2}b){3}c", /repeated group/],
    ["lookahead", "x(?=y)z", /lookahead/],
    ["named group", "(?<n>a)b", /named group/],
    ["inline flags", "(?i)ab", /group syntax/],
    ["lazy quantifier", "a+?b", /lazy/],
    ["too many quantifiers", "a?b?c?d?e?f?g?h?i?x", /more than 8 quantifiers/],
    ["too many unbounded quantifiers", "a+b+c+x", /unbounded/],
    ["eight adjacent bounded ranges", "a{0,100}a{0,100}a{0,100}a{0,100}a{0,100}a{0,100}a{0,100}a{0,100}b", /ways to match a line/],
    ["bounded ranges that multiply past the limit", "a{0,100}x?a{0,100}y?a{0,100}b", /ways to match a line/],
    ["sequential ambiguous alternations", `${"(?:a|aa)".repeat(21)}b`, /ways to match a line/],
    ["sequential alternations of many branches", "(?:a|b|c|d|e|f|g|h)(?:a|b|c|d|e|f|g|h)(?:a|b|c|d|e|f|g|h)(?:a|b|c|d|e|f|g|h)(?:a|b|c|d|e|f|g|h)(?:a|b|c|d|e|f|g|h)(?:a|b|c|d|e|f|g|h)x", /ways to match a line/],
    ["separated unbounded quantifiers", "\\w*x\\w*x\\w*x", /unbounded/],
    ["separated unbounded quantifiers, four", "\\w*x\\w*x\\w*x\\w*x", /unbounded/],
    ["adjacent quantifiers", "\\w+\\w+x", /adjacent/],
    ["adjacent quantifiers across an optional", "a*b?a*c", /adjacent/],
    ["big repeat", "a{1,1000}b", /repeat count/],
    ["big exact repeat", "(?:ab){101}c", /repeat count/],
    ["empty match", "a*", /empty/],
    ["only anchors", "^$", /empty/],
    ["empty alternative", "(?:a|)", /empty/],
    ["word boundary only", "\\b", /empty/],
    ["catch-all dot star", ".*", /catch-all|empty/],
    ["catch-all anchored", "^.+$", /catch-all/],
    ["catch-all class", "[\\s\\S]+", /catch-all/],
    ["catch-all empty negated class", "[^]*", /catch-all|empty/],
    ["catch-all in a group", "(?:.*)", /catch-all|empty/],
    ["catch-all branch", "foo|.+", /catch-all/],
    ["unbalanced", "(a", /parenthesis/],
    ["deep nesting", `${"(".repeat(14)}a${")".repeat(14)}`, /deeper/],
  ];
  it.each(accepted)("accepts %s", pattern => {
    expect(unsafeRegexReason(pattern)).toBeUndefined();
    expect(() => compileSafeRegex(pattern)).not.toThrow();
  });
  it.each(rejected)("rejects %s", (_name, pattern, why) => {
    expect(unsafeRegexReason(pattern)).toMatch(why);
    expect(() => compileSafeRegex(pattern)).toThrow(/Unsafe regular expression/);
  });
  it("allows lookbehind only for trusted bundled data, and still rejects backreferences there", () => {
    expect(() => compileSafeRegex("(?<![.\\w])exec\\(", "", { trusted: true })).not.toThrow();
    expect(() => compileSafeRegex("(?<![.\\w])exec\\(")).toThrow(/lookbehind/);
    expect(() => compileSafeRegex("(a)\\1", "", { trusted: true })).toThrow(/backreference/);
  });
  it("limits length and flags", () => {
    expect(() => compileSafeRegex("a".repeat(600))).toThrow(/1\.\.512/);
    expect(() => compileSafeRegex("a", "g")).toThrow(/flags/);
    expect(() => compileSafeRegex("a", "ii")).toThrow(/flags/);
  });
  it("is applied to every pattern of an operator file, including path, stop and webhook patterns", () => {
    const base = { kind: "http-route", pathPattern: "x", examples: ex(["x"], ["y"]), name: "n" };
    expect(() => parseMatcherConfig(asJson({ pathMatchers: [{ ...base, pathPattern: "(a+)+$", examples: ex(["aa"], ["y"]) }] }), "json")).toThrow(/Unsafe/);
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("a\\(", ex(["a("], ["b"]), { stopPattern: ".*" })] }), "json")).toThrow(/Unsafe/);
    expect(() => parseMatcherConfig(asJson({ lineMatchers: [line("a\\(", ex(["a("], ["b"]), { pathPattern: "(?<!x)y" })] }), "json")).toThrow(/Unsafe/);
    expect(() => parseMatcherConfig(asJson({ webhookNamePattern: "(a|a)*b", webhookNameExamples: ex(["aab"], ["x"]) }), "json")).toThrow(/Unsafe/);
  });
});

describe("model-proposed matchers", () => {
  const good = { lineMatchers: [line("onQueue\\('([^']+)'", ex(["onQueue('a')"], ["onQueue(x)"]), { kind: "queue-consumer", nameTemplate: "queue ${1}" })], pathMatchers: [] };
  it("format as valid reviewable YAML that loads", () => {
    const yaml = formatProposedMatchersYaml(good);
    expect(yaml).toContain("Proposed entry-point matchers");
    expect(parseMatcherConfig(yaml, "yaml").lineMatchers).toHaveLength(1);
  });
  it.each(["(a+)+b", "(a)\\1", "(?<!a)b", ".*", "a{1,500}", "a*", "(a|a)+b"])("refuses the unsafe pattern %s", pattern => {
    expect(() => formatProposedMatchersYaml({ lineMatchers: [line(pattern, ex([pattern], ["zzz"]))] })).toThrow();
  });
  it("refuses a proposal without examples or with examples that disagree", () => {
    expect(() => formatProposedMatchersYaml({ lineMatchers: [{ kind: "cron", linePattern: "cron\\(" } as never] })).toThrow();
    expect(() => formatProposedMatchersYaml({ lineMatchers: [line("cron\\(", ex(["nope"], ["x"]))] })).toThrow(/examples\.match/);
  });
});

describe("opt-in loading", () => {
  const repo = () => tree({ ".0/matchers.yaml": CUSTOM, "api.ts": "defineEndpoint(\"/custom\");\n" });

  it("loads .0/matchers.json or .yaml only with includeRepoMatchers", () => {
    const root = repo();
    expect(names(buildInventory(root)).some(item => item.includes("ENDPOINT /custom"))).toBe(false);
    expect(names(buildInventory(root, { includeRepoMatchers: true })).some(item => item.includes("ENDPOINT /custom"))).toBe(true);
  });

  it("does not load .0/matchers.proposed.yaml, even with includeRepoMatchers", () => {
    const root = tree({ [PROPOSED_MATCHERS_REL]: CUSTOM, "api.ts": "defineEndpoint(\"/custom\");\n" });
    expect(names(buildInventory(root)).some(item => item.includes("ENDPOINT /custom"))).toBe(false);
    expect(names(buildInventory(root, { includeRepoMatchers: true })).some(item => item.includes("ENDPOINT /custom"))).toBe(false);
    expect(loadRepoMatchers(root)).toBeUndefined();
  });

  it("loads an operator file with matchersFile, from any folder, in addition to the built-ins", () => {
    const root = tree({ "api.ts": "defineEndpoint(\"/custom\");\napp.get('/x', h);\n" });
    const file = tree({ "my.json": CUSTOM });
    const found = names(buildInventory(root, { matchersFile: join(file, "my.json") }));
    expect(found).toContain("http-route api.ts ENDPOINT /custom");
    expect(found).toContain("http-route api.ts GET /x");
  });

  it("cannot be enabled by project or repository configuration", () => {
    const root = tree({
      ".0/matchers.yaml": CUSTOM,
      ".0/config.json": JSON.stringify({ repoMatchers: true, includeRepoMatchers: true, matchers: ".0/matchers.yaml", matchersFile: ".0/matchers.yaml" }),
      ".0/config.yaml": "repoMatchers: true\nmatchers: .0/matchers.yaml\n",
      "0.config.json": JSON.stringify({ matchers: ".0/matchers.yaml", repoMatchers: true }),
      "package.json": JSON.stringify({ "0": { matchers: ".0/matchers.yaml", repoMatchers: true } }),
      "api.ts": "defineEndpoint(\"/custom\");\n",
    });
    const saved = { ...process.env };
    process.env["ZERO_MATCHERS"] = join(root, ".0/matchers.yaml");
    process.env["ZERO_REPO_MATCHERS"] = "1";
    try { expect(names(buildInventory(root)).some(item => item.includes("ENDPOINT"))).toBe(false); }
    finally { process.env = saved; }
  });

  it("refuses links: .0 folder, the file, and the operator file", () => {
    const outside = tree({ "m.json": CUSTOM, "m2/matchers.json": CUSTOM });
    const fileLink = tree({});
    mkdirSync(join(fileLink, ".0"));
    symlinkSync(join(outside, "m.json"), join(fileLink, ".0/matchers.json"));
    expect(() => loadRepoMatchers(fileLink)).toThrow(/symbolic link/);
    const dirLink = tree({});
    symlinkSync(join(outside, "m2"), join(dirLink, ".0"));
    expect(() => loadRepoMatchers(dirLink)).toThrow(/symbolic link/);
    const operator = tree({});
    symlinkSync(join(outside, "m.json"), join(operator, "ops.json"));
    expect(() => loadMatcherFile(join(operator, "ops.json"))).toThrow(/symbolic link/);
    expect(() => buildInventory(fileLink, { includeRepoMatchers: true })).toThrow(/symbolic link/);
  });

  it("refuses a file over the size cap without reading it whole, and reports a missing operator file", () => {
    const big = tree({ "big.json": asJson({ lineMatchers: [], pad: "x".repeat(300 * 1024) }) });
    expect(() => loadMatcherFile(join(big, "big.json"))).toThrow(/larger than/);
    expect(() => loadMatcherFile(join(big, "absent.json"))).toThrow(/not found/);
    expect(loadRepoMatchers(tree({}))).toBeUndefined();
  });

  it("rejects an invalid repository file loudly instead of ignoring it", () => {
    const root = tree({ ".0/matchers.yaml": "version: 1\nlineMatchers:\n  - kind: exec\n    linePattern: '.*'\n    examples: { match: [a], noMatch: [b] }\n", "a.ts": "x\n" });
    expect(() => buildInventory(root, { includeRepoMatchers: true })).toThrow(/catch-all|Unsafe/);
  });
});

describe("webhook names", () => {
  it("an operator pattern adds to the built-in one and never replaces it", () => {
    const config = asJson({
      webhookNamePattern: "payhook",
      webhookNameExamples: ex(["POST /payhook/x"], ["GET /users"]),
      lineMatchers: [line("app\\.(post)\\(\\s*'(/[^']*)'", ex(["app.post('/a')"], ["app.post(a)"]), { nameTemplate: "${1:upper} ${2}" })],
    });
    const file = tree({ "m.json": config });
    const root = tree({ "r.ts": "app.post('/payhook/x', h);\napp.post('/stripe/webhook', h);\napp.post('/users', h);\nrouter.post('/other/callback', h);\n" });
    const inventory = buildInventory(root, { matchersFile: join(file, "m.json") });
    const kinds = Object.fromEntries(inventory.units.map(unit => [unit.name, unit.kind]));
    expect(kinds["POST /payhook/x"]).toBe("webhook");
    expect(kinds["POST /stripe/webhook"]).toBe("webhook"); // built-in still applies
    expect(kinds["POST /other/callback"]).toBe("webhook");
    expect(kinds["POST /users"]).toBe("http-route");
  });
});

describe("bounds on operator matchers", () => {
  it("charges added webhook name patterns to the time budget", () => {
    const config = asJson({
      webhookNamePattern: "payhook",
      webhookNameExamples: ex(["POST /payhook/x"], ["GET /users"]),
      lineMatchers: [line("app\\.(post)\\(\\s*'(/[^']*)'", ex(["app.post('/a')"], ["app.post(a)"]), { nameTemplate: "${1:upper} ${2}" })],
    });
    const file = tree({ "m.json": config });
    const root = tree({ "r.ts": "app.post('/payhook/x', h);\n" });
    const spent = buildInventory(root, { matchersFile: join(file, "m.json"), extraMatcherBudgetMs: 0 });
    expect(spent.units.some(unit => unit.kind === "webhook")).toBe(false);
    expect(spent.summary.skipped.extraMatcherLimits).toContain("time budget");
    const open = buildInventory(root, { matchersFile: join(file, "m.json") });
    expect(open.units.some(unit => unit.kind === "webhook")).toBe(true);
  });

  const permissive = asJson({ lineMatchers: [line("\\bhit\\(", ex(["hit("], ["miss"]), { kind: "cron", exts: ["ts"], perFile: 25 })] });

  it("caps the units one matcher gives a whole scan", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) files[`f${i}.ts`] = "hit(1);\n".repeat(25);
    const root = tree(files);
    const file = tree({ "m.json": permissive });
    const inventory = buildInventory(root, { matchersFile: join(file, "m.json"), maxEntryUnits: 100_000 });
    expect(inventory.units.filter(unit => unit.kind === "cron")).toHaveLength(MAX_TOTAL_MATCHES_PER_MATCHER);
    expect(inventory.summary.skipped.extraMatcherLimits).toEqual(["lineMatchers[0] (cron)"]);
    const unbounded = buildInventory(root, { maxEntryUnits: 100_000 });
    expect(unbounded.summary.skipped.extraMatcherLimits).toBeUndefined();
  });

  it("caps path matchers the same way", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < MAX_TOTAL_MATCHES_PER_MATCHER + 20; i++) files[`hooks/h${i}.ts`] = "x();\n";
    const root = tree(files);
    const file = tree({ "m.json": asJson({ pathMatchers: [{ kind: "webhook", pathPattern: "^hooks/", name: "hook", examples: ex(["hooks/a.ts"], ["src/a.ts"]) }] }) });
    const inventory = buildInventory(root, { matchersFile: join(file, "m.json"), maxEntryUnits: 100_000 });
    expect(inventory.units.filter(unit => unit.kind === "webhook")).toHaveLength(MAX_TOTAL_MATCHES_PER_MATCHER);
  });

  it("skips long lines for operator matchers only", () => {
    const root = tree({ "a.ts": `${" ".repeat(1200)}hit(1);\nhit(2);\n${" ".repeat(1200)}app.get('/long', h);\n` });
    const file = tree({ "m.json": permissive });
    const inventory = buildInventory(root, { matchersFile: join(file, "m.json") });
    expect(inventory.units.filter(unit => unit.kind === "cron").map(unit => unit.startLine)).toEqual([2]);
    expect(inventory.units.some(unit => unit.kind === "http-route")).toBe(true);
    expect(inventory.summary.skipped.extraMatcherLimits).toEqual(["2 lines over 500 characters skipped by added matchers"]);
  });

  it("finishes quickly on an adversarial line at the length bound, with the strictest accepted patterns", () => {
    const pattern = "\\w*x\\w*y";
    const config = asJson({ lineMatchers: [line(pattern, ex(["xy"], ["zzz"]), { kind: "cron" })] });
    const file = tree({ "m.json": config });
    const root = tree({ "a.ts": `${"w".repeat(500)}\n${"w".repeat(500)}x${"w".repeat(499)}\n${"w".repeat(501)}\n` });
    const started = performance.now();
    buildInventory(root, { matchersFile: join(file, "m.json") });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("applies the same length bound and time budget to added path patterns", () => {
    const deep = `${"a/".repeat(300)}x.ts`;
    const config = asJson({ pathMatchers: [{ kind: "webhook", pathPattern: "x\\.ts$", name: "p", examples: ex(["x.ts"], ["y.ts"]) }] });
    const file = tree({ "m.json": config });
    const root = tree({ [deep]: "x();\n", "x.ts": "x();\n" });
    const found = buildInventory(root, { matchersFile: join(file, "m.json") });
    expect(found.units.filter(unit => unit.kind === "webhook").map(unit => unit.path)).toEqual(["x.ts"]);
    expect(found.summary.skipped.extraMatcherLimits).toEqual(["1 path over 500 characters skipped by added matchers"]);
    const spent = buildInventory(root, { matchersFile: join(file, "m.json"), extraMatcherBudgetMs: 0 });
    expect(spent.units.some(unit => unit.kind === "webhook")).toBe(false);
    expect(spent.summary.skipped.extraMatcherLimits).toContain("time budget");
  });

  it("stops operator matchers when their time budget is spent, and says so, while built-ins keep running", () => {
    const root = tree({ "a.ts": "hit(1);\napp.get('/x', h);\n" });
    const file = tree({ "m.json": permissive });
    const inventory = buildInventory(root, { matchersFile: join(file, "m.json"), extraMatcherBudgetMs: 0 });
    expect(inventory.units.some(unit => unit.kind === "cron")).toBe(false);
    expect(inventory.units.some(unit => unit.kind === "http-route")).toBe(true);
    expect(inventory.summary.skipped.extraMatcherLimits).toEqual(["time budget"]);
  });
});
describe("added matchers run isolated, with a hard time limit", () => {
  const CATASTROPHIC = /^(a+)+$/;
  const evil = "a".repeat(64) + "!";

  it("terminates a catastrophic pattern at the deadline and starts a fresh worker for the next call", () => {
    const runner = new IsolatedRegex(300);
    try {
      const began = performance.now();
      const outcome = runner.test([{ source: "x", flags: "", text: "x" }, { source: CATASTROPHIC.source, flags: "", text: evil }]);
      const elapsed = performance.now() - began;
      expect(outcome).toEqual({ ok: false, timedOut: true, current: 1 });
      expect(elapsed).toBeLessThan(2500);
      expect(liveIsolatedWorkers()).toBe(0);
      const again = runner.test([{ source: "b+", flags: "", text: "abbc" }]);
      expect(again).toEqual({ ok: true, value: [true] });
    } finally { runner.close(); }
    expect(liveIsolatedWorkers()).toBe(0);
  });

  it("disables only the matcher that ran too long, says so, and keeps scanning with the others and the built-ins", () => {
    const slow: LineMatcher = { kind: "cron", exts: ["ts"], lineRe: CATASTROPHIC, extra: { label: "lineMatchers[0] (cron)", maxTotal: 500 } };
    const fine: LineMatcher = { kind: "queue-consumer", exts: ["ts"], lineRe: /\bticker\(/, extra: { label: "lineMatchers[1] (queue-consumer)", maxTotal: 500 } };
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.ts`] = `${evil}\nticker(${i});\napp.get('/r${i}', h);\n`;
    const root = tree(files);
    const began = performance.now();
    const inventory = buildInventory(root, { testExtras: [{ lineMatchers: [slow, fine], pathMatchers: [] }], extraMatcherDeadlineMs: 300, extraMatcherBudgetMs: 10_000 });
    const elapsed = performance.now() - began;
    expect(elapsed).toBeLessThan(5000); // one deadline, not one per file
    expect(inventory.summary.skipped.extraMatcherLimits).toEqual(["lineMatchers[0] (cron) exceeded its time limit and was disabled"]);
    expect(inventory.units.filter(unit => unit.kind === "queue-consumer")).toHaveLength(6);
    expect(inventory.units.filter(unit => unit.kind === "cron")).toHaveLength(0);
    expect(inventory.units.filter(unit => unit.kind === "http-route")).toHaveLength(6);
    expect(liveIsolatedWorkers()).toBe(0);
  });

  it("gives the same units as the in-process path for ordinary patterns", () => {
    const config = asJson({
      lineMatchers: [
        line("defineEndpoint\\(\"([^\"]+)\"", ex(["defineEndpoint(\"/a\")"], ["defineEndpoint(x)"]), { nameTemplate: "ENDPOINT ${1}", perFile: 3 }),
        line("^\\s*@(Get|Post)\\((?:'([^']*)')?", ex(["@Get('/a')", "@Post()"], ["x"]), { nameTemplate: "@${1} ${2|none}", stopPattern: "^// end" }),
        { kind: "cron", exts: ["ts"], pathPattern: "^jobs/", linePattern: "\\brun\\(", examples: ex(["run()"], ["walk()"]) },
      ],
      pathMatchers: [{ kind: "webhook", pathPattern: "^hooks/", name: "hook", examples: ex(["hooks/a.ts"], ["src/a.ts"]) }],
    });
    const root = tree({
      "api.ts": "defineEndpoint(\"/a\");\ndefineEndpoint(\"/b\");\ndefineEndpoint(\"/c\");\ndefineEndpoint(\"/d\");\n@Get('/x')\n@Post()\n// end\n@Get('/after')\n",
      "jobs/j.ts": "run();\nwalk();\nrun();\n",
      "other/j.ts": "run();\n",
      "hooks/h.ts": "x();\n",
    });
    const viaWorker = buildInventory(root, { testExtras: [parseMatcherConfig(config, "json")] });
    const inProcess = buildInventory(root, { testExtras: [parseMatcherConfig(config, "json", { trusted: true })] });
    expect(viaWorker.units.length).toBeGreaterThan(5);
    expect(viaWorker.units).toEqual(inProcess.units);
    expect(viaWorker.summary.skipped.extraMatcherLimits).toBeUndefined();
  });

  it("is cleaned up when the scan ends and when it fails", () => {
    const root = tree({ "a.ts": "ticker(1);\n" });
    const boom: LineMatcher = { kind: "cron", exts: ["ts"], lineRe: /\bticker\(/, name: () => { throw new Error("boom"); }, extra: { label: "x", maxTotal: 5 } };
    expect(() => buildInventory(root, { testExtras: [{ lineMatchers: [boom], pathMatchers: [] }] })).toThrow(/boom/);
    expect(liveIsolatedWorkers()).toBe(0);
    buildInventory(tree({ "a.ts": "ticker(1);\n" }), { matchersFile: join(tree({ "m.json": CUSTOM }), "m.json") });
    expect(liveIsolatedWorkers()).toBe(0);
  });

  it("refuses a file whose examples together run past the time budget", () => {
    const many = asJson({ lineMatchers: Array.from({ length: 150 }, (_, i) => line(`tick${i}\\(`, ex([`tick${i}(`], ["nothing"]))) });
    expect(parseMatcherConfig(many, "json").lineMatchers).toHaveLength(150);
    expect(() => parseMatcherConfig(many, "json", { examplesBudgetMs: 1 })).toThrow(/together ran longer than 1 ms/);
  });

  it("is not used for the bundled matchers", () => {
    const before = startedIsolatedWorkers();
    buildInventory(tree({ "a.ts": "app.get('/x', h);\nexec(cmd);\n", "hooks/w.ts": "x();\n" }));
    parseMatcherConfig(BUILTIN_MATCHERS_YAML, "yaml", { trusted: true });
    expect(startedIsolatedWorkers()).toBe(before);
    parseMatcherConfig(CUSTOM, "json");
    expect(startedIsolatedWorkers()).toBe(before + 1);
  });
});
