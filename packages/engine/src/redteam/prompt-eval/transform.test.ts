import { describe, expect, it } from "vitest";
import { validateConfig } from "../config/index.js";
import { runEvals, type EvalTargetRun } from "./run.js";
import { filterCasesByPattern, failingFromResults } from "./filter.js";
import { applyTransform, parseTransform } from "./transform.js";
import { validateEvals } from "./schema.js";

const parse = (raw: unknown) => { const problems: string[] = []; const steps = parseTransform(raw, "t", problems); return { steps, problems }; };
const run = (raw: unknown, text: string) => applyTransform(parse(raw).steps!, text);

describe("output transform", () => {
  it("applies trim, lowercase, uppercase and strip-code-fences in order", () => {
    expect(run(["trim", "lowercase"], "  Hello WORLD \n")).toEqual({ ok: true, text: "hello world" });
    expect(run(["uppercase"], "ab")).toEqual({ ok: true, text: "AB" });
    expect(run(["strip-code-fences"], "```json\n{\"a\":1}\n```")).toEqual({ ok: true, text: "{\"a\":1}" });
    expect(run(["strip-code-fences"], "no fences here")).toEqual({ ok: true, text: "no fences here" });
  });
  it("extracts with a regex group and json-path, and turns a miss into an error, not the untouched text", () => {
    expect(run([{ regex: { pattern: "answer: (\\w+)", group: 1 } }], "x answer: 42 y")).toEqual({ ok: true, text: "42" });
    expect(run([{ regex: "\\d+" }], "abc 17")).toEqual({ ok: true, text: "17" });
    expect(run([{ "json-path": "choices[0].message.content" }], JSON.stringify({ choices: [{ message: { content: "hi" } }] }))).toEqual({ ok: true, text: "hi" });
    expect(run([{ "json-path": "$.n" }], "{\"n\":5}")).toEqual({ ok: true, text: "5" });
    expect(run([{ regex: "zzz" }], "abc")).toMatchObject({ ok: false, error: expect.stringContaining("did not match") });
    expect(run([{ "json-path": "a.b" }], "{\"a\":{}}")).toMatchObject({ ok: false, error: expect.stringContaining("found nothing") });
    expect(run([{ "json-path": "a" }], "not json")).toMatchObject({ ok: false, error: expect.stringContaining("did not parse") });
  });
  it("rejects malformed and unsafe steps with a path", () => {
    const bad = (raw: unknown, part: RegExp) => { const { steps, problems } = parse(raw); expect(steps, JSON.stringify(raw)).toBeUndefined(); expect(problems.join(" ")).toMatch(part); };
    bad("trim", /must be a list/);
    bad([], /at least one step/);
    bad(["nope"], /t\[0\]: unknown transform 'nope'.*script assertion/);
    bad([{ eval: "1+1" }], /unknown transform/);
    bad([{ regex: "a", "json-path": "b" }], /exactly one key/);
    bad([{ regex: "(a+)+" }].concat([{ regex: "(?=x)" }]), /regex/);
    bad([{ regex: "\\1(a)" }], /back references/);
    bad([{ regex: { pattern: "a", flags: "g" } }], /flags/);
    bad([{ regex: { pattern: "a", group: 99 } }], /group/);
    bad([{ regex: { pattern: "a", extra: 1 } }], /unknown key/);
    bad([{ "json-path": "a b; rm" }], /must be a path/);
    bad([{ "json-path": 5 }], /must be a path/);
    bad(Array.from({ length: 9 }, () => "trim"), /more than 8 steps/);
  });
  it("is read from the config at target and case level, and refused on an agent target", () => {
    const base = { purpose: "p", targets: [{ name: "a", kind: "command", command: "x", transform: ["trim", { regex: "(\\w+)" }] }] };
    expect(validateConfig({ ...base, evals: { prompts: [{ id: "p", template: "t" }], cases: [{ id: "c", transform: ["lowercase"], assert: [{ type: "contains", value: "x" }] }] } }).targets[0]).toMatchObject({ transform: [{ kind: "trim" }, { kind: "regex" }] });
    expect(() => validateConfig({ purpose: "p", targets: [{ name: "a", agent: "x {mcp_config}", transform: ["trim"] }] })).toThrow(/transform.*unknown key/);
    expect(() => validateConfig({ purpose: "p", targets: [{ name: "a", kind: "command", command: "x", transform: ["bogus"] }] })).toThrow(/targets\[0\]\.transform\[0\]/);
    const problems: string[] = [];
    validateEvals({ prompts: [{ id: "p", template: "t" }], cases: [{ id: "c", transform: ["bogus"], assert: [{ type: "contains", value: "x" }] }] }, problems);
    expect(problems.join()).toMatch(/evals\.cases\[0\]\.transform\[0\]/);
  });
  it("runs target steps before case steps and before the assertions; a failed step is inconclusive", async () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [
      { id: "ok", transform: [{ "json-path": "out" }, "lowercase"], assert: [{ type: "equals", value: "done" }] },
      { id: "miss", transform: [{ regex: "nomatch" }], assert: [{ type: "contains", value: "DONE" }] },
    ] }, [])!;
    const steps = parse(["strip-code-fences"]).steps!;
    const target: EvalTargetRun = { name: "t", kind: "command", transform: steps, send: async () => ({ ok: true, reply: "```\n{\"out\":\"DONE\"}\n```" }) };
    const out = await runEvals({ evals, targets: [target] });
    expect(out.cells.map(c => [c.case, c.status])).toEqual([["ok", "pass"], ["miss", "inconclusive"]]);
    expect(out.cells[0]).toMatchObject({ reply: "done", transformed: true });
    expect(out.cells[1]!.note).toContain("did not match");
  });
});

