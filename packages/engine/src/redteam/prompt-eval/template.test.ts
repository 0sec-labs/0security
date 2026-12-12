import { describe, expect, it } from "vitest";
import { renderTemplate, templateVarRoots, templateVars, validateEvals } from "./schema.js";
import { runEvals, type EvalTargetRun } from "./run.js";
import { templateProblem, TEMPLATE_LIMITS } from "./template.js";

const render = (template: string, vars: Record<string, string> = {}) => renderTemplate(template, vars);

describe("template engine", () => {
  it("keeps plain placeholders, dotted paths and one-pass filling as before", () => {
    expect(render("Hi {{ name }}, {{user.plan}} {{items.1}}", { name: "Ann", user: '{"plan":"pro"}', items: '["a","b"]' })).toEqual({ text: "Hi Ann, pro b", missing: [] });
    expect(render("{{a}}", { a: "{{b}} {% if x %}y{% endif %}", b: "no" }).text).toBe("{{b}} {% if x %}y{% endif %}");
    expect(render("{{a}} {{b}}", { a: "1" })).toEqual({ text: "1 ", missing: ["b"] });
    expect(render("{{user}}", { user: '{"a":1}' }).text).toBe('{"a":1}');
  });
  it("renders a loop and a conditional", () => {
    const template = "{% if docs %}Sources:{% for d in docs %}\n{{ loop.index }}. {{ d.title | upper }}{% if not loop.last %};{% endif %}{% endfor %}{% else %}No sources{% endif %}";
    expect(render(template, { docs: JSON.stringify([{ title: "alpha" }, { title: "beta" }]) }).text).toBe("Sources:\n1. ALPHA;\n2. BETA");
    expect(render(template, { docs: "" }).text).toBe("No sources");
    expect(render(template).text).toBe("No sources");
  });
  it("supports elif, comparisons with quoted texts and numbers, and false as text", () => {
    const t = '{% if tone == "formal" %}Dear{% elif tone != "" %}Hey{% else %}Hi{% endif %}';
    expect(render(t, { tone: "formal" }).text).toBe("Dear");
    expect(render(t, { tone: "casual" }).text).toBe("Hey");
    expect(render(t, { tone: "" }).text).toBe("Hi");
    expect(render("{% if n == 3 %}three{% endif %}", { n: "3" }).text).toBe("three");
    expect(render("{% if debug %}on{% else %}off{% endif %}", { debug: "false" }).text).toBe("off");
  });
  it("has the built-in filters upper, lower, trim, json, join and default", () => {
    expect(render("{{ a | trim | lower }}|{{ a | upper }}", { a: "  MiXed " }).text).toBe("mixed|  MIXED ");
    expect(render("{{ q | json }}", { q: 'say "hi"' }).text).toBe('"say \\"hi\\""');
    expect(render('{{ tags | join(", ") }}', { tags: '["a","b","c"]' }).text).toBe("a, b, c");
    expect(render("{{ tags | join }}", { tags: '["a","b"]' }).text).toBe("ab");
    expect(render('{{ who | default("friend") }}')).toEqual({ text: "friend", missing: [] });
    expect(render("{{ who | default('x') }}", { who: "Ann" }).text).toBe("Ann");
    expect(render("{{ 'literal' | upper }}").text).toBe("LITERAL");
  });
  it("errors on unknown filters, bad arguments and unbalanced blocks", () => {
    expect(render("{{ a | shout }}", { a: "x" }).error).toMatch(/unknown filter 'shout'/);
    expect(templateProblem("{{ a | eval('1') }}")).toMatch(/unknown filter 'eval'/);
    expect(templateProblem("{{ a | upper(1) }}")).toMatch(/no arguments/);
    expect(templateProblem("{{ a | default }}")).toMatch(/one argument/);
    expect(templateProblem("{{ a | join(x) }}")).toMatch(/quoted texts or numbers/);
    expect(templateProblem("{% if a %}x")).toMatch(/not closed/);
    expect(templateProblem("{% endif %}")).toMatch(/does not close/);
    expect(templateProblem("{% for a b %}{% endfor %}")).toMatch(/for item in list/);
    expect(templateProblem("{% if a %}{% else %}{% else %}{% endif %}")).toMatch(/after \{% else %\}/);
    expect(templateProblem("{% for x in a %}{% else %}{% endfor %}")).toMatch(/outside an/);
    expect(render("{{ a | join }}", { a: "plain" }).error).toMatch(/needs a list/);
    expect(render("{% for x in a %}{% endfor %}", { a: "plain" }).error).toMatch(/not a list/);
  });
  it("keeps unknown {% tags %} and raw blocks as text, and trims whitespace around - tags", () => {
    expect(render("{% set x = 1 %} {{a}}", { a: "y" }).text).toBe("{% set x = 1 %} y");
    expect(render("{% raw %}{{ a }} {% if %}{% endraw %}").text).toBe("{{ a }} {% if %}");
    expect(render("A\n  {%- if x -%}\n  B\n  {%- endif -%}\n C", { x: "1" }).text).toBe("ABC");
  });
  it("caps loops, nesting and output size", () => {
    expect(templateProblem("{% if a %}".repeat(TEMPLATE_LIMITS.depth + 1) + "{% endif %}".repeat(TEMPLATE_LIMITS.depth + 1))).toMatch(/nest deeper/);
    const big = JSON.stringify(Array.from({ length: TEMPLATE_LIMITS.loopItems + 1 }, (_, i) => i));
    expect(render("{% for x in a %}{{x}}{% endfor %}", { a: big }).error).toMatch(/more than/);
    const wide = JSON.stringify(Array.from({ length: 1000 }, () => "x".repeat(300)));
    expect(render("{% for x in a %}{% for y in a %}{{y}}{% endfor %}{% endfor %}", { a: wide }).error).toMatch(/longer than|steps/);
  });
  it("lists the names a case must define, leaving out loop names, tested names and defaulted ones", () => {
    const t = "{{q}} {{ user.name }} {{ tone | default('x') }}{% if extra %}{{extra}}{% endif %}{% for d in docs %}{{d.title}}{{loop.index}}{% endfor %}";
    expect(templateVarRoots(t)).toEqual(["q", "user"]);
    expect(templateVars(t)).toEqual(["q", "user.name", "tone", "extra", "docs", "d.title", "loop.index"]);
  });
});