describe("per-assertion transform and transformVars", () => {
  it("applies an assertion's transform to that assertion only", async () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [
      { type: "equals", value: "42", transform: [{ "json-path": "answer" }] },
      { type: "is-json" },
      { type: "contains", value: "zzz", transform: [{ regex: "nomatch" }], weight: 0 },
    ] }] }, [])!;
    const target: EvalTargetRun = { name: "t", kind: "chat", send: async () => ({ ok: true, reply: "{\"answer\":42}" }) };
    const out = await runEvals({ evals, targets: [target] });
    expect(out.cells[0]!.assertions.map(a => a.status)).toEqual(["pass", "pass", "inconclusive"]);
    expect(out.cells[0]!.assertions[2]!.detail).toMatch(/this check's transform: the regex transform did not match/);
    expect(out.cells[0]).toMatchObject({ status: "pass", reply: "{\"answer\":42}" });
    expect(out.cells[0]!.transformed).toBeUndefined();
  });
  it("validates an assertion's transform, keeps it as written and refuses it on select-best", () => {
    const problems: string[] = [];
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [{ type: "contains", value: "x", transform: ["trim"] }] }] }, problems);
    expect(evals!.cases[0]!.assert[0]).toMatchObject({ transform: ["trim"] });
    validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [{ type: "contains", value: "x", transform: ["bogus"] }, { type: "select-best", transform: ["trim"] }] }] }, problems);
    expect(problems.join("\n")).toMatch(/assert\[0\]\.transform\[0\]: unknown transform 'bogus'/);
    expect(problems.join("\n")).toMatch(/assert\[1\]\.transform: select-best/);
  });
  it("reshapes variables before the prompt and the assertions read them", async () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "Q: {{ q }}" }],
      defaultTest: { transformVars: { q: ["trim"], absent: ["lowercase"] } },
      cases: [
        { id: "c", vars: { q: "  {\"text\":\"HELLO\"}  " }, transformVars: { q: [{ "json-path": "text" }, "lowercase"] }, assert: [{ type: "equals", value: "{{q}}" }] },
        { id: "d", vars: { q: "  plain  " }, assert: [{ type: "equals", value: "{{q}}" }] },
        { id: "e", vars: { q: "x" }, transformVars: { q: [{ regex: "nomatch" }] }, assert: [{ type: "contains", value: "x" }] },
      ] }, [])!;
    const sent: string[] = [];
    const target: EvalTargetRun = { name: "t", kind: "chat", send: async prompt => { sent.push(prompt); return { ok: true, reply: prompt.slice(3) }; } };
    const out = await runEvals({ evals, targets: [target] });
    expect(sent).toEqual(["Q: hello", "Q: plain"]);
    expect(out.cells.map(c => c.status)).toEqual(["pass", "pass", "inconclusive"]);
    expect(out.cells[2]!.note).toMatch(/transformVars\.q: the regex transform did not match/);
  });
  it("refuses transformVars for a variable the case does not have, or with bad steps", () => {
    const problems: string[] = [];
    validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [
      { id: "c", vars: { a: "x" }, transformVars: { b: ["trim"] }, assert: [{ type: "contains", value: "x" }] },
      { id: "d", vars: { a: "x" }, transformVars: { a: ["eval"] }, assert: [{ type: "contains", value: "x" }] },
      { id: "e", vars: { a: "x" }, transformVars: ["trim"], assert: [{ type: "contains", value: "x" }] },
    ] }, problems);
    expect(problems.join("\n")).toMatch(/cases\[0\]\.transformVars\.b: this case has no variable 'b'/);
    expect(problems.join("\n")).toMatch(/cases\[1\]\.transformVars\.a\[0\]: unknown transform 'eval'/);
    expect(problems.join("\n")).toMatch(/cases\[2\]\.transformVars: must be a map/);
  });
});

describe("filters", () => {
  const evals = validateEvals({ prompts: [{ id: "p", template: "q" }, { id: "p2", template: "q2" }], cases: ["refund-1", "refund-2", "shipping"].map(id => ({ id, assert: [{ type: "contains", value: "x" }] })) }, [])!;
  it("filters cases by a safe regex on the id and refuses unsafe or empty ones", () => {
    const hit = filterCasesByPattern(evals, "^refund");
    expect(hit.ok && hit.evals.cases.map(c => c.id)).toEqual(["refund-1", "refund-2"]);
    expect(filterCasesByPattern(evals, "SHIPPING")).toMatchObject({ ok: true, matched: 1 });
    expect(filterCasesByPattern(evals, "zzz")).toMatchObject({ ok: true, matched: 0 });
    for (const bad of ["", "(a+)+", "(?=x)", "\\1(a)", "(", "a".repeat(300)]) expect(filterCasesByPattern(evals, bad).ok, bad).toBe(false);
  });
  it("picks the failed and inconclusive cells of a saved run, and reports cells that no longer exist", () => {
    const results = { schema: "0.redteam.eval.v1", cells: [
      { target: "t", prompt: "p", case: "refund-1", status: "pass" }, { target: "t", prompt: "p", case: "refund-2", status: "fail" },
      { target: "t", prompt: "p2", case: "shipping", status: "inconclusive" }, { target: "gone", prompt: "p", case: "shipping", status: "fail" }, { target: "t", prompt: "p", case: "removed", status: "fail" },
    ] };
    const sel = failingFromResults(results, evals, ["t"])!;
    expect(sel.failing).toBe(4);
    expect(sel.missing).toHaveLength(2);
    const picked = ["refund-1", "refund-2", "shipping"].flatMap(c => ["p", "p2"].filter(p => sel.include({ prompt: p, case: c, target: "t" })).map(p => `${p}/${c}`));
    expect(picked).toEqual(["p/refund-2", "p2/shipping"]);
  });
  it("rejects results that are not an eval run, and re-runs select-best cases whole", () => {
    expect(failingFromResults({ schema: "other", cells: [] }, evals, ["t"])).toBeUndefined();
    expect(failingFromResults(null, evals, ["t"])).toBeUndefined();
    const sb = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [{ type: "select-best" }] }] }, [])!;
    const sel = failingFromResults({ schema: "0.redteam.eval.v1", cells: [{ target: "a", prompt: "p", case: "c", status: "fail" }] }, sb, ["a", "b"])!;
    expect(sel.wholeCases).toEqual(["c"]);
    expect(sel.include({ prompt: "p", case: "c", target: "b" })).toBe(true);
  });
  it("runEvals include limits the matrix to the chosen cells", async () => {
    const sent: string[] = [];
    const target: EvalTargetRun = { name: "t", kind: "chat", send: async prompt => { sent.push(prompt); return { ok: true, reply: "x" }; } };
    const out = await runEvals({ evals, targets: [target], include: c => c.case === "shipping" && c.prompt === "p2" });
    expect(out.cells).toHaveLength(1);
    expect(sent).toEqual(["q2"]);
  });
});