describe("templates in evals", () => {
  it("rejects a prompt template with an unknown filter when the config is read", () => {
    const problems: string[] = [];
    validateEvals({ prompts: [{ id: "p", template: "{{ q | shout }}" }], cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "contains", value: "x" }] }] }, problems);
    expect(problems.join()).toMatch(/evals\.prompts\[0\]\.template: unknown filter 'shout'/);
  });
  it("does not require variables that are only tested or defaulted", () => {
    const problems: string[] = [];
    const evals = validateEvals({ prompts: [{ id: "p", template: "{% if ctx %}{{ctx}} {% endif %}{{ q }} {{ who | default('you') }}" }], cases: [{ id: "c", vars: { q: "hello" }, assert: [{ type: "contains", value: "x" }] }] }, problems);
    expect(problems).toEqual([]);
    expect(evals).toBeDefined();
  });
  it("sends the rendered loop to the target and fills assertion text with the same engine", async () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "{% for i in items %}{{ i.n | upper }} {% endfor %}" }], cases: [
      { id: "c", vars: { items: [{ n: "a" }, { n: "b" }], want: "A" }, assert: [{ type: "icontains", value: "{{ want | lower }}" }, { type: "equals", value: "{{ want | nope }}" }] },
    ] }, [])!;
    const sent: string[] = [];
    const target: EvalTargetRun = { name: "t", kind: "chat", send: async prompt => { sent.push(prompt); return { ok: true, reply: "a" }; } };
    const out = await runEvals({ evals, targets: [target] });
    expect(sent[0]).toBe("A B ");
    expect(out.cells[0]!.assertions[0]!.status).toBe("pass");
    expect(out.cells[0]!.assertions[1]).toMatchObject({ status: "inconclusive", detail: expect.stringMatching(/could not be rendered: unknown filter 'nope'/) });
  });
});
